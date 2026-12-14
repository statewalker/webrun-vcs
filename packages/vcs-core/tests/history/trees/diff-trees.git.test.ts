/**
 * `diffTrees` walks two stored trees side by side, lazily, and yields the pairs native
 * `git diff-tree -r` prints for them (raw format: modes, ids, path), in its order. Equal
 * subtrees are skipped by id, never read.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createGitObjects,
  createTrees,
  diffTrees,
  FileMode,
  MemoryRawStorage,
  type ObjectId,
  rawStorageStaging,
  type TreeChange,
  type TreeEntry,
  type Trees,
} from "../../../src/index.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "../../temp-dir-support.js";

const ZERO = "0".repeat(40);
const blob = (content: string): ObjectId => createHash("sha1").update(content).digest("hex");

/** Files of a tree: path → content, or [mode, content]. */
type Files = Record<string, string | [number, string]>;
const fileOf = (v: string | [number, string]): [number, string] => (typeof v === "string" ? [0o100644, v] : v);

const BASE: Files = {
  README: "readme",
  "a/x": "x",
  "a/y": "y",
  "a/b/c": "c",
  "a-": "a-",
  "a.b": "a.b",
  a0: "a0",
  "z/deep/er/file": "f",
  "z/q": "q",
};
const edited = (changes: Files, removed: string[] = []): Files => {
  const out: Files = { ...BASE, ...changes };
  for (const path of removed) delete out[path];
  return out;
};

const CASES: Record<string, [Files, Files]> = {
  "equal trees": [BASE, BASE],
  "a changed file, a new one, a removed one, deep": [
    BASE,
    edited({ "a/b/c": "changed", "a/b/new": "n", "z/deep/er/more": "m" }, ["a/y", "z/q"]),
  ],
  "everything added (from the empty tree)": [{}, BASE],
  "everything removed (to the empty tree)": [BASE, {}],
  "a file replaced by a directory of the same name": [
    BASE,
    edited({ "README/inner": "i", "a-/x": "x" }, ["README", "a-"]),
  ],
  "a directory replaced by a file of the same name": [
    BASE,
    edited({ a: "now a file" }, ["a/x", "a/y", "a/b/c"]),
  ],
  "mode changes and type changes are one pair each": [
    BASE,
    edited({
      README: [0o100755, "readme"],
      "a/x": [FileMode.SYMLINK, "x"],
      "a/y": [FileMode.GITLINK, "commit"],
    }),
  ],
  "gitlinks are leaves": [
    { sub: [FileMode.GITLINK, "c1"], "sub-": "s" },
    { sub: [FileMode.GITLINK, "c2"], "sub-": "s2" },
  ],
};

const describeGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return describe;
  } catch {
    return describe.skip;
  }
})();

/** The files' tree stored one directory at a time; undefined for no files. */
async function storeFiles(trees: Trees, files: Files): Promise<ObjectId | undefined> {
  const paths = Object.keys(files);
  if (paths.length === 0) return undefined;
  const subdirs = new Map<string, Files>();
  const entries: TreeEntry[] = [];
  for (const path of paths) {
    const slash = path.indexOf("/");
    if (slash < 0) {
      const [mode, content] = fileOf(files[path]);
      entries.push({ name: path, mode, id: blob(content) });
    } else {
      const dir = path.slice(0, slash);
      const below = subdirs.get(dir) ?? {};
      below[path.slice(slash + 1)] = files[path];
      subdirs.set(dir, below);
    }
  }
  for (const [name, below] of subdirs) {
    entries.push({ name, mode: FileMode.TREE, id: (await storeFiles(trees, below)) as ObjectId });
  }
  return trees.store(entries);
}

const newTrees = () => createTrees(createGitObjects(rawStorageStaging(new MemoryRawStorage())));
const oct = (mode: number) => mode.toString(8).padStart(6, "0");
/** A change as a raw diff line of git's: modes, ids and the path. */
const raw = (c: TreeChange) =>
  `${oct(c.old?.mode ?? 0)} ${oct(c.new?.mode ?? 0)} ${c.old?.id ?? ZERO} ${c.new?.id ?? ZERO} ${c.path}`;

async function collect(it: AsyncIterable<TreeChange>): Promise<TreeChange[]> {
  const out: TreeChange[] = [];
  for await (const c of it) out.push(c);
  return out;
}

describeGit("diffTrees gives git diff-tree -r's pairs", () => {
  let root: string;
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    LANG: "C",
    LC_ALL: "C",
  };
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "diff-trees-"));
    execFileSync("git", ["init", "-q", root], { env });
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  let count = 0;
  const git = (args: string[], index: string, input?: string) =>
    execFileSync("git", args, {
      cwd: root,
      env: { ...env, GIT_INDEX_FILE: index },
      input,
    }).toString();
  function nativeTree(files: Files): string {
    const index = join(root, `index-${count++}`);
    const input = Object.entries(files)
      .map(([path, v]) => {
        const [mode, content] = fileOf(v);
        return `${oct(mode)} ${blob(content)}\t${path}\n`;
      })
      .join("");
    git(["update-index", "--add", "--index-info"], index, input);
    return git(["write-tree", "--missing-ok"], index).trim();
  }
  function nativeDiff(a: string, b: string): string[] {
    const out = git(["diff-tree", "-r", "-z", "--no-renames", "--raw", a, b], join(root, "none"));
    const fields = out.split("\0").filter(Boolean);
    const lines: string[] = [];
    for (let i = 0; i < fields.length; i += 2) {
      const [oldMode, newMode, oldId, newId] = fields[i].slice(1).split(" ");
      lines.push(`${oldMode} ${newMode} ${oldId} ${newId} ${fields[i + 1]}`);
    }
    return lines;
  }

  for (const [name, [before, after]] of Object.entries(CASES)) {
    it(name, async () => {
      const trees = newTrees();
      const a = await storeFiles(trees, before);
      const b = await storeFiles(trees, after);
      const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
      const nativeA = Object.keys(before).length ? nativeTree(before) : emptyTree;
      const nativeB = Object.keys(after).length ? nativeTree(after) : emptyTree;
      expect(a ?? emptyTree).toBe(nativeA);
      expect(b ?? emptyTree).toBe(nativeB);
      const ours = (await collect(diffTrees(trees, a, b))).map(raw);
      expect(ours).toEqual(nativeDiff(nativeA, nativeB));
    });
  }
});

describe("diffTrees", () => {
  function counted() {
    const inner = newTrees();
    const loaded: ObjectId[] = [];
    const trees: Trees = Object.create(inner);
    trees.load = async (id) => {
      loaded.push(id);
      return inner.load(id);
    };
    trees.entries = async (id) => {
      loaded.push(id);
      return inner.entries?.(id);
    };
    return { trees, loaded };
  }

  it("skips equal subtrees by id: only the trees on the changed path are read", async () => {
    const { trees, loaded } = counted();
    const files: Files = {};
    for (let i = 0; i < 20; i++) files[`dir${i}/sub/file${i}`] = `c${i}`;
    const a = await storeFiles(trees, files);
    const b = await storeFiles(trees, { ...files, "dir7/sub/file7": "new" });
    const changes = await collect(diffTrees(trees, a, b));
    expect(changes.map((c) => c.path)).toEqual(["dir7/sub/file7"]);
    // the two roots, the two dir7, the two dir7/sub
    expect(loaded.length).toBe(6);
  });

  it("equal ids read nothing", async () => {
    const { trees, loaded } = counted();
    const a = await storeFiles(trees, BASE);
    expect(await collect(diffTrees(trees, a, a))).toEqual([]);
    expect(loaded).toEqual([]);
  });

  it("is lazy: stopping after the first change reads no further subtree", async () => {
    const { trees, loaded } = counted();
    const files: Files = {};
    for (let i = 0; i < 10; i++) files[`d${i}/f`] = `c${i}`;
    const a = await storeFiles(trees, files);
    const changed: Files = {};
    for (let i = 0; i < 10; i++) changed[`d${i}/f`] = `changed${i}`;
    const b = await storeFiles(trees, changed);
    for await (const c of diffTrees(trees, a, b)) {
      expect(c.path).toBe("d0/f");
      break;
    }
    // the two roots and the two d0
    expect(loaded.length).toBe(4);
  });

  it("puts a prefix before every path", async () => {
    const trees = newTrees();
    const a = await storeFiles(trees, { x: "1", "d/y": "2" });
    const b = await storeFiles(trees, { x: "3", "d/y": "4" });
    const paths = (await collect(diffTrees(trees, a, b, "sub/dir"))).map((c) => c.path);
    expect(paths).toEqual(["sub/dir/d/y", "sub/dir/x"]);
  });
});

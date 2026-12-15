/**
 * `editTree` sets and removes entries under paths of a stored tree, storing again only the
 * trees on the edited paths. Its result is native git's: the base tree read into an index
 * (`read-tree`), the edits applied in order (`update-index --replace --index-info`), and the
 * index written back (`write-tree`).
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
  EMPTY_TREE_ID,
  editTree,
  FileMode,
  MemoryRawStorage,
  type ObjectId,
  rawStorageStaging,
  type TreeEdit,
  type Trees,
} from "../../../src/index.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "../../temp-dir-support.js";

const ZERO = "0".repeat(40);
const blob = (content: string): ObjectId => createHash("sha1").update(content).digest("hex");
const set = (path: string, content = path, mode: number = FileMode.REGULAR_FILE): TreeEdit => ({
  path,
  mode,
  id: blob(content),
});
const remove = (path: string): TreeEdit => ({ path, remove: true });

/** A base tree as files: path → content. */
const BASE = ["README", "a/x", "a/y", "a/b/c", "a/b/d", "a-", "a.b", "z/deep/er/file", "z/q"];

const CASES: Record<string, { base: string[]; edits: TreeEdit[] }> = {
  "a deep new file into an empty tree": { base: [], edits: [set("p/q/r/s")] },
  "a changed file, a new one, a removed one": {
    base: BASE,
    edits: [set("a/b/c", "changed"), set("a/b/new"), remove("a/y")],
  },
  "the last file of a directory removed prunes the directories": {
    base: BASE,
    edits: [remove("z/deep/er/file")],
  },
  "a file in place of a directory": { base: BASE, edits: [set("a/b")] },
  "a directory in place of a file": { base: BASE, edits: [set("README/inner")] },
  "a file then a file under it: the later edit wins": {
    base: [],
    edits: [set("k"), set("k/l")],
  },
  "a file under a path then the path itself: the later edit wins": {
    base: BASE,
    edits: [set("a/b/e"), set("a")],
  },
  "removing a directory's name keeps it (an index has no entry for it)": {
    base: BASE,
    edits: [remove("a"), remove("a/b/c/below-a-file"), remove("missing/path")],
  },
  "modes are canonical: 100664 is 100644, 100775 is 100755": {
    base: [],
    edits: [set("rw", "rw", 0o100664), set("x", "x", 0o100775), set("l", "l", FileMode.SYMLINK)],
  },
  "a gitlink is set and removed like a file": {
    base: BASE,
    edits: [set("sub", "commit", FileMode.GITLINK), set("a/sub2", "c2", FileMode.GITLINK)],
  },
  "names in git's order: a tree compares as its name plus '/'": {
    base: ["a-", "a0"],
    edits: [set("a/x"), set("a.b")],
  },
  "a recursive removal takes a whole directory (git rm -r --cached)": {
    base: BASE,
    edits: [
      { path: "a", remove: true, recursive: true },
      set("a/new"),
      { path: "z/deep", remove: true, recursive: true },
      { path: "README", remove: true, recursive: true },
      { path: "no/such", remove: true, recursive: true },
    ],
  },
  "everything removed is the empty tree": {
    base: ["one", "d/two"],
    edits: [remove("one"), remove("d/two")],
  },
};

const describeGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return describe;
  } catch {
    return describe.skip;
  }
})();

/** A tree of the given files (each one's content its own name) stored one directory at a time. */
async function storeFiles(trees: Trees, files: string[]): Promise<ObjectId> {
  const subdirs = new Map<string, string[]>();
  const entries = [];
  for (const path of files) {
    const slash = path.indexOf("/");
    if (slash < 0) entries.push({ name: path, mode: FileMode.REGULAR_FILE, id: blob(path) });
    else {
      const dir = path.slice(0, slash);
      subdirs.set(dir, [...(subdirs.get(dir) ?? []), path.slice(slash + 1)]);
    }
  }
  for (const [name, below] of subdirs) {
    entries.push({ name, mode: FileMode.TREE, id: await storeFiles(trees, below) });
  }
  return trees.store(entries);
}

describeGit("editTree matches git read-tree + update-index --index-info + write-tree", () => {
  let root: string;
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    LANG: "C",
    LC_ALL: "C",
  };

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "edit-tree-"));
    execFileSync("git", ["init", "-q", root], { env });
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  let indexCount = 0;
  function git(args: string[], index: string, input?: string): string {
    return execFileSync("git", args, { cwd: root, env: { ...env, GIT_INDEX_FILE: index }, input })
      .toString()
      .trim();
  }
  const line = (mode: number, id: string, path: string) =>
    `${mode.toString(8).padStart(6, "0")} ${id}\t${path}\n`;

  /** The base files as native git stores them, then the edits applied as an index would. */
  function nativeEdit(files: string[], edits: TreeEdit[]): { base: string; edited: string } {
    const index = join(root, `index-${indexCount++}`);
    git(
      ["update-index", "--add", "--index-info"],
      index,
      files.map((p) => line(FileMode.REGULAR_FILE, blob(leaf(p)), p)).join(""),
    );
    const base = git(["write-tree", "--missing-ok"], index);
    git(["read-tree", base], index);
    // the edits in order: a recursive removal is `git rm -r --cached`, the others index lines
    let input = "";
    const flush = () => {
      if (input) git(["update-index", "--add", "--replace", "--index-info"], index, input);
      input = "";
    };
    for (const e of edits) {
      if (e.remove && e.recursive) {
        flush();
        git(["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", e.path], index);
      } else input += e.remove ? line(0, ZERO, e.path) : line(e.mode, e.id, e.path);
    }
    flush();
    return { base, edited: git(["write-tree", "--missing-ok"], index) };
  }

  for (const [name, { base: files, edits }] of Object.entries(CASES)) {
    it(name, async () => {
      const native = nativeEdit(files, edits);
      const trees = createTrees(createGitObjects(rawStorageStaging(new MemoryRawStorage())));
      const base = await storeFiles(trees, files);
      expect(base).toBe(files.length ? native.base : EMPTY_TREE_ID);
      const edited = await editTree(trees, files.length ? base : undefined, edits);
      expect(edited).toBe(native.edited);
      expect(await trees.has(edited)).toBe(true);
    });
  }
});

/** Each file's content is its own name (the last component), as `storeFiles` stores it. */
function leaf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

describe("editTree", () => {
  function counted(): { trees: Trees; stored: ObjectId[]; loaded: ObjectId[] } {
    const inner = createTrees(createGitObjects(rawStorageStaging(new MemoryRawStorage())));
    const stored: ObjectId[] = [];
    const loaded: ObjectId[] = [];
    const trees: Trees = Object.create(inner);
    trees.store = async (tree) => {
      const id = await inner.store(tree);
      stored.push(id);
      return id;
    };
    trees.load = async (id) => {
      loaded.push(id);
      return inner.load(id);
    };
    return { trees, stored, loaded };
  }

  it("stores and reads only the trees on the edited path; other subtrees keep their ids", async () => {
    const { trees, stored, loaded } = counted();
    const files = Array.from({ length: 20 }, (_, i) => `dir${i}/sub/file${i}`);
    const base = await storeFiles(trees, files);
    stored.length = 0;
    const edited = await editTree(trees, base, [set("dir7/sub/file7", "new")]);
    // root, dir7, dir7/sub: three reads, three writes
    expect(loaded.length).toBe(3);
    expect(stored.length).toBe(3);
    const before = new Map<string, ObjectId>();
    for await (const e of (await trees.load(base)) ?? []) before.set(e.name, e.id);
    for await (const e of (await trees.load(edited)) ?? []) {
      if (e.name === "dir7") expect(e.id).not.toBe(before.get(e.name));
      else expect(e.id).toBe(before.get(e.name));
    }
  });

  it("edits that change nothing give the base id back, storing nothing", async () => {
    const { trees, stored } = counted();
    const base = await storeFiles(trees, ["a/b", "c"]);
    stored.length = 0;
    expect(await editTree(trees, base, [set("a/b", "b"), remove("a/missing"), remove("a")])).toBe(
      base,
    );
    expect(stored).toEqual([]);
  });

  it("refuses an empty path component", async () => {
    const { trees } = counted();
    for (const path of ["", "a//b", "/a", "a/"]) {
      await expect(editTree(trees, undefined, [set(path, "x")])).rejects.toThrow(/path/);
    }
  });
});

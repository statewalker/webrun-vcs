/**
 * `createOverlayTreeFilesApi`: a FilesApi over a stored tree whose writes stay in an overlay
 * until `commit()` stores them as a tree. The twin is a git worktree: the same operations on
 * real files, then `git add -A && git write-tree`, give the same tree id, and the overlay
 * reads (before the commit) as those files read.
 */

import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createMemoryHistory,
  createOverlayTreeFilesApi,
  EMPTY_TREE_ID,
  type History,
  type OverlayTreeFilesApi,
} from "../../../src/index.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "../../temp-dir-support.js";

const enc = (text: string) => new TextEncoder().encode(text);

async function readText(files: OverlayTreeFilesApi, path: string, start?: number, length?: number) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of files.read(path, { start, length })) chunks.push(chunk);
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** Every file below `/` with its content, as path → text. */
async function snapshot(files: OverlayTreeFilesApi): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for await (const info of files.list("/", { recursive: true })) {
    if (info.kind === "file") out[info.path] = await readText(files, info.path);
  }
  return out;
}

/** An operation applied both to the overlay and to a real directory. */
type Op =
  | ["write", string, string]
  | ["append", string, string]
  | ["remove", string]
  | ["move", string, string]
  | ["copy", string, string]
  | ["mkdir", string];

async function applyOverlay(files: OverlayTreeFilesApi, ops: Op[]): Promise<void> {
  for (const op of ops) {
    if (op[0] === "write") await files.write(op[1], [enc(op[2])]);
    else if (op[0] === "append") await files.append(op[1], [enc(op[2])]);
    else if (op[0] === "remove") await files.remove(op[1]);
    else if (op[0] === "move") await files.move(op[1], op[2]);
    else if (op[0] === "copy") await files.copy(op[1], op[2]);
    else await files.mkdir(op[1]);
  }
}

function applyDir(root: string, ops: Op[]): void {
  const at = (path: string) => join(root, path);
  for (const op of ops) {
    if (op[0] === "write") {
      mkdirSync(dirname(at(op[1])), { recursive: true });
      writeFileSync(at(op[1]), op[2]);
    } else if (op[0] === "append") appendFileSync(at(op[1]), op[2]);
    else if (op[0] === "remove") rmSync(at(op[1]), { recursive: true, force: true });
    else if (op[0] === "move") {
      mkdirSync(dirname(at(op[2])), { recursive: true });
      renameSync(at(op[1]), at(op[2]));
    } else if (op[0] === "copy") {
      mkdirSync(dirname(at(op[2])), { recursive: true });
      cpSync(at(op[1]), at(op[2]), { recursive: true });
    } else mkdirSync(at(op[1]), { recursive: true });
  }
}

function snapshotDir(root: string, dir = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) Object.assign(out, snapshotDir(root, path));
    else out[path] = readFileSync(join(root, path), "utf8");
  }
  return out;
}

const sorted = (record: Record<string, string>) =>
  Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1)));

const PHASES: Array<[string, Op[]]> = [
  [
    "files written into the empty tree",
    [
      ["write", "/README", "readme"],
      ["write", "/src/a.ts", "a"],
      ["write", "/src/lib/b.ts", "b"],
      ["write", "/src/lib/c.ts", "c"],
      ["write", "/docs/x.md", "x"],
      ["write", "/docs/deep/er/y.md", "y"],
      ["write", "/a-", "a-"],
      ["write", "/a.b", "a.b"],
      ["write", "/a/in", "in"],
      ["mkdir", "/empty/dir"],
    ],
  ],
  [
    "changes, appends, removals, moves and copies over that tree",
    [
      ["write", "/src/a.ts", "a changed"],
      ["append", "/docs/x.md", " appended"],
      ["remove", "/src/lib/c.ts"],
      ["copy", "/src/lib", "/src/lib2"],
      ["move", "/README", "/doc/README"],
      ["move", "/docs/deep", "/deep"],
      ["remove", "/a"],
      ["write", "/a/new", "new"],
      ["write", "/src/lib2/more.ts", "more"],
      ["remove", "/nothing/here"],
    ],
  ],
  [
    "a directory removed whole, another emptied file by file",
    [
      ["remove", "/src"],
      ["remove", "/deep/er/y.md"],
      ["write", "/src/again", "again"],
    ],
  ],
];

const describeGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return describe;
  } catch {
    return describe.skip;
  }
})();

describeGit("an overlay's commits match git add -A && git write-tree", () => {
  let root: string;
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    LANG: "C",
    LC_ALL: "C",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, env }).toString().trim();

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "overlay-tree-files-"));
    git("init", "-q");
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  it("reads through to the base and the overlay, and commits git's trees", async () => {
    const history = createMemoryHistory();
    await history.initialize();
    const files = await createOverlayTreeFilesApi(history);
    expect(files.baseTreeId).toBe(EMPTY_TREE_ID);
    for (const [name, ops] of PHASES) {
      await applyOverlay(files, ops);
      applyDir(root, ops);
      // before the commit, the overlay reads as the real files
      expect(sorted(await snapshot(files)), name).toEqual(sorted(snapshotDir(root)));
      const tree = await files.commit();
      git("add", "-A");
      expect(tree, name).toBe(git("write-tree"));
      expect(files.baseTreeId).toBe(tree);
      // and after it, from the stored tree alone
      expect(sorted(await snapshot(files)), name).toEqual(sorted(snapshotDir(root)));
    }
  });
});

describe("createOverlayTreeFilesApi", () => {
  async function overBase(
    base: Record<string, string>,
  ): Promise<{ history: History; files: OverlayTreeFilesApi }> {
    const history = createMemoryHistory();
    await history.initialize();
    const seed = await createOverlayTreeFilesApi(history);
    for (const [path, text] of Object.entries(base)) await seed.write(path, [enc(text)]);
    const tree = await seed.commit();
    return { history, files: await createOverlayTreeFilesApi(history, { tree }) };
  }

  it("commits nothing new when nothing changed: the base tree back", async () => {
    const { files } = await overBase({ "/a/b": "b", "/c": "c" });
    const base = files.baseTreeId;
    expect(await files.commit()).toBe(base);
    await files.write("/a/b", [enc("b")]);
    expect(await files.commit()).toBe(base);
  });

  it("stats, exists and lists the merged view; removals hide the base", async () => {
    const { files } = await overBase({ "/a/b": "bb", "/a/c": "c", "/d": "d" });
    await files.remove("/a/c");
    await files.write("/a/e", [enc("eee")]);
    expect(await files.exists("/a/c")).toBe(false);
    expect(await files.stats("/a/e")).toMatchObject({ kind: "file", size: 3 });
    expect(await files.stats("/a")).toMatchObject({ kind: "directory" });
    const names: string[] = [];
    for await (const info of files.list("/a")) names.push(info.name);
    expect(names).toEqual(["b", "e"]);
    expect(await files.remove("/missing")).toBe(false);
    expect(await files.remove("/d")).toBe(true);
    expect(await files.exists("/d")).toBe(false);
  });

  it("reads a range of a base file and of an overlay file", async () => {
    const { files } = await overBase({ "/f": "0123456789" });
    expect(await readText(files, "/f", 2, 3)).toBe("234");
    await files.write("/g", [enc("abcdef")]);
    expect(await readText(files, "/g", 4)).toBe("ef");
  });

  it("a file written under a file's path turns it into a directory; a file over a directory replaces it", async () => {
    const { files } = await overBase({ "/f": "f", "/d/x": "x" });
    await files.write("/f/inner", [enc("i")]);
    await files.write("/d", [enc("now a file")]);
    expect(await snapshot(files)).toEqual({ "/d": "now a file", "/f/inner": "i" });
  });

  it("mkdir keeps a gitlink, refuses a file at the path or on the way", async () => {
    const history = createMemoryHistory();
    await history.initialize();
    const blob = await history.blobs.store([enc("f")]);
    const commit = "1".repeat(40);
    const tree = await history.trees.store([
      { name: "keep", mode: 0o100644, id: blob },
      { name: "sub", mode: 0o160000, id: commit },
    ]);
    const files = await createOverlayTreeFilesApi(history, { tree });
    // a gitlink reads as a directory: mkdir on it changes nothing, as `mkdir -p` on a submodule
    await files.mkdir("/sub");
    await expect(files.mkdir("/keep")).rejects.toThrow(/EEXIST/);
    await expect(files.mkdir("/keep/inner")).rejects.toThrow(/ENOTDIR/);
    await expect(files.mkdir("/sub/inner")).rejects.toThrow(/ENOTDIR/);
    expect(await files.commit()).toBe(tree);
  });

  it("keeps a base file's mode when it is overwritten", async () => {
    const history = createMemoryHistory();
    await history.initialize();
    const blob = await history.blobs.store([enc("#!/bin/sh")]);
    const tree = await history.trees.store([{ name: "run", mode: 0o100755, id: blob }]);
    const files = await createOverlayTreeFilesApi(history, { tree });
    await files.write("/run", [enc("#!/bin/sh\necho")]);
    const committed = await files.commit();
    const entries = [];
    for await (const e of (await history.trees.load(committed)) ?? []) entries.push(e);
    expect(entries.map((e) => e.mode)).toEqual([0o100755]);
  });
});

/**
 * Parametrized test suite for `createTreeFilesApi` (statewalker/webrun-vcs#276): a read-only
 * FilesApi over a git tree, run against every store (memory, KV, SQL, files).
 *
 * The expected values here are what native `git ls-tree -r -l` and `git cat-file` give for
 * such a tree; the native twin (vcs-store-files `tree-files-api-native.git.test.ts`) compares
 * against native git directly.
 */

import {
  createTreeFilesApi,
  FileMode,
  ObjectType,
  ReadOnlyFilesError,
  type TreeEntry,
  type TreeFilesHistory,
  TreeSourceError,
} from "@statewalker/vcs-core";
import { decodeGitPath } from "@statewalker/vcs-utils/encoding";
import { isBeyondSymlinkError } from "@statewalker/vcs-utils/files";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** Context provided by the storage factory: the stores a tree view reads, refs included. */
export interface TreeFilesApiTestContext {
  history: TreeFilesHistory & Required<Pick<TreeFilesHistory, "refs">>;
  cleanup?: () => Promise<void>;
}

/** Factory function to create a storage instance for testing */
export type TreeFilesApiFactory = () => Promise<TreeFilesApiTestContext>;

const encoder = new TextEncoder();
const COMMIT_TIME = 1700000000;
/** `caf\xe9`: a name that is not UTF-8, as the tree store reads it */
const LATIN1_NAME = decodeGitPath(new Uint8Array([0x63, 0x61, 0x66, 0xe9]));
/** A gitlink's commit (never stored: a submodule's) */
const SUBMODULE_COMMIT = "0123456789abcdef0123456789abcdef01234567";
const BIG_SIZE = 300_000;

function bigContent(): Uint8Array {
  const bytes = new Uint8Array(BIG_SIZE);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + (i >> 8)) & 0xff;
  return bytes;
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    length += chunk.length;
  }
  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

interface Fixture {
  treeId: string;
  srcTreeId: string;
  otherTreeId: string;
  commitId: string;
  tagId: string;
  blobId: string;
  big: Uint8Array;
}

async function buildFixture(history: TreeFilesApiTestContext["history"]): Promise<Fixture> {
  const blob = (text: string | Uint8Array) =>
    history.blobs.store([typeof text === "string" ? encoder.encode(text) : text]);
  const tree = (entries: TreeEntry[]) => history.trees.store(entries);

  const big = bigContent();
  const deep = await tree([{ mode: FileMode.REGULAR_FILE, name: "b.txt", id: await blob("b\n") }]);
  const srcTreeId = await tree([
    { mode: FileMode.REGULAR_FILE, name: "a.txt", id: await blob("a\n") },
    { mode: FileMode.TREE, name: "deep", id: deep },
  ]);
  const otherTreeId = await tree([
    { mode: FileMode.REGULAR_FILE, name: "x.txt", id: await blob("x\n") },
  ]);
  const bin = await tree([
    { mode: FileMode.EXECUTABLE_FILE, name: "run.sh", id: await blob("#!/bin/sh\necho hi\n") },
  ]);
  const blobId = await blob("hello\n");
  const treeId = await tree([
    { mode: FileMode.REGULAR_FILE, name: "README.md", id: blobId },
    { mode: FileMode.REGULAR_FILE, name: "empty.txt", id: await blob("") },
    { mode: FileMode.REGULAR_FILE, name: "big.bin", id: await blob(big) },
    { mode: FileMode.REGULAR_FILE, name: LATIN1_NAME, id: await blob("latin1\n") },
    { mode: FileMode.SYMLINK, name: "link", id: await blob("src/a.txt") },
    { mode: FileMode.SYMLINK, name: "dirlink", id: await blob("src") },
    { mode: FileMode.GITLINK, name: "sub", id: SUBMODULE_COMMIT },
    { mode: FileMode.TREE, name: "bin", id: bin },
    { mode: FileMode.TREE, name: "src", id: srcTreeId },
    { mode: FileMode.TREE, name: "other", id: otherTreeId },
  ]);
  const ident = { name: "T", email: "t@example.com", timestamp: COMMIT_TIME, tzOffset: "+0000" };
  const commitId = await history.commits.store({
    tree: treeId,
    parents: [],
    author: ident,
    committer: ident,
    message: "fixture\n",
  });
  const tagId = await history.tags.store({
    object: commitId,
    objectType: ObjectType.COMMIT,
    tag: "v1",
    tagger: ident,
    message: "v1\n",
  });
  await history.refs.set("refs/heads/main", commitId);
  await history.refs.set("refs/tags/v1", tagId);
  return { treeId, srcTreeId, otherTreeId, commitId, tagId, blobId, big };
}

/** The files `git ls-tree -r -l <rev>` lists for the fixture: path, mode, size. */
const LS_TREE: Array<[string, number, number | undefined]> = [
  ["/README.md", 0o100644, 6],
  ["/big.bin", 0o100644, BIG_SIZE],
  ["/bin/run.sh", 0o100755, 18],
  [`/${LATIN1_NAME}`, 0o100644, 7],
  ["/dirlink", 0o120000, 3],
  ["/empty.txt", 0o100644, 0],
  ["/link", 0o120000, 9],
  ["/other/x.txt", 0o100644, 2],
  ["/src/a.txt", 0o100644, 2],
  ["/src/deep/b.txt", 0o100644, 2],
  ["/sub", 0o160000, undefined],
];

/**
 * Wraps the stores so every write throws and every tree read is recorded: a read-only view
 * must write nothing, and must read only the trees a path reaches.
 */
function guarded(history: TreeFilesApiTestContext["history"]) {
  const treeReads: string[] = [];
  const writes: string[] = [];
  const WRITES = new Set(["store", "remove", "set", "setSymbolic", "batch", "compareAndSwap"]);
  const wrap = <T extends object>(store: T, label: string, onRead?: (id: string) => void): T =>
    new Proxy(store, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (WRITES.has(String(prop))) {
            writes.push(`${label}.${String(prop)}`);
            throw new Error(`write through a read-only view: ${label}.${String(prop)}`);
          }
          if (onRead && ["load", "entries", "raw", "getEntry"].includes(String(prop))) {
            onRead(String(args[0]));
          }
          return value.apply(target, args);
        };
      },
    });
  return {
    treeReads,
    writes,
    history: {
      blobs: wrap(history.blobs, "blobs"),
      trees: wrap(history.trees, "trees", (id) => treeReads.push(id)),
      commits: wrap(history.commits, "commits"),
      tags: wrap(history.tags, "tags"),
      refs: wrap(history.refs, "refs"),
    } satisfies TreeFilesHistory,
  };
}

/**
 * Create the TreeFilesApi test suite for a store.
 *
 * @example
 * ```typescript
 * createTreeFilesApiTests("Memory", async () => ({ history: createMemoryHistory() }));
 * ```
 */
export function createTreeFilesApiTests(name: string, factory: TreeFilesApiFactory): void {
  describe(`TreeFilesApi [${name}]`, () => {
    let ctx: TreeFilesApiTestContext;
    let fx: Fixture;

    beforeEach(async () => {
      ctx = await factory();
      fx = await buildFixture(ctx.history);
    });

    afterEach(async () => {
      await ctx.cleanup?.();
    });

    it("lists the files `git ls-tree -r -l` lists, with their modes and sizes", async () => {
      const files = await createTreeFilesApi(ctx.history, { tree: "refs/heads/main" });
      const listed: Array<[string, number, number | undefined]> = [];
      const directories: string[] = [];
      for await (const info of files.list("/", { recursive: true })) {
        const stats = await files.lstat(info.path);
        if (!stats) throw new Error(`no lstat for ${info.path}`);
        if (stats.mode === 0o040000) {
          directories.push(info.path);
          expect(info.kind).toBe("directory");
          continue;
        }
        expect(info.size).toBe(stats.mode === 0o160000 ? undefined : stats.size);
        listed.push([info.path, stats.mode ?? 0, info.size]);
      }
      listed.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      expect(listed).toEqual(LS_TREE);
      expect(directories.sort()).toEqual(["/bin", "/other", "/src", "/src/deep"]);
    });

    it("reports kinds: symlinks, gitlinks as empty directories, executables", async () => {
      const files = await createTreeFilesApi(ctx.history, { tree: fx.commitId });
      expect(await files.lstat("/link")).toMatchObject({
        kind: "symlink",
        size: 9,
        mode: 0o120000,
      });
      expect(await files.stats("/link")).toMatchObject({ kind: "file", size: 9 });
      expect(await files.lstat("/sub")).toMatchObject({
        kind: "directory",
        size: 0,
        mode: 0o160000,
      });
      expect(await files.stats("/sub")).toMatchObject({ kind: "directory" });
      expect(await files.lstat("/bin/run.sh")).toMatchObject({ kind: "file", mode: 0o100755 });
      expect(await files.lstat("/")).toMatchObject({ kind: "directory", mode: 0o040000 });
      expect(await files.stats("/src")).toMatchObject({ kind: "directory" });
      const subList: string[] = [];
      for await (const info of files.list("/sub")) subList.push(info.path);
      expect(subList).toEqual([]);
      expect(await files.lstat("/sub/anything")).toBeUndefined();
      expect(await files.exists("/sub")).toBe(true);
      expect(await files.exists("/missing")).toBe(false);
      expect(await files.lstat("/README.md/x")).toBeUndefined();
      const kinds = await files.listKinds("/");
      expect(Object.fromEntries(kinds.map((e) => [e.name, e.kind]))).toMatchObject({
        link: "symlink",
        sub: "directory",
        src: "directory",
        "README.md": "file",
      });
    });

    it("reads blob content (`git cat-file blob`), ranges included", async () => {
      const files = await createTreeFilesApi(ctx.history, { tree: fx.treeId });
      expect(new TextDecoder().decode(await collect(files.read("/src/deep/b.txt")))).toBe("b\n");
      expect(new TextDecoder().decode(await collect(files.read(`/${LATIN1_NAME}`)))).toBe(
        "latin1\n",
      );
      expect((await collect(files.read("/empty.txt"))).length).toBe(0);
      expect(sameBytes(await collect(files.read("/big.bin")), fx.big)).toBe(true);
      const range = await collect(files.read("/big.bin", { start: 123_456, length: 1000 }));
      expect(sameBytes(range, fx.big.subarray(123_456, 124_456))).toBe(true);
      const tail = await collect(files.read("/big.bin", { start: BIG_SIZE - 5 }));
      expect(sameBytes(tail, fx.big.subarray(BIG_SIZE - 5))).toBe(true);
      expect((await collect(files.read("/big.bin", { start: BIG_SIZE + 1 }))).length).toBe(0);
      expect((await collect(files.read("/big.bin", { length: 0 }))).length).toBe(0);
      expect((await collect(files.read("/link"))).length).toBe(0);
      await expect(collect(files.read("/missing"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(collect(files.read("/src"))).rejects.toMatchObject({ code: "EISDIR" });
    });

    it("gives symlink targets byte for byte and refuses paths beneath a link", async () => {
      const files = await createTreeFilesApi(ctx.history, { tree: fx.treeId });
      expect(new TextDecoder().decode(await files.readlink("/link"))).toBe("src/a.txt");
      expect(await files.readlink("/README.md")).toBeUndefined();
      const refused = await files.lstat("/dirlink/a.txt").catch((e: unknown) => e);
      expect(isBeyondSymlinkError(refused)).toBe(true);
      expect(await files.exists("/dirlink/a.txt")).toBe(false);
      await expect(collect(files.read("/dirlink/a.txt"))).rejects.toSatisfy(isBeyondSymlinkError);
      const listed: string[] = [];
      for await (const info of files.list("/dirlink")) listed.push(info.path);
      expect(listed).toEqual([]);
    });

    it("reads only the trees a path reaches", async () => {
      const g = guarded(ctx.history);
      const files = await createTreeFilesApi(g.history, { tree: fx.commitId });
      const range = await collect(files.read("/src/deep/b.txt", { start: 1 }));
      expect(new TextDecoder().decode(range)).toBe("\n");
      expect(g.treeReads).not.toContain(fx.otherTreeId);
      expect(g.treeReads).toContain(fx.srcTreeId);
      // each tree read once, then kept
      await files.stats("/src/a.txt");
      expect(g.treeReads.filter((id) => id === fx.srcTreeId).length).toBe(1);
    });

    it("refuses every write with ReadOnlyFilesError and writes nothing", async () => {
      const g = guarded(ctx.history);
      const files = await createTreeFilesApi(g.history, { tree: "refs/heads/main" });
      const content = [encoder.encode("x")];
      const attempts: Array<Promise<unknown>> = [
        files.write("/new.txt", content),
        files.write("/README.md", content),
        files.mkdir("/dir"),
        files.remove("/README.md"),
        files.move("/README.md", "/moved.md"),
        files.copy("/README.md", "/copy.md"),
        files.symlink(encoder.encode("x"), "/l"),
        files.chmod("/README.md", 0o755),
        files.createExclusive("/c", content),
        files.append("/README.md", content),
        files.touch("/README.md"),
        files.rmdir("/src"),
      ];
      for (const attempt of attempts) {
        const error = await attempt.catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ReadOnlyFilesError);
        expect(error).toMatchObject({ code: "EROFS" });
      }
      expect(g.writes).toEqual([]);
      expect(new TextDecoder().decode(await collect(files.read("/README.md")))).toBe("hello\n");
    });

    it("takes a tree, a commit, an annotated tag or a ref, pinned at creation", async () => {
      const views = await Promise.all(
        [fx.treeId, fx.commitId, fx.tagId, "refs/heads/main", "refs/tags/v1"].map((tree) =>
          createTreeFilesApi(ctx.history, { tree }),
        ),
      );
      for (const view of views) expect(view.treeId).toBe(fx.treeId);
      expect(views[0].lastModified).toBeUndefined();
      expect(views[0].commitId).toBeUndefined();
      expect((await views[0].stats("/README.md"))?.lastModified).toBeUndefined();
      expect((await views[0].lstat("/README.md"))?.lastModified).toBe(0);
      for (const view of views.slice(1)) {
        expect(view.commitId).toBe(fx.commitId);
        expect(view.lastModified).toBe(COMMIT_TIME * 1000);
        expect((await view.stats("/README.md"))?.lastModified).toBe(COMMIT_TIME * 1000);
        expect((await view.lstat("/src"))?.lastModified).toBe(COMMIT_TIME * 1000);
      }
      // an uppercase full id names the same object
      expect(
        (await createTreeFilesApi(ctx.history, { tree: fx.treeId.toUpperCase() })).treeId,
      ).toBe(fx.treeId);

      // pinned: moving the ref later changes nothing
      const pinned = views[3];
      const otherCommit = await ctx.history.commits.store({
        tree: fx.otherTreeId,
        parents: [fx.commitId],
        author: {
          name: "T",
          email: "t@example.com",
          timestamp: COMMIT_TIME + 1,
          tzOffset: "+0000",
        },
        committer: {
          name: "T",
          email: "t@example.com",
          timestamp: COMMIT_TIME + 1,
          tzOffset: "+0000",
        },
        message: "other\n",
      });
      await ctx.history.refs.set("refs/heads/main", otherCommit);
      expect(await pinned.exists("/README.md")).toBe(true);
      expect((await createTreeFilesApi(ctx.history, { tree: "refs/heads/main" })).treeId).toBe(
        fx.otherTreeId,
      );
    });

    it("refuses a blob, a missing object and a ref that does not resolve", async () => {
      const blob = await createTreeFilesApi(ctx.history, { tree: fx.blobId }).catch((e) => e);
      expect(blob).toBeInstanceOf(TreeSourceError);
      expect(blob).toMatchObject({ reason: "blob", source: fx.blobId });
      const missingId = fx.blobId.replace(/^./, fx.blobId[0] === "0" ? "1" : "0");
      const missing = await createTreeFilesApi(ctx.history, { tree: missingId }).catch((e) => e);
      expect(missing).toMatchObject({ name: "TreeSourceError", reason: "missing" });
      const noRef = await createTreeFilesApi(ctx.history, { tree: "refs/heads/none" }).catch(
        (e) => e,
      );
      expect(noRef).toMatchObject({ name: "TreeSourceError", reason: "missing" });
      // a tag of a blob
      const blobTag = await ctx.history.tags.store({
        object: fx.blobId,
        objectType: ObjectType.BLOB,
        tag: "b",
        message: "b\n",
      });
      expect(
        await createTreeFilesApi(ctx.history, { tree: blobTag }).catch((e) => e),
      ).toMatchObject({ reason: "blob" });
    });
  });
}

/**
 * `createTreeFilesApi` (statewalker/webrun-vcs#276) against native git: a tree view over a
 * repository native git built gives, for that revision, exactly what `git ls-tree -r -l -z`
 * reports (paths, modes, sizes) and `git cat-file blob` gives (content, link targets), in
 * SHA-1 and SHA-256 repositories; a ranged read of a packed blob above the streaming threshold
 * stops pulling its content at the range's end and reads no sibling tree; in a
 * `--filter=blob:none` clone listing fetches nothing and reading one file fetches that blob only.
 * The store-independent half (memory, KV, SQL, files) is vcs-testing's `createTreeFilesApiTests`.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Blobs, History } from "@statewalker/vcs-core";
import { createTreeFilesApi } from "@statewalker/vcs-core";
import { createTreeFilesApiTests } from "@statewalker/vcs-testing";
import { decodeGitPath } from "@statewalker/vcs-utils/encoding";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterAll, describe, expect, it } from "vitest";
import { createGitFilesBackend } from "../src/index.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "A U Thor",
  GIT_AUTHOR_EMAIL: "author@example.com",
  GIT_COMMITTER_NAME: "C O Mitter",
  GIT_COMMITTER_EMAIL: "committer@example.com",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "gc.auto",
  GIT_CONFIG_VALUE_1: "0",
};
const git = (cwd: string, args: string[]): Buffer =>
  execFileSync("git", args, { cwd, env: GIT_ENV, maxBuffer: 1 << 30 });

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await removeTempDir(d);
}, CLEANUP_TIMEOUT);
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "tree-files-"));
  dirs.push(d);
  return d;
};

const BIG_SIZE = 3 * 1024 * 1024 + 17;

/** Bytes that do not compress (xorshift), so the packed blob streams in many chunks. */
function bigContent(): Buffer {
  const bytes = Buffer.alloc(BIG_SIZE);
  let x = 0x9e3779b9;
  for (let i = 0; i < bytes.length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    bytes[i] = x & 0xff;
  }
  return bytes;
}

/**
 * Nested directories, an executable, a symlink, a gitlink, a name that is not UTF-8, an empty
 * file and a blob above 1 MiB, committed and tagged (`v1`), then packed (`repack -ad`).
 */
function nativeFixture(objectFormat: "sha1" | "sha256"): string {
  const dir = tmp();
  git(dir, ["init", "-q", `--object-format=${objectFormat}`, "--initial-branch=main", "."]);
  mkdirSync(join(dir, "src/deep"), { recursive: true });
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "other"));
  writeFileSync(join(dir, "README.md"), "hello\n");
  writeFileSync(join(dir, "empty.txt"), "");
  writeFileSync(join(dir, "src/a.txt"), "a\n");
  writeFileSync(join(dir, "src/deep/b.txt"), "b\n");
  writeFileSync(join(dir, "other/x.txt"), "x\n");
  writeFileSync(join(dir, "bin/run.sh"), "#!/bin/sh\necho hi\n");
  chmodSync(join(dir, "bin/run.sh"), 0o755);
  writeFileSync(join(dir, "big.bin"), bigContent());
  symlinkSync("src/a.txt", join(dir, "link"));
  execFileSync("sh", ["-c", "printf 'latin1\\n' > \"$(printf 'caf\\351')\""], { cwd: dir });
  git(dir, ["add", "-A"]);
  const gitlink = objectFormat === "sha1" ? "1".repeat(40) : "1".repeat(64);
  git(dir, ["update-index", "--add", "--cacheinfo", `160000,${gitlink},sub`]);
  git(dir, ["commit", "-q", "-m", "fixture"]);
  git(dir, ["tag", "-a", "-m", "release", "v1"]);
  git(dir, ["repack", "-adq"]);
  return dir;
}

interface LsTreeEntry {
  path: string;
  mode: number;
  type: string;
  id: string;
  size: number | undefined;
}

/** `git ls-tree -r -l -z <rev>`, paths through `decodeGitPath` as the tree store names them. */
function lsTree(dir: string, rev: string): LsTreeEntry[] {
  const out = git(dir, ["ls-tree", "-r", "-l", "-z", rev]);
  const entries: LsTreeEntry[] = [];
  let at = 0;
  while (at < out.length) {
    const nul = out.indexOf(0, at);
    const record = out.subarray(at, nul);
    at = nul + 1;
    const tab = record.indexOf(9);
    const [mode, type, id, size] = record.subarray(0, tab).toString("latin1").split(/ +/);
    entries.push({
      path: `/${decodeGitPath(new Uint8Array(record.subarray(tab + 1)))}`,
      mode: Number.parseInt(mode, 8),
      type,
      id,
      size: size === "-" ? undefined : Number(size),
    });
  }
  return entries;
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function openBackend(dir: string) {
  return createGitFilesBackend({ files: createNodeFilesApi({ rootDir: dir }) });
}

/** Counts the bytes a reader pulled from each `load` of the blob store. */
function countingBlobs(blobs: Blobs) {
  const pulled: number[] = [];
  const wrapped = new Proxy(blobs, {
    get(target, prop, receiver) {
      if (prop !== "load") {
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (id: string) => {
        const content = await target.load(id);
        if (!content) return content;
        const slot = pulled.push(0) - 1;
        return {
          [Symbol.asyncIterator]() {
            const it = content[Symbol.asyncIterator]();
            return {
              async next() {
                const step = await it.next();
                if (!step.done) pulled[slot] += step.value.length;
                return step;
              },
              async return() {
                await it.return?.();
                return { done: true as const, value: undefined };
              },
            };
          },
        };
      };
    },
  });
  return { pulled, blobs: wrapped };
}

for (const objectFormat of ["sha1", "sha256"] as const) {
  describe(`createTreeFilesApi against native git (${objectFormat})`, () => {
    const dir = nativeFixture(objectFormat);

    it("lists, stats and reads what `git ls-tree -r -l -z` and `git cat-file blob` give", async () => {
      const { history } = await openBackend(dir);
      const expected = lsTree(dir, "HEAD");
      expect(expected.map((e) => e.path)).toContain(
        `/${decodeGitPath(Buffer.from("caf\xe9", "latin1"))}`,
      );
      for (const tree of ["HEAD", "refs/heads/main", "refs/tags/v1"]) {
        const files = await createTreeFilesApi(history, { tree });
        const listed: LsTreeEntry[] = [];
        for await (const info of files.list("/", { recursive: true })) {
          const stats = await files.lstat(info.path);
          if (!stats || stats.mode === 0o040000) continue;
          listed.push({
            path: info.path,
            mode: stats.mode ?? 0,
            type: stats.mode === 0o160000 ? "commit" : "blob",
            id: "",
            size: info.size,
          });
        }
        const byPath = (a: LsTreeEntry, b: LsTreeEntry) =>
          Buffer.compare(Buffer.from(a.path), Buffer.from(b.path));
        expect(listed.sort(byPath)).toEqual(expected.map((e) => ({ ...e, id: "" })).sort(byPath));
        const lastModified = (await files.stats("/README.md"))?.lastModified;
        expect(lastModified).toBe(1700000000 * 1000);
      }

      const files = await createTreeFilesApi(history, { tree: "HEAD" });
      for (const entry of expected) {
        if (entry.type !== "blob") {
          expect(await files.lstat(entry.path)).toMatchObject({
            kind: "directory",
            mode: 0o160000,
          });
          continue;
        }
        const native = git(dir, ["cat-file", "blob", entry.id]);
        if (entry.mode === 0o120000) {
          const target = await files.readlink(entry.path);
          expect(target && Buffer.from(target).equals(native)).toBe(true);
          expect(await files.lstat(entry.path)).toMatchObject({
            kind: "symlink",
            size: native.length,
          });
        } else {
          expect((await collect(files.read(entry.path))).equals(native)).toBe(true);
          expect(await files.lstat(entry.path)).toMatchObject({
            kind: "file",
            size: native.length,
          });
        }
      }
    });

    it("takes the tree, commit and tag ids native git names, and refuses a blob", async () => {
      const { history } = await openBackend(dir);
      const rev = (name: string) => git(dir, ["rev-parse", name]).toString().trim();
      const treeId = rev("HEAD^{tree}");
      for (const tree of [treeId, rev("HEAD"), rev("v1")]) {
        expect((await createTreeFilesApi(history, { tree })).treeId).toBe(treeId);
      }
      await expect(
        createTreeFilesApi(history, { tree: rev("HEAD:README.md") }),
      ).rejects.toMatchObject({ name: "TreeSourceError", reason: "blob" });
    });

    it("stops a ranged read of a packed big blob at the range's end, reading no sibling tree", async () => {
      const { history } = await openBackend(dir);
      const counting = countingBlobs(history.blobs);
      const treeReads: string[] = [];
      const trees = new Proxy(history.trees, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            if (["load", "entries", "raw", "getEntry"].includes(String(prop))) {
              treeReads.push(String(args[0]));
            }
            return value.apply(target, args);
          };
        },
      });
      const view: History = { ...history, blobs: counting.blobs, trees } as History;
      const files = await createTreeFilesApi(view, { tree: "HEAD" });
      const start = 200_000;
      const range = await collect(files.read("/big.bin", { start, length: 1000 }));
      expect(range.equals(bigContent().subarray(start, start + 1000))).toBe(true);
      expect(counting.pulled.length).toBe(1);
      // the content was pulled only up to the chunk holding the range's end
      expect(counting.pulled[0]).toBeLessThan(BIG_SIZE / 4);
      const other = git(dir, ["rev-parse", "HEAD:other"]).toString().trim();
      const src = git(dir, ["rev-parse", "HEAD:src"]).toString().trim();
      expect(treeReads).not.toContain(other);
      expect(treeReads).not.toContain(src);
    });
  });
}

describe("createTreeFilesApi in a --filter=blob:none clone", () => {
  it("lists without fetching, and reading one file fetches only its blob", async () => {
    const source = nativeFixture("sha1");
    git(source, ["config", "uploadpack.allowFilter", "true"]);
    const root = tmp();
    git(root, ["clone", "-q", "--no-checkout", "--filter=blob:none", `file://${source}`, "clone"]);
    const clone = join(root, "clone");
    const { history, objects } = await openBackend(clone);
    const fetched: string[] = [];
    objects.promisor?.setFetcher({
      hasPromisorRemote: () => true,
      async fetch(ids) {
        fetched.push(...ids);
        // native git's own lazy fetch brings the blob into the clone's packs
        for (const id of ids) git(clone, ["cat-file", "-e", id]);
        await history.packs?.refresh();
        return [];
      },
    });
    expect(history.blobs.mayFetch?.()).toBe(true);
    const files = await createTreeFilesApi(history, { tree: "refs/heads/main" });
    const paths: string[] = [];
    for await (const info of files.list("/", { recursive: true })) paths.push(info.path);
    expect(paths).toContain("/src/deep/b.txt");
    // stats of an absent blob fetches nothing either: its size is left out
    expect(await files.stats("/src/a.txt")).toEqual({
      kind: "file",
      lastModified: 1700000000 * 1000,
    });
    expect(fetched).toEqual([]);

    const readme = git(clone, ["rev-parse", "HEAD:README.md"]).toString().trim();
    expect((await collect(files.read("/README.md"))).toString()).toBe("hello\n");
    expect(fetched).toEqual([readme]);
  });
});

// the store-independent suite over the files backend
createTreeFilesApiTests("Files", async () => {
  const dir = tmp();
  const { history } = await createGitFilesBackend({
    files: createNodeFilesApi({ rootDir: dir }),
    create: true,
  });
  return { history };
});

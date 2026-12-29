/**
 * Bundles stream (statewalker/webrun-vcs#952): `bundle create`'s `callStream()` yields the
 * header and the pack's chunks as they are written, and `bundle unbundle` reads the header
 * from a stream and hands the rest to index-pack, so neither holds the pack. A repository
 * whose pack is several times the memory budget is bundled to a file and unbundled from it
 * on the memory and the files stores while the retained memory (heap and array buffers,
 * after a collection) is sampled; the peak growth must stay within the budget.
 */

import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, stat, writeFile as writeWhole } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import {
  FileMode,
  type History,
  type ObjectId,
  SMALL_HOST_MEMORY_PROFILE,
} from "@statewalker/vcs-core";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { bundleFile, readBundleStream } from "../src/commands/bundle/index.js";
import { Git } from "../src/index.js";
import { memoryFactory } from "./backend-factories.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";
import { testAuthor } from "./test-helper.js";

const MiB = 1024 * 1024;
/**
 * Blobs of random (incompressible) bytes: the pack is about BLOBS * BLOB_SIZE. Each is over
 * the delta search's object cap (16 MiB), so the search's window, which holds its candidates
 * whole and is bounded by its own options (statewalker/webrun-vcs#954), holds none of them:
 * what is measured is the bundle's own streaming.
 */
const BLOBS = 3;
const BLOB_SIZE = 20 * MiB;
const PACK_SIZE = BLOBS * BLOB_SIZE;
/** What a stream may retain at its peak, whatever the pack's size */
const BUDGET = 16 * MiB;
const CHUNK = 64 * 1024;

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

/** Retained memory after a full collection. */
function retained(): number {
  // V8 frees array buffers beside the collection that found them dead: a second one waits for it,
  // or what a fast stream dropped a moment ago counts as retained
  gc();
  gc();
  const usage = process.memoryUsage();
  return usage.heapUsed + usage.arrayBuffers;
}

/**
 * Samples {@link retained} every `every` calls and keeps the peak above a baseline; never more
 * than about a third of the time, a full collection of a test worker's heap being slow.
 */
function memoryProbe(every = 32) {
  const base = retained();
  let calls = 0;
  let peak = 0;
  let next = 0;
  return {
    sample() {
      if (calls++ % every !== 0) return;
      const start = performance.now();
      if (start < next) return;
      peak = Math.max(peak, retained() - base);
      const end = performance.now();
      next = end + 2 * (end - start);
    },
    get peak() {
      peak = Math.max(peak, retained() - base);
      return peak;
    },
  };
}

/** `size` pseudo-random bytes in chunks, produced as they are read (xorshift32). */
async function* randomContent(seed: number, size: number): AsyncGenerator<Uint8Array> {
  let x = (seed * 2 + 1) >>> 0;
  for (let off = 0; off < size; off += CHUNK) {
    const chunk = new Uint8Array(Math.min(CHUNK, size - off));
    const words = new Uint32Array(chunk.buffer, 0, chunk.length >>> 2);
    for (let i = 0; i < words.length; i++) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      words[i] = x >>> 0;
    }
    yield chunk;
  }
}

/** A commit of BLOBS random blobs on refs/heads/main, HEAD naming it. */
async function fillHistory(history: History): Promise<ObjectId> {
  const entries = [];
  for (let i = 0; i < BLOBS; i++) {
    const id = await history.blobs.store(randomContent(i + 1, BLOB_SIZE));
    entries.push({ mode: FileMode.REGULAR_FILE, name: `blob-${i}.bin`, id });
  }
  const tree = await history.trees.store(entries);
  const commit = await history.commits.store({
    tree,
    parents: [],
    author: testAuthor(),
    committer: testAuthor(),
    message: "large\n",
  });
  await history.refs.set("refs/heads/main", commit);
  await history.refs.setSymbolic("HEAD", "refs/heads/main");
  return commit;
}

/** Node's file stream as Uint8Array chunks. */
async function* fileChunks(
  path: string,
  onChunk: () => void = () => {},
): AsyncGenerator<Uint8Array> {
  for await (const chunk of createReadStream(path, { highWaterMark: CHUNK })) {
    onChunk();
    const buffer = chunk as Buffer;
    yield new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  }
}

/** Writes the stream to `path`, sampling memory as it goes. */
async function writeFile(
  path: string,
  stream: AsyncIterable<Uint8Array>,
  onChunk: () => void,
): Promise<void> {
  const out = createWriteStream(path);
  for await (const chunk of stream) {
    onChunk();
    if (!out.write(chunk)) await new Promise((resolve) => out.once("drain", resolve));
  }
  await new Promise<void>((resolve, reject) =>
    out.end((error?: Error) => (error ? reject(error) : resolve())),
  );
}

interface Store {
  name: string;
  open(): Promise<{ git: Git; history: History }>;
}

let root = "";
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "bundle-streaming-"));
});
afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

let opened = 0;
const stores: Store[] = [
  {
    name: "memory",
    async open() {
      const { workingCopy, repository } = await memoryFactory();
      return { git: Git.fromWorkingCopy(workingCopy), history: repository };
    },
  },
  {
    name: "files",
    async open() {
      const dir = join(root, `repo-${opened++}`);
      await mkdir(dir);
      const files = createNodeFilesApi({ rootDir: dir });
      const { git, repository } = await Git.init().setFilesApi(files).setBare(true).call();
      return { git, history: repository };
    },
  },
];

describe.each(stores)("bundles stream on the $name store", (store) => {
  it("bundle create and unbundle hold no more than the budget of a pack several times larger", async () => {
    const source = await store.open();
    const commit = await fillHistory(source.history);
    const path = join(root, `${store.name}.bundle`);

    // create: the header, then the pack as it is written, straight to the file
    const writing = memoryProbe();
    const created = await source.git.bundleCreate().addArgument("main").callStream();
    expect(created.exitCode).toBe(0);
    expect(created.header?.references).toEqual([{ id: commit, name: "refs/heads/main" }]);
    await writeFile(path, created.bundle as AsyncIterable<Uint8Array>, () => writing.sample());
    const writePeak = writing.peak;
    expect((await stat(path)).size).toBeGreaterThan(PACK_SIZE);
    // every store streams each blob into the pack: the memory store's typed stores too, which
    // once collected a blob whole (twice, parts and joined) to learn its size
    // (statewalker/webrun-vcs#962, #963)
    expect(writePeak).toBeLessThan(BUDGET);

    // the header alone is read: the rest of the file stays unread
    let headerChunks = 0;
    const header = await readBundleStream(
      fileChunks(path, () => headerChunks++),
      path,
    );
    expect(header.ok).toBe(true);
    if (header.ok) await header.bundle.close();
    expect(headerChunks).toBe(1);

    // unbundle: the pack read from the file into index-pack as it comes
    const target = await store.open();
    const reading = memoryProbe();
    const unbundled = await target.git
      .bundleUnbundle()
      .setBundle(
        fileChunks(path, () => reading.sample()),
        path,
      )
      .call();
    const readPeak = reading.peak;
    expect(unbundled.stderr).toBe("");
    expect(unbundled.exitCode).toBe(0);
    expect(unbundled.refs).toEqual([{ id: commit, name: "refs/heads/main" }]);
    expect(await target.history.commits.has(commit)).toBe(true);
    // the memory store keeps what it stores in memory, and unpacks the pack into loose
    // objects (it keeps no packs), holding the object being stored: the objects and one
    // of them, never a copy of the bundle
    const storeHolds = store.name === "memory" ? PACK_SIZE + BLOB_SIZE : 0;
    expect(readPeak).toBeLessThan(storeHolds + BUDGET);
  }, 300_000);
});

/**
 * The peak of {@link retained} above its start while `run` runs, sampled on a timer: for runs
 * whose chunks the test does not see.
 */
async function peakWhile<T>(run: () => Promise<T>): Promise<{ result: T; peak: number }> {
  const probe = memoryProbe(1);
  const timer = setInterval(() => probe.sample(), 25);
  try {
    const result = await run();
    return { result, peak: probe.peak };
  } finally {
    clearInterval(timer);
  }
}

describe.each(stores)(
  "bundle remotes and bundle URIs stream on the $name store (#998)",
  (store) => {
    /** What the store itself keeps of the bundle, as above */
    const STORE_HOLDS = store.name === "memory" ? PACK_SIZE + BLOB_SIZE : 0;
    let commit: ObjectId;
    /** The bundle, in the FilesApi `outside` (not the repositories') */
    let outside: ReturnType<typeof createNodeFilesApi>;
    let dir = "";

    beforeAll(async () => {
      dir = join(root, `outside-${store.name}`);
      await mkdir(dir);
      outside = createNodeFilesApi({ rootDir: dir });
      const source = await store.open();
      commit = await fillHistory(source.history);
      const { result, peak } = await peakWhile(() =>
        source.git.bundleCreate().addArgument("--all").callToFile(outside, "/big.bundle"),
      );
      expect(result.exitCode).toBe(0);
      expect(result.header?.references.map((r) => r.id)).toContain(commit);
      expect(peak).toBeLessThan(BUDGET);
      expect((await stat(join(dir, "big.bundle"))).size).toBeGreaterThan(PACK_SIZE);
      expect(await readdir(dir)).toEqual(["big.bundle"]);
    }, 300_000);

    it("ls-remote of a bundle reads its header alone", async () => {
      const { git } = await store.open();
      let chunks = 0;
      const read = () => fileChunks(join(dir, "big.bundle"), () => chunks++);
      const listed = await git.lsRemote().addBundle("big", { read }).setRemote("big").call();
      expect([...listed.refs].map((r) => r.objectId ?? "")).toContain(commit);
      // a chunk each time the header is read (is it a bundle, its refs), never the pack
      expect(chunks).toBeLessThan(8);
    }, 60_000);

    it("fetch and clone of a bundle hold no more than the budget", async () => {
      const target = await store.open();
      const { peak } = await peakWhile(() =>
        target.git
          .fetch()
          .addBundle("big", bundleFile(outside, "/big.bundle"))
          .setRemote("big")
          .setRefSpecs("refs/heads/main:refs/heads/got")
          .call(),
      );
      expect((await target.history.refs.resolve("refs/heads/got"))?.objectId).toBe(commit);
      expect(await target.history.commits.has(commit)).toBe(true);
      expect(peak).toBeLessThan(STORE_HOLDS + BUDGET);

      const cloned = await store.open();
      const clone = await peakWhile(() =>
        cloned.git
          .clone()
          .addBundle("big", bundleFile(outside, "/big.bundle"))
          .setURI("big")
          .setBare(true)
          .call(),
      );
      expect((await cloned.history.refs.resolve("HEAD"))?.objectId).toBe(commit);
      expect(clone.peak).toBeLessThan(STORE_HOLDS + BUDGET);
    }, 300_000);

    it("a bundle URI is downloaded to a temporary file, unbundled from it and removed", async () => {
      const target = await store.open();
      const server = await serve(join(dir, "big.bundle"));
      try {
        const { result, peak } = await peakWhile(() =>
          target.git
            .fetch()
            .setBundleUri(`${server.url}/big.bundle`)
            .addBundle("big", bundleFile(outside, "/big.bundle"))
            .setRemote("big")
            .setRefSpecs("refs/heads/main:refs/heads/got")
            .call(),
        );
        expect(result.messages.join("")).not.toMatch(/warning|error/);
        expect((await target.history.refs.resolve("refs/bundles/heads/main"))?.objectId).toBe(
          commit,
        );
        // the memory store has no files: its download is held, as its objects are
        const download = store.name === "memory" ? PACK_SIZE : 0;
        expect(peak).toBeLessThan(STORE_HOLDS + download + BUDGET);
      } finally {
        await server.close();
      }
    }, 300_000);
  },
);

/** Serves one file over HTTP; a request for another path answers `status` or half the file. */
async function serve(path: string) {
  const size = (await stat(path)).size;
  const server: Server = createServer((request, response) => {
    if (request.url?.startsWith("/cut")) {
      // the connection dies half way
      response.writeHead(200, { "content-length": size });
      createReadStream(path, { end: Math.floor(size / 2) })
        .on("end", () => response.destroy())
        .pipe(response, { end: false });
      return;
    }
    response.writeHead(200, { "content-length": size });
    createReadStream(path).pipe(response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

describe("a bundle file named by its path (#998)", () => {
  it("pull reads it through the worktree's files, within the budget, into the worktree", async () => {
    const source = await (stores[1] as Store).open();
    const commit = await fillHistory(source.history);
    const dir = await mkdtemp(join(root, "pull-"));
    await mkdir(join(dir, "work"));
    const files = createNodeFilesApi({ rootDir: dir });
    await source.git.bundleCreate().addArgument("main").callToFile(files, "/big.bundle");
    const { git, repository } = await Git.init()
      .setFilesApi(files)
      .setDirectory("work")
      .setWorktree(true)
      .setMemoryProfile(SMALL_HOST_MEMORY_PROFILE)
      .call();
    const { peak } = await peakWhile(() =>
      git.pull().setRemote(join(dir, "big.bundle")).setRemoteBranchName("main").call(),
    );
    expect((await repository.refs.resolve("HEAD"))?.objectId).toBe(commit);
    expect((await stat(join(dir, "work/blob-2.bin"))).size).toBe(BLOB_SIZE);
    expect(peak).toBeLessThan(BUDGET);
  }, 300_000);
});

describe("bundle files (#998)", () => {
  let dir = "";
  let files: ReturnType<typeof createNodeFilesApi>;
  beforeAll(async () => {
    dir = await mkdtemp(join(root, "files-"));
    files = createNodeFilesApi({ rootDir: dir });
  });

  /** A repository whose bundle is over the 1 MiB a download may hold, and its commit. */
  async function repository() {
    const store = stores[1] as Store;
    const { git, history } = await store.open();
    const blob = await history.blobs.store(randomContent(9, 3 * MiB));
    const tree = await history.trees.store([
      { mode: FileMode.REGULAR_FILE, name: "a.bin", id: blob },
    ]);
    const author = testAuthor();
    const commit = await history.commits.store({
      tree,
      parents: [],
      author,
      committer: author,
      message: "one\n",
    });
    await history.refs.set("refs/heads/main", commit);
    return { git, commit, history };
  }

  it("verify, list-heads and unbundle take a bundle file as a source", async () => {
    const { git, commit } = await repository();
    await git.bundleCreate().addArgument("main").callToFile(files, "/source.bundle");
    const target = await (stores[1] as Store).open();
    const stdout = `${commit} refs/heads/main\n`;
    // a Node stream has a `read` of its own, and is still read as a stream
    for (const bundle of [
      () => bundleFile(files, "/source.bundle"),
      () => createReadStream(join(dir, "source.bundle")),
    ]) {
      const verified = await target.git.bundleVerify().setBundle(bundle(), "source.bundle").call();
      expect(verified).toMatchObject({ exitCode: 0, stderr: "source.bundle is okay\n" });
      const listed = await target.git.bundleListHeads().setBundle(bundle()).call();
      expect(listed).toMatchObject({ exitCode: 0, stdout });
      const unbundled = await target.git.bundleUnbundle().setBundle(bundle()).call();
      expect(unbundled).toMatchObject({ exitCode: 0, stdout });
    }
    expect(await target.history.commits.has(commit)).toBe(true);
    await files.remove("/source.bundle");
  });

  it("callToFile replaces the file only once the bundle is complete, as git's lock file does", async () => {
    const { git, commit } = await repository();
    const path = join(dir, "kept.bundle");
    await writeWhole(path, "old");
    // git dies before the pack: the old file stays, the lock is gone
    await expect(
      git.bundleCreate().addArgument("^main").callToFile(files, "/kept.bundle"),
    ).rejects.toThrow(/Refusing to create empty bundle/);
    expect((await stat(path)).size).toBe(3);
    // the storage fails half way through the pack
    const failing = new Proxy(files, {
      get(target, property) {
        if (property === "write") {
          return (to: string, content: AsyncIterable<Uint8Array>) =>
            target.write(
              to,
              (async function* () {
                let sent = 0;
                for await (const chunk of content) {
                  yield chunk;
                  sent += chunk.length;
                  if (sent > MiB) throw new Error("disk full");
                }
              })(),
            );
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await expect(
      git.bundleCreate().addArgument("main").callToFile(failing, "/kept.bundle"),
    ).rejects.toThrow("disk full");
    expect((await stat(path)).size).toBe(3);
    expect(await readdir(dir)).toEqual(["kept.bundle"]);
    // another writer holds the lock: it and its file are left alone
    await writeWhole(`${path}.lock`, "theirs");
    await expect(
      git.bundleCreate().addArgument("main").callToFile(files, "/kept.bundle"),
    ).rejects.toThrow("Unable to create '/kept.bundle.lock': File exists.");
    expect((await readdir(dir)).sort()).toEqual(["kept.bundle", "kept.bundle.lock"]);
    await files.remove("/kept.bundle.lock");
    const made = await git.bundleCreate().addArgument("main").callToFile(files, "/kept.bundle");
    expect(made.header?.references).toEqual([{ id: commit, name: "refs/heads/main" }]);
    expect(await readdir(dir)).toEqual(["kept.bundle"]);
    const whole = await git.bundleCreate().addArgument("main").call();
    expect((await stat(path)).size).toBe(whole.bundle?.length);
  });

  it("a bundle replaced between its refs and its pack fails the fetch, nothing stored", async () => {
    const one = await repository();
    await one.git.bundleCreate().addArgument("main").callToFile(files, "/one.bundle");
    await one.history.refs.set("refs/heads/extra", one.commit);
    await one.git.bundleCreate().addArgument("--all").callToFile(files, "/two.bundle");
    const target = await (stores[1] as Store).open();
    let reads = 0;
    const source = {
      // the last reading is the pack's
      read: () => files.read(reads++ < headerReads ? "/one.bundle" : "/two.bundle"),
    };
    let headerReads = Number.POSITIVE_INFINITY;
    const fetch = (to: string) =>
      target.git.fetch().addBundle("b", source).setRemote("b").setRefSpecs(`main:refs/heads/${to}`);
    await fetch("got").setDryRun(true).call();
    headerReads = 1;
    reads = 0;
    await expect(fetch("other").call()).rejects.toThrow();
    expect(await target.history.refs.resolve("refs/heads/other")).toBeUndefined();
  });

  it("a bundle URI whose download or unbundling fails leaves no temporary file", async () => {
    const { git } = await repository();
    await git.bundleCreate().addArgument("main").callToFile(files, "/uri.bundle");
    await copyFile(join(dir, "uri.bundle"), join(dir, "bad.bundle"));
    // a pack whose bytes are wrong near its end
    const { open } = await import("node:fs/promises");
    const bad = await open(join(dir, "bad.bundle"), "r+");
    await bad.write(Buffer.from("garbage"), 0, 7, 2 * MiB);
    await bad.close();
    for (const [file, url] of [
      ["uri.bundle", "/cut"],
      ["bad.bundle", "/bad"],
      ["uri.bundle", "/good"],
    ] as const) {
      const where = await mkdtemp(join(root, "uri-"));
      const { git: target } = await Git.init()
        .setFilesApi(createNodeFilesApi({ rootDir: where }))
        .setBare(true)
        .call();
      const server = await serve(join(dir, file));
      try {
        const fetched = await target
          .fetch()
          .setBundleUri(`${server.url}${url}`)
          .addBundle("b", bundleFile(files, "/uri.bundle"))
          .setRemote("b")
          .setRefSpecs("main:refs/heads/got")
          .call();
        const failed = fetched.messages.some((line) =>
          /failed to download bundle|index-pack died/.test(line),
        );
        expect([url, failed]).toEqual([url, url !== "/good"]);
        // git's directory of downloads: made, and empty again
        const left = await readdir(join(where, ".git/objects/bundles"));
        expect([url, left]).toEqual([url, []]);
      } finally {
        await server.close();
      }
    }
  });
});

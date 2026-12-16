/**
 * Bundles stream (statewalker/webrun-vcs#952): `bundle create`'s `callStream()` yields the
 * header and the pack's chunks as they are written, and `bundle unbundle` reads the header
 * from a stream and hands the rest to index-pack, so neither holds the pack. A repository
 * whose pack is several times the memory budget is bundled to a file and unbundled from it
 * on the memory and the files stores while the retained memory (heap and array buffers,
 * after a collection) is sampled; the peak growth must stay within the budget.
 */

import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { FileMode, type History, type ObjectId } from "@statewalker/vcs-core";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { readBundleStream } from "../src/commands/bundle/index.js";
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
  gc();
  const usage = process.memoryUsage();
  return usage.heapUsed + usage.arrayBuffers;
}

/** Samples {@link retained} every `every` calls and keeps the peak above a baseline. */
function memoryProbe(every = 32) {
  const base = retained();
  let calls = 0;
  let peak = 0;
  return {
    sample() {
      if (calls++ % every !== 0) return;
      peak = Math.max(peak, retained() - base);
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
async function* fileChunks(path: string, onChunk: () => void): AsyncGenerator<Uint8Array> {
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
    // The memory store keeps each object as one compressed buffer, and reading it may inflate
    // it whole (Node 24's inflater, given the whole buffer at once): one object, never the pack
    const storeReads = store.name === "memory" ? BLOB_SIZE : 0;
    expect(writePeak).toBeLessThan(storeReads + BUDGET);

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

/**
 * A history without `objects` (typed stores only) serves packs through `typedStoreObjects`,
 * which reads each object through `exportObject`. A blob must stream: its size comes from
 * `Blobs.size`, its content as the store yields it, never collected whole
 * (statewalker/webrun-vcs#962, #963: a 20 MiB blob was held twice while it was packed).
 */
import { describe, expect, it } from "vitest";
import {
  createBlobs,
  createCommits,
  createHistoryFromStores,
  createMemoryRefs,
  createTags,
  createTrees,
} from "../src/history/index.js";
import { createGitObjects } from "../src/history/objects/git-objects.impl.js";
import { writePack } from "../src/pack/index.js";
import { DefaultSerializationApi } from "../src/serialization/serialization-api.impl.js";
import { rawStorageStaging } from "../src/storage/adapters/staging-blob-store.js";
import { MemoryRawStorage } from "../src/storage/raw/memory-raw-storage.js";

const CHUNK = 1024;
const CHUNKS = 64;

/** A typed-stores history whose blob reads count the chunks pulled from the store. */
async function countingHistory() {
  const kernel = createGitObjects(rawStorageStaging(new MemoryRawStorage()));
  const blobs = createBlobs(kernel);
  const content = new Uint8Array(CHUNK * CHUNKS);
  // pseudo-random (xorshift32): incompressible, so the pack is larger than the blob
  let x = 7;
  for (let i = 0; i < content.length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    content[i] = x & 0xff;
  }
  const id = await blobs.store([content]);
  const pulled = { count: 0 };
  const load = blobs.load.bind(blobs);
  blobs.load = async (blobId) => {
    const stream = await load(blobId);
    if (!stream) return stream;
    return (async function* () {
      for await (const chunk of stream) {
        for (let at = 0; at < chunk.length; at += CHUNK) {
          pulled.count++;
          yield chunk.subarray(at, at + CHUNK);
        }
      }
    })();
  };
  const history = createHistoryFromStores({
    blobs,
    trees: createTrees(kernel),
    commits: createCommits(kernel),
    tags: createTags(kernel),
    refs: createMemoryRefs(),
  });
  return { history, id, content, pulled };
}

describe("typed stores export blobs as streams", () => {
  it("exportObject gives a blob's size without reading its content", async () => {
    const { history, id, content, pulled } = await countingHistory();
    const api = new DefaultSerializationApi({ history });
    const exported = await api.exportObject(id);
    expect(exported.type).toBe("blob");
    expect(exported.size).toBe(content.length);
    expect(pulled.count).toBe(0);
  });

  it("a pack written over them reads the blob as it writes it", async () => {
    const { history, id, content, pulled } = await countingHistory();
    const api = new DefaultSerializationApi({ history });
    // no `objects` in the history: the api reads through typedStoreObjects
    const objects = (api as unknown as { objects: Parameters<typeof writePack>[0] }).objects;
    const object = await objects.get(id);
    if (!object) throw new Error("the blob is missing");
    expect(object.size).toBe(content.length);
    expect(pulled.count).toBe(0);
    const it = (object.content as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
    await it.next();
    // one chunk asked, a few read: never the whole blob
    expect(pulled.count).toBeLessThan(CHUNKS / 2);
    await it.return?.();

    let total = 0;
    for await (const chunk of writePack(objects, [id], { deltaSearch: false })) {
      total += chunk.length;
    }
    expect(total).toBeGreaterThan(content.length);
  });
});

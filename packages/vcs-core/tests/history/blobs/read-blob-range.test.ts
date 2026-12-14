/**
 * A seekable blob read (statewalker/webrun-vcs#888): `Blobs.read(id, { start, length })` gives
 * the bytes `git cat-file blob <id> | dd iflag=skip_bytes,count_bytes skip=<start>
 * count=<length>` gives. Native-git twin over loose objects, packs and deltas:
 * vcs-store-files `tests/blob-read-range.git.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { createBlobs } from "../../../src/history/blobs/blobs.impl.js";
import type { Blobs } from "../../../src/history/blobs/blobs.js";
import { readBlobRange } from "../../../src/history/blobs/read-blob-range.js";
import { createGitObjects, type GitObjects } from "../../../src/history/objects/index.js";
import { rawStorageStaging } from "../../../src/storage/adapters/staging-blob-store.js";
import { MemoryRawStorage } from "../../../src/storage/raw/memory-raw-storage.js";

const collect = async (content: AsyncIterable<Uint8Array> | undefined) => {
  if (!content) return undefined;
  const parts: number[] = [];
  for await (const c of content) parts.push(...c);
  return new Uint8Array(parts);
};
const data = Uint8Array.from({ length: 10_000 }, (_, i) => (i * 7) % 251);

function store() {
  const objects = createGitObjects(rawStorageStaging(new MemoryRawStorage()));
  const gets = { n: 0 };
  const counted: GitObjects = {
    ...objects,
    get: (id, o) => {
      gets.n++;
      return objects.get(id, o);
    },
  };
  return { blobs: createBlobs(counted), gets };
}

describe("Blobs.read(id, { start, length })", () => {
  it("gives the bytes of the range", async () => {
    const { blobs } = store();
    const id = await blobs.store([data], data.length);
    const read = (blobs as Required<Blobs>).read;
    expect(read).toBeTypeOf("function");
    for (const [start, length] of [
      [0, 10],
      [1234, 4000],
      [9990, 10],
      [9990, 100], // past the end: up to the end, as dd
      [10_000, 5], // at the end: nothing
      [20_000, 5], // past the end: nothing
      [500, 0],
    ] as const) {
      expect(await collect(await blobs.read?.(id, { start, length }))).toEqual(
        data.subarray(start, start + length),
      );
    }
    expect(await collect(await blobs.read?.(id, { start: 9000 }))).toEqual(data.subarray(9000));
    expect(await collect(await blobs.read?.(id))).toEqual(data);
  });

  it("is undefined for an absent blob or another type, and refuses negative bounds", async () => {
    const { blobs } = store();
    expect(await blobs.read?.("0".repeat(40), { start: 0 })).toBeUndefined();
    const id = await blobs.store([data], data.length);
    await expect(blobs.read?.(id, { start: -1 })).rejects.toThrow(RangeError);
    await expect(blobs.read?.(id, { length: -1 })).rejects.toThrow(RangeError);
  });

  it("keeps a blob read in memory for the next range read", async () => {
    const { blobs, gets } = store();
    const id = await blobs.store([data], data.length);
    await collect(await blobs.read?.(id, { start: 0, length: 100 }));
    const after = gets.n;
    expect(await collect(await blobs.read?.(id, { start: 5000, length: 100 }))).toEqual(
      data.subarray(5000, 5100),
    );
    expect(gets.n).toBe(after);
  });

  it("readBlobRange falls back to load for a Blobs without read", async () => {
    const { blobs } = store();
    const id = await blobs.store([data], data.length);
    const plain: Blobs = Object.create(blobs);
    plain.read = undefined;
    expect(await collect(await readBlobRange(plain, id, { start: 3, length: 7 }))).toEqual(
      data.subarray(3, 10),
    );
    expect(await readBlobRange(plain, "0".repeat(40), { start: 3 })).toBeUndefined();
  });
});

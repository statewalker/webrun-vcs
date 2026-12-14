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
import { createReplacedBlobs } from "../../../src/history/commits/object-replacements.js";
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

/** Objects kept whole in memory, read back as `bytes` (as resolved packed deltas are). */
function inMemoryStore() {
  const held = new Map<string, Uint8Array>();
  const gets = { n: 0 };
  const objects = {
    async put(_type: string, size: number, content: Iterable<Uint8Array>) {
      const id = held.size.toString(16).padStart(40, "0");
      const [bytes] = [...content] as Uint8Array[];
      if (bytes?.length !== size) throw new Error("test store: one chunk of the size");
      held.set(id, bytes);
      return id;
    },
    async get(id: string) {
      gets.n++;
      const bytes = held.get(id);
      return bytes && { type: "blob", size: bytes.length, bytes, content: [bytes] };
    },
    async has(id: string) {
      return held.has(id);
    },
  } as unknown as GitObjects;
  return { blobs: createBlobs(objects), gets };
}
const MIB4 = 4 * 1024 * 1024;
const firstByte = async (blobs: Blobs, id: string, start: number) => {
  for await (const c of (await blobs.read?.(id, { start, length: 1 })) ?? []) return c[0];
  return undefined;
};

describe("Blobs.read: merge gate regressions (statewalker/webrun-vcs#897)", () => {
  it("concurrent reads of one blob count it once (the cache keeps working)", async () => {
    const { blobs, gets } = inMemoryStore();
    // 4 MiB blobs: the cache holds eight; with a double count per race it would hold fewer
    const ids: string[] = [];
    for (let s = 0; s < 6; s++) {
      const id = await blobs.store([new Uint8Array(MIB4).fill(s)], MIB4);
      ids.push(id);
      // three reads at once of the same blob
      await Promise.all([0, 1, 2].map(() => firstByte(blobs, id, 0)));
    }
    // 6 × 4 MiB = 24 MiB fit in 32 MiB: every one is still cached, none read again
    const before = gets.n;
    for (const [s, id] of ids.entries()) expect(await firstByte(blobs, id, 1)).toBe(s);
    expect(gets.n).toBe(before);
  });

  it("a view made with Object.create shares the cache's byte count with the store", async () => {
    const { blobs, gets } = inMemoryStore();
    const ids: string[] = [];
    for (let s = 0; s < 12; s++) ids.push(await blobs.store([new Uint8Array(MIB4).fill(s)], MIB4));
    // half through the store, half through views (git-command's promisor runs): 48 MiB read
    for (const [i, id] of ids.entries())
      await firstByte(i % 2 ? (Object.create(blobs) as Blobs) : blobs, id, 0);
    // the cache holds at most 32 MiB: the first blobs were evicted, so reading them reads again
    const before = gets.n;
    expect(await firstByte(blobs, ids[0] as string, 0)).toBe(0);
    expect(gets.n).toBe(before + 1);
  });

  it("reads a blob replaced by refs/replace as its replacement, as load does", async () => {
    const { blobs } = store();
    const enc = new TextEncoder();
    const a = await blobs.store([enc.encode("original\n")], 9);
    const b = await blobs.store([enc.encode("replacement\n")], 12);
    const replaced = createReplacedBlobs(blobs, async () => ({
      replace: new Map([[a, b]]),
      grafts: new Map(),
    }));
    expect(await collect(await replaced.read?.(a, { start: 2, length: 5 }))).toEqual(
      enc.encode("place"),
    );
    expect(await collect(await readBlobRange(replaced, a, { start: 0, length: 4 }))).toEqual(
      enc.encode("repl"),
    );
  });
});

/**
 * writePack (git pack-objects): whole objects, reuse from a PackSet, OFS offset rewriting, the
 * fallbacks of reused deltas, the windowed delta search and thin packs. Every pack written is
 * read back by unpackObjects and installPack, byte for byte.
 */
import { createSha1 } from "@statewalker/vcs-utils/hash/hasher";
import { bytesToHex } from "@statewalker/vcs-utils/hash/utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInMemoryFilesApi } from "../../src/common/files/index.js";
import type { GitObject, GitObjects } from "../../src/history/objects/git-objects.js";
import {
  installPack,
  listObjects,
  openPackSet,
  type PackObjectRef,
  type PackSet,
  readPackIndex,
  unpackObjects,
  type WritePackOptions,
  type WrittenPackEntry,
  writePack,
  writePackSplit,
} from "../../src/pack/index.js";
import { blob, commit, memObjects, tree } from "./history-builder.js";
import { chunks, collect, extend, oidOf, pack } from "./pack-builder.js";

const enc = new TextEncoder();

const A = enc.encode("base object A\n".repeat(20));
const { data: B, d: dAB } = extend(A, "plus B\n");
const { data: C, d: dBC } = extend(B, "plus C\n");
const Aid = oidOf("blob", A);
const Bid = oidOf("blob", B);
const Cid = oidOf("blob", C);

async function write(
  objects: Pick<GitObjects, "get">,
  ids: readonly PackObjectRef[],
  options: WritePackOptions = {},
): Promise<{ bytes: Uint8Array; entries: WrittenPackEntry[] }> {
  const entries: WrittenPackEntry[] = [];
  const bytes = await collect(
    writePack(objects, ids, { ...options, onEntry: (e) => entries.push(e) }),
  );
  return { bytes, entries };
}

/** Unpacks `bytes` into a fresh store (or `into`) and checks each object is byte-exact. */
async function checkUnpacks(bytes: Uint8Array, source: Pick<GitObjects, "get">, into?: GitObjects) {
  const target = into ?? memObjects();
  const r = await unpackObjects(target, chunks(bytes, 777));
  for (const id of await idsOf(bytes, into ? (id) => target.get(id) : undefined)) {
    const want = await source.get(id);
    const got = await target.get(id);
    expect(got?.type).toBe(want?.type);
    expect(await collect((got as GitObject).content)).toEqual(
      await collect((want as GitObject).content),
    );
  }
  return r;
}

/** The ids of a pack, as installPack indexes them (also checks the pack is valid). */
async function idsOf(
  bytes: Uint8Array,
  externalBase?: (id: string) => Promise<GitObject | undefined>,
) {
  const files = createInMemoryFilesApi();
  const installed = await installPack(files, "/p", chunks(bytes, 1000), {
    externalBase: externalBase
      ? async (id) => {
          const o = await externalBase(id);
          return o ? { type: o.type, data: await collect(o.content) } : undefined;
        }
      : undefined,
  });
  const set = await openPackSet(files, "/p");
  const ids: string[] = [];
  for await (const id of set.list()) ids.push(id);
  expect(ids.length).toBe(installed.count);
  return ids;
}

/** A pack set holding A whole, B as an OFS delta on A and C as a REF delta on B. */
async function packedABC(): Promise<PackSet> {
  const files = createInMemoryFilesApi();
  const set = await openPackSet(files, "/objects/pack");
  await set.install(
    chunks(
      pack([
        { kind: 3, data: A },
        { kind: 6, baseIdx: 0, data: dAB },
        { kind: 7, baseOid: Bid, data: dBC },
      ]),
    ),
  );
  return set;
}

/** Wraps a pack set: counts `get` and `raw()` calls per id. */
function spied(set: PackSet) {
  const gets: string[] = [];
  const raws: string[] = [];
  const wrapped: PackSet = {
    ...set,
    get: (id, o) => {
      gets.push(id);
      return set.get(id, o);
    },
    async entry(id) {
      const e = await set.entry(id);
      if (!e) return e;
      const data = e.data?.bind(e);
      return {
        ...e,
        raw() {
          raws.push(id);
          return e.raw();
        },
        // the stored bytes in one piece (an entry the pack's windows hold): a copy as well
        ...(data
          ? {
              data() {
                raws.push(id);
                return data();
              },
            }
          : {}),
      };
    },
  };
  return { set: wrapped, gets, raws };
}

describe("writePack: whole objects", () => {
  it("writes a valid v2 pack (header count, SHA-1 trailer) that reads back byte for byte", async () => {
    const objects = memObjects();
    const b1 = await blob(objects, "hello\n");
    const t = await tree(objects, [["100644", "hello.txt", b1]]);
    const c = await commit(objects, t, [], 1000);
    const { bytes, entries } = await write(objects, [c, t, b1, c]);
    expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe("PACK");
    expect(new DataView(bytes.buffer, bytes.byteOffset).getUint32(4)).toBe(2);
    expect(new DataView(bytes.buffer, bytes.byteOffset).getUint32(8)).toBe(3); // deduplicated
    const body = bytes.subarray(0, bytes.length - 20);
    expect(bytesToHex(bytes.subarray(bytes.length - 20))).toBe(
      bytesToHex(createSha1().update(body).digest()),
    );
    expect(entries.map((e) => e.id)).toEqual([c, t, b1]);
    expect(entries[0]?.offset).toBe(12);
    const r = await checkUnpacks(bytes, objects);
    expect(r.count).toBe(3);
  });

  it("writes an empty pack for no ids", async () => {
    const { bytes } = await write(memObjects(), []);
    expect(bytes.length).toBe(32);
  });

  it("fails on an id the store does not have", async () => {
    await expect(write(memObjects(), ["1".repeat(40)])).rejects.toThrow(/missing/);
  });

  it("takes listObjects' output directly", async () => {
    const objects = memObjects();
    const b1 = await blob(objects, "x\n");
    const t = await tree(objects, [["100644", "x", b1]]);
    const c = await commit(objects, t, [], 1);
    const listed = [];
    for await (const o of listObjects(objects, { wants: [c] })) listed.push(o);
    const { bytes } = await write(objects, listed);
    expect((await checkUnpacks(bytes, objects)).count).toBe(3);
  });
});

describe("writePack: reuse from a PackSet", () => {
  it("copies stored entries without inflating them, and rewrites OFS offsets", async () => {
    const { set, gets, raws } = spied(await packedABC());
    // C first: its base B, and B's base A, must be written before it
    const { bytes, entries } = await write(set, [Cid, Bid, Aid], { packs: set });
    expect(gets).toEqual([]);
    expect(raws.sort()).toEqual([Aid, Bid, Cid].sort());
    expect(entries.map((e) => e.id)).toEqual([Aid, Bid, Cid]);
    const [ea, eb, ec] = entries as [WrittenPackEntry, WrittenPackEntry, WrittenPackEntry];
    expect(ea.kind).toBe(3);
    expect(eb).toMatchObject({ kind: 6, baseId: Aid, reused: true });
    expect(ec).toMatchObject({ kind: 6, baseId: Bid, reused: true }); // REF in, OFS out
    expect((await checkUnpacks(bytes, set)).deltas).toBe(2);
  });

  it("keeps reused deltas as REF deltas when ofsDelta is off", async () => {
    const set = await packedABC();
    const { bytes, entries } = await write(set, [Aid, Bid, Cid], { packs: set, ofsDelta: false });
    expect(entries.map((e) => e.kind)).toEqual([3, 7, 7]);
    await checkUnpacks(bytes, set);
  });

  it("writes a reused delta whole when its base is not in the pack", async () => {
    const { set, gets } = spied(await packedABC());
    const { bytes, entries } = await write(set, [Cid], { packs: set });
    expect(entries).toMatchObject([{ id: Cid, kind: 3 }]);
    expect(gets).toEqual([Cid]);
    const r = await checkUnpacks(bytes, set);
    expect(r.deltas).toBe(0);
  });

  it("does not reuse when asked not to", async () => {
    const { set, raws } = spied(await packedABC());
    const { bytes, entries } = await write(set, [Aid, Bid], {
      packs: set,
      reuseObjects: false,
      reuseDeltas: false,
    });
    expect(raws).toEqual([]);
    expect(entries.map((e) => e.kind)).toEqual([3, 3]);
    await checkUnpacks(bytes, set);
  });
});

describe("writePack: thin packs", () => {
  it("keeps a reused delta on a have as a REF delta, without the have", async () => {
    const set = await packedABC();
    const { bytes, entries } = await write(set, [Cid], { packs: set, thin: true, haves: [Bid] });
    expect(entries).toMatchObject([{ id: Cid, kind: 7, baseId: Bid }]);
    // completes against a store with B, and only there
    const withB = memObjects();
    await withB.put("blob", B.length, [B]);
    await checkUnpacks(bytes, set, withB);
    await expect(unpackObjects(memObjects(), chunks(bytes))).rejects.toThrow();
  });

  it("deltifies against haves found by the search", async () => {
    const objects = memObjects();
    await objects.put("blob", A.length, [A]);
    await objects.put("blob", B.length, [B]);
    const { bytes, entries } = await write(objects, [{ id: Bid, type: "blob", path: "f" }], {
      deltaSearch: true,
      thin: true,
      haves: [{ id: Aid, type: "blob", path: "f" }],
    });
    expect(entries).toMatchObject([{ id: Bid, kind: 7, baseId: Aid }]);
    const withA = memObjects();
    await withA.put("blob", A.length, [A]);
    await checkUnpacks(bytes, objects, withA);
  });
});

describe("writePack: delta search", () => {
  /** `n` versions of a text file, each an edit of the previous one. */
  async function versions(objects: GitObjects, n: number) {
    const lines = Array.from({ length: 200 }, (_, i) => `line ${i}: lorem ipsum dolor sit amet`);
    const refs: PackObjectRef[] = [];
    for (let v = 0; v < n; v++) {
      lines[(v * 37) % lines.length] = `edited in version ${v}`;
      const id = await blob(objects, `${lines.join("\n")}\n`);
      refs.push({ id, type: "blob", path: "notes.txt" });
    }
    return refs;
  }

  it("produces a smaller pack of deltas that reads back byte for byte", async () => {
    const objects = memObjects();
    const refs = await versions(objects, 12);
    const plain = await write(objects, refs);
    const searched = await write(objects, refs, { deltaSearch: true });
    expect(searched.bytes.length).toBeLessThan(plain.bytes.length / 3);
    expect(searched.entries.filter((e) => e.kind === 6).length).toBeGreaterThan(8);
    const r = await checkUnpacks(searched.bytes, objects);
    expect(r.count).toBe(12);
  });

  it("respects the maximum depth of delta chains", async () => {
    const objects = memObjects();
    const refs = await versions(objects, 12);
    const { bytes, entries } = await write(objects, refs, { deltaSearch: { depth: 2 } });
    const base = new Map(entries.map((e) => [e.id, e.baseId]));
    const depth = (id: string): number => {
      const b = base.get(id);
      return b ? 1 + depth(b) : 0;
    };
    const depths = entries.map((e) => depth(e.id));
    expect(Math.max(...depths)).toBe(2);
    await checkUnpacks(bytes, objects);
  });

  it("does not deltify blobs over bigFileThreshold", async () => {
    const objects = memObjects();
    const refs = await versions(objects, 4);
    const { entries } = await write(objects, refs, { deltaSearch: true, bigFileThreshold: 1000 });
    expect(entries.every((e) => e.kind === 3)).toBe(true);
  });

  it("writes deltas as REF deltas when ofsDelta is off", async () => {
    const objects = memObjects();
    const refs = await versions(objects, 4);
    const { bytes, entries } = await write(objects, refs, { deltaSearch: true, ofsDelta: false });
    expect(entries.some((e) => e.kind === 7)).toBe(true);
    expect(entries.some((e) => e.kind === 6)).toBe(false);
    await checkUnpacks(bytes, objects);
  });
});

describe("writePack: bounded memory", () => {
  it("streams a lazily generated 60 MiB blob while the consumer lags behind", async () => {
    const MiB = 2 ** 20;
    const size = 60 * MiB;
    let produced = 0;
    let consumed = 0;
    let maxAhead = 0;
    /** incompressible bytes, so the pack is as large as the blob */
    async function* content() {
      let x = 0x2545f491;
      for (let at = 0; at < size; at += MiB) {
        const words = new Uint32Array(MiB / 4);
        for (let i = 0; i < words.length; i++) {
          x ^= x << 13;
          x ^= x >>> 17;
          x ^= x << 5;
          words[i] = x >>> 0;
        }
        produced += MiB;
        yield new Uint8Array(words.buffer);
      }
    }
    const id = "b".repeat(40);
    const source = {
      async get(oid: string): Promise<GitObject | undefined> {
        return oid === id ? { type: "blob", size, content: content() } : undefined;
      },
    };
    const hash = createSha1();
    let tail = new Uint8Array(0);
    let pulls = 0;
    for await (const chunk of writePack(source, [id], { deltaSearch: true })) {
      consumed += chunk.length;
      maxAhead = Math.max(maxAhead, produced - consumed);
      // keep the last 20 bytes aside: they are the trailer
      const all = new Uint8Array(tail.length + chunk.length);
      all.set(tail);
      all.set(chunk, tail.length);
      const cut = Math.max(0, all.length - 20);
      hash.update(all.subarray(0, cut));
      tail = all.slice(cut);
      // a slow consumer: every few chunks, wait for the next macrotask
      if (++pulls % 4 === 0) await new Promise((r) => setTimeout(r, 0));
    }
    expect(produced).toBe(size);
    expect(consumed).toBeGreaterThan(size);
    expect(maxAhead).toBeLessThan(8 * MiB);
    expect(bytesToHex(tail)).toBe(bytesToHex(hash.digest()));
  }, 120_000);
});

describe("writePack: the depth limit holds for reused chains", () => {
  /** The delta chain length of each written entry (a base outside the pack counts as one). */
  function chainDepths(entries: WrittenPackEntry[]): number[] {
    const base = new Map(entries.map((e) => [e.id, e.baseId]));
    const depth = (id: string): number => {
      const b = base.get(id);
      return b ? 1 + (base.has(b) ? depth(b) : 0) : 0;
    };
    return entries.map((e) => depth(e.id));
  }

  /** A, B, C (and D, larger and like C) in a loose store, with packedABC for reuse. */
  async function abcd() {
    const set = await packedABC();
    const objects = memObjects();
    const D = enc.encode(`${new TextDecoder().decode(C)}plus D, a larger version\n`);
    for (const data of [A, B, C, D]) await objects.put("blob", data.length, [data]);
    const Did = oidOf("blob", D);
    return { set, objects, Did };
  }

  it("breaks a reused chain longer than the depth by writing an object whole", async () => {
    const { set, objects } = await abcd();
    const { bytes, entries } = await write(objects, [Aid, Bid, Cid], {
      packs: set,
      deltaSearch: { depth: 1 },
    });
    expect(Math.max(...chainDepths(entries))).toBeLessThanOrEqual(1);
    expect(entries.find((e) => e.id === Bid)).toMatchObject({ kind: 6, reused: true });
    expect(entries.find((e) => e.id === Cid)).toMatchObject({ kind: 3, reused: false });
    await checkUnpacks(bytes, objects);
  });

  it("does not make the base of reused deltas a delta they would pass the depth on", async () => {
    const { set, objects, Did } = await abcd();
    const refs = [Aid, Bid, Cid, Did].map((id) => ({ id, type: "blob" as const, path: "f" }));
    const { bytes, entries } = await write(objects, refs, {
      packs: set,
      deltaSearch: { depth: 1 },
    });
    expect(Math.max(...chainDepths(entries))).toBeLessThanOrEqual(1);
    // the search still runs: something became a delta besides the reused B
    expect(entries.some((e) => e.baseId && !e.reused)).toBe(true);
    await checkUnpacks(bytes, objects);
  });

  it("keeps the base of a reused delta whole when the depth allows nothing more", async () => {
    // B is a reused delta on A at depth 1; D (larger, like A) is searched first, and A must not
    // become a delta on it
    const { set, objects, Did } = await abcd();
    const refs = [Aid, Bid, Did].map((id) => ({ id, type: "blob" as const, path: "f" }));
    const { bytes, entries } = await write(objects, refs, {
      packs: set,
      deltaSearch: { depth: 1 },
    });
    expect(entries.find((e) => e.id === Aid)?.kind).toBe(3);
    expect(entries.find((e) => e.id === Bid)).toMatchObject({ kind: 6, baseId: Aid });
    expect(Math.max(...chainDepths(entries))).toBeLessThanOrEqual(1);
    await checkUnpacks(bytes, objects);
  });
});

describe("writePack: onEntry CRC-32", () => {
  /** CRC-32 (IEEE, reflected), bit by bit: independent of the writer's table-driven one. */
  function crc32(data: Uint8Array): number {
    let c = 0xffffffff;
    for (const byte of data) {
      c ^= byte;
      for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  it("matches the CRC of each entry's bytes and installPack's idx", async () => {
    const objects = memObjects();
    const set = await packedABC();
    for (const data of [A, B, C]) await objects.put("blob", data.length, [data]);
    const b1 = await blob(objects, "hello\n".repeat(30));
    const t = await tree(objects, [["100644", "hello.txt", b1]]);
    const c = await commit(objects, t, [], 1000);
    const { bytes, entries } = await write(objects, [c, t, b1, Aid, Bid, Cid], {
      packs: set,
      deltaSearch: true,
    });
    const offsets = entries.map((e) => e.offset).sort((x, y) => x - y);
    const end = (offset: number) => offsets.find((o) => o > offset) ?? bytes.length - 20;
    for (const e of entries) {
      expect(e.crc32).toBe(crc32(bytes.subarray(e.offset, end(e.offset))));
    }
    const files = createInMemoryFilesApi();
    const { packId } = await installPack(files, "/p", chunks(bytes, 1000));
    const idx = readPackIndex(await collect(files.read(`/p/pack-${packId}.idx`)));
    for (const e of entries) expect(idx.findCRC32(e.id)).toBe(e.crc32);
    expect(entries.some((e) => e.reused)).toBe(true);
  });
});

describe("writePack: reuse cycles", () => {
  it("writes the first of a cycle of reused deltas whole (copies from two packs)", async () => {
    const { deflate } = await import("@statewalker/vcs-utils/compression");
    const { createGitDeltaIndex, encodeGitDelta } = await import("@statewalker/vcs-utils/diff");
    const dBA = encodeGitDelta(createGitDeltaIndex(B), A) as Uint8Array;
    async function* once(d: Uint8Array) {
      yield d;
    }
    // A stored as a delta on B in one pack, B as a delta on A in another
    const stored = new Map([
      [Aid, { kind: 7 as const, size: dBA.length, baseId: Bid, data: dBA }],
      [Bid, { kind: 7 as const, size: dAB.length, baseId: Aid, data: dAB }],
    ]);
    const packs = {
      async entry(id: string) {
        const e = stored.get(id);
        return (
          e && { kind: e.kind, size: e.size, baseId: e.baseId, raw: () => deflate(once(e.data)) }
        );
      },
    };
    const objects = memObjects();
    for (const data of [A, B]) await objects.put("blob", data.length, [data]);
    const { bytes, entries } = await write(objects, [Aid, Bid], { packs });
    expect(entries.filter((e) => e.kind === 3).length).toBe(1);
    const delta = entries.find((e) => e.baseId) as WrittenPackEntry;
    expect(delta).toMatchObject({ reused: true });
    expect(entries.find((e) => e.id === delta.baseId)?.kind).toBe(3);
    const r = await checkUnpacks(bytes, objects);
    expect(r.deltas).toBe(1);
  });
});

describe("writePack: deltas the pack's writer already tried (git's try_delta)", () => {
  // two versions of one file, each worth a delta on the other
  const lines = Array.from({ length: 200 }, (_, i) => `line ${i}: lorem ipsum dolor sit amet`);
  const X = enc.encode(`${lines.join("\n")}\n`);
  lines[17] = "edited";
  const Y = enc.encode(`${lines.join("\n")}\n`);
  const Xid = oidOf("blob", X);
  const Yid = oidOf("blob", Y);
  const refs: PackObjectRef[] = [
    { id: Xid, type: "blob", path: "notes.txt" },
    { id: Yid, type: "blob", path: "notes.txt" },
  ];

  async function packed(...packs: Uint8Array[][]): Promise<PackSet> {
    const set = await openPackSet(createInMemoryFilesApi(), "/objects/pack");
    for (const objects of packs) {
      await set.install(chunks(pack(objects.map((data) => ({ kind: 3 as const, data })))));
    }
    return set;
  }

  it("keeps two objects stored whole in one pack whole, without reading them", async () => {
    const { set, gets } = spied(await packed([X, Y]));
    const { bytes, entries } = await write(set, refs, { packs: set, deltaSearch: true });
    expect(entries.map((e) => [e.kind, e.reused])).toEqual([
      [3, true],
      [3, true],
    ]);
    expect(gets).toEqual([]);
    await checkUnpacks(bytes, set);
  });

  it("tries the delta between objects of different packs", async () => {
    const set = await packed([X], [Y]);
    const { bytes, entries } = await write(set, refs, { packs: set, deltaSearch: true });
    expect(entries.filter((e) => e.kind === 6).length).toBe(1);
    await checkUnpacks(bytes, set);
  });

  it("tries it when stored deltas are not reused (repack -f)", async () => {
    const set = await packed([X, Y]);
    const { entries } = await write(set, refs, {
      packs: set,
      reuseDeltas: false,
      deltaSearch: true,
    });
    expect(entries.filter((e) => e.kind === 6).length).toBe(1);
  });
});

describe("writePack: stored entries copied in one piece (PackedEntry.data)", () => {
  it("reads each through the pack's windows, CRC-checked, as raw() streams it", async () => {
    const set = await packedABC();
    for (const id of [Aid, Bid, Cid]) {
      const e = await set.entry(id);
      const data = e?.data?.();
      expect(data).toBeDefined();
      const whole = data instanceof Promise ? await data : (data as Uint8Array);
      expect(bytesToHex(whole)).toBe(
        bytesToHex(await collect((e as { raw(): AsyncIterable<Uint8Array> }).raw())),
      );
    }
  });
});

describe("writePackSplit (pack-objects --max-pack-size)", () => {
  /** Bytes zlib cannot shrink, from a seed. */
  function noise(seed: number, size: number): Uint8Array {
    const out = new Uint8Array(size);
    let x = seed >>> 0 || 1;
    for (let i = 0; i < size; i++) {
      x ^= x << 13;
      x >>>= 0;
      x ^= x >>> 17;
      x ^= x << 5;
      x >>>= 0;
      out[i] = x & 255;
    }
    return out;
  }

  /** One incompressible base and twelve variants of it, which the delta search pairs up. */
  async function variants() {
    const objects = memObjects();
    const base = noise(7, 800);
    const ids: string[] = [await blob(objects, base)];
    for (let i = 1; i <= 12; i++) {
      const data = new Uint8Array(base.length + 20);
      data.set(base);
      data.set(enc.encode(`variant ${String(i).padStart(10, "0")}\n`), base.length);
      ids.push(await blob(objects, data));
    }
    return { objects, ids };
  }

  async function split(
    objects: GitObjects,
    ids: string[],
    options: WritePackOptions,
    limit: number,
  ) {
    const parts = [];
    for await (const part of writePackSplit(objects, ids, { ...options, maxPackSize: limit }))
      parts.push(part);
    return parts;
  }

  /** Every part installs on its own (no base outside it) and holds its objects byte for byte. */
  async function checkParts(
    objects: GitObjects,
    ids: string[],
    parts: Awaited<ReturnType<typeof split>>,
    limit: number,
  ) {
    const seen: string[] = [];
    for (const part of parts) {
      const bytes = await collect(part.chunks);
      // a part with more than one entry stays below the limit, trailer included
      if (part.count > 1) expect(bytes.length).toBeLessThan(limit);
      expect(new DataView(bytes.buffer, bytes.byteOffset).getUint32(8)).toBe(part.count);
      const files = createInMemoryFilesApi();
      const installed = await installPack(files, "/p", chunks(bytes, 333));
      expect(installed.count).toBe(part.count);
      const set = await openPackSet(files, "/p");
      for (const e of part.entries) {
        const got = await set.get(e.id);
        const want = await objects.get(e.id);
        expect(await collect((got as GitObject).content)).toEqual(
          await collect((want as GitObject).content),
        );
        seen.push(e.id);
      }
    }
    expect([...seen].sort()).toEqual([...ids].sort());
  }

  it("splits at the limit; a delta on a base of an earlier pack is written whole, later deltas are OFS within their own pack", async () => {
    const { objects, ids } = await variants();
    const limit = 1000;
    const parts = await split(objects, ids, { deltaSearch: true }, limit);
    expect(parts.length).toBeGreaterThan(1);
    await checkParts(objects, ids, parts, limit);
    // every later part starts with a whole object (its deltas' base went to an earlier pack)
    for (const part of parts.slice(1)) expect(part.entries[0]?.kind).toBeLessThanOrEqual(4);
    // and some later part holds OFS deltas on that object
    expect(parts.slice(1).some((p) => p.entries.some((e) => e.kind === 6))).toBe(true);
  });

  it("with ofsDelta off, deltas inside a later pack are REF deltas on its own objects", async () => {
    const { objects, ids } = await variants();
    const limit = 1000;
    const parts = await split(objects, ids, { deltaSearch: true, ofsDelta: false }, limit);
    await checkParts(objects, ids, parts, limit);
    const later = parts.slice(1).flatMap((p) => p.entries);
    expect(later.some((e) => e.kind === 7)).toBe(true);
    expect(later.some((e) => e.kind === 6)).toBe(false);
  });

  it("reused deltas whose base lands in an earlier pack are written whole", async () => {
    const { objects, ids } = await variants();
    // a pack of deltas to reuse from
    const files = createInMemoryFilesApi();
    const whole = await collect(writePack(objects, ids, { deltaSearch: true }));
    await installPack(files, "/src", chunks(whole, 1000));
    const packs: PackSet = await openPackSet(files, "/src");
    const limit = 1000;
    const parts = await split(objects, ids, { packs }, limit);
    expect(parts.length).toBeGreaterThan(1);
    await checkParts(objects, ids, parts, limit);
    for (const part of parts.slice(1)) expect(part.entries[0]?.kind).toBeLessThanOrEqual(4);
    expect(parts.flatMap((p) => p.entries).some((e) => e.reused && e.kind === 6)).toBe(true);
  });

  /**
   * A spool over an in-memory FilesApi that counts each part's bytes as `writePackSplit` hands
   * them over (`spooled`), and a FilesApi of a source pack counting what its second read of a
   * long entry has given (`raw()` checks the CRC in a first pass, then streams).
   */
  function countingSpool() {
    const files = createInMemoryFilesApi();
    const state = { spooled: 0 };
    const spoolFiles = new Proxy(files, {
      get(target, prop, receiver) {
        if (prop === "write")
          return async (
            path: string,
            content: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
          ) => {
            const held: Uint8Array[] = [];
            for await (const c of content) {
              state.spooled += c.length;
              held.push(c.slice());
            }
            return target.write(path, held);
          };
        return Reflect.get(target, prop, receiver);
      },
    });
    return { state, spool: { files: spoolFiles, dir: "/spool" }, files };
  }

  it("with a spool, streams each part (a big blob, a long reused entry) and writes the held bytes", async () => {
    const MiB = 1024 * 1024;
    const objects = memObjects();
    const bigData = noise(11, 3 * MiB);
    const big = await blob(objects, bigData);
    const ids = [await blob(objects, "one\n"), big, await blob(objects, "two\n")];
    for (let i = 0; i < 6; i++) ids.push(await blob(objects, noise(20 + i, 300 * 1024)));
    const options = { bigFileThreshold: MiB };
    const limit = 2 * MiB;

    // the big blob is read in 64 KiB pieces: how far ahead of the spool its reads get
    const { state, spool, files } = countingSpool();
    let read = 0;
    let gap = 0;
    const chunked: GitObjects = new Proxy(objects, {
      get(target, prop, receiver) {
        if (prop === "getNow") return undefined;
        if (prop !== "get") return Reflect.get(target, prop, receiver);
        return async (id: string) => {
          const o = await target.get(id);
          if (!o || id !== big) return o;
          return {
            ...o,
            bytes: undefined,
            content: (async function* () {
              for (let at = 0; at < bigData.length; at += 64 * 1024) {
                read += Math.min(64 * 1024, bigData.length - at);
                gap = Math.max(gap, read - state.spooled);
                yield bigData.subarray(at, at + 64 * 1024);
              }
            })(),
          };
        };
      },
    });
    const held = await split(objects, ids, options, limit);
    const parts = [];
    for await (const part of writePackSplit(chunked, ids, {
      ...options,
      maxPackSize: limit,
      spool,
    }))
      parts.push({ ...part, bytes: await collect(part.chunks) });
    expect(read).toBe(bigData.length);
    // never more than a piece or two ahead (deflate's buffers), never the whole blob
    expect(gap).toBeLessThan(MiB / 2);
    expect(parts.map((p) => p.count)).toEqual(held.map((p) => p.count));
    for (let k = 0; k < held.length; k++) {
      const want = await collect((held[k] as (typeof held)[number]).chunks);
      expect(
        Buffer.from((parts[k] as (typeof parts)[number]).bytes).equals(Buffer.from(want)),
      ).toBe(true);
      expect(parts[k]?.entries).toEqual(held[k]?.entries);
    }
    // the spool files are gone
    const left: string[] = [];
    for await (const e of files.list("/spool")) left.push(e.name);
    expect(left).toEqual([]);
    await checkParts(objects, ids, held, limit);

    // reused from a pack: the big entry is copied through raw() as it is read
    const source = createInMemoryFilesApi();
    await installPack(source, "/src", chunks(await collect(writePack(objects, ids, {})), 4096));
    let second = 0;
    let reads = 0;
    let before = 0;
    const counted = new Proxy(source, {
      get(target, prop, receiver) {
        if (prop !== "read") return Reflect.get(target, prop, receiver);
        return (path: string, o?: { start?: number; length?: number }) => {
          const it = target.read(path, o);
          if (!o?.length || o.length < MiB) return it;
          const pass = reads++;
          return (async function* () {
            // in 64 KiB pieces, as a file system reads them
            for await (const whole of it)
              for (let at = 0; at < whole.length; at += 64 * 1024) {
                const c = whole.subarray(at, at + 64 * 1024);
                if (pass % 2 === 1) {
                  second += c.length;
                  gap = Math.max(gap, second - (state.spooled - before));
                }
                yield c;
              }
          })();
        };
      },
    });
    const packs = await openPackSet(counted, "/src");
    const heldReused = await split(objects, ids, { ...options, packs }, limit);
    gap = 0;
    second = 0;
    reads = 0;
    before = state.spooled;
    const reused = [];
    for await (const part of writePackSplit(objects, ids, {
      ...options,
      packs,
      maxPackSize: limit,
      spool,
    }))
      reused.push(await collect(part.chunks));
    expect(second).toBeGreaterThan(2 * MiB);
    expect(gap).toBeLessThan(MiB / 2);
    expect(reused.length).toBe(heldReused.length);
    for (let k = 0; k < reused.length; k++)
      expect(
        Buffer.from(reused[k] as Uint8Array).equals(
          Buffer.from(await collect((heldReused[k] as (typeof heldReused)[number]).chunks)),
        ),
      ).toBe(true);
  });

  it("an object larger than the limit gets a pack of its own", async () => {
    const objects = memObjects();
    const big = await blob(objects, noise(3, 5000));
    const small = await blob(objects, "small\n");
    const parts = await split(objects, [small, big], {}, 1000);
    await checkParts(objects, [small, big], parts, 1000);
    expect(parts.map((p) => p.count)).toEqual([1, 1]);
  });
});

describe("writePack: small entries deflated synchronously (statewalker/webrun-vcs#908)", () => {
  afterEach(() => vi.unstubAllGlobals());
  /** Counts the CompressionStreams made while `fn` runs. */
  async function countingStreams<T>(fn: () => Promise<T>): Promise<{ result: T; streams: number }> {
    let streams = 0;
    const Base = globalThis.CompressionStream;
    vi.stubGlobal(
      "CompressionStream",
      class extends Base {
        constructor(format: CompressionFormat) {
          super(format);
          streams++;
        }
      },
    );
    const result = await fn();
    vi.unstubAllGlobals();
    return { result, streams };
  }

  it("makes no CompressionStream for objects and deltas up to 64 KiB, one per larger entry", async () => {
    const objects = memObjects();
    const ids: PackObjectRef[] = [];
    for (let i = 0; i < 20; i++) ids.push({ id: await blob(objects, `small object ${i}\n`) });
    // a delta of B against A (both small)
    ids.push({ id: await blob(objects, A) }, { id: await blob(objects, B) });
    const big = new Uint8Array(200 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = (i * 7919) % 251;
    const bigId = await blob(objects, big);

    const small = await countingStreams(() => write(objects, ids, { deltaSearch: true }));
    expect(small.streams).toBe(0);
    expect(small.result.entries.some((e) => e.baseId)).toBe(true);
    await checkUnpacks(small.result.bytes, objects);

    const large = await countingStreams(() => write(objects, [...ids, { id: bigId }]));
    expect(large.streams).toBe(1);
    await checkUnpacks(large.result.bytes, objects);
  });

  it("checks a small object's content against its declared size", async () => {
    const objects = memObjects();
    const id = await blob(objects, "twelve bytes");
    const lying: Pick<GitObjects, "get"> = {
      get: async (x) => {
        const o = await objects.get(x);
        return o && { type: o.type, size: o.size + 1, content: o.content };
      },
    };
    await expect(write(lying, [{ id }])).rejects.toThrow(/shorter than its size/);
  });
});

describe("writePack: storedOrder (statewalker/webrun-vcs#1001)", () => {
  it("writes stored objects as they lie in the pack, after the others, bases first", async () => {
    const files = createInMemoryFilesApi();
    const objects = memObjects();
    const contents = Array.from({ length: 6 }, (_, i) => enc.encode(`object number ${i}\n`));
    for (const c of [...contents, A, B]) await blob(objects, c);
    await installPack(
      files,
      "/pack",
      chunks(
        pack([
          ...contents.map((data) => ({ kind: 3, data })),
          { kind: 3, data: A },
          { kind: 6, baseIdx: 6, data: dAB },
        ]),
      ),
    );
    const packs = await openPackSet(files, "/pack");
    const loose = await blob(objects, "in no pack\n");
    const stored = [...contents.map((c) => oidOf("blob", c)), Aid, Bid];
    const asked = [Bid, ...stored.slice(0, 6).reverse(), Aid, loose];

    const listed = await write(
      objects,
      asked.map((id) => ({ id })),
      { packs },
    );
    expect(listed.entries.map((e) => e.id).filter((id) => id !== Aid && id !== Bid)).toEqual(
      asked.filter((id) => id !== Aid && id !== Bid),
    );
    const ordered = await write(
      objects,
      asked.map((id) => ({ id })),
      {
        packs,
        storedOrder: true,
      },
    );
    expect(ordered.entries.map((e) => e.id)).toEqual([loose, ...stored]);
    await checkUnpacks(ordered.bytes, objects);
  });
});

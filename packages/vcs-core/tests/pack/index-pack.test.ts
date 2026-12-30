/**
 * installPack: git's index-pack over FilesApi, on hand-built packs in memory.
 *
 * The packs are built here (vcs-core cannot depend on vcs-testing); the native-git
 * comparisons live in vcs-store-files/tests/pack/index-pack.git.test.ts.
 */

import { crc32 } from "@statewalker/vcs-utils/hash/crc32";
import { createSha1 } from "@statewalker/vcs-utils/hash/hasher";
import { bytesToHex, hexToBytes } from "@statewalker/vcs-utils/hash/utils";
import { describe, expect, it } from "vitest";
import { createInMemoryFilesApi, type FilesApi } from "../../src/common/files/index.js";
import { CorruptObjectError } from "../../src/history/objects/git-objects.js";
import {
  type ExternalBase,
  installPack,
  PackError,
  readPackIndex,
  sweepPackTemporaries,
  writePackIdx,
} from "../../src/pack/index.js";
import {
  buildPack,
  chunks,
  collect,
  concat,
  copyAll,
  delta,
  type Entry,
  extend,
  oidOf,
  pack,
} from "./pack-builder.js";

const enc = new TextEncoder();
const PACK_DIR = "/objects/pack";

const sha1hex = (b: Uint8Array) => bytesToHex(createSha1().update(b).digest());

async function listed(files: FilesApi, dir = PACK_DIR) {
  const out: string[] = [];
  if (!(await files.exists(dir))) return out;
  for await (const e of files.list(dir)) out.push(e.name);
  return out.sort();
}
async function readIdx(files: FilesApi, packId: string) {
  return collect(files.read(`${PACK_DIR}/pack-${packId}.idx`));
}
/** id → [offset, crc32] from an installed idx */
async function idxEntries(files: FilesApi, packId: string) {
  const idx = readPackIndex(await readIdx(files, packId));
  const out = new Map<string, [number, number | undefined]>();
  for (const e of idx.entries()) out.set(e.id, [e.offset, e.crc32]);
  return out;
}
/** Counts `read` calls (storage reads) on a files API. */
function countingReads(files: FilesApi) {
  const counter = { reads: 0, lengths: [] as number[] };
  const read = files.read.bind(files);
  files.read = (path, o) => {
    counter.reads++;
    if (o?.length !== undefined) counter.lengths.push(o.length);
    return read(path, o);
  };
  return counter;
}
/** installPack is expected to refuse: a PackError, and nothing left in the pack directory. */
async function refused(bytes: Uint8Array, opts?: Parameters<typeof installPack>[3]) {
  const files = createInMemoryFilesApi();
  const err = await installPack(files, PACK_DIR, chunks(bytes), opts).catch((e) => e);
  expect(err).toBeInstanceOf(PackError);
  expect(await listed(files)).toEqual([]);
  return err as PackError;
}

// --- objects used by the cases -------------------------------------------------------------

const A = enc.encode("base object A\n".repeat(20));
const { data: B, d: dAB } = extend(A, "plus B\n");
const { data: C, d: dBC } = extend(B, "plus C\n");
const dBA = delta(B.length, A.length, copyAll(A.length));
const Aid = oidOf("blob", A);
const Bid = oidOf("blob", B);
const Cid = oidOf("blob", C);

describe("installPack: complete packs", () => {
  it("installs whole objects: pack and idx under the pack's id, git's offsets and CRCs", async () => {
    const tree = enc.encode(`100644 a\0${"\x01".repeat(20)}`);
    const commit = enc.encode("tree 0000000000000000000000000000000000000000\n\nmsg\n");
    const built = buildPack([
      { kind: 3, data: A },
      { kind: 2, data: tree },
      { kind: 1, data: commit },
    ]);
    const files = createInMemoryFilesApi();
    const r = await installPack(files, PACK_DIR, chunks(built.bytes, 7));
    const packId = sha1hex(built.bytes.subarray(0, built.bytes.length - 20));
    expect(r).toEqual({
      packId,
      count: 3,
      appended: 0,
      types: { commit: 1, tree: 1, blob: 1, tag: 0 },
    });
    expect(await listed(files)).toEqual([`pack-${packId}.idx`, `pack-${packId}.pack`]);
    expect(await collect(files.read(`${PACK_DIR}/pack-${packId}.pack`))).toEqual(built.bytes);
    const ids = [oidOf("blob", A), oidOf("tree", tree), oidOf("commit", commit)];
    const entries = await idxEntries(files, packId);
    ids.forEach((id, i) => {
      const at = built.offsets[i] as number;
      const crc = crc32(built.bytes.subarray(at, built.ends[i]));
      expect(entries.get(id)).toEqual([at, crc]);
    });
  });

  it("resolves OFS_DELTA and REF_DELTA entries", async () => {
    const files = createInMemoryFilesApi();
    const r = await installPack(
      files,
      PACK_DIR,
      chunks(
        pack([
          { kind: 3, data: A },
          { kind: 6, baseIdx: 0, data: dAB },
          { kind: 7, baseOid: Bid, data: dBC },
        ]),
      ),
    );
    expect(r.count).toBe(3);
    expect([...(await idxEntries(files, r.packId)).keys()].sort()).toEqual([Aid, Bid, Cid].sort());
  });

  it("resolves a forward REF_DELTA (base after the delta)", async () => {
    const files = createInMemoryFilesApi();
    const r = await installPack(
      files,
      PACK_DIR,
      chunks(
        pack([
          { kind: 7, baseOid: Aid, data: dAB },
          { kind: 3, data: A },
        ]),
      ),
    );
    expect([...(await idxEntries(files, r.packId)).keys()].sort()).toEqual([Aid, Bid].sort());
  });

  it("resolves a REF_DELTA on a REF_DELTA, and an OFS_DELTA on a REF_DELTA", async () => {
    const files = createInMemoryFilesApi();
    const { data: D, d: dCD } = extend(C, "plus D\n");
    const r = await installPack(
      files,
      PACK_DIR,
      chunks(
        pack([
          { kind: 3, data: A },
          { kind: 7, baseOid: Aid, data: dAB },
          { kind: 7, baseOid: Bid, data: dBC },
          { kind: 6, baseIdx: 2, data: dCD },
        ]),
      ),
    );
    expect([...(await idxEntries(files, r.packId)).keys()].sort()).toEqual(
      [Aid, Bid, Cid, oidOf("blob", D)].sort(),
    );
  });

  it("indexes the same object twice (both entries, pack order)", async () => {
    const files = createInMemoryFilesApi();
    const built = buildPack([
      { kind: 3, data: A },
      { kind: 3, data: A },
    ]);
    const r = await installPack(files, PACK_DIR, chunks(built.bytes));
    expect(r.count).toBe(2);
    const idx = readPackIndex(await readIdx(files, r.packId));
    expect([...idx.entries()].map((e) => e.offset)).toEqual(built.offsets);
  });

  it("installs a pack with zero objects", async () => {
    const files = createInMemoryFilesApi();
    const r = await installPack(files, PACK_DIR, chunks(pack([])));
    expect(r.count).toBe(0);
    expect(await listed(files)).toHaveLength(2);
  });

  it("renames the pack into place before the idx; temporaries never take final names", async () => {
    const files = createInMemoryFilesApi();
    const moves: string[] = [];
    const move = files.move.bind(files);
    files.move = async (a, b) => {
      const name = (p: string) => p.split("/").pop() ?? p;
      moves.push(
        `${name(a).replace(/_[0-9a-f]+$/, "_*")} -> ${name(b).replace(/[0-9a-f]{40}/, "<id>")}`,
      );
      return move(a, b);
    };
    await installPack(files, PACK_DIR, chunks(pack([{ kind: 3, data: A }])));
    expect(moves).toEqual(["tmp_pack_* -> pack-<id>.pack", "tmp_idx_* -> pack-<id>.idx"]);
  });

  it("keeps an already installed pack (a repeated fetch)", async () => {
    const files = createInMemoryFilesApi();
    const bytes = pack([{ kind: 3, data: A }]);
    const r1 = await installPack(files, PACK_DIR, chunks(bytes));
    const r2 = await installPack(files, PACK_DIR, chunks(bytes));
    expect(r2).toEqual(r1);
    expect(await listed(files)).toEqual([`pack-${r1.packId}.idx`, `pack-${r1.packId}.pack`]);
  });
});

describe("installPack: refusals leave the pack directory empty", () => {
  const good = buildPack([
    { kind: 3, data: A },
    { kind: 6, baseIdx: 0, data: dAB },
    { kind: 7, baseOid: Bid, data: dBC },
  ]).bytes;
  const flip = (b: Uint8Array, at: number) => {
    const c = b.slice();
    c[at] = (c[at] as number) ^ 0x40;
    return c;
  };

  it("PackError is a CorruptObjectError", async () => {
    const err = await refused(good.subarray(0, 40));
    expect(err).toBeInstanceOf(CorruptObjectError);
    expect(err.name).toBe("PackError");
  });
  it("a REF_DELTA cycle", async () => {
    await refused(
      pack([
        { kind: 7, baseOid: Bid, data: dAB },
        { kind: 7, baseOid: Aid, data: dBA },
      ]),
    );
  });
  it("a missing base without externalBase (a thin pack)", async () => {
    const err = await refused(pack([{ kind: 7, baseOid: Aid, data: dAB }]));
    expect(err.message).toMatch(/thin pack/);
  });
  it("a bad trailer", async () => {
    await refused(flip(good, good.length - 1));
  });
  it("truncation", async () => {
    await refused(good.subarray(0, good.length - 30));
    await refused(good.subarray(0, good.length - 1));
  });
  it("bytes after the trailer", async () => {
    await refused(concat([good, Uint8Array.of(1, 2, 3)]));
  });
  it("a compressed byte flipped", async () => {
    await refused(flip(good, Math.floor(good.length / 2)));
  });
  it("an object count too high, or too low", async () => {
    await refused(pack([{ kind: 3, data: A }], { count: 2 }));
    await refused(
      pack(
        [
          { kind: 3, data: A },
          { kind: 3, data: B },
        ],
        { count: 1 },
      ),
    );
  });
  it("pack version 4", async () => {
    await refused(pack([{ kind: 3, data: A }], { version: 4 }));
  });
  it("an OFS_DELTA base before the pack start, or not at an entry", async () => {
    await refused(
      pack([
        { kind: 3, data: A },
        { kind: 6, back: 5000, data: dAB },
      ]),
    );
    await refused(
      pack([
        { kind: 3, data: A },
        { kind: 6, back: 3, data: dAB },
      ]),
    );
  });
  it("an entry inflating past its declared size (an inflate bomb) stops early", async () => {
    const bomb = pack([{ kind: 3, data: new Uint8Array(16 * 2 ** 20), sizeOverride: 10 }]);
    const t0 = performance.now();
    const err = await refused(bomb);
    expect(err.message).toMatch(/past its declared/);
    expect(performance.now() - t0).toBeLessThan(1000);
  });
  it("an object over maxObjectSize, by its header", async () => {
    const err = await refused(pack([{ kind: 3, data: new Uint8Array(4096) }]), {
      maxObjectSize: 1000,
    });
    expect(err.message).toMatch(/over the limit/);
  });
  it("a delta declaring a result over maxObjectSize, before allocating it", async () => {
    const huge = pack([
      { kind: 3, data: A },
      { kind: 7, baseOid: Aid, data: delta(A.length, 2 ** 40, copyAll(A.length)) },
    ]);
    await refused(huge);
    await refused(huge, { maxObjectSize: 2 ** 50 }); // still checked against the instructions
  });
  it("a pack over maxPackSize, while it is stored", async () => {
    const big = pack(Array.from({ length: 40 }, (_, i) => ({ kind: 3, data: enc.encode(`${i}`) })));
    const err = await refused(big, { maxPackSize: 100 });
    expect(err.message).toMatch(/over the limit of 100 bytes/);
  });
  it("a stream that is not a pack, at its first chunk", async () => {
    let pulled = 0;
    async function* garbage() {
      for (let i = 0; i < 100; i++) {
        pulled++;
        yield new Uint8Array(4096).fill(0x41);
      }
    }
    const files = createInMemoryFilesApi();
    const err = await installPack(files, PACK_DIR, garbage()).catch((e) => e);
    expect(err).toBeInstanceOf(PackError);
    expect(err.message).toMatch(/no PACK signature/);
    expect(pulled).toBe(1);
    expect(await listed(files)).toEqual([]);
  });
  it("a header declaring more entries than the pack can hold, before allocating", async () => {
    const err = await refused(pack([{ kind: 3, data: new Uint8Array(10) }], { count: 0xffffffff }));
    expect(err.message).toMatch(/entries/);
  });
});

describe("installPack: delta resolution memory", () => {
  // A ← B ← {C1, C2 ← D2}, all REF_DELTA
  const a = enc.encode("root ".repeat(30));
  const b = extend(a, "B");
  const c1 = extend(b.data, "C1");
  const c2 = extend(b.data, "C2");
  const d2 = extend(c2.data, "D2");
  const tree = pack([
    { kind: 3, data: a },
    { kind: 7, baseOid: oidOf("blob", a), data: b.d },
    { kind: 7, baseOid: oidOf("blob", b.data), data: c1.d },
    { kind: 7, baseOid: oidOf("blob", b.data), data: c2.d },
    { kind: 7, baseOid: oidOf("blob", c2.data), data: d2.d },
  ]);

  it("an evicted base is re-derived through its REF links (same idx, more reads)", async () => {
    // windowBytes 1: every entry load is one storage read, so reads count loads
    const run = async (baseCacheBytes: number) => {
      const files = createInMemoryFilesApi();
      const counter = countingReads(files);
      const r = await installPack(files, PACK_DIR, chunks(tree), {
        baseCacheBytes,
        windowBytes: 1,
        // every delta read again in phase 2 (none kept from phase 1)
        deltaStashBytes: 0,
      });
      return { reads: counter.reads, idx: await readIdx(files, r.packId) };
    };
    const kept = await run(2 ** 20);
    const evicted = await run(1);
    expect(evicted.idx).toEqual(kept.idx);
    // the pack is parsed as it arrives; with the cache, each of the 5 entries is loaded once
    expect(kept.reads).toBe(5);
    expect(evicted.reads).toBeGreaterThan(kept.reads);
  });

  it("phase 2 reads through one bounded window", async () => {
    const entries: Entry[] = [{ kind: 3, data: A }];
    let prev = A;
    for (let i = 0; i < 100; i++) {
      const next = extend(prev, `+${i}`);
      entries.push({ kind: 7, baseOid: oidOf("blob", prev), data: next.d });
      prev = next.data;
    }
    const bytes = pack(entries);
    const files = createInMemoryFilesApi();
    const counter = countingReads(files);
    await installPack(files, PACK_DIR, chunks(bytes), {
      windowBytes: 1024,
      windowCount: 1,
      deltaStashBytes: 0,
    });
    // window refills: far fewer than the 101 entry loads
    expect(counter.reads).toBeGreaterThan(1);
    expect(counter.reads).toBeLessThan(20);
    expect(Math.max(...counter.lengths)).toBeLessThanOrEqual(1024);
  });
});

describe("installPack: thin packs completed through externalBase (--fix-thin)", () => {
  const other = enc.encode("an unrelated blob");
  let calls: string[] = [];
  const baseOf =
    (objs: Record<string, Uint8Array>): ExternalBase =>
    async (id) => {
      calls.push(id);
      const data = objs[id];
      return data ? { type: "blob", data } : undefined;
    };

  it("appends the missing base; the completed pack is valid on its own", async () => {
    calls = [];
    // B = A + δ (A external), C = B + δ (REF on B: exists once A is appended), and a second delta
    // on A: one lookup, one appended base
    const thin = pack([
      { kind: 7, baseOid: Aid, data: dAB },
      { kind: 7, baseOid: Bid, data: dBC },
      { kind: 7, baseOid: Aid, data: delta(A.length, A.length, copyAll(A.length)) },
    ]);
    const files = createInMemoryFilesApi();
    const r = await installPack(files, PACK_DIR, chunks(thin), {
      externalBase: baseOf({ [Aid]: A }),
    });
    expect(calls).toEqual([Aid]);
    expect(r.appended).toBe(1);
    expect(r.count).toBe(4);
    expect(await listed(files)).toEqual([`pack-${r.packId}.idx`, `pack-${r.packId}.pack`]);
    const completed = await collect(files.read(`${PACK_DIR}/pack-${r.packId}.pack`));
    // named after its own trailer, the header counts the appended entry
    expect(sha1hex(completed.subarray(0, completed.length - 20))).toBe(r.packId);
    expect(bytesToHex(completed.subarray(completed.length - 20))).toBe(r.packId);
    expect(new DataView(completed.buffer, completed.byteOffset).getUint32(8)).toBe(4);
    // the received entries are kept as they were
    expect(completed.subarray(12, thin.length - 20)).toEqual(thin.subarray(12, thin.length - 20));
    const idx = await readIdx(files, r.packId);
    const ids = [...readPackIndex(idx).entries()].map((e) => e.id);
    expect(ids).toEqual([Aid, Aid, Bid, Cid].sort());
    // installed again without externalBase, the completed pack gives the same id and idx
    const again = createInMemoryFilesApi();
    const r2 = await installPack(again, PACK_DIR, chunks(completed));
    expect(r2).toEqual({
      packId: r.packId,
      count: 4,
      appended: 0,
      types: { commit: 0, tree: 0, blob: 4, tag: 0 },
    });
    expect(await readIdx(again, r.packId)).toEqual(idx);
  });

  it("an unknown base is refused; the message counts the deltas, the id is asked once", async () => {
    calls = [];
    const err = await refused(
      pack([
        { kind: 3, data: other },
        { kind: 7, baseOid: Aid, data: dAB },
        { kind: 7, baseOid: Aid, data: dAB.slice() },
      ]),
      { externalBase: baseOf({}) },
    );
    expect(err.message).toMatch(/2 unresolved deltas/);
    expect(calls).toEqual([Aid]);
  });

  it("a base whose content hashes to another id is refused", async () => {
    calls = [];
    const err = await refused(pack([{ kind: 7, baseOid: Aid, data: dAB }]), {
      externalBase: baseOf({ [Aid]: other }),
    });
    expect(err.message).toMatch(/hashes to/);
  });

  it("a complete pack never calls externalBase and keeps its id", async () => {
    calls = [];
    const bytes = pack([
      { kind: 3, data: A },
      { kind: 6, baseIdx: 0, data: dAB },
    ]);
    const r = await installPack(createInMemoryFilesApi(), PACK_DIR, chunks(bytes), {
      externalBase: baseOf({}),
    });
    expect(calls).toEqual([]);
    expect(r.appended).toBe(0);
    expect(r.packId).toBe(sha1hex(bytes.subarray(0, bytes.length - 20)));
  });

  it("detects the stored pack changing while it is completed", async () => {
    const thin = pack([
      { kind: 3, data: other },
      { kind: 7, baseOid: Aid, data: dAB },
    ]);
    const files = createInMemoryFilesApi();
    const read = files.read.bind(files);
    // the completion re-reads the received part [12, size - 20): flip a byte in that read only
    files.read = (path, o) =>
      (async function* () {
        const copy =
          /tmp_pack_[^/]*$/.test(path) && o?.start === 12 && o.length === thin.length - 32;
        for await (const c of read(path, o)) {
          if (!copy) yield c;
          else {
            const x = c.slice();
            x[0] = (x[0] as number) ^ 1;
            yield x;
          }
        }
      })();
    const err = await installPack(files, PACK_DIR, chunks(thin), {
      externalBase: baseOf({ [Aid]: A }),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(PackError);
    expect(err.message).toMatch(/changed/);
    expect(await listed(files)).toEqual([]);
  });

  it("re-reads an evicted appended base (small and over the window)", async () => {
    for (const big of [false, true]) {
      const X = big ? new Uint8Array(300_000).map((_, i) => (i * 7919) % 251) : A;
      const Y = enc.encode("second external ".repeat(30));
      const b = extend(X, "B");
      const c = extend(X, "C");
      const e = extend(Y, "E");
      const f = extend(b.data, "F");
      const g = extend(c.data, "G");
      const thin = pack([
        { kind: 7, baseOid: oidOf("blob", X), data: b.d },
        { kind: 7, baseOid: oidOf("blob", Y), data: e.d },
        { kind: 7, baseOid: oidOf("blob", b.data), data: f.d },
        { kind: 7, baseOid: oidOf("blob", X), data: c.d },
        { kind: 7, baseOid: oidOf("blob", c.data), data: g.d },
      ]);
      const files = createInMemoryFilesApi();
      const r = await installPack(files, PACK_DIR, chunks(thin), {
        baseCacheBytes: 1,
        windowBytes: 4096,
        externalBase: baseOf({ [oidOf("blob", X)]: X, [oidOf("blob", Y)]: Y }),
      });
      expect(r.appended).toBe(2);
      const completed = await collect(files.read(`${PACK_DIR}/pack-${r.packId}.pack`));
      const again = createInMemoryFilesApi();
      await installPack(again, PACK_DIR, chunks(completed));
      expect(await readIdx(again, r.packId)).toEqual(await readIdx(files, r.packId));
    }
  });

  it("writes 50 appended bases in a few batches, not a file each", async () => {
    const bases: Record<string, Uint8Array> = {};
    const entries: Entry[] = [];
    for (let k = 0; k < 50; k++) {
      const X = enc.encode(`external base ${k} `.repeat(40));
      bases[oidOf("blob", X)] = X;
      entries.push({ kind: 7, baseOid: oidOf("blob", X), data: extend(X, `+${k}`).d });
    }
    const files = createInMemoryFilesApi();
    const write = files.write.bind(files);
    const written: string[] = [];
    files.write = (path, content) => {
      written.push(path);
      return write(path, content);
    };
    const r = await installPack(files, PACK_DIR, chunks(pack(entries)), {
      externalBase: baseOf(bases),
    });
    expect(r).toMatchObject({ appended: 50, count: 100 });
    expect(written.filter((w) => /tmp_thin_/.test(w)).length).toBeLessThanOrEqual(2);
    expect(await listed(files)).toEqual([`pack-${r.packId}.idx`, `pack-${r.packId}.pack`]);
  });
});

describe("writePackIdx", () => {
  it("writes idx v2: sorted ids, fan-out, CRCs, offsets (64-bit past 2 GiB), checksums", () => {
    const ids = ["ff", "00", "7f"].map((p) => p + "1".repeat(38));
    const offsets = [12, 2 ** 31, 2 ** 40 + 3];
    const entries = ids.map((id, i) => ({ id, offset: offsets[i] as number, crc32: i + 1 }));
    const packChecksum = hexToBytes("ab".repeat(20));
    const idx = writePackIdx(entries, packChecksum);
    const read = readPackIndex(idx);
    expect(read.version).toBe(2);
    expect(read.objectCount).toBe(3);
    expect(read.offset64Count).toBe(2);
    expect([...read.entries()]).toEqual(
      [...entries].sort((x, y) => (x.id < y.id ? -1 : 1)).map((e) => ({ ...e })),
    );
    expect(idx.subarray(idx.length - 40, idx.length - 20)).toEqual(packChecksum);
    expect(sha1hex(idx.subarray(0, idx.length - 20))).toBe(
      bytesToHex(idx.subarray(idx.length - 20)),
    );
  });
});

describe("sweepPackTemporaries", () => {
  it("removes stale tmp_* files only; keeps young ones, packs and other files", async () => {
    const files = createInMemoryFilesApi();
    const one = [new Uint8Array(1)];
    for (const n of ["tmp_pack_old", "tmp_idx_old", "tmp_thin_old_0", "pack-old.pack", "x.txt"])
      await files.write(`${PACK_DIR}/${n}`, one);
    const oldTime = (await files.stats(`${PACK_DIR}/tmp_pack_old`))?.lastModified as number;
    await new Promise((r) => setTimeout(r, 30));
    await files.write(`${PACK_DIR}/tmp_pack_young`, one);
    const youngTime = (await files.stats(`${PACK_DIR}/tmp_pack_young`))?.lastModified as number;
    expect(youngTime).toBeGreaterThan(oldTime);
    const threshold = (youngTime - oldTime) / 2;
    expect(await sweepPackTemporaries(files, PACK_DIR, threshold, oldTime)).toEqual([]);
    const removed = await sweepPackTemporaries(files, `${PACK_DIR}/`, threshold, youngTime);
    expect(removed.sort()).toEqual(
      ["tmp_idx_old", "tmp_pack_old", "tmp_thin_old_0"].map((n) => `${PACK_DIR}/${n}`),
    );
    expect(await listed(files)).toEqual(["pack-old.pack", "tmp_pack_young", "x.txt"]);
  });
  it("returns nothing for a missing directory", async () => {
    expect(await sweepPackTemporaries(createInMemoryFilesApi(), PACK_DIR, 0)).toEqual([]);
  });
});

describe("installPack: storage failures and the final renames", () => {
  const wrap = (files: FilesApi, patch: Partial<Record<"read" | "move", unknown>>) =>
    new Proxy(files, {
      get(target, prop, receiver) {
        if (prop in patch) return patch[prop as "read" | "move"];
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

  it("passes a storage read error through unchanged (not a PackError)", async () => {
    const base = createInMemoryFilesApi();
    const files = wrap(base, {
      read: (path: string, options?: unknown) =>
        (async function* () {
          if (!path.includes("tmp_pack_")) {
            yield* base.read(path, options as never);
            return;
          }
          // the first bytes arrive, then the disk fails inside the first entry's zlib stream
          let sent = 0;
          for await (const chunk of base.read(path, options as never)) {
            const part = chunk.subarray(0, Math.max(0, 30 - sent));
            if (part.length > 0) yield part;
            sent += part.length;
            if (sent >= 30) break;
          }
          throw Object.assign(new Error("EIO: disk gone"), { code: "EIO" });
        })(),
    });
    // a delta named by its base's id sends the second phase back to the stored pack
    const bytes = pack([
      { kind: 3, data: A },
      { kind: 7, baseOid: Aid, data: dAB },
    ]);
    const err = await installPack(files, PACK_DIR, chunks(bytes)).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(PackError);
    expect((err as { code?: string }).code).toBe("EIO");
    expect(await listed(base)).toEqual([]);
  });

  it("leaves no pack without its idx when the idx cannot be moved into place", async () => {
    const base = createInMemoryFilesApi();
    const files = wrap(base, {
      move: async (from: string, to: string) => (to.endsWith(".idx") ? false : base.move(from, to)),
    });
    await expect(
      installPack(files, PACK_DIR, chunks(pack([{ kind: 3, data: A }]))),
    ).rejects.toThrow(/could not move/);
    expect(await listed(base)).toEqual([]);
  });
});

describe("installPack: deltas kept from phase 1 (deltaStashBytes)", () => {
  // named by id: only the second phase finds the bases of REF_DELTAs
  const chain = () => {
    const entries: Entry[] = [{ kind: 3, data: A }];
    let prev = A;
    for (let i = 0; i < 100; i++) {
      const next = extend(prev, `+${i}`);
      entries.push({ kind: 7, baseOid: oidOf("blob", prev), data: next.d });
      prev = next.data;
    }
    return pack(entries);
  };

  it("resolves deltas without reading them again (same idx)", async () => {
    const bytes = chain();
    const run = async (deltaStashBytes?: number) => {
      const files = createInMemoryFilesApi();
      const counter = countingReads(files);
      const r = await installPack(files, PACK_DIR, chunks(bytes), {
        windowBytes: 1,
        ...(deltaStashBytes === undefined ? {} : { deltaStashBytes }),
      });
      return { reads: counter.reads, idx: await readIdx(files, r.packId) };
    };
    const kept = await run();
    const reread = await run(0);
    expect(kept.idx).toEqual(reread.idx);
    // the base alone: no delta is read again
    expect(kept.reads).toBe(1);
    expect(reread.reads).toBe(1 + 100);
  });

  it("re-reads the deltas past the budget", async () => {
    const files = createInMemoryFilesApi();
    const counter = countingReads(files);
    await installPack(files, PACK_DIR, chunks(chain()), { windowBytes: 1, deltaStashBytes: 200 });
    expect(counter.reads).toBeGreaterThan(1);
    expect(counter.reads).toBeLessThan(1 + 100);
  });
});

describe("installPack: entries inflated whole or streamed, by how the stored pack is read", () => {
  /** `files` whose reads of `.pack` files come in `size`-byte chunks. */
  function rechunked(size: number) {
    const files = createInMemoryFilesApi();
    const read = files.read.bind(files);
    files.read = (path, o) => {
      const source = read(path, o);
      if (!path.endsWith(".pack")) return source;
      return (async function* () {
        for await (const c of source) {
          for (let at = 0; at < c.length; at += size) yield c.subarray(at, at + size);
        }
      })();
    };
    return files;
  }

  const tree = enc.encode(`100644 a\0${"\x02".repeat(20)}`);
  const commit = enc.encode("tree 0000000000000000000000000000000000000000\n\nchunks\n");
  const big = enc.encode(Array.from({ length: 3000 }, (_, i) => `big line ${i}\n`).join(""));
  const entries: Entry[] = [
    { kind: 3, data: A },
    { kind: 6, data: dAB, baseIdx: 0 },
    { kind: 7, data: dBC, baseOid: Bid },
    { kind: 2, data: tree },
    { kind: 1, data: commit },
    { kind: 3, data: big },
    { kind: 3, data: new Uint8Array(0) },
  ];

  it("writes the same idx and reports the same contents whatever the chunk size", async () => {
    const built = buildPack(entries);
    const results: { idx: Uint8Array; seen: string[] }[] = [];
    for (const size of [1, 3, 17, 100, 4096, 1 << 20]) {
      const files = rechunked(size);
      const seen: string[] = [];
      const r = await installPack(files, PACK_DIR, chunks(built.bytes, 5), {
        onContent: (id, type, content) => seen.push(`${id} ${type} ${sha1hex(content)}`),
      });
      expect(r.count).toBe(entries.length);
      results.push({ idx: await readIdx(files, r.packId), seen });
    }
    const [first, ...rest] = results;
    for (const r of rest) {
      expect(Buffer.from(r.idx).equals(Buffer.from(first?.idx as Uint8Array))).toBe(true);
      expect(r.seen).toEqual(first?.seen);
    }
    const listedIds = [...readPackIndex(first?.idx as Uint8Array).entries()].map((e) => e.id);
    expect(listedIds.sort()).toEqual(
      [
        Aid,
        Bid,
        Cid,
        oidOf("tree", tree),
        oidOf("commit", commit),
        oidOf("blob", big),
        oidOf("blob", new Uint8Array(0)),
      ].sort(),
    );
  });

  it("refuses a corrupt or mis-sized entry with the same error whatever the chunk size", async () => {
    const shortSize = buildPack([{ kind: 3, data: A, sizeOverride: A.length + 1 }]).bytes;
    const longSize = buildPack([{ kind: 3, data: A, sizeOverride: A.length - 1 }]).bytes;
    const damaged = buildPack([{ kind: 3, data: A }]);
    const corrupt = damaged.bytes.slice();
    // the deflate data after the zlib header and the first bytes: broken mid-stream
    corrupt.fill(0xff, (damaged.offsets[0] as number) + 6, (damaged.ends[0] as number) - 6);
    for (const bytes of [shortSize, longSize, corrupt]) {
      const messages = new Set<string>();
      for (const size of [1, 7, 1 << 20]) {
        const err = await installPack(rechunked(size), PACK_DIR, chunks(bytes)).catch((e) => e);
        expect(err).toBeInstanceOf(CorruptObjectError);
        messages.add(String((err as Error).message));
      }
      expect(messages.size).toBe(1);
    }
  });
});

describe("installPack: one pass over an arriving pack", () => {
  /** Bytes zlib cannot shrink, the same for a seed. */
  const noise = (size: number, seed: number) => {
    const out = new Uint8Array(size);
    let x = seed * 2654435761 + 1;
    for (let i = 0; i < size; i++) {
      x = (Math.imul(x, 1103515245) + 12345) >>> 0;
      out[i] = x >>> 16;
    }
    return out;
  };
  /** Families of a base and its OFS_DELTAs, over several of the chunks a pack is stored in. */
  const families = (count = 12, size = 40_000) => {
    const entries: Entry[] = [];
    const contents: Uint8Array[] = [];
    for (let f = 0; f < count; f++) {
      const base = noise(size, f + 1);
      const at = entries.length;
      entries.push({ kind: 3, data: base });
      const one = extend(base, `one of ${f}`);
      entries.push({ kind: 6, baseIdx: at, data: one.d });
      const two = extend(one.data, `two of ${f}`);
      entries.push({ kind: 6, baseIdx: at + 1, data: two.d });
      contents.push(base, one.data, two.data);
    }
    return { bytes: pack(entries), ids: contents.map((c) => oidOf("blob", c)) };
  };
  const run = async (bytes: Uint8Array, chunk: number, options = {}) => {
    const files = createInMemoryFilesApi();
    const counter = countingReads(files);
    const memoryStats: { resolvedBasePeakBytes?: number } = {};
    const r = await installPack(files, PACK_DIR, chunks(bytes, chunk), { ...options, memoryStats });
    return {
      reads: counter.reads,
      peak: memoryStats.resolvedBasePeakBytes ?? 0,
      idx: await readIdx(files, r.packId),
      stored: await collect(files.read(`${PACK_DIR}/pack-${r.packId}.pack`)),
      ids: [...(await idxEntries(files, r.packId)).keys()].sort(),
    };
  };

  it("resolves deltas after their base without reading the stored pack", async () => {
    const { bytes, ids } = families();
    for (const chunk of [997, 65_536, bytes.length]) {
      const r = await run(bytes, chunk);
      expect(r.reads).toBe(0);
      expect(r.ids).toEqual([...ids].sort());
      expect(r.stored.length).toBe(bytes.length);
      expect(oidOf("blob", r.stored)).toBe(oidOf("blob", bytes));
    }
  });

  it("keeps the recent contents within baseCacheBytes, reading back what it let go", async () => {
    const { bytes } = families();
    const all = await run(bytes, 65_536);
    const few = await run(bytes, 65_536, { baseCacheBytes: 200_000 });
    expect(few.peak).toBeLessThanOrEqual(200_000);
    expect(few.idx).toEqual(all.idx);
    // no content fits a quarter of this one: every delta is left to the second phase
    const none = await run(bytes, 65_536, { baseCacheBytes: 1 });
    expect(none.reads).toBeGreaterThan(0);
    expect(none.idx).toEqual(all.idx);
  });

  it("goes down a chain once, however many deltas by id hang along it", async () => {
    // each link is resolved as it arrives, the delta by id made against it is not
    const LINKS = 400;
    const links: Entry[] = [{ kind: 3, data: noise(300, 5) }];
    const byId: Entry[] = [];
    let data = links[0]?.data as Uint8Array;
    for (let i = 0; i < LINKS; i++) {
      const next = extend(data, `${i % 10}`);
      links.push({ kind: 6, baseIdx: i, data: next.d });
      data = next.data;
      byId.push({ kind: 7, baseOid: oidOf("blob", data), data: extend(data, `leaf ${i}`).d });
    }
    // nothing stashed and small windows: a delta read again is a read of the file
    const r = await run(pack([...links, ...byId]), 65_536, {
      deltaStashBytes: 0,
      windowBytes: 64,
      windowCount: 1,
    });
    expect(r.ids).toHaveLength(2 * LINKS + 1);
    expect(r.reads).toBeLessThan(8 * LINKS);
  });

  it("goes on below a delta resolved early, by id and past the cache", async () => {
    // the deltas by id come after a delta that is resolved at once
    const base = noise(1000, 7);
    const one = extend(base, "one");
    const two = extend(one.data, "two");
    const three = extend(two.data, "three");
    const bytes = pack([
      { kind: 3, data: base },
      { kind: 6, baseIdx: 0, data: one.d },
      { kind: 7, baseOid: oidOf("blob", one.data), data: two.d },
      { kind: 6, baseIdx: 2, data: three.d },
    ]);
    const ids = [base, one.data, two.data, three.data].map((c) => oidOf("blob", c)).sort();
    for (const options of [{}, { deltaStashBytes: 0 }, { baseCacheBytes: 1 }]) {
      expect((await run(bytes, 100, options)).ids).toEqual(ids);
    }
  });

  it("refuses a bad delta with the second phase's words, and reads a refused pack to its end", async () => {
    const good = families();
    const bad = pack([
      { kind: 3, data: A },
      { kind: 6, baseIdx: 0, data: delta(A.length + 1, 3, copyAll(3)) },
    ]);
    const err = await installPack(createInMemoryFilesApi(), PACK_DIR, chunks(bad)).catch((e) => e);
    expect(err).toBeInstanceOf(PackError);
    expect(err.message).toMatch(/^delta at \d+: /);

    const damaged = good.bytes.slice();
    damaged[1000] = (damaged[1000] as number) ^ 0xff;
    let pulled = 0;
    async function* source() {
      for await (const c of chunks(damaged, 10_000)) {
        pulled += c.length;
        yield c;
      }
    }
    const files = createInMemoryFilesApi();
    await expect(installPack(files, PACK_DIR, source())).rejects.toBeInstanceOf(PackError);
    expect(pulled).toBe(damaged.length);
    expect(await listed(files)).toEqual([]);
  });

  it("passes a failing source or write through, leaving nothing", async () => {
    const { bytes } = families();
    async function* failing() {
      yield bytes.subarray(0, 300_000);
      throw new Error("connection lost");
    }
    const files = createInMemoryFilesApi();
    await expect(installPack(files, PACK_DIR, failing())).rejects.toThrow("connection lost");
    expect(await listed(files)).toEqual([]);

    const write = files.write.bind(files);
    files.write = async (path, content) => {
      if (!path.includes("tmp_pack_")) return write(path, content);
      for await (const _ of content) throw new Error("disk full");
    };
    await expect(installPack(files, PACK_DIR, chunks(bytes, 10_000))).rejects.toThrow("disk full");
    expect(await listed(files)).toEqual([]);
  });
});

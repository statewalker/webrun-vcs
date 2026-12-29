/**
 * The memory profile (statewalker/webrun-vcs#954): one option bag bounding the delta-base cache
 * of a pack set, the delta search window of `writePack`, the resolved-base cache of index-pack
 * and the objects held whole. A repository of many large deltified blobs is written, installed
 * and read under a scaled-down profile: each component's accounted peak stays within its
 * budget (the window and index-pack may hold one object over theirs, as git's do), where the
 * defaults go far over it, and the objects read back are the same.
 */
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { createInMemoryFilesApi } from "../../src/common/files/index.js";
import type { GitObjects } from "../../src/history/objects/git-objects.js";
import {
  DeltaBaseCache,
  installPack,
  type MemoryProfile,
  openPackSet,
  type PackMemoryStats,
  SMALL_HOST_MEMORY_PROFILE,
  writePack,
} from "../../src/pack/index.js";
import { blob, memObjects } from "./history-builder.js";
import { chunks, collect } from "./pack-builder.js";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

const KiB = 1024;
const MiB = 1024 * KiB;

/** A deterministic generator (mulberry32). */
function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * `count` versions of a text of `size` bytes, each the previous one with a few lines changed
 * in place: a delta search finds every version a delta of its neighbour.
 */
function versions(count: number, size: number, seed = 1): Uint8Array[] {
  const next = random(seed);
  const enc = new TextEncoder();
  const lines: string[] = [];
  let length = 0;
  while (length < size) {
    const line = `line ${lines.length} ${Math.floor(next() * 1e9).toString(36)}\n`;
    lines.push(line);
    length += line.length;
  }
  const out: Uint8Array[] = [];
  for (let v = 0; v < count; v++) {
    for (let k = 0; k < 8; k++) {
      const at = Math.floor(next() * lines.length);
      lines[at] = `version ${v} edit ${k} ${Math.floor(next() * 1e9).toString(36)}\n`;
    }
    out.push(enc.encode(lines.join("")));
  }
  return out;
}

async function repository(count: number, size: number) {
  const objects = memObjects();
  const data = versions(count, size);
  const ids: string[] = [];
  for (const d of data) ids.push(await blob(objects, d));
  return { objects, ids, data };
}

/** The scaled-down profile of these tests: the small-host preset's shape at 1/16 the size. */
const PROFILE: MemoryProfile = {
  deltaBaseCache: 1 * MiB,
  keepOversizedBase: false,
  deltaWindow: 1 * MiB,
  deltaCache: 512 * KiB,
  bigFileThreshold: 512 * KiB,
  resolvedBaseCache: 1 * MiB,
  deltaStash: 1 * MiB,
};

const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));

async function readBack(objects: Pick<GitObjects, "get">, id: string): Promise<Uint8Array> {
  const o = await objects.get(id);
  if (!o) throw new Error(`missing ${id}`);
  return collect(o.content);
}

describe("SMALL_HOST_MEMORY_PROFILE", () => {
  it("fits a 128 MB host: its budgets sum to well under 128 MiB", () => {
    const p = SMALL_HOST_MEMORY_PROFILE;
    expect(p.deltaBaseCache).toBe(16 * MiB);
    expect(p.deltaWindow).toBe(16 * MiB);
    expect(p.resolvedBaseCache).toBe(16 * MiB);
    expect(p.bigFileThreshold).toBe(1 * MiB);
    expect(p.keepOversizedBase).toBe(false);
    const sum =
      (p.deltaBaseCache ?? 0) +
      (p.packWindows ?? 0) +
      (p.deltaWindow ?? 0) +
      (p.deltaCache ?? 0) +
      (p.resolvedBaseCache ?? 0) +
      (p.deltaStash ?? 0);
    expect(sum).toBeLessThanOrEqual(72 * MiB);
    expect(p.maxObjectSize).toBeLessThanOrEqual(64 * MiB);
    expect(Object.isFrozen(p)).toBe(true);
  });
});

describe("the delta base cache without oversized entries", () => {
  it("drops an entry larger than its limit after use instead of keeping it", () => {
    const cache = new DeltaBaseCache(1000, { keepOversized: false });
    const scope = cache.scope();
    scope.put(1, { type: "blob", data: cache.alloc(500) });
    scope.put(2, { type: "blob", data: cache.alloc(4000) });
    // the large one is not kept, and the small one stays
    expect(scope.get(2)).toBeUndefined();
    expect(scope.get(1)?.data.length).toBe(500);
    expect(cache.bytes).toBe(500);
    expect(cache.peakBytes).toBeLessThanOrEqual(1000);
    cache.put("x", { type: "blob", data: new Uint8Array(1001) });
    expect(cache.get("x")).toBeUndefined();
    expect(cache.bytes).toBe(cache.entriesBytes);
  });

  it("keeps git's behaviour by default: the newest entry stays even alone over the limit", () => {
    const cache = new DeltaBaseCache(1000);
    const scope = cache.scope();
    scope.put(1, { type: "blob", data: cache.alloc(4000) });
    expect(scope.get(1)?.data.length).toBe(4000);
  });
});

describe("writePack and installPack under a memory profile", () => {
  it("bounds the delta window, the delta cache and index-pack's caches; the objects are the same", async () => {
    const { objects, ids, data } = await repository(24, 256 * KiB);
    const listed = ids.map((id) => ({ id, path: "data.txt" }));

    const free: PackMemoryStats = {};
    const unbounded = await collect(
      writePack(objects, listed, { deltaSearch: true, memoryStats: free }),
    );
    const stats: PackMemoryStats = {};
    const bounded = await collect(
      writePack(objects, listed, { deltaSearch: true, memory: PROFILE, memoryStats: stats }),
    );
    // the defaults hold far more than the profile's window
    expect(free.windowPeakBytes).toBeGreaterThan(2 * (PROFILE.deltaWindow as number));
    // the window: its budget plus the object being tried and its index, as git's
    const objectAndIndex = 3 * (PROFILE.bigFileThreshold as number);
    expect(stats.windowPeakBytes).toBeGreaterThan(0);
    expect(stats.windowPeakBytes).toBeLessThanOrEqual(
      (PROFILE.deltaWindow as number) + objectAndIndex,
    );
    expect(stats.deltaCachePeakBytes).toBeLessThanOrEqual(PROFILE.deltaCache as number);
    // still a deltified pack: far smaller than the blobs
    const total = data.reduce((n, d) => n + d.length, 0);
    expect(bounded.length).toBeLessThan(total / 4);
    expect(unbounded.length).toBeLessThan(total / 4);

    // index-pack under the profile
    const files = createInMemoryFilesApi();
    const install: PackMemoryStats = {};
    const r = await installPack(files, "/objects/pack", chunks(bounded, 64 * KiB), {
      memory: PROFILE,
      memoryStats: install,
    });
    expect(r.count).toBe(ids.length);
    expect(install.resolvedBasePeakBytes).toBeGreaterThan(0);
    expect(install.resolvedBasePeakBytes).toBeLessThanOrEqual(
      (PROFILE.resolvedBaseCache as number) + objectAndIndex,
    );
    expect(install.deltaStashPeakBytes).toBeLessThanOrEqual((PROFILE.deltaStash as number) + MiB);

    // read back through a pack set under the profile: the same bytes, the cache within budget
    const set = await openPackSet(files, "/objects/pack", { memory: PROFILE });
    for (let i = ids.length - 1; i >= 0; i--) {
      expect(same(await readBack(set, ids[i] as string), data[i] as Uint8Array), `v${i}`).toBe(
        true,
      );
    }
    expect(set.baseCache?.limit).toBe(PROFILE.deltaBaseCache);
    expect(set.baseCache?.peakBytes).toBeGreaterThan(0);
    expect(set.baseCache?.peakBytes).toBeLessThanOrEqual(PROFILE.deltaBaseCache as number);
  });

  it("leaves blobs over the profile's bigFileThreshold out of the delta search", async () => {
    const { objects, ids } = await repository(6, 96 * KiB);
    const listed = ids.map((id) => ({ id, path: "data.txt" }));
    const stats: PackMemoryStats = {};
    const bytes = await collect(
      writePack(objects, listed, {
        deltaSearch: true,
        memory: { bigFileThreshold: 64 * KiB },
        memoryStats: stats,
      }),
    );
    // nothing searched: every blob written whole
    expect(stats.windowPeakBytes ?? 0).toBe(0);
    expect(bytes.length).toBeGreaterThan(6 * 10 * KiB);
  });

  it("explicit options win over the profile", async () => {
    const { objects, ids } = await repository(8, 64 * KiB);
    const listed = ids.map((id) => ({ id, path: "data.txt" }));
    const stats: PackMemoryStats = {};
    await collect(
      writePack(objects, listed, {
        deltaSearch: { windowMemory: Number.POSITIVE_INFINITY },
        memory: { deltaWindow: 1 },
        memoryStats: stats,
      }),
    );
    expect(stats.windowPeakBytes).toBeGreaterThan(4 * 64 * KiB);
  });

  it("the profile's deltaBaseCache sizes a pack set's cache; an explicit baseCacheBytes wins", async () => {
    const files = createInMemoryFilesApi();
    const a = await openPackSet(files, "/p", { memory: SMALL_HOST_MEMORY_PROFILE });
    expect(a.baseCache?.limit).toBe(16 * MiB);
    const b = await openPackSet(files, "/p", {
      memory: SMALL_HOST_MEMORY_PROFILE,
      baseCacheBytes: 2 * MiB,
    });
    expect(b.baseCache?.limit).toBe(2 * MiB);
    const c = await openPackSet(files, "/p");
    expect(c.baseCache?.limit).toBe(96 * MiB);
  });

  it("packWindows bounds what packs are read through, whatever chunks the storage answers with", async () => {
    // a pack of about 4 MiB of incompressible blobs
    const objects = memObjects();
    const next = random(7);
    const ids: string[] = [];
    for (let i = 0; i < 128; i++) {
      const data = new Uint8Array(32 * KiB);
      for (let k = 0; k < data.length; k++) data[k] = next() * 256;
      ids.push(await blob(objects, data));
    }
    const files = createInMemoryFilesApi();
    await installPack(files, "/p", writePack(objects, ids));
    // the storage reads 512 KiB blocks and answers with views of them (a database's rows)
    const blocks: WeakRef<ArrayBuffer>[] = [];
    const chunky = new Proxy(files, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property !== "read") return typeof value === "function" ? value.bind(target) : value;
        return async function* (path: string, range?: { start?: number; length?: number }) {
          for await (const chunk of target.read(path, range)) {
            if (!path.endsWith(".pack")) {
              yield chunk;
              continue;
            }
            const block = new Uint8Array(chunk.length + 512 * KiB);
            block.set(chunk);
            blocks.push(new WeakRef(block.buffer));
            yield block.subarray(0, chunk.length);
          }
        };
      },
    });
    const set = await openPackSet(chunky, "/p", {
      memory: { packWindows: 256 * KiB, deltaBaseCache: 0, keepOversizedBase: false },
    });
    const read = async () => {
      for (const id of ids) await collect((await set.get(id))?.content ?? []);
    };
    await read();
    const once = blocks.length;
    expect(once).toBeGreaterThan(32);
    // the cache holds four windows, not the pack: a second pass reads it again
    await read();
    expect(blocks.length).toBeGreaterThan(once + 32);
    // and the windows it holds are no views of the storage's blocks
    await new Promise((resolve) => setTimeout(resolve, 0));
    gc();
    gc();
    expect(blocks.filter((b) => b.deref()).length).toBeLessThan(4);
  });
});

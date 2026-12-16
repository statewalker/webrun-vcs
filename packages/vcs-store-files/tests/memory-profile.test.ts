/**
 * The memory profile through the files backend (statewalker/webrun-vcs#954): a repository of
 * many large deltified blobs is bundled (writePack with delta search), installed into another
 * repository, read back and repacked under a scaled-down profile. Each component's accounted
 * peak stays within its budget (the window and index-pack hold one object over theirs, as
 * git's), and every blob reads back unchanged. The profile caps the repository's own config.
 */
import {
  createInMemoryFilesApi,
  type FilesApi,
  type MemoryProfile,
  type PackMemoryStats,
  SMALL_HOST_MEMORY_PROFILE,
  writePack,
} from "@statewalker/vcs-core";
import { describe, expect, it } from "vitest";
import { createGitFilesBackend, packDeltaSearch, repack } from "../src/index.js";

const KiB = 1024;
const MiB = 1024 * KiB;

/** The small-host preset's shape at 1/16 the size. */
const PROFILE: MemoryProfile = {
  deltaBaseCache: 1 * MiB,
  keepOversizedBase: false,
  deltaWindow: 1 * MiB,
  deltaCache: 512 * KiB,
  bigFileThreshold: 512 * KiB,
  resolvedBaseCache: 1 * MiB,
  deltaStash: 1 * MiB,
};
/** what the window and index-pack may hold over their budget: one object and its index */
const OVER = 3 * (PROFILE.bigFileThreshold as number);

/** `count` versions of a `size`-byte text, each with a few lines of the previous one changed. */
function versions(count: number, size: number): Uint8Array[] {
  let seed = 7;
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  const lines: string[] = [];
  let length = 0;
  while (length < size) {
    const line = `row ${lines.length} ${Math.floor(next() * 1e9).toString(36)}\n`;
    lines.push(line);
    length += line.length;
  }
  const enc = new TextEncoder();
  const out: Uint8Array[] = [];
  for (let v = 0; v < count; v++) {
    for (let k = 0; k < 8; k++)
      lines[Math.floor(next() * lines.length)] = `v${v} e${k} ${next().toString(36)}\n`;
    out.push(enc.encode(lines.join("")));
  }
  return out;
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let n = 0;
  for await (const c of stream) {
    parts.push(c);
    n += c.length;
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

async function* chunked(bytes: Uint8Array, size = 64 * KiB): AsyncGenerator<Uint8Array> {
  for (let o = 0; o < bytes.length; o += size) yield bytes.subarray(o, o + size);
}

async function writeConfig(files: FilesApi, text: string) {
  await files.write(".git/config", [new TextEncoder().encode(text)]);
}

describe("createGitFilesBackend({ memory })", () => {
  it("caps core.deltaBaseCacheLimit with the profile's deltaBaseCache (the lower applies)", async () => {
    const files = createInMemoryFilesApi();
    await createGitFilesBackend({ files, create: true });
    const config = (limit: string) =>
      `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tdeltaBaseCacheLimit = ${limit}\n`;
    await writeConfig(files, config("64m"));
    const capped = await createGitFilesBackend({ files, memory: SMALL_HOST_MEMORY_PROFILE });
    expect(capped.packs.baseCache?.limit).toBe(16 * MiB);
    expect(capped.memory).toBe(SMALL_HOST_MEMORY_PROFILE);
    await writeConfig(files, config("2m"));
    const lower = await createGitFilesBackend({ files, memory: SMALL_HOST_MEMORY_PROFILE });
    expect(lower.packs.baseCache?.limit).toBe(2 * MiB);
    await writeConfig(files, config("64m"));
    const unprofiled = await createGitFilesBackend({ files });
    expect(unprofiled.packs.baseCache?.limit).toBe(64 * MiB);
    expect(unprofiled.memory).toBeUndefined();
  });

  it("keeps today's default without a profile", async () => {
    const b = await createGitFilesBackend({ files: createInMemoryFilesApi(), create: true });
    expect(b.packs.baseCache?.limit).toBe(96 * MiB);
  });
});

describe("bundling and repacking large deltified blobs under a profile", () => {
  it("stays within each budget, and every blob reads back the same", async () => {
    const data = versions(24, 256 * KiB);
    const source = await createGitFilesBackend({
      files: createInMemoryFilesApi(),
      create: true,
      memory: PROFILE,
    });
    const ids: string[] = [];
    for (const d of data) ids.push(await source.history.blobs.store([d]));
    const listed = ids.map((id) => ({ id, path: "data.txt" }));
    const total = data.reduce((n, d) => n + d.length, 0);

    // a bundle's pack, as the FSM writes it: delta search over loose objects
    const bundleStats: PackMemoryStats = {};
    const pack = await collect(
      writePack(source.objects, listed, {
        packs: source.packs,
        deltaSearch: true,
        memory: source.memory,
        memoryStats: bundleStats,
      }),
    );
    expect(pack.length).toBeLessThan(total / 4);
    expect(bundleStats.windowPeakBytes).toBeGreaterThan(0);
    expect(bundleStats.windowPeakBytes).toBeLessThanOrEqual((PROFILE.deltaWindow as number) + OVER);
    expect(bundleStats.deltaCachePeakBytes).toBeLessThanOrEqual(PROFILE.deltaCache as number);

    // installed into another repository opened with the profile
    const target = await createGitFilesBackend({
      files: createInMemoryFilesApi(),
      create: true,
      memory: PROFILE,
    });
    const installStats: PackMemoryStats = {};
    const installed = await target.packs.install(chunked(pack), { memoryStats: installStats });
    expect(installed.count).toBe(ids.length);
    expect(installStats.resolvedBasePeakBytes).toBeLessThanOrEqual(
      (PROFILE.resolvedBaseCache as number) + OVER,
    );
    expect(installStats.deltaStashPeakBytes).toBeLessThanOrEqual(
      (PROFILE.deltaStash as number) + MiB,
    );

    const readAll = async () => {
      for (let i = ids.length - 1; i >= 0; i--) {
        const content = await target.history.blobs.load(ids[i] as string);
        if (!content) throw new Error(`missing v${i}`);
        const got = await collect(content);
        expect(Buffer.from(got).equals(Buffer.from(data[i] as Uint8Array)), `v${i}`).toBe(true);
      }
    };
    await readAll();
    expect(target.packs.baseCache?.peakBytes).toBeGreaterThan(0);
    expect(target.packs.baseCache?.peakBytes).toBeLessThanOrEqual(PROFILE.deltaBaseCache as number);

    // repack -a -d -f in the target: the search runs again, under the backend's profile. A
    // commit on main makes the blobs reachable.
    const tree = await target.history.trees.store(
      ids.map((id, i) => ({ name: `v${String(i).padStart(2, "0")}.txt`, mode: 0o100644, id })),
    );
    const who = { name: "T", email: "t@t", timestamp: 1_700_000_000, tzOffset: "+0000" };
    const commit = await target.history.commits.store({
      tree,
      parents: [],
      author: who,
      committer: who,
      message: "versions\n",
    });
    await target.history.refs.set("refs/heads/main", commit);
    const repackStats: PackMemoryStats = {};
    const result = await repack({
      ...target,
      all: true,
      reuseDeltas: false,
      memoryStats: repackStats,
    });
    expect(result?.objectCount).toBe(ids.length + 2);
    expect(repackStats.windowPeakBytes).toBeGreaterThan(0);
    expect(repackStats.windowPeakBytes).toBeLessThanOrEqual((PROFILE.deltaWindow as number) + OVER);
    await readAll();
    expect(target.packs.baseCache?.peakBytes).toBeLessThanOrEqual(PROFILE.deltaBaseCache as number);
  });
});

describe("packDeltaSearch with a profile", () => {
  it("caps pack.windowMemory and pack.deltaCacheSize; explicit options win; false stays off", () => {
    const profile = { deltaWindow: 16 * MiB, deltaCache: 8 * MiB };
    const W = { writeReverseIndex: true };
    expect(packDeltaSearch({ ...W, windowMemory: 4 * MiB }, true, profile)).toEqual({
      windowMemory: 4 * MiB,
      deltaCacheSize: 8 * MiB,
    });
    // 0 in the config is no limit: the profile's applies
    expect(packDeltaSearch({ ...W, windowMemory: 0, deltaCacheSize: 0 }, true, profile)).toEqual({
      windowMemory: 16 * MiB,
      deltaCacheSize: 8 * MiB,
    });
    expect(packDeltaSearch(W, { windowMemory: 64 * MiB, window: 5 }, profile)).toEqual({
      windowMemory: 64 * MiB,
      deltaCacheSize: 8 * MiB,
      window: 5,
    });
    expect(packDeltaSearch(W, false, profile)).toBe(false);
    expect(packDeltaSearch(W, undefined)).toBe(true);
  });
});

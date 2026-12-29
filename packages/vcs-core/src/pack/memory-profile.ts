/**
 * A memory profile: one option bag bounding what the pack code holds in memory, for hosts with
 * little of it (a Durable Object has 128 MB). Every field is optional; a field left out keeps
 * the default of the option it stands for, so no profile at all behaves as before.
 *
 * ```ts
 * const backend = await createGitFilesBackend({ files, gitDir, memory: SMALL_HOST_MEMORY_PROFILE });
 * const pack = writePack(objects, listed, { deltaSearch: true, memory: SMALL_HOST_MEMORY_PROFILE });
 * await installPack(files, packDir, stream, { memory: SMALL_HOST_MEMORY_PROFILE });
 * ```
 *
 * The profile is a ceiling: an option given explicitly (`baseCacheBytes`, `deltaSearch`'s
 * `windowMemory`, `bigFileThreshold`, ...) wins over it, and a repository's own config
 * (`core.deltaBaseCacheLimit`, `pack.windowMemory`, ...) applies only where it is lower.
 *
 * What is not covered: an object that must be held whole (a commit, a tree, a delta's result)
 * up to `maxObjectSize`, a pack's index, and the records a listing keeps per object.
 */
export interface MemoryProfile {
  /**
   * Bytes of resolved delta bases a pack set keeps across reads (`OpenPackSetOptions.
   * baseCacheBytes`, git's core.deltaBaseCacheLimit). Default 96 MiB.
   */
  deltaBaseCache?: number;
  /**
   * Bytes of pack files kept in the window cache packs are read through (64 KiB windows).
   * Default 32 MiB. Packs opened with one limit share one cache of it.
   */
  packWindows?: number;
  /**
   * Keep the newest delta base even when it alone is over `deltaBaseCache` (git's
   * add_delta_base_cache). Default true; false drops such a base once used, so the cache never
   * holds more than its limit.
   */
  keepOversizedBase?: boolean;
  /**
   * Bytes the delta search window may hold, objects and their indexes (`DeltaSearchOptions.
   * windowMemory`, git's pack.windowMemory). The window holds one object over it, as git's.
   * Default 256 MiB.
   */
  deltaWindow?: number;
  /** Bytes of computed deltas kept until written (`DeltaSearchOptions.deltaCacheSize`). Default 16 MiB. */
  deltaCache?: number;
  /**
   * Blobs larger than this are written whole and never delta-searched (`WritePackOptions.
   * bigFileThreshold`, git's core.bigFileThreshold), which also caps the objects the window
   * holds. Default 50 MiB.
   */
  bigFileThreshold?: number;
  /**
   * Bytes of resolved bases index-pack keeps while it resolves deltas (`InstallPackOptions.
   * baseCacheBytes`, 32 MiB by default) and unpack-objects keeps as delta bases (16 MiB). The
   * delta chain being resolved stays whatever its size.
   */
  resolvedBaseCache?: number;
  /**
   * Bytes of inflated delta data index-pack keeps from its first pass
   * (`InstallPackOptions.deltaStashBytes`), allocated in 1 MiB slabs. Default 32 MiB.
   */
  deltaStash?: number;
  /**
   * Largest object held whole (`maxObjectSize` of the readers and of index-pack): a delta's
   * instructions or result, a commit, tree or tag, a blob read as a delta's base. A whole blob
   * read on its own streams and is not limited. Default 1 GiB.
   */
  maxObjectSize?: number;
}

const MiB = 2 ** 20;

/**
 * The profile for hosts of 128 MB (Cloudflare Durable Objects): 16 MiB caches and delta
 * window, blobs over 1 MiB never delta-searched, no oversized delta base kept, objects held
 * whole up to 32 MiB, 8 MiB of pack windows. Its budgets add up to 72 MiB, never all used by
 * one operation, leaving room for the listing and the host's own memory.
 */
export const SMALL_HOST_MEMORY_PROFILE: Readonly<Required<MemoryProfile>> = Object.freeze({
  deltaBaseCache: 16 * MiB,
  packWindows: 8 * MiB,
  keepOversizedBase: false,
  deltaWindow: 16 * MiB,
  deltaCache: 8 * MiB,
  bigFileThreshold: 1 * MiB,
  resolvedBaseCache: 16 * MiB,
  deltaStash: 8 * MiB,
  maxObjectSize: 32 * MiB,
});

/**
 * Peaks a pack operation reached, by its own accounting, filled in by the operation it is
 * given to (`WritePackOptions.memoryStats`, `InstallPackOptions.memoryStats`): for hosts
 * measuring their profile, and for tests.
 */
export interface PackMemoryStats {
  /** writePack: bytes the delta search window held at most, objects and indexes */
  windowPeakBytes?: number;
  /** writePack: bytes of computed deltas kept at most */
  deltaCachePeakBytes?: number;
  /** installPack: bytes of resolved bases (the delta chain included) held at most */
  resolvedBasePeakBytes?: number;
  /** installPack: bytes of slabs the delta stash allocated */
  deltaStashPeakBytes?: number;
}

/**
 * A limit under a profile: the explicit value when given, else the lower of the
 * configured value and the profile's.
 */
export function profiledLimit(
  explicit: number | undefined,
  profile: number | undefined,
  configured?: number,
): number | undefined {
  if (explicit !== undefined) return explicit;
  if (profile === undefined) return configured;
  if (configured === undefined) return profile;
  return Math.min(profile, configured);
}

/**
 * Reading objects from one installed pack, as git's packfile.c and JGit's Pack do:
 *
 *  - open: the whole `.idx` (v2, or v1) is read and checked as git's check_packed_git_idx
 *    checks it — magic and version, monotonic fan-out, a length that fits its tables — and the
 *    pack's trailer must be the pack checksum the idx records (an idx of another pack with the
 *    same object count passes every other check). Its own SHA-1 and the structure of every
 *    entry (git's verify_pack_index) are checked only when asked (`verifyIndex`: fsck and
 *    verify-pack paths, an idx just written);
 *  - lookup: fan-out range, then binary search over the sorted ids. A bucket's ids are checked
 *    (sorted, inside the bucket) the first time a lookup searches it, and a 64-bit offset index
 *    when it is read, so a corrupt idx fails with `PackError`, not with wrong data;
 *  - a small entry (an object or a delta of at most 64 KiB) is read from the 64 KiB pack window
 *    holding its start, without looking up where it ends: the one-pass inflater
 *    (`inflateWhole`) stops at the end of its zlib stream, as git's unpack_entry does (an entry
 *    running past the window is read again from the window's tail and the next window). The
 *    windows are kept per pack and found synchronously, so reading an entry whose window is
 *    loaded awaits nothing;
 *  - a larger entry ends where the next one starts in pack order (git's reverse index, built
 *    lazily); it is read with two ranged reads: its header, then exactly its data;
 *  - a declared size above what zlib can expand the entry's compressed bytes to (~1032:1;
 *    checked for entries read with their extent, small ones being at most 64 KiB) is refused
 *    before anything is allocated, and so is a size above `maxObjectSize` for whatever must be
 *    held in memory: a delta's instructions, a delta's result, a commit, tree or tag (read whole
 *    by their readers) and a blob read as the base of a delta. A whole blob read on its own is
 *    never held (above 1 MiB it streams, as git's `open_istream` streams a blob above
 *    core.bigFileThreshold), so it may be of any size;
 *  - a whole object of at most 1 MiB read in one piece is inflated in one pass straight into its
 *    result and handed out whole (`GitObject.bytes`); larger ones stream from the inflater;
 *  - delta chains are walked down (iteratively) to a whole object or a cached one, then patched
 *    upwards with `applyGitDelta`, through a byte-bounded base cache (git's delta_base_cache):
 *    as git's unpack_entry, the bases on the way are cached (carved from the cache's slabs) and
 *    the object asked for is not, so it is handed over without a copy; when the budget holds
 *    fewer objects than the chain has steps, only checkpoints spread along the chain are
 *    cached, and the steps in between are written into two buffers of the read, in turn;
 *  - callers never receive a buffer the cache holds: a cached object asked for is copied;
 *  - a REF_DELTA base outside the pack resolves through `externalBase`, with the ids being
 *    resolved on this path (`visiting`), so a cycle across packs fails instead of recursing;
 *  - zlib and format errors raise `PackError`; storage errors pass through unchanged.
 */
import {
  CompressionError,
  createInflaterPool,
  InflateOverflowError,
  inflateWhole,
  type StreamInflater,
  TruncatedStreamError,
} from "@statewalker/vcs-utils/compression";
import { applyGitDelta, DeltaError } from "@statewalker/vcs-utils/diff";
import { type ObjectFormat, SHA1_OBJECT_FORMAT } from "@statewalker/vcs-utils/hash";
import { CRC32, crc32 as crc32Of } from "@statewalker/vcs-utils/hash/crc32";
import { bytesToHex } from "@statewalker/vcs-utils/hash/utils";
import { allocBytes } from "@statewalker/vcs-utils/streams";
import type { FilesApi } from "../common/files/index.js";
import type { ObjectId } from "../common/id/index.js";
import { type GitObject, ObjectIdMismatchError } from "../history/objects/git-objects.js";
import type { ObjectTypeString } from "../history/objects/object-types.js";
import { PackError } from "./index-pack.js";
import { DEFAULT_PACK_WINDOWS, type KeptEntries, keepEntries } from "./kept-entries.js";
import type { MemoryProfile } from "./memory-profile.js";
import {
  parseReverseIndex,
  ReverseIndexError,
  verifyReverseIndexFile,
} from "./pack-reverse-index.js";

/** Pack entry kinds: 1–4 whole objects (commit, tree, blob, tag), 6 OFS_DELTA, 7 REF_DELTA. */
export type PackedEntryKind = 1 | 2 | 3 | 4 | 6 | 7;

/** How `PackedEntry.raw` reads an entry. */
export interface RawEntryOptions {
  /** Read a long entry once, checking its CRC while it streams. Default false. */
  singlePass?: boolean;
}

/** An object's entry as stored in a pack, for reuse when writing another pack. */
export interface PackedEntry {
  kind: PackedEntryKind;
  /** The size in the entry header: the object's, or the delta data's. */
  size: number;
  /** A delta's base (an OFS_DELTA's base resolved through the idx). */
  baseId?: ObjectId;
  /** CRC-32 of the whole entry (header and compressed data), from the idx. */
  crc32: number;
  /**
   * The length of the bytes `raw()` yields (the compressed data after the entry header), when
   * the pack knows it: what a size-limited writer measures a reused entry by before copying it
   * (git's write_reuse_object, `datalen` from the reverse index).
   */
  rawLength?: number;
  /**
   * The entry's compressed data (its zlib stream, without the entry header). The CRC of the
   * whole entry is checked in a first pass, before any byte is yielded (a mismatch throws
   * `PackError` from the first `next()`), and again while streaming, in case the file changed.
   * This reads the entry twice, which doubles the I/O for large reused entries: with
   * `singlePass` a long entry is read once, its CRC checked as it streams and its last chunk held
   * back until the CRC matched (an entry given to its end is sound; a corrupt one ends with the
   * `PackError` after some of its bytes). For a writer whose output is dropped on any error.
   */
  raw(options?: RawEntryOptions): AsyncIterable<Uint8Array>;
  /**
   * The bytes `raw()` yields, in one piece, for an entry short enough to be read through the
   * pack's windows (the CRC of the whole entry checked first, as `raw()` does): without a
   * promise when its windows are loaded. Absent for longer entries, which `raw()` streams.
   * The bytes may be a view into a cached window: read them before the next pack read.
   */
  data?(): Uint8Array | Promise<Uint8Array>;
}

/** One installed pack (`pack-<packId>.pack` and its `.idx`). */
export interface Pack {
  /** hex hash of the pack (its trailer, recorded in the idx): SHA-1, or SHA-256's 64 digits */
  readonly packId: string;
  /** The base name of its files (`PackFile.name`); `pack-<packId>` when absent ({@link packNameOf}). */
  readonly name?: string;
  /** objects in the pack */
  readonly count: number;
  /** The object format of its ids and checksums (SHA-1 when absent) */
  readonly objectFormat?: ObjectFormat;
  /** Whether the idx lists `id` (false also when its fan-out bucket is corrupt: `get` fails). */
  has(id: ObjectId): boolean;
  /** The ids in idx order (sorted). */
  ids(): Iterable<ObjectId>;
  /**
   * The ids starting with the lowercase hex `prefix`, in idx order: a binary search in the
   * idx (git's `find_short_packed_object`), none for a prefix that is not hex. Optional for
   * other implementations; `PackSet.listPrefix` filters `ids()` without it.
   */
  idsWithPrefix?(prefix: string): ObjectId[];
  /**
   * The object, or undefined if the pack does not hold `id`. With `verify`, the content is
   * re-hashed and its end throws `ObjectIdMismatchError` if it hashes to another id.
   */
  get(id: ObjectId, options?: { verify?: boolean }): Promise<GitObject | undefined>;
  /** The object's entry as stored, or undefined if the pack does not hold `id`. */
  entry(id: ObjectId): Promise<PackedEntry | undefined>;
}

/** A resolved object held by the base cache, or handed to a pack as an external base. */
export interface ResolvedObject {
  type: ObjectTypeString;
  data: Uint8Array;
}

/**
 * Resolves a REF_DELTA base that is not in the pack. `visiting` holds the ids being resolved on
 * this path (the base included): a lookup that reaches one of them again is a cycle.
 */
export type PackExternalBase = (
  id: ObjectId,
  visiting: ReadonlySet<ObjectId>,
) => Promise<ResolvedObject | undefined>;

/** Options of `get` used inside a pack set: the ids being resolved (cycle detection). */
export interface PackGetOptions {
  verify?: boolean;
  visiting?: ReadonlySet<ObjectId>;
}

export interface OpenPackOptions {
  /** Bytes of resolved delta bases kept across reads (git's core.deltaBaseCacheLimit). Default 96 MiB, as git's. */
  baseCacheBytes?: number;
  /** A cache shared with other packs (a pack set's); `baseCacheBytes` is then ignored. */
  baseCache?: DeltaBaseCache;
  /**
   * Limits for small hosts (`MemoryProfile`): `deltaBaseCache`, `keepOversizedBase` and
   * `maxObjectSize`, each used where the option of its own is not given.
   */
  memory?: MemoryProfile;
  /**
   * Largest object held in memory: a delta's instructions, a delta's result, a commit, tree or
   * tag, a blob read as a delta's base. A whole blob read on its own streams and is not limited.
   * Default 1 GiB.
   */
  maxObjectSize?: number;
  /** Resolves REF_DELTA bases outside the pack (another pack, a loose object). */
  externalBase?: PackExternalBase;
  /**
   * Check the whole idx at open, its own SHA-1 included (git's verify_pack_index, run by fsck
   * and verify-pack), as for an idx just written. Without it, open checks what git's
   * check_packed_git_idx checks (header, fan-out, length) and lookups check the rest as they
   * use it (`PackFile.verifyIndex` checks it all later).
   */
  verifyIndex?: boolean;
  /** The idx file's bytes, when the caller has read them already (not read again). */
  idxBytes?: Uint8Array;
  /**
   * Whether `loadReverseIndex` reads `pack-<id>.rev` (git's `pack.readReverseIndex`, default
   * true). Without it the pack order is always computed from the idx's offsets.
   */
  readReverseIndex?: boolean;
  /**
   * The repository's object format (default SHA-1): the width of the idx's ids and checksums,
   * of REF_DELTA bases and of the pack's trailer (git sizes them all by `rawsz`).
   */
  objectFormat?: ObjectFormat;
}

/** Counters, for tests and diagnostics. */
export interface PackStats {
  /** entry inflations performed */
  readonly inflations: number;
  /** bytes the base cache holds, by its accounting */
  readonly cachedBytes: number;
  /** bytes the base cache entries really hold (equal to `cachedBytes`) */
  readonly cachedEntriesBytes: number;
  /** the most bytes the base cache ever held */
  readonly peakCachedBytes: number;
  /** idx fan-out buckets whose ids were checked (by lookups, or all by `verifyIndex`) */
  readonly idxBucketsChecked: number;
  /** whether the whole idx was checked, its SHA-1 included */
  readonly idxVerified: boolean;
  /** ids compared by lookups (a second fan-out level keeps it to a few per lookup) */
  readonly idCompares: number;
}

/**
 * The base name of a pack's files in the pack directory: its `name`, else `pack-<packId>`.
 * Code naming a pack's `.keep`, `.mtimes`, `.promisor`… goes through this, never through
 * `pack-${packId}`: git reads packs of any name (`custom-<id>.pack`).
 */
export function packNameOf(pack: { readonly packId: string; readonly name?: string }): string {
  return pack.name ?? `pack-${pack.packId}`;
}

/** The base name of a pack's files: `dir/custom-<id>.pack` gives `custom-<id>`. */
export function packBaseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1).replace(/\.(?:pack|idx)$/, "");
}

/** A pack opened by `openPack`: `Pack`, plus its paths and counters. */
export interface PackFile extends Pack {
  /**
   * The base name of its files in the pack directory: `pack-<packId>` as git and ours write
   * them, or any other name git reads (`git pack-objects objects/pack/custom` writes
   * `custom-<id>.pack`). Its `.keep`, `.rev`, `.bitmap`, `.promisor`, `.mtimes` share it.
   */
  readonly name: string;
  readonly packPath: string;
  readonly idxPath: string;
  readonly stats: PackStats;
  get(id: ObjectId, options?: PackGetOptions): Promise<GitObject | undefined>;
  /**
   * `get`, without a promise when no I/O is needed (the entries are in loaded windows or the
   * base cache): the object or undefined, else a promise of it. Errors are thrown as `get`
   * rejects with them.
   */
  getNow(
    id: ObjectId,
    options?: PackGetOptions,
  ): GitObject | undefined | Promise<GitObject | undefined>;
  /**
   * The object's type and size from the entry headers alone, as git's packed_object_info
   * reads them: a whole entry's header, or a delta's target size (the start of its
   * instructions, inflated) and the type of the whole entry at the bottom of its chain (only
   * headers read on the way). Nothing is resolved or cached. Undefined when the pack holds no
   * entry for `id`, and when the headers cannot answer (a REF_DELTA base outside the pack, an
   * entry that cannot be read): the caller then reads the object (`get`), which reports any
   * error as it does.
   */
  header?(id: ObjectId): Promise<{ type: ObjectTypeString; size: number } | undefined>;
  /** `header`'s type alone: a delta's size is not read. */
  objectType?(id: ObjectId): Promise<ObjectTypeString | undefined>;
  /**
   * For a caller about to walk most of the history in the pack: reads the pack once, in pack
   * order, and keeps the entries' headers and the small commits, trees and tags (as they are stored),
   * which the reads that follow take from memory. They are held in the window cache, within
   * `limit` bytes of it (default: seven eighths of its limit), and go as any window once others
   * are read. Entries over 1 MiB are not read through. Resolves to the bytes held for this pack
   * (0: a pack with more entries than the limit has room for, or one that cannot be read, whose
   * errors are left to the reads).
   */
  preload?(limit?: number): Promise<number>;
  /** Drops this pack's objects from the base cache. */
  close(): void;
  /**
   * Checks the whole idx, its own SHA-1 included (git's verify_pack_index, as fsck and
   * verify-pack run it): rejects with `PackError` if it is corrupt.
   */
  verifyIndex(): Promise<void>;
  /**
   * For each entry in pack order (by offset), its position in the idx: git's reverse index
   * (`.rev`), computed from the idx's offsets. A pack bitmap's bit positions are pack order.
   */
  packOrder(): Uint32Array;
  /**
   * Reads the pack's `.rev` file (git's load_pack_revindex), so `packOrder` takes the pack
   * order from it instead of sorting the idx's offsets; once per pack, before `packOrder` is
   * first asked. "absent" when there is none (or reading reverse indexes is off), "loaded"
   * when it is used, else git's error line (`reverse-index file ... is corrupt`, ...): the
   * order is then computed, as git falls back to create_pack_revindex_in_memory. A file whose
   * positions do not follow the idx's offsets is refused too (git would trust it).
   */
  loadReverseIndex?(): Promise<"absent" | "loaded" | string>;
  /**
   * fsck's verify_pack_revindex: undefined when the pack has no `.rev`, or when it matches
   * the order computed from the idx and its checksum holds; else git's error lines.
   */
  verifyReverseIndex?(): Promise<string[] | undefined>;
  /** The id at position `i` of the idx (sorted order). */
  idAt(i: number): ObjectId;
  /** The idx position of `id`, -1 when the pack does not hold it. */
  indexOf(id: ObjectId): number;
  /** The pack offset of the entry at idx position `i`. */
  offsetAt(i: number): number;
}

const TYPES: (ObjectTypeString | undefined)[] = [undefined, "commit", "tree", "blob", "tag"];
const BLOB = 3;
const OFS_DELTA = 6;
const REF_DELTA = 7;
const IDX_MAGIC = 0xff744f63;
/** inflater input per push: real data stays small, a bomb yields at most ~16 MiB per push */
const SLICE = 16 * 1024;
/** git's deepest --depth */
const MAX_CHAIN = 4095;
/** zlib expands at most ~1032:1 */
const MAX_EXPANSION = 1032;
const enc = new TextEncoder();
const hex = bytesToHex;

async function readAll(
  files: FilesApi,
  path: string,
  start?: number,
  length?: number,
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let n = 0;
  for await (const c of files.read(path, start === undefined ? undefined : { start, length })) {
    parts.push(c);
    n += c.length;
  }
  if (parts.length === 1) return parts[0] as Uint8Array;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Bytes of a pack read and kept at a time (JGit's WindowCache windows). */
const WINDOW = 64 * 1024;
/** The index of the window that holds a pack's kept entries (`PackFile.preload`). */
const KEPT = -1;
/** Ranges longer than this are read from the file as they stream, never kept. */
const WINDOWED_MAX = 4 * WINDOW;

/** A window of a pack held by the cache, and the pack's map of windows that lists it. */
interface PackWindow {
  readonly bytes: Uint8Array;
  /** the entries of the pack kept by `preload`, held as one more window (`KEPT`) */
  readonly kept?: KeptEntries;
  /** the bytes it counts for */
  readonly size: number;
  readonly owner: Map<number, PackWindow>;
  readonly index: number;
}

/**
 * Windows of pack files read before, most recently used last, shared by the packs of one limit
 * (bounded by `limit` bytes). A pack never changes once installed (its name is its
 * content's hash), so a window stays valid while its pack is open; reading an entry from
 * a window saves the file reads of its header and its data (git maps the pack instead).
 * Each pack keeps its loaded windows in its own map, by window index, so a read finds its
 * window synchronously; this cache orders them for eviction.
 */
class PackWindowCache {
  private readonly lru = new Set<PackWindow>();
  private held = 0;
  constructor(readonly limit: number) {}

  /** the most recently used window (reads mostly stay in one window: no reordering then) */
  private last: PackWindow | undefined;

  /** Marks `w` most recently used. */
  touch(w: PackWindow): void {
    if (w === this.last) return;
    this.last = w;
    this.lru.delete(w);
    this.lru.add(w);
  }

  /** Adds a loaded window to `owner` (replacing one with the same index), evicting the oldest. */
  add(owner: Map<number, PackWindow>, index: number, bytes: Uint8Array, kept?: KeptEntries): void {
    const old = owner.get(index);
    if (old) this.remove(old);
    const w: PackWindow = { bytes, owner, index, size: kept?.bytes ?? bytes.length, kept };
    owner.set(index, w);
    this.lru.add(w);
    this.last = w;
    this.held += w.size;
    for (const x of this.lru) {
      if (this.held <= this.limit) break;
      this.remove(x);
    }
  }

  private remove(w: PackWindow): void {
    if (!this.lru.delete(w)) return;
    if (this.last === w) this.last = undefined;
    this.held -= w.size;
    if (w.owner.get(w.index) === w) w.owner.delete(w.index);
  }

  /** Forgets the windows of one pack (closed). */
  drop(owner: Map<number, PackWindow>): void {
    for (const w of [...owner.values()]) this.remove(w);
    owner.clear();
  }
}

/** The window caches, by limit: one for every pack without a profile, one per profile's limit. */
const windowCaches = new Map<number, PackWindowCache>();

function windowCacheOf(limit = DEFAULT_PACK_WINDOWS): PackWindowCache {
  let cache = windowCaches.get(limit);
  if (!cache) {
    cache = new PackWindowCache(limit);
    windowCaches.set(limit, cache);
  }
  return cache;
}

async function* once(b: Uint8Array): AsyncGenerator<Uint8Array> {
  yield b;
}

/**
 * The content of an object held whole: its one chunk, once (as `once`, without an async
 * generator per object read).
 */
class OnceContent implements AsyncIterableIterator<Uint8Array> {
  private data: Uint8Array | undefined;
  constructor(data: Uint8Array) {
    this.data = data;
  }
  [Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array> {
    return this;
  }
  next(): Promise<IteratorResult<Uint8Array>> {
    const data = this.data;
    if (data === undefined) return Promise.resolve({ done: true, value: undefined });
    this.data = undefined;
    return Promise.resolve({ done: false, value: data });
  }
  return(): Promise<IteratorResult<Uint8Array>> {
    this.data = undefined;
    return Promise.resolve({ done: true, value: undefined });
  }
}

/** Content whose read fails with `err` (a whole object whose stream is broken). */
function failing(err: unknown): AsyncIterable<Uint8Array> {
  let failed = false;
  return {
    [Symbol.asyncIterator]: () => ({
      next: async (): Promise<IteratorResult<Uint8Array>> => {
        if (failed) return { done: true, value: undefined };
        failed = true;
        throw err;
      },
      return: async (): Promise<IteratorResult<Uint8Array>> => {
        failed = true;
        return { done: true, value: undefined };
      },
    }),
  };
}

/**
 * Whole objects up to this size whose entry is read in one piece (at most `WINDOWED_MAX`
 * compressed bytes) are inflated in one call and handed out in memory (`GitObject.bytes`);
 * larger ones stream from the inflater.
 */
const WHOLE_MAX = 1024 * 1024;
/** Window bytes after an entry's start below which it is read across two windows. */
const OPEN_MIN = 64;
/**
 * Objects (and deltas) up to this size are read `open`, from their window, without the reverse
 * index; larger ones, whose compressed data can run past the next window, with their extent.
 */
const OPEN_MAX = WINDOW;
const EMPTY = new Uint8Array(0);

/** A copy for a caller (small ones share slabs: `allocBytes`). */
function copyOf(b: Uint8Array): Uint8Array {
  const out = allocBytes(b.length);
  out.set(b);
  return out;
}

/** Delta instructions are inflated here (grown as needed), then read once. */
const deltaScratch = new Uint8Array(OPEN_MAX);

/** An entry of the delta base cache: its key, the map (of its scope) that lists it, LRU links. */
interface CachedBase<K> {
  readonly key: K;
  readonly value: ResolvedObject;
  readonly map: Map<K, CachedBase<K>>;
  /** the slab `value.data` was carved from (`DeltaBaseCache.alloc`), if any */
  readonly slab: Slab | undefined;
  prev: CachedBase<unknown> | undefined;
  next: CachedBase<unknown> | undefined;
  linked: boolean;
}

/** A slab of `DeltaBaseCache.alloc`: how many cached entries live in it. */
interface Slab {
  live: number;
}

/** git's default core.deltaBaseCacheLimit. */
export const DEFAULT_DELTA_BASE_CACHE_LIMIT = 96 * 2 ** 20;

/** Bytes of a slab the cache carves small bases from. */
const SLAB_SIZE = 64 * 1024;
/** Largest base carved from a slab. */
const SLAB_MAX = 16 * 1024;
/** Budgets below this allocate every base on its own (a slab would take a large share). */
const SLABS_FROM = 16 * SLAB_SIZE;
/** V8 keeps typed arrays this small in its heap: such a buffer is never a slab view. */
const ON_HEAP_MAX = 64;

/** One pack's view of a shared `DeltaBaseCache`: entries keyed by pack offset. */
export interface DeltaBaseCacheScope {
  get(offset: number): ResolvedObject | undefined;
  put(offset: number, v: ResolvedObject): void;
  /** Drops this scope's entries. */
  drop(): void;
}

/**
 * A byte-bounded LRU of resolved objects, keyed by pack and offset (git's delta_base_cache).
 * One cache can serve every pack of a set, so the budget is the set's, not each pack's. A pack
 * reads it through its own `scope()` (numeric keys, no strings built per lookup); `get` and
 * `put` key entries by string (object ids, for unpacking).
 *
 * Bases a pack resolves are allocated by `alloc`: small ones are carved from 64 KiB slabs
 * (a fresh `Uint8Array` costs a backing store and garbage-collector bookkeeping, more than
 * applying a small delta). A slab is never reused, so a carved buffer is never overwritten
 * while anyone still reads it; the garbage collector frees a slab once nothing views it. The
 * budget counts what the entries really keep alive: a whole slab while any entry lives in it,
 * else each buffer's length.
 */
export class DeltaBaseCache {
  /** least recently used first */
  private head: CachedBase<unknown> | undefined;
  private tail: CachedBase<unknown> | undefined;
  private readonly byKey = new Map<string, CachedBase<string>>();
  private readonly slabs = new WeakMap<ArrayBufferLike, Slab>();
  private slab: ArrayBuffer | undefined;
  private slabUsed = 0;
  private held = 0;
  private peak = 0;
  private allocated = 0;
  private slabCount = 0;
  private hitCount = 0;
  private readonly keepOversized: boolean;
  /**
   * `options.keepOversized` (default true, git's add_delta_base_cache): the entry just added
   * stays even alone over `limit`. False drops an entry larger than `limit` instead (the caller
   * keeps using it), so the cache never holds more than `limit` (`MemoryProfile.keepOversizedBase`).
   */
  constructor(
    readonly limit: number,
    options: { keepOversized?: boolean } = {},
  ) {
    this.keepOversized = options.keepOversized ?? true;
  }
  /** bytes the cache holds, by its accounting */
  get bytes(): number {
    return this.held;
  }
  get peakBytes(): number {
    return this.peak;
  }
  /** buffers `alloc` created on their own (not carved from a slab), for tests */
  get ownAllocations(): number {
    return this.allocated;
  }
  /** slabs `alloc` created, for tests */
  get slabsCreated(): number {
    return this.slabCount;
  }
  /** lookups that found an entry, for tests */
  get hits(): number {
    return this.hitCount;
  }
  /** bytes the entries really keep alive, counted from the entries (tests check it equals `bytes`) */
  get entriesBytes(): number {
    let n = 0;
    const seen = new Set<Slab>();
    for (let e = this.head; e; e = e.next) {
      if (!e.slab) n += e.value.data.length;
      else if (!seen.has(e.slab)) {
        seen.add(e.slab);
        n += SLAB_SIZE;
      }
    }
    return n;
  }
  /** entries held, for tests */
  get size(): number {
    let n = 0;
    for (let e = this.head; e; e = e.next) n++;
    return n;
  }
  /**
   * A zeroed buffer for a base about to be `put`: a view into one of the cache's slabs when
   * small, else its own.
   */
  alloc(size: number): Uint8Array {
    if (size > SLAB_MAX || size <= ON_HEAP_MAX || this.limit < SLABS_FROM) {
      this.allocated++;
      return new Uint8Array(size);
    }
    if (!this.slab || this.slabUsed + size > SLAB_SIZE) {
      this.slab = new ArrayBuffer(SLAB_SIZE);
      this.slabs.set(this.slab, { live: 0 });
      this.slabUsed = 0;
      this.slabCount++;
    }
    const out = new Uint8Array(this.slab, this.slabUsed, size);
    this.slabUsed += (size + 7) & ~7;
    return out;
  }
  get(key: string): ResolvedObject | undefined {
    return this.find(this.byKey, key);
  }
  put(key: string, v: ResolvedObject): void {
    this.add(this.byKey, key, v);
  }
  /** Drops every string-keyed entry whose key starts with `prefix`. */
  drop(prefix: string): void {
    for (const [k, e] of [...this.byKey]) if (k.startsWith(prefix)) this.remove(e);
  }
  /** A view keyed by pack offset, for one pack. */
  scope(): DeltaBaseCacheScope {
    const map = new Map<number, CachedBase<number>>();
    return {
      get: (offset) => this.find(map, offset),
      put: (offset, v) => this.add(map, offset, v),
      drop: () => {
        for (const e of [...map.values()]) this.remove(e);
      },
    };
  }

  private find<K>(map: Map<K, CachedBase<K>>, key: K): ResolvedObject | undefined {
    const e = map.get(key) as CachedBase<unknown> | undefined;
    if (!e) return undefined;
    this.hitCount++;
    if (e !== this.tail) {
      this.unlink(e);
      this.append(e);
    }
    return e.value;
  }
  private add<K>(map: Map<K, CachedBase<K>>, key: K, value: ResolvedObject): void {
    const length = value.data.length;
    if (map.has(key)) return;
    if (!this.keepOversized && length > this.limit) return;
    const slab =
      length > ON_HEAP_MAX && length <= SLAB_MAX ? this.slabs.get(value.data.buffer) : undefined;
    const e: CachedBase<K> = {
      key,
      value,
      map,
      slab,
      prev: undefined,
      next: undefined,
      linked: false,
    };
    map.set(key, e);
    this.append(e as CachedBase<unknown>);
    if (!slab) this.held += length;
    else if (slab.live++ === 0) this.held += SLAB_SIZE;
    // As git's add_delta_base_cache: the others are evicted, least recently used first, until
    // the cache is within its limit, and the entry just added always stays, even alone over
    // the limit (a limit of 0 keeps the most recent base, a large base is kept alone).
    while (this.held > this.limit && this.head && this.head !== e) this.remove(this.head);
    if (this.held > this.peak) this.peak = this.held;
  }
  private remove<K>(e: CachedBase<K>): void {
    if (!e.linked) return;
    this.unlink(e as CachedBase<unknown>);
    if (!e.slab) this.held -= e.value.data.length;
    else if (--e.slab.live === 0) this.held -= SLAB_SIZE;
    if (e.map.get(e.key) === e) e.map.delete(e.key);
  }
  private append(e: CachedBase<unknown>): void {
    e.prev = this.tail;
    e.next = undefined;
    if (this.tail) this.tail.next = e;
    else this.head = e;
    this.tail = e;
    e.linked = true;
  }
  private unlink(e: CachedBase<unknown>): void {
    if (e.prev) e.prev.next = e.next;
    else this.head = e.next;
    if (e.next) e.next.prev = e.prev;
    else this.tail = e.prev;
    e.prev = undefined;
    e.next = undefined;
    e.linked = false;
  }
}

/** An entry's header and, for a small entry, its compressed data (the bytes after the header). */
interface LoadedEntry {
  e: EntryHead;
  data?: Uint8Array;
  /**
   * `data` runs past the entry's end: to the end of the window holding its start (1), or of the
   * next window (2); the inflater finds where the entry ends. Absent: `data` is the entry's.
   */
  open?: 1 | 2;
}

interface EntryHead {
  offset: number;
  kind: number;
  size: number;
  dataStart: number;
  end: number;
  baseOffset: number | undefined;
  baseId: ObjectId | undefined;
}

/** What a delta resolution waits for (`Resolution.wait`). */
const WAIT_NONE = 0;
/** the entry at `cur` (read from the pack) */
const WAIT_ENTRY = 1;
/** the data of the whole object at `cur` (`loaded`), the base of the chain */
const WAIT_BASE = 2;
/** a REF_DELTA base outside the pack */
const WAIT_EXTERNAL = 3;
/** the instructions of the delta at step `k` of the walk up */
const WAIT_DELTA = 4;

/** Scratch buffers of a pack up to this size are kept between reads. */
const SCRATCH_KEEP = 1024 * 1024;

/** The state of one delta resolution, advanced by `advance` (synchronously while it can). */
interface Resolution {
  /** the delta asked for */
  readonly offset: number;
  readonly id: ObjectId;
  /** the ids the caller is resolving (cycle detection across packs), `id` excluded */
  readonly visiting: ReadonlySet<ObjectId> | undefined;
  /** the entry at `offset`, loaded by the caller (used once) */
  first: LoadedEntry | undefined;
  /** the deltas walked down, the one asked for first */
  chain: LoadedEntry[];
  /** offsets visited, from the first REF_DELTA step on */
  seen: Set<number> | undefined;
  /** the entry the walk down is at */
  cur: number;
  wait: number;
  /** the entry at `cur`, when loaded */
  loaded: LoadedEntry | undefined;
  base: ResolvedObject | undefined;
  /** the step of the walk up (-2 before it starts) */
  k: number;
  /** the result so far on the way up */
  data: Uint8Array;
  /** every `stride`-th step is cached */
  stride: number;
  /** the inflated instructions of step `k`, when awaited */
  delta: Uint8Array | undefined;
}

/** The validated `.idx`: accessors over its bytes. */
interface IdxTable {
  version: 1 | 2;
  count: number;
  packId: string;
  idAt(i: number): Uint8Array;
  offsetOf(i: number): number;
  /** the entry's CRC-32 (v2 only) */
  crcOf(i: number): number | undefined;
  /** The position of `id`, -1 if absent; `PackError` if its fan-out bucket is corrupt. */
  find(id: ObjectId): number;
  /** The positions of the ids starting with the hex `prefix`, in order. */
  withPrefix(prefix: string): number[];
  /** Checks the whole idx (git's verify_pack_index); `PackError` if it is corrupt. */
  verify(): Promise<void>;
  /** The checks run so far, and the ids lookups compared. */
  checks(): { bucketsChecked: number; verified: boolean; compares: number };
}

/** Idx files listing this many objects get a second fan-out level (`parseIdx`). */
const SUB_FANOUT_FROM = 4096;

/**
 * The byte each pair of lowercase hex digits stands for, indexed by the two char codes
 * (`hi << 8 | lo`); -1 for any other pair. One lookup per byte: parsing ids is a large part of a
 * lookup.
 */
const HEX_PAIR: Int16Array = (() => {
  const table = new Int16Array(65536).fill(-1);
  const digits = "0123456789abcdef";
  for (let a = 0; a < 16; a++)
    for (let b = 0; b < 16; b++)
      table[(digits.charCodeAt(a) << 8) | digits.charCodeAt(b)] = a * 16 + b;
  return table;
})();
/** One lowercase hex digit's value by char code; -1 for any other code (prefix searches). */
const HEX_VALUE = new Int8Array(128).fill(-1);
for (let c = 0; c < 10; c++) HEX_VALUE[48 + c] = c;
for (let c = 0; c < 6; c++) HEX_VALUE[97 + c] = 10 + c;
/** The id being looked up, as bytes (lookups are synchronous: one buffer serves all). */
const idKey = new Uint8Array(32);

/** How a pack's entries read their bytes: one per pack, whatever the number of entries. */
interface EntryReader {
  files: FilesApi;
  packPath: string;
  /** The bytes, when the window holding them is loaded */
  peekRange(start: number, length: number): Uint8Array | undefined;
  readRangeAll(start: number, length: number): Promise<Uint8Array>;
}

/**
 * An entry as `PackFile.entry` gives it. A writer keeps one per object it packs, so it is a few
 * fields and no closure of its own (statewalker/webrun-vcs#998: closures took 1 KB per object).
 */
class StoredEntry implements PackedEntry {
  readonly kind: PackedEntryKind;
  readonly size: number;
  readonly rawLength: number;
  private readonly offset: number;
  private readonly headLength: number;

  constructor(
    private readonly reader: EntryReader,
    private readonly id: ObjectId,
    head: EntryHead,
    readonly baseId: ObjectId | undefined,
    readonly crc32: number,
  ) {
    this.kind = head.kind as PackedEntryKind;
    this.size = head.size;
    this.rawLength = head.end - head.dataStart;
    this.offset = head.offset;
    this.headLength = head.dataStart - head.offset;
  }

  /** The whole entry's length, header included. */
  private get span(): number {
    return this.headLength + this.rawLength;
  }

  get data(): (() => Uint8Array | Promise<Uint8Array>) | undefined {
    return this.span <= WINDOWED_MAX ? this.windowed : undefined;
  }

  private windowed(): Uint8Array | Promise<Uint8Array> {
    const { offset, span, reader } = this;
    const now = reader.peekRange(offset, span);
    return now
      ? this.checked(now)
      : reader.readRangeAll(offset, span).then((bytes) => this.checked(bytes));
  }

  /** The entry's bytes from the windows, CRC-checked; its data after the header. */
  private checked(bytes: Uint8Array): Uint8Array {
    if (bytes.length !== this.span) throw this.truncated();
    if (crc32Of(bytes) !== this.crc32) throw this.corrupt();
    return bytes.subarray(this.headLength);
  }

  private truncated(): PackError {
    return new PackError(`${this.reader.packPath}: entry at ${this.offset} truncated`);
  }

  private corrupt(): PackError {
    return new PackError(
      `${this.reader.packPath}: entry ${this.id} at ${this.offset} does not match its idx CRC (corrupt)`,
    );
  }

  async *raw(options: RawEntryOptions = {}): AsyncGenerator<Uint8Array> {
    // Two passes, as JGit's copyAsIs validates before copying: the CRC of the whole entry
    // is checked before a byte is yielded, then again while streaming (the file could
    // change in between). Entries are compressed and usually small: those read through
    // the windows are checked once there (`data()`). `singlePass` leaves the first pass out.
    const { offset, span, reader } = this;
    if (span <= WINDOWED_MAX) {
      yield (await this.windowed()).slice();
      return;
    }
    const check = (crc: CRC32, length: number) => {
      if (length !== span) throw this.truncated();
      if (crc.getValue() !== this.crc32) throw this.corrupt();
    };
    const range = { start: offset, length: span };
    let read = 0;
    if (!options.singlePass) {
      const first = new CRC32();
      for await (const c of reader.files.read(reader.packPath, range)) {
        first.update(c);
        read += c.length;
      }
      check(first, read);
      read = 0;
    }
    const crc = new CRC32();
    for await (const c of reader.files.read(reader.packPath, range)) {
      crc.update(c);
      const from = Math.max(0, this.headLength - read);
      read += c.length;
      // checked before the chunk that completes the entry is given
      if (read >= span) check(crc, read);
      if (from < c.length) yield c.subarray(from);
    }
    if (read < span) throw this.truncated();
  }
}

/**
 * Writes the `2 * raw`-digit lowercase hex `id` into `out` as `raw` bytes (20 SHA-1, 32
 * SHA-256); false if it is not an id of that length.
 */
function parseId(id: unknown, out: Uint8Array, raw: number): boolean {
  if (typeof id !== "string" || id.length !== 2 * raw) return false;
  let bad = 0;
  for (let k = 0; k < raw; k++) {
    const hi = id.charCodeAt(2 * k);
    const lo = id.charCodeAt(2 * k + 1);
    // a code above 255 is no hex digit: it lands on a pair that is not one either
    const v = (HEX_PAIR[((hi << 8) | lo) & 0xffff] as number) | ((hi | lo) >> 8 ? -1 : 0);
    bad |= v;
    out[k] = v;
  }
  return bad >= 0;
}

/**
 * Parses an `.idx` v2 or v1 with git's check_packed_git_idx: magic and version, a monotonic
 * fan-out, and a length that fits the tables (a v2 idx holds up to one 64-bit offset per
 * object, in whole 8-byte entries). The rest is checked when used, so a corrupt idx fails with `PackError`,
 * never with wrong data or a read outside it: a fan-out bucket's ids are checked (sorted,
 * inside the bucket) the first time a lookup searches it, a 64-bit offset index when it is
 * read. `verify` checks everything at once (git's verify_pack_index), the idx's own hash
 * included. Ids and the two trailing checksums are `format.rawLength` bytes.
 */
function parseIdx(idx: Uint8Array, idxPath: string, format: ObjectFormat): IdxTable {
  const raw = format.rawLength;
  if (idx.length < 1024 + 2 * raw) throw new PackError(`${idxPath}: idx too short`);
  const iv = new DataView(idx.buffer, idx.byteOffset, idx.byteLength);
  const v2 = iv.getUint32(0) === IDX_MAGIC;
  if (v2 && iv.getUint32(4) !== 2)
    throw new PackError(`${idxPath}: unsupported idx version ${iv.getUint32(4)}`);
  const fanAt = v2 ? 8 : 0;
  const fan = (b: number) => iv.getUint32(fanAt + b * 4);
  let prev = 0;
  for (let i = 0; i < 256; i++) {
    const f = fan(i);
    if (f < prev) throw new PackError(`${idxPath}: fan-out not monotonic`);
    prev = f;
  }
  const n = prev;
  // layout: v2 ids | crcs | offsets | large offsets; v1 (offset, id) records
  const idsAt = v2 ? 8 + 1024 : 1024 + 4;
  const idStride = v2 ? raw : raw + 4;
  const crcAt = 8 + 1024 + n * raw;
  const offAt = v2 ? crcAt + n * 4 : 1024;
  const offStride = v2 ? 4 : raw + 4;
  const largeAt = v2 ? offAt + n * 4 : 0;
  /** 64-bit offsets the idx holds, by its length */
  let large = 0;
  if (v2) {
    if (idx.length < largeAt + 2 * raw) throw new PackError(`${idxPath}: idx truncated`);
    const extra = idx.length - largeAt - 2 * raw;
    // git allows n - 1 (the first entry, at offset 12, is never one); one per entry here
    if (extra % 8 !== 0 || extra > n * 8)
      throw new PackError(`${idxPath}: idx length does not match its tables`);
    large = extra / 8;
  } else if (idx.length !== 1024 + n * (raw + 4) + 2 * raw) {
    throw new PackError(`${idxPath}: idx length does not match its object count`);
  }
  const packId = hex(idx.subarray(idx.length - 2 * raw, idx.length - raw));

  /**
   * A second fan-out level, by the ids' second byte, built for each bucket as it is checked:
   * `sub[b * 257 + c]` is the first position in bucket `b` whose id's second byte is `c` or
   * more (`c` = 256: the bucket's end). A lookup then searches a few ids, not the bucket.
   * Small idx files (whose buckets are a few ids) do without it.
   */
  const sub = n >= SUB_FANOUT_FROM ? new Uint32Array(256 * 257) : undefined;
  /**
   * Checks the ids of fan-out bucket `b` (positions [from, to)): sorted, each starting with
   * `b`; and fills its second-level fan-out.
   */
  const checkBucket = (b: number, from: number, to: number): void => {
    const row = b * 257;
    let c2 = 0;
    for (let i = from; i < to; i++) {
      const at = idsAt + i * idStride;
      if (idx[at] !== b) throw new PackError(`${idxPath}: id ${i} is outside its fan-out bucket`);
      if (i > from) {
        let c = 0;
        for (let k = 1; k < raw && c === 0; k++)
          c = (idx[at + k] as number) - (idx[at - idStride + k] as number);
        if (c <= 0) throw new PackError(`${idxPath}: ids not strictly sorted at ${i}`);
      }
      if (sub) {
        const second = idx[at + 1] as number;
        while (c2 <= second) sub[row + c2++] = i;
      }
    }
    if (sub) while (c2 <= 256) sub[row + c2++] = to;
  };
  /** The buckets a lookup has searched (checked): 1 per bucket. */
  const checked = new Uint8Array(256);
  let bucketsChecked = 0;
  let verified = false;
  let compares = 0;
  /** The last id `find` looked up, and its position. */
  let lastId: string | undefined;
  let lastFound = -1;
  return {
    version: v2 ? 2 : 1,
    count: n,
    packId,
    idAt: (i) => idx.subarray(idsAt + i * idStride, idsAt + i * idStride + raw),
    offsetOf(i) {
      const v = iv.getUint32(offAt + i * offStride);
      if (!v2 || !(v & 0x80000000)) return v;
      const li = v & 0x7fffffff;
      if (li >= large)
        throw new PackError(`${idxPath}: entry ${i} points past the large-offset table`);
      return iv.getUint32(largeAt + li * 8) * 2 ** 32 + iv.getUint32(largeAt + li * 8 + 4);
    },
    crcOf: (i) => (v2 ? iv.getUint32(crcAt + i * 4) : undefined),
    find(id) {
      // a pack set asks `has` and then `get` for the same id: the second lookup is free
      if (id === lastId) return lastFound;
      const key = idKey;
      if (!parseId(id, key, raw)) return -1;
      const b = key[0] as number;
      if (checked[b] === 0) {
        checkBucket(b, b ? fan(b - 1) : 0, fan(b));
        checked[b] = 1;
        bucketsChecked++;
      }
      // the bucket's ids are checked: the second fan-out level narrows it to the second byte
      let lo: number;
      let hi: number;
      let from: number;
      if (sub) {
        const row = b * 257 + (key[1] as number);
        lo = sub[row] as number;
        hi = sub[row + 1] as number;
        from = 2;
      } else {
        lo = b ? fan(b - 1) : 0;
        hi = fan(b);
        from = 1;
      }
      let found = -1;
      while (lo < hi) {
        compares++;
        const mid = (lo + hi) >>> 1;
        const at = idsAt + mid * idStride;
        let c = 0;
        for (let k = from; k < raw && c === 0; k++) {
          c = (idx[at + k] as number) - (key[k] as number);
        }
        if (c === 0) {
          found = mid;
          break;
        }
        if (c < 0) lo = mid + 1;
        else hi = mid;
      }
      lastId = id;
      lastFound = found;
      return found;
    },
    withPrefix(prefix) {
      if (!/^[0-9a-f]*$/.test(prefix) || prefix.length > 2 * raw) return [];
      // the prefix as bytes, an odd last digit as the high nibble of its byte
      const key = new Uint8Array(raw);
      for (let i = 0; i < prefix.length; i++) {
        const v = HEX_VALUE[prefix.charCodeAt(i)] as number;
        key[i >> 1] |= i & 1 ? v : v << 4;
      }
      const whole = prefix.length >> 1;
      const odd = prefix.length & 1;
      /** <0, 0 or >0 as the id at `pos` sorts before, under or after the prefix */
      const cmp = (pos: number): number => {
        const at = idsAt + pos * idStride;
        for (let k = 0; k < whole; k++) {
          const c = (idx[at + k] as number) - (key[k] as number);
          if (c !== 0) return c;
        }
        if (odd) return ((idx[at + whole] as number) & 0xf0) - (key[whole] as number);
        return 0;
      };
      let lo = 0;
      let hi = n;
      let firstBucket = 0;
      let lastBucket = 255;
      if (prefix.length >= 2) {
        firstBucket = lastBucket = key[0] as number;
      } else if (prefix.length === 1) {
        firstBucket = key[0] as number;
        lastBucket = firstBucket | 0x0f;
      }
      lo = firstBucket ? fan(firstBucket - 1) : 0;
      hi = fan(lastBucket);
      for (let b = firstBucket; b <= lastBucket; b++) {
        if (checked[b] === 0) {
          checkBucket(b, b ? fan(b - 1) : 0, fan(b));
          checked[b] = 1;
          bucketsChecked++;
        }
      }
      const end = hi;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (cmp(mid) < 0) lo = mid + 1;
        else hi = mid;
      }
      const out: number[] = [];
      for (let i = lo; i < end && cmp(i) === 0; i++) out.push(i);
      return out;
    },
    async verify() {
      // git's verify_pack_index: the idx's own hash, then every entry
      const sum = await format.digest(idx.subarray(0, idx.length - raw));
      if (hex(sum) !== hex(idx.subarray(idx.length - raw)))
        throw new PackError(`${idxPath}: idx checksum mismatch`);
      if (v2) {
        let held = 0;
        for (let i = 0; i < n; i++) {
          const v = iv.getUint32(offAt + i * 4);
          if (!(v & 0x80000000)) continue;
          held++;
          if ((v & 0x7fffffff) >= large)
            throw new PackError(`${idxPath}: entry ${i} points past the large-offset table`);
        }
        if (held !== large) throw new PackError(`${idxPath}: idx length does not match its tables`);
      }
      for (let b = 0, from = 0; b < 256; b++) {
        const to = fan(b);
        if (checked[b] === 0) {
          checkBucket(b, from, to);
          checked[b] = 1;
          bucketsChecked++;
        }
        from = to;
      }
      verified = true;
    },
    checks: () => ({ bucketsChecked, verified, compares }),
  };
}

/**
 * Opens one pack: reads and validates its idx and the pack's header and trailer. Refuses a
 * corrupt idx or a pack/idx mismatch with `PackError`.
 *
 * @example
 * ```typescript
 * const pack = await openPack(files, ".git/objects/pack/pack-1234….pack", ".git/objects/pack/pack-1234….idx");
 * const obj = await pack.get(id, { verify: true }); // { type, size, content } or undefined
 * ```
 */
export async function openPack(
  files: FilesApi,
  packPath: string,
  idxPath: string,
  options: OpenPackOptions = {},
): Promise<PackFile> {
  const memory = options.memory ?? {};
  const windows = windowCacheOf(memory.packWindows);
  const cache =
    options.baseCache ??
    new DeltaBaseCache(
      options.baseCacheBytes ?? memory.deltaBaseCache ?? DEFAULT_DELTA_BASE_CACHE_LIMIT,
      { keepOversized: memory.keepOversizedBase ?? true },
    );
  const cacheLimit = cache.limit;
  const maxObjectSize = options.maxObjectSize ?? memory.maxObjectSize ?? 2 ** 30;
  const format = options.objectFormat ?? SHA1_OBJECT_FORMAT;
  /** bytes of an id and of the trailer */
  const raw = format.rawLength;
  /** the longest entry header: a size of 10 bytes, then a REF_DELTA's base id */
  const headMax = 12 + raw;

  const idx = options.idxBytes ?? (await readAll(files, idxPath));
  // git's check_packed_git_idx; the rest of the idx is checked as lookups use it
  const t = parseIdx(idx, idxPath, format);
  if (options.verifyIndex) await t.verify();
  const n = t.count;
  const packId = t.packId;
  const stats = await files.stats(packPath);
  if (stats?.kind !== "file" || stats.size === undefined || stats.size < 32)
    throw new PackError(`${packPath}: missing or too short`);
  const packLen = stats.size;
  const trailer = hex(await readAll(files, packPath, packLen - raw, raw));
  if (trailer !== packId)
    throw new PackError(`${packPath}: trailer ${trailer} does not match the idx (${packId})`);
  const head = await readAll(files, packPath, 0, 12);
  const pv = new DataView(head.buffer, head.byteOffset, 12);
  if (pv.getUint32(0) !== 0x5041434b || ![2, 3].includes(pv.getUint32(4)))
    throw new PackError(`${packPath}: not a pack`);
  if (pv.getUint32(8) !== n)
    throw new PackError(`${packPath}: ${pv.getUint32(8)} objects, idx lists ${n}`);

  // git's reverse index: offsets in pack order and, for each, its position in the idx
  let sorted: Float64Array | undefined;
  let perm: Uint32Array | undefined;
  /**
   * Every entry's offset, in idx order (for the two tables below, each built once). A bad
   * offset (a large-offset index outside its table) is remembered: every later read that needs
   * an extent fails with the same `PackError` without reading the whole idx again.
   */
  let offsetsError: unknown;
  const allOffsets = (): Float64Array => {
    if (offsetsError) throw offsetsError;
    const o = new Float64Array(n);
    try {
      for (let i = 0; i < n; i++) o[i] = t.offsetOf(i);
    } catch (e) {
      offsetsError = e;
      throw e;
    }
    return o;
  };
  const revIndex = (): Float64Array => {
    if (!sorted) {
      const s = allOffsets();
      s.sort(); // numeric, without a comparator: a typed array's own sort
      sorted = s;
    }
    return sorted;
  };
  /** the `.rev` file's path */
  const revPath = `${packPath.replace(/\.pack$/, "")}.rev`;
  let revLoad: Promise<"absent" | "loaded" | string> | undefined;
  /** reads the `.rev` (see `PackFile.loadReverseIndex`) */
  const loadReverseIndex = (): Promise<"absent" | "loaded" | string> => {
    revLoad ??= (async () => {
      if (perm || options.readReverseIndex === false) return "absent";
      const st = await files.stats(revPath);
      if (st?.kind !== "file") return "absent";
      try {
        const order = parseReverseIndex(await readAll(files, revPath), n, revPath, {
          objectFormat: format,
        });
        // git trusts the positions; a wrong one would misplace every bitmap bit and entry
        // extent, so they must follow the offsets (which also makes them a permutation)
        let prev = -1;
        for (let p = 0; p < n; p++) {
          const i = order[p] as number;
          const off = i < n ? t.offsetOf(i) : -1;
          if (off <= prev)
            throw new ReverseIndexError(
              `reverse-index file ${revPath} does not follow the pack's offsets`,
            );
          prev = off;
        }
        perm ??= order;
        return "loaded";
      } catch (e) {
        if (e instanceof ReverseIndexError) return `error: ${e.message}`;
        return `error: failed to read ${revPath}`;
      }
    })();
    return revLoad;
  };
  /** For each entry in pack order, its position in the idx (built when first needed). */
  const permutation = (): Uint32Array => {
    if (!perm) {
      const offs = allOffsets();
      const order = new Uint32Array(n);
      for (let i = 0; i < n; i++) order[i] = i;
      order.sort((a, b) => (offs[a] as number) - (offs[b] as number));
      perm = order;
    }
    return perm;
  };
  /** first index in pack order whose offset is > (strict) or >= `offset` */
  const searchRev = (offset: number, strict: boolean): number => {
    const s = revIndex();
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const v = s[mid] as number;
      if (v < offset || (strict && v === offset)) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const endOf = (offset: number): number => {
    const k = searchRev(offset, true);
    return k < n ? ((sorted as Float64Array)[k] as number) : packLen - raw;
  };
  /** The idx position of the entry at `offset`, -1 if none starts there. */
  const indexAt = (offset: number): number => {
    const k = searchRev(offset, false);
    return k < n && (sorted as Float64Array)[k] === offset ? (permutation()[k] as number) : -1;
  };

  const pool = createInflaterPool();
  let inflations = 0;

  /** This pack's loaded windows (in the shared cache), and the loads in flight. */
  const loaded = new Map<number, PackWindow>();
  const loading = new Map<number, Promise<Uint8Array>>();
  /** Window `w` if it is loaded, marked used. */
  const peekWindow = (w: number): Uint8Array | undefined => {
    const hit = loaded.get(w);
    if (!hit) return undefined;
    windows.touch(hit);
    return hit.bytes;
  };
  /** Window `w`: loaded, or read once (concurrent reads share the load). */
  const loadWindow = (w: number): Promise<Uint8Array> => {
    const hit = peekWindow(w);
    if (hit) return Promise.resolve(hit);
    let pending = loading.get(w);
    if (!pending) {
      const from = w * WINDOW;
      // a storage may answer with a view of a larger chunk of its own: kept, the window would
      // hold all of it, whatever the cache counts
      pending = readAll(files, packPath, from, Math.min(WINDOW, packLen - from)).then((b) =>
        b.buffer.byteLength > 2 * b.length ? b.slice() : b,
      );
      const mine = pending;
      loading.set(w, mine);
      mine.then(
        (bytes) => {
          if (loading.get(w) !== mine) return;
          loading.delete(w);
          if (!closed) windows.add(loaded, w, bytes);
        },
        () => {
          if (loading.get(w) === mine) loading.delete(w);
        },
      );
    }
    return pending;
  };
  let closed = false;

  /** What `preload` kept, while the window cache holds it. */
  const keptNow = (): KeptEntries | undefined => {
    const w = loaded.get(KEPT);
    if (!w) return undefined;
    windows.touch(w);
    return w.kept;
  };
  /** The bytes kept of the entry at `offset`: all of it when `whole`, else its header at least. */
  const keptEntry = (offset: number, whole: boolean): Uint8Array | undefined => {
    const kept = keptNow();
    if (!kept) return undefined;
    const k = searchRev(offset, false);
    if (k >= n || (sorted as Float64Array)[k] !== offset) return undefined;
    const bytes = kept.get(k);
    const end = k + 1 < n ? ((sorted as Float64Array)[k + 1] as number) : packLen - raw;
    return bytes && (!whole || bytes.length === end - offset) ? bytes : undefined;
  };
  let preloading: Promise<number> | undefined;
  const preload = (limit = windows.limit * 0.875): Promise<number> => {
    preloading ??= (async () => {
      const had = keptNow();
      if (had) return had.bytes;
      try {
        const kept = await keepEntries(
          (start, length) => files.read(packPath, { start, length }),
          revIndex(),
          packLen - raw,
          headMax,
          Math.min(limit, windows.limit * 0.875),
        );
        if (!kept || closed) return 0;
        windows.add(loaded, KEPT, EMPTY, kept);
        return kept.bytes;
      } catch {
        return 0; // the reads that follow report it
      }
    })().finally(() => {
      preloading = undefined;
    });
    return preloading;
  };

  /** The pack's bytes [start, start + length) from cached windows; long ranges streamed. */
  async function* readRange(start: number, length: number): AsyncGenerator<Uint8Array> {
    if (length > WINDOWED_MAX) {
      yield* files.read(packPath, { start, length });
      return;
    }
    const end = Math.min(start + length, packLen);
    for (let at = start; at < end; ) {
      const w = Math.floor(at / WINDOW);
      const from = w * WINDOW;
      const bytes = peekWindow(w) ?? (await loadWindow(w));
      const to = Math.min(end, from + bytes.length);
      if (to <= at) return; // the file is shorter than it was
      yield bytes.subarray(at - from, to - from);
      at = to;
    }
  }
  const readRangeAll = async (start: number, length: number): Promise<Uint8Array> => {
    const parts: Uint8Array[] = [];
    let total = 0;
    for await (const c of readRange(start, length)) {
      parts.push(c);
      total += c.length;
    }
    if (parts.length === 1) return parts[0] as Uint8Array;
    const out = new Uint8Array(total);
    let o = 0;
    for (const p of parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  };

  /** The bytes [start, start + length) if one loaded window holds them (no await, no copy). */
  const peekRange = (start: number, length: number): Uint8Array | undefined => {
    const w = Math.floor(start / WINDOW);
    const from = w * WINDOW;
    if (start + length > from + WINDOW) return undefined;
    const bytes = peekWindow(w);
    if (!bytes || start + length - from > bytes.length) return undefined;
    return bytes.subarray(start - from, start + length - from);
  };

  const overLimit = (offset: number, size: number) =>
    new PackError(
      `${packPath}: entry at ${offset} declares ${size} bytes, over the limit of ${maxObjectSize}`,
    );
  const headTruncated = (offset: number) =>
    new PackError(`${packPath}: entry header at ${offset} truncated`);
  /** Parses the entry header at `offset` from `h`, the pack's bytes from `offset` on. */
  const parseHead = (offset: number, end: number, h: Uint8Array): EntryHead => {
    // no closure, no allocation but the result: this runs once per entry read
    const hl = h.length;
    let p = 0;
    if (hl === 0) throw headTruncated(offset);
    let b = h[p++] as number;
    const kind = (b >> 4) & 7;
    let size = b & 0x0f;
    let mul = 16;
    while (b & 0x80) {
      if (p >= hl) throw headTruncated(offset);
      b = h[p++] as number;
      size += (b & 0x7f) * mul;
      mul *= 128;
      if (mul > 2 ** 53) throw new PackError(`${packPath}: entry size at ${offset} overflows`);
    }
    // what is read whole is held in memory: a delta's instructions, a commit, tree or tag; a
    // whole blob is checked where it would be held (`overLimit`): read on its own it streams,
    // whatever its size
    if (size > maxObjectSize && kind !== BLOB) throw overLimit(offset, size);
    // one shape for every entry (the delta fields are set below when present)
    const e: EntryHead = {
      offset,
      kind,
      size,
      dataStart: 0,
      end,
      baseOffset: undefined,
      baseId: undefined,
    };
    if (kind === OFS_DELTA) {
      if (p >= hl) throw headTruncated(offset);
      b = h[p++] as number;
      let back = b & 0x7f;
      while (b & 0x80) {
        if (p >= hl) throw headTruncated(offset);
        b = h[p++] as number;
        back = (back + 1) * 128 + (b & 0x7f);
        if (back > offset) break;
      }
      e.baseOffset = offset - back;
      if (back === 0 || e.baseOffset < 12)
        throw new PackError(`${packPath}: OFS_DELTA at ${offset} points outside the pack`);
    } else if (kind === REF_DELTA) {
      if (p + raw > h.length) throw new PackError(`${packPath}: REF_DELTA at ${offset} truncated`);
      e.baseId = hex(h.subarray(p, p + raw));
      p += raw;
    } else if (!TYPES[kind]) {
      throw new PackError(`${packPath}: bad object type ${kind} at ${offset}`);
    }
    e.dataStart = offset + p;
    if (e.end >= 0 && e.size > (e.end - e.dataStart) * MAX_EXPANSION + 1024) {
      throw new PackError(
        `${packPath}: entry at ${offset} declares ${e.size} bytes for ${e.end - e.dataStart} compressed`,
      );
    }
    return e;
  };

  const entryEnd = (offset: number): number => {
    const end = endOf(offset);
    if (offset < 12 || end <= offset)
      throw new PackError(`${packPath}: bad entry offset ${offset}`);
    return end;
  };

  const readHead = async (offset: number): Promise<EntryHead> => {
    const end = entryEnd(offset);
    const n = Math.min(headMax, end - offset);
    const bytes = keptEntry(offset, false) ?? peekRange(offset, n);
    return parseHead(offset, end, bytes ?? (await readRangeAll(offset, n)));
  };

  /** `readHead` when the header's bytes are in a loaded window, else undefined. */
  const headNow = (offset: number): EntryHead | undefined => {
    const end = entryEnd(offset);
    const bytes = keptEntry(offset, false) ?? peekRange(offset, Math.min(headMax, end - offset));
    return bytes ? parseHead(offset, end, bytes) : undefined;
  };

  /** The header, its window loaded first (one read per window, as entries are read). */
  const headLoaded = async (offset: number): Promise<EntryHead> => {
    if (keptEntry(offset, false)) return readHead(offset);
    await loadWindow(Math.floor(offset / WINDOW));
    return headNow(offset) ?? readHead(offset);
  };
  /** An entry's header and, for a small entry, its compressed bytes (in memory, one read). */
  const withData = (offset: number, end: number, bytes: Uint8Array): LoadedEntry => {
    const e = parseHead(offset, end, bytes);
    return { e, data: bytes.subarray(e.dataStart - offset) };
  };
  /**
   * The entry at `offset`, its extent known (from the reverse index). An entry of at most
   * `WINDOWED_MAX` bytes is read whole, from a loaded window without awaiting anything when one
   * holds it; a longer one gets its header only (its data streams).
   */
  const loadExact = (offset: number): LoadedEntry | Promise<LoadedEntry> => {
    const end = entryEnd(offset);
    const span = end - offset;
    if (span > WINDOWED_MAX) return readHead(offset).then((e) => ({ e }));
    const bytes = peekRange(offset, span);
    if (bytes) return withData(offset, end, bytes);
    return readRangeAll(offset, span).then((b) => withData(offset, end, b));
  };
  /**
   * A small entry read from the window that holds its start, without looking up where it ends
   * (git's unpack_entry inflates until the zlib stream ends): its data runs to the window's end
   * (`open`), and the inflater stops at the end of the stream. An entry starting too close to the
   * window's end is read across two windows (`spanEntry`); one larger than `OPEN_MAX` with its
   * extent (`loadExact`).
   */
  const openEntry = (
    offset: number,
    w: number,
    bytes: Uint8Array,
  ): LoadedEntry | Promise<LoadedEntry> => {
    const at = offset - w * WINDOW;
    if (bytes.length - at < OPEN_MIN)
      return bytes.length === WINDOW ? spanEntry(offset) : loadExact(offset);
    const e = parseHead(offset, -1, bytes.subarray(at));
    if (e.size > OPEN_MAX) return loadExact(offset);
    return { e, data: bytes.subarray(e.dataStart - w * WINDOW), open: 1 };
  };
  /**
   * A small entry crossing the end of its window, read `open` from a copy of the window's tail
   * and the next window (cheaper than the reverse index for a few reads); `loadExact` if that is
   * not enough.
   */
  const spanEntry = async (offset: number): Promise<LoadedEntry> => {
    const w = Math.floor(offset / WINDOW);
    const a = peekWindow(w) ?? (await loadWindow(w));
    const next =
      (w + 1) * WINDOW < packLen ? (peekWindow(w + 1) ?? (await loadWindow(w + 1))) : EMPTY;
    const tail = a.subarray(offset - w * WINDOW);
    if (tail.length + next.length < OPEN_MIN) return loadExact(offset);
    const buf = new Uint8Array(tail.length + next.length);
    buf.set(tail);
    buf.set(next, tail.length);
    const e = parseHead(offset, -1, buf);
    if (e.size > OPEN_MAX) return loadExact(offset);
    return { e, data: buf.subarray(e.dataStart - offset), open: 2 };
  };
  /** An entry read `open` whose stream ran past its data: across windows, then with its extent. */
  const reload = (l: LoadedEntry): LoadedEntry | Promise<LoadedEntry> =>
    l.open === 1 ? spanEntry(l.e.offset) : loadExact(l.e.offset);
  /**
   * The entry at `offset`: from its window when it is small (`openEntry`), else with its extent
   * (`loadExact`). The window is read when not loaded.
   */
  const loadEntry = (offset: number): LoadedEntry | Promise<LoadedEntry> => {
    if (offset < 12 || offset >= packLen - raw)
      throw new PackError(`${packPath}: bad entry offset ${offset}`);
    const own = keptEntry(offset, true);
    if (own) return withData(offset, offset + own.length, own);
    const w = Math.floor(offset / WINDOW);
    const bytes = peekWindow(w);
    if (bytes) return openEntry(offset, w, bytes);
    return loadWindow(w).then((b) => openEntry(offset, w, b));
  };

  /**
   * Inflates a small entry held in memory in one pass, straight into its result (`into`, or a
   * new buffer of the declared size): the same checks as `inflate` (the stream ends, at exactly
   * the declared size; bytes after it inside the entry are tolerated).
   */
  const inflateExact = (e: EntryHead, data: Uint8Array, into?: Uint8Array): Uint8Array => {
    inflations++;
    const out = into ?? new Uint8Array(e.size);
    let length: number;
    try {
      length = inflateWhole(data, { into: out }).length;
    } catch (err) {
      throw entryError(e, err);
    }
    if (length !== e.size)
      throw new PackError(`${packPath}: entry at ${e.offset} is truncated or corrupt`);
    return out;
  };
  const entryError = (e: EntryHead, err: unknown): unknown => {
    if (err instanceof InflateOverflowError)
      return new PackError(`${packPath}: entry at ${e.offset} inflates past ${e.size} bytes`);
    if (err instanceof TruncatedStreamError)
      return new PackError(`${packPath}: entry at ${e.offset} is truncated or corrupt`);
    if (err instanceof CompressionError)
      return new PackError(`${packPath}: entry at ${e.offset}: ${err.message}`);
    return err;
  };
  /**
   * `inflateExact` of a loaded small entry; for one read `open` (data to the window's end), undefined
   * when its stream runs past the window: the caller reads it again with its extent.
   */
  const inflateLoaded = (
    l: LoadedEntry & { data: Uint8Array },
    into?: Uint8Array,
  ): Uint8Array | undefined => {
    if (!l.open) return inflateExact(l.e, l.data, into);
    const out = into ?? new Uint8Array(l.e.size);
    let length: number;
    try {
      length = inflateWhole(l.data, { into: out }).length;
    } catch (err) {
      if (err instanceof TruncatedStreamError) return undefined;
      inflations++;
      throw entryError(l.e, err);
    }
    inflations++;
    if (length !== l.e.size)
      throw new PackError(`${packPath}: entry at ${l.e.offset} is truncated or corrupt`);
    return out;
  };
  /** The whole data of an entry: in one piece when small, else streamed and collected. */
  const inflateEntry = async (l: LoadedEntry): Promise<Uint8Array> => {
    if (!l.data) return inflateAll(l.e);
    return inflateLoaded(l as LoadedEntry & { data: Uint8Array }) ?? reinflate(l);
  };
  /** An entry read `open` whose stream ran past its window: read again with its extent. */
  const reinflate = async (l: LoadedEntry): Promise<Uint8Array> => {
    let x = reload(l);
    if (x instanceof Promise) x = await x;
    return inflateEntry(x);
  };

  /** A delta's instructions: inflated into a reused buffer when synchronous, read once by `applyGitDelta`. */
  const inflateDelta = (l: LoadedEntry): Uint8Array | Promise<Uint8Array> => {
    if (!l.data) return inflateAll(l.e);
    // the shared buffer stays at `OPEN_MAX`: a larger delta gets a buffer of its own, so one big
    // read does not keep megabytes allocated for the life of the process
    const into =
      l.e.size <= deltaScratch.length
        ? deltaScratch.subarray(0, l.e.size)
        : new Uint8Array(l.e.size);
    // awaited before it is applied, the fallback gets a buffer of its own, not the shared one
    return inflateLoaded(l as LoadedEntry & { data: Uint8Array }, into) ?? reinflate(l);
  };

  /**
   * Streams one entry's inflated data, checking its length and that the zlib stream ends (bytes
   * after it inside the entry are tolerated, as git does when reading).
   */
  async function* inflate(e: EntryHead): AsyncGenerator<Uint8Array> {
    inflations++;
    const inflater: StreamInflater = pool.acquire();
    let got = 0;
    let done = false;
    try {
      for await (const c of readRange(e.dataStart, e.end - e.dataStart)) {
        for (let at = 0; at < c.length && !done; at += SLICE) {
          let r: ReturnType<StreamInflater["push"]>;
          try {
            r = inflater.push(c.subarray(at, at + SLICE));
          } catch (err) {
            if (err instanceof CompressionError)
              throw new PackError(`${packPath}: entry at ${e.offset}: ${err.message}`);
            throw err;
          }
          for (const x of r.out) {
            got += x.length;
            if (got > e.size)
              throw new PackError(
                `${packPath}: entry at ${e.offset} inflates past ${e.size} bytes`,
              );
            yield x;
          }
          done = r.done;
        }
        if (done) break;
      }
      if (!done || got !== e.size)
        throw new PackError(`${packPath}: entry at ${e.offset} is truncated or corrupt`);
    } finally {
      if (!done) inflater.abort();
    }
  }
  const inflateAll = async (e: EntryHead): Promise<Uint8Array> => {
    const out = new Uint8Array(e.size);
    let o = 0;
    for await (const x of inflate(e)) {
      out.set(x, o);
      o += x.length;
    }
    return out;
  };

  const cached = cache.scope();
  const cacheGet = (offset: number) => cached.get(offset);
  const cachePut = (offset: number, v: ResolvedObject) => cached.put(offset, v);

  // Results of a chain's steps neither cached nor returned are written into two buffers of the
  // pack, in turn (a result never overwrites its base), instead of a new buffer per step. A
  // resolution that must wait (I/O) in the middle of its walk up copies its current result out
  // of them first (`advance`), so another read can use them meanwhile. Buffers above
  // `SCRATCH_KEEP` are not kept.
  let scratch0 = EMPTY;
  let scratch1 = EMPTY;
  let turn = 0;
  const intoScratch = (size: number): Uint8Array => {
    turn ^= 1;
    let b = turn ? scratch1 : scratch0;
    if (b.length < size) {
      b = new Uint8Array(Math.max(size, 1024));
      if (size > SCRATCH_KEEP) return b;
      if (turn) scratch1 = b;
      else scratch0 = b;
    }
    return b.subarray(0, size);
  };
  const isScratch = (b: Uint8Array) =>
    (b.buffer === scratch0.buffer && scratch0.length > 0) ||
    (b.buffer === scratch1.buffer && scratch1.length > 0);
  const forCache = (size: number) => cache.alloc(size);

  /**
   * Advances the resolution `s` of a delta (walk down to a base, patch upwards, cache
   * checkpoints) as far as it can without waiting: its result, or a promise to wait for, whose
   * value is handed to the next call (`v`). Synchronous wherever the entries are in loaded
   * windows; `finishResolve` drives it through I/O.
   */
  const advance = (s: Resolution, v?: unknown): ResolvedObject | Promise<unknown> => {
    switch (s.wait) {
      case WAIT_ENTRY:
        s.loaded = v as LoadedEntry;
        break;
      case WAIT_BASE: {
        const l = s.loaded as LoadedEntry;
        s.loaded = undefined;
        s.base = { type: TYPES[l.e.kind] as ObjectTypeString, data: v as Uint8Array };
        cachePut(s.cur, s.base);
        break;
      }
      case WAIT_EXTERNAL: {
        const base = v as ResolvedObject | undefined;
        const baseId = (s.chain[s.chain.length - 1] as LoadedEntry).e.baseId as ObjectId;
        if (!base) throw new PackError(`${packPath}: REF_DELTA base ${baseId} not found`);
        if (base.data.length > maxObjectSize)
          throw new PackError(
            `${packPath}: REF_DELTA base ${baseId} is ${base.data.length} bytes, over the limit of ${maxObjectSize}`,
          );
        s.base = base;
        break;
      }
      case WAIT_DELTA:
        s.delta = v as Uint8Array;
        break;
    }
    s.wait = WAIT_NONE;
    const chain = s.chain;
    // the walk down: from the delta asked for to a whole object, a cached one, or an external base
    while (!s.base) {
      let l = s.loaded;
      const cur = s.cur;
      if (l === undefined) {
        // OFS_DELTA bases lie strictly before their delta: only a REF_DELTA step can come back
        // to an entry, and from the first one on the offsets visited are remembered
        if (s.seen) {
          if (s.seen.has(cur)) throw new PackError(`${packPath}: delta cycle at ${cur}`);
          s.seen.add(cur);
        }
        if (chain.length > MAX_CHAIN)
          throw new PackError(`${packPath}: delta chain deeper than ${MAX_CHAIN} at ${s.offset}`);
        if (s.first) {
          l = s.first;
          s.first = undefined;
        } else {
          const hit = cacheGet(cur);
          if (hit) {
            s.base = hit;
            break;
          }
          const x = loadEntry(cur);
          if (x instanceof Promise) {
            s.wait = WAIT_ENTRY;
            return x;
          }
          l = x;
        }
      }
      s.loaded = undefined;
      const e = l.e;
      const type = TYPES[e.kind];
      if (type) {
        // a base below a delta: cached (`chain` holds at least the delta asked for), so held
        if (e.size > maxObjectSize) throw overLimit(e.offset, e.size);
        const data =
          l.data && inflateLoaded(l as LoadedEntry & { data: Uint8Array }, cache.alloc(e.size));
        if (data) {
          s.base = { type, data };
          cachePut(cur, s.base);
          break;
        }
        s.loaded = l;
        s.wait = WAIT_BASE;
        return l.data ? reinflate(l) : inflateAll(e);
      }
      chain.push(l);
      if (e.baseOffset !== undefined) {
        s.cur = e.baseOffset;
        continue;
      }
      const baseId = e.baseId as ObjectId;
      const i = t.find(baseId);
      if (i >= 0) {
        if (!s.seen) {
          s.seen = new Set();
          for (const c of chain) s.seen.add(c.e.offset);
        }
        s.cur = t.offsetOf(i);
        continue;
      }
      if (baseId === s.id || s.visiting?.has(baseId))
        throw new PackError(`${packPath}: REF_DELTA cycle through ${baseId}`);
      const visiting = new Set(s.visiting ?? []);
      visiting.add(s.id);
      visiting.add(baseId);
      s.wait = WAIT_EXTERNAL;
      return Promise.resolve(options.externalBase?.(baseId, visiting));
    }
    // The bases on the way up are cached, as git's unpack_entry caches each base it resolved;
    // the object asked for is not (git hands it over and keeps its base), so it goes to the
    // caller without a copy. When the budget holds fewer objects of this size than the chain
    // has steps, caching each one would let the top of the last chain evict everything else:
    // the cache's slots are then spread evenly along the chain (checkpoints), so the next
    // request into it stops at a nearby one. They are counted from the top: the base of the
    // object asked for is always cached (the cache keeps its most recent entry even under a
    // limit of 0, as git's), so reading a chain upwards applies one or two deltas per object.
    const base = s.base;
    if (s.k === -2) {
      s.data = base.data;
      const slots = Math.max(1, Math.floor(cacheLimit / Math.max(1, s.data.length)));
      s.stride = Math.max(1, Math.ceil(chain.length / slots));
      s.k = chain.length - 1;
    }
    for (; s.k >= 0; s.k--) {
      const k = s.k;
      const l = chain[k] as LoadedEntry;
      let d = s.delta;
      s.delta = undefined;
      if (d === undefined) {
        const x = inflateDelta(l);
        if (x instanceof Promise) {
          // the scratch buffers are the pack's: another read may use them while this one waits
          if (isScratch(s.data)) s.data = s.data.slice();
          s.wait = WAIT_DELTA;
          return x;
        }
        d = x;
      }
      const keep = k > 0 && (k - 1) % s.stride === 0;
      try {
        // the result's declared size is checked before it is allocated
        s.data = applyGitDelta(
          s.data,
          d,
          maxObjectSize,
          k === 0 ? allocBytes : keep ? forCache : intoScratch,
        );
      } catch (err) {
        if (err instanceof DeltaError)
          throw new PackError(`${packPath}: delta at ${l.e.offset}: ${err.message}`);
        throw err;
      }
      if (keep) cachePut(l.e.offset, { type: base.type, data: s.data });
    }
    return { type: base.type, data: s.data };
  };
  /** `advance` through I/O, to the end. */
  const finishResolve = async (
    s: Resolution,
    pending: Promise<unknown>,
  ): Promise<ResolvedObject> => {
    let r: ResolvedObject | Promise<unknown> = pending;
    while (r instanceof Promise) r = advance(s, await r);
    return r;
  };
  /** Resolves the delta `first` at `offset`: the result, or a promise of it after I/O. */
  const resolve = (
    offset: number,
    id: ObjectId,
    visiting: ReadonlySet<ObjectId> | undefined,
    first: LoadedEntry,
  ): ResolvedObject | Promise<ResolvedObject> => {
    const s: Resolution = {
      offset,
      id,
      visiting,
      first,
      chain: [],
      seen: undefined,
      cur: offset,
      wait: WAIT_NONE,
      loaded: undefined,
      base: undefined,
      k: -2,
      data: EMPTY,
      stride: 1,
      delta: undefined,
    };
    const r = advance(s);
    return r instanceof Promise ? finishResolve(s, r) : r;
  };

  async function* verified(
    id: ObjectId,
    type: ObjectTypeString,
    size: number,
    src: AsyncIterable<Uint8Array>,
  ): AsyncGenerator<Uint8Array> {
    const h = format.createHasher().update(enc.encode(`${type} ${size}\0`));
    for await (const c of src) {
      h.update(c);
      yield c;
    }
    const got = hex(h.digest());
    if (got !== id) throw new ObjectIdMismatchError(`${packPath}: object ${id} hashes to ${got}`);
  }

  /** Reads the entry's bytes once (idx v1 has no CRCs): its CRC, and its zlib stream checked. */
  const entryReader: EntryReader = { files, packPath, peekRange, readRangeAll };
  const checkEntry = async (e: EntryHead): Promise<number> => {
    const crc = new CRC32();
    for await (const c of files.read(packPath, { start: e.offset, length: e.dataStart - e.offset }))
      crc.update(c);
    const inflater = pool.acquire();
    let got = 0;
    let done = false;
    try {
      for await (const c of files.read(packPath, {
        start: e.dataStart,
        length: e.end - e.dataStart,
      })) {
        crc.update(c);
        for (let at = 0; at < c.length && !done; at += SLICE) {
          const r = inflater.push(c.subarray(at, at + SLICE));
          for (const x of r.out) got += x.length;
          if (got > e.size)
            throw new PackError(`${packPath}: entry at ${e.offset} inflates past ${e.size} bytes`);
          done = r.done;
        }
      }
    } catch (err) {
      inflater.abort();
      if (err instanceof CompressionError)
        throw new PackError(`${packPath}: entry at ${e.offset}: ${err.message}`);
      throw err;
    }
    if (!done || got !== e.size) {
      inflater.abort();
      throw new PackError(`${packPath}: entry at ${e.offset} is truncated or corrupt`);
    }
    return crc.getValue();
  };

  /**
   * `get`, synchronous while every entry it reads is in a loaded window or the cache: the object
   * (or undefined), else a promise of it once the reads it waits for are done.
   */
  const getNow = (
    id: ObjectId,
    o?: PackGetOptions,
  ): GitObject | undefined | Promise<GitObject | undefined> => {
    const i = t.find(id);
    if (i < 0) return undefined;
    const offset = t.offsetOf(i);
    const verify = o?.verify === true;
    const hit = cacheGet(offset);
    if (hit) {
      // never hand out the cached buffer
      return whole(id, hit.type, copyOf(hit.data), verify);
    }
    const l = loadEntry(offset);
    if (l instanceof Promise) return l.then((x) => fromEntry(id, o, offset, x));
    return fromEntry(id, o, offset, l);
  };

  /** A delta entry's target size: the second size of its instructions (undefined if unread). */
  const deltaTargetSize = (e: EntryHead): number | undefined | Promise<number | undefined> => {
    const l = loadEntry(e.offset);
    return l instanceof Promise ? l.then(targetSizeOf) : targetSizeOf(l);
  };
  const targetSizeOf = (l: LoadedEntry): number | undefined => {
    if (!l.data) return undefined;
    // two sizes of at most 10 bytes each: a buffer of 20 bytes, in the heap
    const out = new Uint8Array(20);
    const r = inflateWhole(l.data, { into: out, partial: true });
    let p = 0;
    for (let k = 0; k < 2; k++) {
      let size = 0;
      let mul = 1;
      for (;;) {
        if (p >= r.length) return undefined;
        const b = out[p++] as number;
        size += (b & 0x7f) * mul;
        mul *= 128;
        if (!(b & 0x80)) break;
      }
      if (k === 1) return size;
    }
    return undefined;
  };

  /** `header`; without `wantSize` a delta's size is not read (-1): its type alone is. */
  const header = async (
    id: ObjectId,
    wantSize = true,
  ): Promise<{ type: ObjectTypeString; size: number } | undefined> => {
    const i = t.find(id);
    if (i < 0) return undefined;
    let offset = t.offsetOf(i);
    const hit = cacheGet(offset);
    if (hit) return { type: hit.type, size: hit.data.length };
    // synchronous while the headers are in loaded windows
    let e = headNow(offset) ?? (await headLoaded(offset));
    const type = TYPES[e.kind];
    if (type) return { type, size: e.size };
    let size = -1;
    if (wantSize) {
      let sized = deltaTargetSize(e);
      if (sized instanceof Promise) sized = await sized;
      if (sized === undefined) return undefined;
      size = sized;
    }
    for (let depth = 0; depth < MAX_CHAIN; depth++) {
      let base: number;
      if (e.kind === OFS_DELTA) {
        base = e.baseOffset as number;
        if (!(base >= 12 && base < offset)) return undefined;
      } else if (e.kind === REF_DELTA) {
        const bi = e.baseId === undefined ? -1 : t.find(e.baseId);
        if (bi < 0) return undefined; // outside the pack: resolved by `get`
        base = t.offsetOf(bi);
      } else return undefined;
      const cachedBase = cacheGet(base);
      if (cachedBase) return { type: cachedBase.type, size };
      offset = base;
      e = headNow(offset) ?? (await headLoaded(offset));
      const baseType = TYPES[e.kind];
      if (baseType) return { type: baseType, size };
    }
    return undefined;
  };

  /** The object whose entry `l` (at `offset`) is loaded. */
  const fromEntry = (
    id: ObjectId,
    o: PackGetOptions | undefined,
    offset: number,
    l: LoadedEntry,
  ): GitObject | Promise<GitObject> => {
    const verify = o?.verify === true;
    const type = TYPES[l.e.kind];
    if (!type) {
      const r = resolve(offset, id, o?.visiting, l);
      // never cached: the caller's own
      if (r instanceof Promise) return r.then((x) => whole(id, x.type, x.data, verify));
      return whole(id, r.type, r.data, verify);
    }
    const e = l.e;
    if (!l.data || e.size > WHOLE_MAX) {
      // large whole objects stream, never materialised
      const content = inflate(e);
      return {
        type,
        size: e.size,
        content: verify ? verified(id, type, e.size, content) : content,
      };
    }
    let data: Uint8Array | undefined;
    try {
      data = inflateLoaded(l as LoadedEntry & { data: Uint8Array }, allocBytes(e.size));
    } catch (err) {
      // as the streamed read: a broken stream fails the content, not the lookup
      if (!(err instanceof PackError)) throw err;
      return { type, size: e.size, content: failing(err) };
    }
    if (data) return whole(id, type, data, verify);
    // read open, its stream ran past the window: again, with its extent
    const x = reload(l);
    if (x instanceof Promise) return x.then((r) => fromEntry(id, o, offset, r));
    return fromEntry(id, o, offset, x);
  };

  /** A whole object in memory: `bytes`, unless the read is verified (the stream's end checks). */
  const whole = (
    id: ObjectId,
    type: ObjectTypeString,
    data: Uint8Array,
    verify: boolean,
  ): GitObject =>
    verify
      ? { type, size: data.length, content: verified(id, type, data.length, once(data)) }
      : { type, size: data.length, bytes: data, content: new OnceContent(data) };

  return {
    packId,
    count: n,
    objectFormat: format,
    name: packBaseName(packPath),
    packPath,
    idxPath,
    stats: {
      get inflations() {
        return inflations;
      },
      get cachedBytes() {
        return cache.bytes;
      },
      get cachedEntriesBytes() {
        return cache.entriesBytes;
      },
      get peakCachedBytes() {
        return cache.peakBytes;
      },
      get idxBucketsChecked() {
        return t.checks().bucketsChecked;
      },
      get idxVerified() {
        return t.checks().verified;
      },
      get idCompares() {
        return t.checks().compares;
      },
    },
    async header(id) {
      try {
        return await header(id);
      } catch {
        // a corrupt idx bucket or entry: `get` reports it
        return undefined;
      }
    },
    async objectType(id) {
      try {
        return (await header(id, false))?.type;
      } catch {
        return undefined;
      }
    },
    verifyIndex: () => t.verify(),
    packOrder: () => permutation(),
    loadReverseIndex,
    async verifyReverseIndex() {
      if (options.readReverseIndex === false) return undefined;
      return verifyReverseIndexFile(files, packPath, n, (i) => t.offsetOf(i), format);
    },
    idAt: (i) => hex(t.idAt(i)),
    offsetAt: (i) => t.offsetOf(i),
    indexOf(id) {
      try {
        return t.find(id);
      } catch (e) {
        if (e instanceof PackError) return -1;
        throw e;
      }
    },
    preload,
    close: () => {
      cached.drop();
      closed = true;
      windows.drop(loaded);
    },
    has(id) {
      try {
        return t.find(id) >= 0;
      } catch (e) {
        // a corrupt fan-out bucket holds no usable copy; `get` raises its error
        if (e instanceof PackError) return false;
        throw e;
      }
    },
    *ids() {
      for (let i = 0; i < n; i++) yield hex(t.idAt(i));
    },
    idsWithPrefix(prefix) {
      return t.withPrefix(prefix).map((i) => hex(t.idAt(i)));
    },
    async entry(id) {
      const i = t.find(id);
      if (i < 0) return undefined;
      const offset = t.offsetOf(i);
      const e = await readHead(offset);
      let baseId = e.baseId;
      if (e.kind === OFS_DELTA) {
        const bi = indexAt(e.baseOffset as number);
        if (bi < 0) throw new PackError(`${packPath}: OFS_DELTA at ${offset} names no entry`);
        baseId = hex(t.idAt(bi));
      }
      const crc32 = t.crcOf(i) ?? (await checkEntry(e));
      return new StoredEntry(entryReader, id, e, baseId, crc32);
    },
    get(id, o) {
      try {
        return Promise.resolve(getNow(id, o));
      } catch (e) {
        return Promise.reject(e);
      }
    },
    getNow,
  };
}

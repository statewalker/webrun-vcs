/**
 * `git pack-objects`: a v2 pack of given objects, streamed, after git's builtin/pack-objects.c
 * and JGit's PackWriter:
 *
 *  - the header (with the object count, known up front), then each entry, then the SHA-1 of
 *    everything before it, computed while streaming. Output is gathered in 64 KiB chunks and
 *    nothing else is buffered: whole objects stream from the store through zlib;
 *  - reuse (JGit's reuseObjects / reuseDeltas): an object a pack holds is copied as stored,
 *    its compressed bytes untouched (`PackedEntry.raw()`). A reused delta whose base is written
 *    too becomes an OFS delta with the base's new offset (or stays a REF delta); a delta whose
 *    base is neither written nor a have of a thin pack is written whole;
 *  - the delta search (off by default): git's windowed search over the candidates sorted by
 *    type, name hash and size, window 10 and depth 50, with `encodeGitDelta` (diff-delta.c). Only the window's
 *    objects are held, each under a size cap; blobs over `bigFileThreshold` are not searched;
 *  - the depth limit holds for reused chains too (git's break_delta_chains): a stored chain
 *    deeper than it is broken by writing an object whole, and the search never turns the base
 *    of reused deltas into a delta they would pass the limit on;
 *  - thin packs: deltas against `haves` the receiver has, which are not written;
 *  - a base is always written before its deltas, whatever the order of `ids`.
 */
import { type ProgressMonitor, startProgress } from "@statewalker/vcs-utils";
import { deflate, deflatePako, deflateSync } from "@statewalker/vcs-utils/compression";
import {
  createDenseDeltaIndex,
  createGitDeltaIndex,
  type DenseDeltaIndex,
  denseDeltaIndexBytes,
  encodeDenseDelta,
  encodeGitDelta,
  type GitDeltaIndex,
  gitDeltaIndexBytes,
} from "@statewalker/vcs-utils/diff";
import { encodeGitPath } from "@statewalker/vcs-utils/encoding";
import { spill } from "@statewalker/vcs-utils/files";
import type { ObjectFormat } from "@statewalker/vcs-utils/hash";
import { CRC32 } from "@statewalker/vcs-utils/hash/crc32";
import { hexToBytes } from "@statewalker/vcs-utils/hash/utils";
import type { FilesApi } from "../common/files/index.js";
import type { ObjectId } from "../common/id/index.js";
import { DEFAULT_BIG_FILE_THRESHOLD } from "../history/blobs/index.js";

// still available from `@statewalker/vcs-core/pack`, where it used to be defined
export { DEFAULT_BIG_FILE_THRESHOLD };

import {
  type GitObject,
  type GitObjects,
  memoryProfileOf,
  objectFormatOf,
} from "../history/objects/git-objects.js";
import type { ObjectTypeString } from "../history/objects/object-types.js";
import { MissingObjectError } from "./list-objects.js";
import type { MemoryProfile, PackMemoryStats } from "./memory-profile.js";
import type { PackedEntry, PackedEntryKind } from "./pack-file.js";

/** What `writePack` reads objects from. */
export type PackObjectSource = Pick<GitObjects, "get" | "header"> &
  Partial<Pick<GitObjects, "objectFormat" | "memory">>;

/** An object to write: its id, or its id with what is known of it (as `listObjects` yields). */
export type PackObjectRef =
  | ObjectId
  | {
      id: ObjectId;
      type?: ObjectTypeString;
      path?: string;
      /** The path's name hash, when known without the path (a bitmap's name-hash cache) */
      nameHash?: number;
      /**
       * Never searched for a delta, as target or base (git's `no_try_delta`: the path's `delta`
       * attribute is unset). A stored delta is still copied.
       */
      noDelta?: boolean;
    };

/**
 * Delta islands (git's `--delta-islands`, delta-islands.c): which objects may be deltas of
 * which. `computeDeltaIslands` builds them from `pack.island`.
 */
export interface DeltaIslandRules {
  /** git's `in_same_island`: may `target` be a delta of `base` (copied or searched) */
  sameIsland(target: ObjectId, base: ObjectId): boolean;
  /** git's `island_delta_cmp`, a key of the delta search's sort (before the size) */
  compare(a: ObjectId, b: ObjectId): number;
  /**
   * git's `compute_pack_layers` (`pack.islandCore`): the write order's layer of an object (0
   * first); undefined writes every object in one layer
   */
  layer?(id: ObjectId): number;
}

/** A stored entry `writePack` may copy (a `PackSet` is one source of them). */
export type ReusableEntry = Pick<
  PackedEntry,
  "kind" | "size" | "baseId" | "raw" | "data" | "rawLength"
> & {
  /**
   * The pack holding the entry (`PackSet` gives its id): the delta search does not try again a
   * delta between two objects of one pack where the target is stored whole (git's try_delta,
   * with reused deltas: that pack's writer tried it and kept the object whole).
   */
  packId?: string;
};

/** Where stored entries are looked up for reuse: a `PackSet`, or anything shaped like one. */
export interface PackReuseSource {
  entry(id: ObjectId): Promise<ReusableEntry | undefined>;
  /**
   * Where the entry lies (`PackSet.locate`), known without reading it: entries are then looked
   * up in the order they are stored, one pass over each pack
   */
  locate?(id: ObjectId): { pack: number; offset: number } | undefined;
}

export interface DeltaSearchOptions {
  /** Objects a candidate is compared with (git's pack.window). Default 10. */
  window?: number;
  /**
   * Longest delta chain (git's pack.depth), reused deltas included: a stored chain longer than
   * this is broken by writing an object whole, and an object with reused deltas on it becomes
   * a delta only if they stay within it. Default 50 (also the limit for reused chains when the
   * search is off).
   */
  depth?: number;
  /** Largest object held in the window; bigger ones are not searched. Default 16 MiB. */
  maxObjectSize?: number;
  /** Bytes the window may hold, objects and their indexes (git's pack.windowMemory). Default 256 MiB. */
  windowMemory?: number;
  /** Bytes of computed deltas kept until written; others are computed again. Default 16 MiB. */
  deltaCacheSize?: number;
  /**
   * The delta encoder: `"git"` (default) is diff-delta.c exactly, so deltas, and which pairs
   * git's size limit accepts, are native git's; `"dense"` indexes every source position of
   * small sources and finds smaller deltas than git (other bases, smaller packs).
   */
  deltaIndex?: "git" | "dense";
}

export interface WritePackOptions {
  /** Stored entries to copy (a `PackSet`). Without it every object is written from `objects`. */
  packs?: PackReuseSource;
  /** Copy whole objects as stored. Default true. */
  reuseObjects?: boolean;
  /** Copy deltas as stored (when their base is written or is a have of a thin pack). Default true. */
  reuseDeltas?: boolean;
  /** Search deltas (git's window search); `true` takes the defaults. Default false. */
  deltaSearch?: boolean | DeltaSearchOptions;
  /** Write deltas on a written base as OFS deltas (git's `ofs-delta`). Default true. */
  ofsDelta?: boolean;
  /** Allow deltas against `haves`, which are not written (git's `--thin`). Default false. */
  thin?: boolean;
  /** Objects the receiver has: delta bases of a thin pack (with a path, for the search). */
  haves?: Iterable<PackObjectRef>;
  /** Blobs larger than this are written whole, never searched (git's core.bigFileThreshold). Default 50 MiB. */
  bigFileThreshold?: number;
  /**
   * Limits for small hosts (`MemoryProfile`): `deltaWindow` and `deltaCache` for the delta
   * search, `bigFileThreshold`; each used where the option of its own is not given.
   */
  memory?: MemoryProfile;
  /** Filled with the delta search's peaks (window, delta cache) once it ends. */
  memoryStats?: PackMemoryStats;
  /**
   * Write the objects `packs` holds in the order they are stored there (pack by pack, by offset),
   * after those it does not hold: the entries copied are then read once each, one pass over a
   * pack, as git copies them when it reuses a pack (`pack.allowPackReuse`, `write_reused_pack`).
   * In the order of `ids`, which a pack's own seldom is, a storage that reads by large blocks reads
   * each block many times. Bases still come before their deltas. Default false: the order of
   * `ids`. Nothing with `islands`.
   */
  storedOrder?: boolean;
  /** Delta islands: reused and searched deltas stay within them, core objects first. */
  islands?: DeltaIslandRules;
  /** Called after each entry is written (for an idx: offsets and CRC-32). */
  onEntry?: (entry: WrittenPackEntry) => void;
  /**
   * zlib level of the entries written (git's `pack.compression`, else `core.compression`;
   * -1 is zlib's default, 6). Entries copied as stored keep theirs, as git's do without `-F`.
   * Default: the runtime's deflate at its default level.
   */
  compression?: number;
  /**
   * The object format (default: the store's, `objectFormatOf(objects)`): the pack's trailer
   * hash and the width of REF_DELTA base ids
   */
  objectFormat?: ObjectFormat;
  /**
   * pack-objects' progress (`--progress`): "Counting objects" over the objects to pack,
   * "Compressing objects" over git's delta candidates (prepare_pack's `should_attempt_deltas`:
   * every object of 50 bytes or more up to `bigFileThreshold`, git's 512 MiB when not given,
   * that is not a reused delta or `noDelta`; shown only when there are some), even those too
   * large for this writer's search, which are counted as done when it ends,
   * "Writing objects" over the entries written. A monitor that throws ends the stream.
   */
  progress?: ProgressMonitor;
}

/** One entry as written. */
export interface WrittenPackEntry {
  id: ObjectId;
  /** Offset of the entry's header in the pack. */
  offset: number;
  /** CRC-32 of the entry (header and data), as an idx v2 records it. */
  crc32: number;
  /** 1-4 whole object, 6 OFS delta, 7 REF delta. */
  kind: PackedEntryKind;
  /** The delta's base. */
  baseId?: ObjectId;
  /** Whether the entry was copied as stored. */
  reused: boolean;
}

const TYPE_CODE: Record<ObjectTypeString, PackedEntryKind> = {
  commit: 1,
  tree: 2,
  blob: 3,
  tag: 4,
};
const TYPE_NAME: Record<number, ObjectTypeString> = { 1: "commit", 2: "tree", 3: "blob", 4: "tag" };
const OFS_DELTA = 6;
const REF_DELTA = 7;
/** git's pack.depth: the longest delta chain written. */
const DEFAULT_DEPTH = 50;
/** git's try_delta: smaller targets are never deltified. */
const MIN_DELTA_TARGET = 50;
/** Bytes of output gathered before they are hashed and yielded. */
const OUT_CHUNK = 64 * 1024;

interface Planned {
  id: ObjectId;
  type?: ObjectTypeString;
  size?: number;
  nameHash: number;
  /** a stored entry to copy */
  reuse?: ReusableEntry;
  /** the written object a reused delta is on (undefined: a have of a thin pack) */
  reuseBase?: Planned;
  /** the pack the object is stored whole in, when reused deltas are on (git's IN_PACK) */
  wholeIn?: string;
  /** a base chosen by the search */
  deltaBase?: Planned;
  delta?: Uint8Array;
  /** length of the delta chain down to a whole object (reused deltas included) */
  depth: number;
  /** longest chain of reused deltas on top of this object (they get deeper if it becomes a delta) */
  reusedAbove?: number;
  /** a have: a base only, never written */
  have: boolean;
  /** never a delta target or base of the search (the `delta` attribute unset) */
  noDelta?: boolean;
  offset?: number;
  /** walk marks of breakReuseCycles (1 on the path, 2 done) and limitReusedChains (3 depth known) */
  mark?: number;
  /** the root of the reused chain this delta is on (null: a have of a thin pack) */
  chainRoot?: Planned | null;
}

/**
 * Streams a pack of `ids` read from `objects`.
 *
 * @example
 * ```typescript
 * const listed = [];
 * for await (const o of listObjects(objects, { wants, haves })) listed.push(o);
 * for await (const chunk of writePack(objects, listed, { packs, deltaSearch: true })) send(chunk);
 * ```
 */
export async function* writePack(
  objects: PackObjectSource,
  ids: readonly PackObjectRef[],
  given: WritePackOptions = {},
): AsyncGenerator<Uint8Array> {
  const memory = memoryProfileOf(objects as GitObjects, given.memory);
  const options: WritePackOptions = memory ? { ...given, memory } : given;
  const { format, ofsDelta, compressBytes, compressObject, search, onEntry, order, writeOrder } =
    await planPack(objects, ids, options);

  // Output goes through one buffer, hashed and yielded when full (or at a streamed object):
  // entries are mostly small, and a chunk (and a hash update) per header costs more than they do.
  const hasher = format.createUnsafeHasher();
  let offset = 0;
  let crc: CRC32 | undefined;
  let buf = new Uint8Array(OUT_CHUNK);
  let used = 0;
  const emit = (chunk: Uint8Array) => {
    crc?.update(chunk);
    offset += chunk.length;
    if (chunk.length > buf.length - used) {
      if (used > 0) full.push(take());
      if (chunk.length >= buf.length) {
        hasher.update(chunk);
        full.push(chunk);
        return;
      }
    }
    buf.set(chunk, used);
    used += chunk.length;
  };
  const full: Uint8Array[] = [];
  /** The buffered bytes, hashed; a new buffer takes their place. */
  const take = (): Uint8Array => {
    const out = buf.subarray(0, used);
    hasher.update(out);
    buf = new Uint8Array(OUT_CHUNK);
    used = 0;
    return out;
  };

  const head = new Uint8Array(12);
  head.set([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2]);
  new DataView(head.buffer).setUint32(8, order.length);
  emit(head);

  const writing = startProgress(options.progress, "Writing objects", order.length);
  for (const p of writeOrder) {
    const start = offset;
    crc = onEntry ? new CRC32() : undefined;
    let kind: PackedEntryKind;
    let baseId: ObjectId | undefined;
    let reused = false;
    if (p.reuse && (p.reuse.kind <= 4 || p.reuse.baseId)) {
      reused = true;
      if (p.reuse.kind <= 4) {
        kind = p.reuse.kind;
        emit(entryHeader(kind, p.reuse.size));
      } else {
        baseId = p.reuse.baseId as ObjectId;
        kind = deltaKind(p.reuseBase, ofsDelta);
        emit(deltaHeader(kind, p.reuse.size, start, p.reuseBase, baseId));
      }
      const data = p.reuse.data?.();
      if (data) {
        // a view into the pack's cached windows: copied before it leaves as a chunk of its own
        const bytes = data instanceof Uint8Array ? data : await data;
        emit(bytes.length >= OUT_CHUNK ? bytes.slice() : bytes);
      } else {
        // read once: an entry that proves corrupt ends the pack before its trailer
        for await (const c of p.reuse.raw({ singlePass: true })) {
          emit(c);
          while (full.length) yield full.shift() as Uint8Array;
        }
      }
    } else if (p.deltaBase) {
      const d = p.delta ?? (await recomputeDelta(objects, p, coderOf(search || {})));
      p.delta = undefined;
      baseId = p.deltaBase.id;
      kind = deltaKind(p.deltaBase.have ? undefined : p.deltaBase, ofsDelta);
      emit(deltaHeader(kind, d.length, start, p.deltaBase.have ? undefined : p.deltaBase, baseId));
      for await (const c of compressBytes(d)) emit(c);
    } else {
      const o = await objects.get(p.id);
      if (!o) throw new MissingObjectError(`object ${p.id} is missing`);
      kind = TYPE_CODE[o.type];
      emit(entryHeader(kind, o.size));
      for await (const c of compressObject(o, p.id)) {
        emit(c);
        while (full.length) yield full.shift() as Uint8Array;
      }
    }
    p.offset = start;
    onEntry?.({
      id: p.id,
      offset: start,
      crc32: crc ? crc.getValue() : 0,
      kind,
      ...(baseId ? { baseId } : {}),
      reused,
    });
    crc = undefined;
    writing.tick();
    while (full.length) yield full.shift() as Uint8Array;
  }
  writing.stop();
  if (used > 0) yield take();
  yield hasher.digest();
}

/** What writing needs from the plan: settings, the objects in order and the order they are written in. */
interface PackPlan {
  format: ObjectFormat;
  ofsDelta: boolean;
  /** deflates a delta or other bytes held whole */
  compressBytes: (d: Uint8Array) => AsyncIterable<Uint8Array>;
  /** deflates an object's content (checked against its size) */
  compressObject: (o: GitObject, id: ObjectId) => AsyncIterable<Uint8Array>;
  search: DeltaSearchOptions | undefined;
  onEntry: WritePackOptions["onEntry"];
  order: Planned[];
  writeOrder: Planned[];
}

/** pack-objects up to write_pack_file: the objects, what is reused, the delta search, the write order. */
async function planPack(
  objects: PackObjectSource,
  ids: readonly PackObjectRef[],
  options: WritePackOptions,
): Promise<PackPlan> {
  const format = options.objectFormat ?? objectFormatOf(objects as GitObjects);
  const reuseObjects = options.reuseObjects ?? true;
  const reuseDeltas = options.reuseDeltas ?? true;
  const ofsDelta = options.ofsDelta ?? true;
  const level = options.compression;
  if (level !== undefined && (!Number.isInteger(level) || level < -1 || level > 9))
    throw new RangeError(`bad pack compression level ${level}`);
  const streamed =
    level === undefined
      ? (s: AsyncIterable<Uint8Array>) => deflate(s)
      : (s: AsyncIterable<Uint8Array>) => deflatePako(s, { level });
  // an entry of at most SYNC_DEFLATE_LIMIT bytes is deflated in one synchronous call (pako on
  // a pooled state); a larger one is streamed (statewalker/webrun-vcs#908): a CompressionStream
  // per small object costs far more than compressing it. zlib's default level either way.
  const compressBytes = (d: Uint8Array): AsyncIterable<Uint8Array> =>
    d.length <= SYNC_DEFLATE_LIMIT
      ? once(deflateSync([d], { level: level ?? -1 }))
      : streamed(once(d));
  const compressObject = (o: GitObject, id: ObjectId): AsyncIterable<Uint8Array> =>
    o.size <= SYNC_DEFLATE_LIMIT ? syncDeflated(o, id, level ?? -1) : streamed(sized(o, id));
  const bigFileThreshold = bigFileThresholdOf(options);
  const search = deltaSearchOf(options);
  const onEntry = options.onEntry;
  const islands = options.islands;

  // ---- plan: one record per object, in order, without duplicates ----
  const byId = new Map<ObjectId, Planned>();
  const order: Planned[] = [];
  for (const ref of ids) {
    const r = typeof ref === "string" ? { id: ref } : ref;
    if (byId.has(r.id)) continue;
    const p: Planned = {
      id: r.id,
      type: r.type,
      nameHash: r.nameHash ?? packNameHash(r.path),
      depth: 0,
      have: false,
      ...(r.noDelta ? { noDelta: true } : {}),
    };
    byId.set(r.id, p);
    order.push(p);
  }
  const haves = new Map<ObjectId, Planned>();
  if (options.thin) {
    for (const ref of options.haves ?? []) {
      const r = typeof ref === "string" ? { id: ref } : ref;
      if (byId.has(r.id) || haves.has(r.id)) continue;
      haves.set(r.id, {
        id: r.id,
        type: r.type,
        nameHash: r.nameHash ?? packNameHash(r.path),
        depth: 0,
        have: true,
      });
    }
  }

  if (options.packs && (reuseObjects || reuseDeltas)) {
    // headers are read in the order they are stored (git's get_object_details sorts the objects
    // by pack_offset_sort): read in the order listed, they jump all over the pack
    for (const p of byLocation(order, options.packs)) {
      const e = await options.packs.entry(p.id);
      if (!e) continue;
      // git turns reuse_delta off without reuse_object (`-F`), and with it the same-pack skip
      if (e.kind <= 4 && reuseDeltas && reuseObjects && e.packId !== undefined)
        p.wholeIn = e.packId;
      if (e.kind <= 4 && reuseObjects) {
        p.reuse = e;
        p.type = TYPE_NAME[e.kind];
        p.size = e.size;
      } else if ((e.kind === OFS_DELTA || e.kind === REF_DELTA) && reuseDeltas && e.baseId) {
        // kept only if its base is written or is a have of a thin pack
        const base = byId.get(e.baseId);
        // can_reuse_delta: not across islands
        if (islands && !islands.sameIsland(p.id, e.baseId)) continue;
        if (base || haves.has(e.baseId)) {
          p.reuse = e;
          p.reuseBase = base;
        }
      }
    }
    breakReuseCycles(order);
    // git's break_delta_chains: reused chains are kept within the depth limit, here or after
    // the search (which never makes a base of reused deltas so deep that they pass it)
    limitReusedChains(order, search?.depth ?? DEFAULT_DEPTH);
  }

  // get_object_details: one unit per object to pack
  const counting = startProgress(options.progress, "Counting objects", order.length);
  for (let i = 0; i < order.length; i++) counting.update(i + 1);
  counting.stop();

  if (search) {
    await searchDeltas(
      objects,
      order,
      haves,
      search,
      bigFileThreshold,
      format.rawLength,
      islands,
      options.progress,
      options.bigFileThreshold ?? options.memory?.bigFileThreshold,
      options.memoryStats,
    );
  }

  // pack.islandCore: the core island's objects are written first (compute_pack_layers; the
  // order within a layer is kept)
  if (islands?.layer) {
    const layerOf = islands.layer.bind(islands);
    const layered = order.map((p, i) => ({ p, i, layer: layerOf(p.id) }));
    layered.sort((a, b) => a.layer - b.layer || a.i - b.i);
    order.splice(0, order.length, ...layered.map((l) => l.p));
  }

  // ---- write ----
  const { packs } = options;
  const listed = options.storedOrder && packs && !islands ? byLocation(order, packs) : order;
  // Bases first (an OFS delta points back to its base), each object once: the order the
  // entries are written in, known before the first byte.
  const writeOrder: Planned[] = [];
  const queued = new Set<Planned>();
  const chain: Planned[] = [];
  for (const top of listed) {
    let p: Planned | undefined = top;
    while (p && !p.have && !queued.has(p)) {
      queued.add(p);
      chain.push(p);
      p = p.reuse?.baseId ? p.reuseBase : p.deltaBase;
    }
    while (chain.length) writeOrder.push(chain.pop() as Planned);
  }
  return { format, ofsDelta, compressBytes, compressObject, search, onEntry, order, writeOrder };
}

/**
 * `order` with the objects `packs` holds in the order they are stored (pack by pack, by offset),
 * after the others, which keep theirs; `order` itself when `packs` cannot tell.
 */
function byLocation(order: Planned[], packs: PackReuseSource): Planned[] {
  if (!packs.locate) return order;
  const elsewhere: Planned[] = [];
  const stored: { p: Planned; pack: number; offset: number }[] = [];
  for (const p of order) {
    const at = packs.locate(p.id);
    if (at) stored.push({ p, pack: at.pack, offset: at.offset });
    else elsewhere.push(p);
  }
  stored.sort((a, b) => a.pack - b.pack || a.offset - b.offset);
  for (const s of stored) elsewhere.push(s.p);
  return elsewhere;
}

/** One pack of a split (`writePackSplit`): its bytes and what it holds. */
export interface WrittenPackPart {
  /**
   * The pack, header (with this part's count) to trailer: held whole without a spool, else
   * read back from the spool file, which goes once the next part is asked for (consume these
   * chunks before that)
   */
  chunks: Iterable<Uint8Array> | AsyncIterable<Uint8Array>;
  /** Objects in this pack */
  count: number;
  /** Its entries, offsets within this pack */
  entries: WrittenPackEntry[];
}

/**
 * Where `writePackSplit` streams each part's entries while it does not yet know the part's
 * count (git's temporary pack file, whose header and trailer `fixup_pack_header_footer` sets
 * once the pack is full): `<dir>/tmp_pack_<random>`, removed once the part was read back.
 */
export interface PackSplitSpool {
  files: FilesApi;
  /** the directory of the temporary files (git's `objects/pack`) */
  dir: string;
}

/** git's smallest `--max-pack-size` (pack-objects: "minimum pack size limit is 1 MiB"). */
export const MIN_PACK_SIZE_LIMIT = 1024 * 1024;

/**
 * `git pack-objects --max-pack-size=<n>` (write_pack_file, write_one, write_object): the
 * objects `writePack` would write, in its order, over as many packs as the limit asks. An entry
 * that would bring its pack to the limit (with the trailer) starts the next pack, unless it is
 * the pack's first; a delta whose base went to an earlier pack is written whole (git's
 * `usable_delta`), a blob over `bigFileThreshold` is measured by its size, as git assumes it
 * does not compress, and a reused entry by its stored length (`rawLength`). With a `spool`, each
 * part's entries stream into a temporary file as they are written (a blob over
 * `bigFileThreshold`, a long reused entry never held whole) and the part is read back from it
 * behind its header, its trailer hashed on the way; without one, each part is held whole until
 * its count is known. `onEntry` is not called: each part lists its entries.
 *
 * @example
 * ```typescript
 * const spool = { files, dir: ".git/objects/pack" };
 * for await (const part of writePackSplit(objects, listed, { maxPackSize: 1 << 20, spool })) {
 *   await packs.install(part.chunks);
 * }
 * ```
 */
export async function* writePackSplit(
  objects: PackObjectSource,
  ids: readonly PackObjectRef[],
  given: WritePackOptions & { maxPackSize: number; spool?: PackSplitSpool },
): AsyncGenerator<WrittenPackPart> {
  const memory = memoryProfileOf(objects as GitObjects, given.memory);
  const options: typeof given = memory ? { ...given, memory } : given;
  const limit = options.maxPackSize;
  const { format, ofsDelta, compressBytes, compressObject, search, order, writeOrder } =
    await planPack(objects, ids, options);
  const bigFileThreshold = bigFileThresholdOf(options);
  const hashSize = format.rawLength;
  const spool = options.spool;
  /** the part each object went to */
  const partOf = new Map<Planned, number>();
  const writing = startProgress(options.progress, "Writing objects", order.length);
  let i = 0;
  let part = 0;
  while (i < writeOrder.length) {
    const entries: WrittenPackEntry[] = [];
    let offset = 12;
    /** this part's entries, as written: stops before the first one that does not fit */
    const body = async function* (): AsyncGenerator<Uint8Array> {
      for (; i < writeOrder.length; i++) {
        const p = writeOrder[i] as Planned;
        if (partOf.has(p)) continue;
        const reusedDelta = !!p.reuse && p.reuse.kind > 4;
        const base = reusedDelta ? p.reuseBase : p.deltaBase?.have ? undefined : p.deltaBase;
        // usable_delta: the base is in this pack (one in an earlier pack, a have or a base not
        // written yet could end up elsewhere)
        const usable = base !== undefined && partOf.get(base) === part;
        const fits = (len: number) => entries.length === 0 || offset + len + hashSize < limit;
        /** the entry's first bytes, held */
        const held: Uint8Array[] = [];
        /** the rest, streamed once the entry is known to fit, and its length */
        let stream: AsyncIterable<Uint8Array> | undefined;
        let streamLength = 0;
        let kind: PackedEntryKind;
        let baseId: ObjectId | undefined;
        let reused = false;
        if (p.reuse && (p.reuse.kind <= 4 || (usable && p.reuse.baseId))) {
          reused = true;
          const reuse = p.reuse;
          if (reuse.kind <= 4) {
            kind = reuse.kind;
            held.push(entryHeader(kind, reuse.size).slice());
          } else {
            baseId = reuse.baseId as ObjectId;
            kind = deltaKind(base, ofsDelta);
            held.push(deltaHeader(kind, reuse.size, offset, base, baseId).slice());
          }
          const data = reuse.data?.();
          if (data) held.push((data instanceof Uint8Array ? data : await data).slice());
          else if (spool && reuse.rawLength !== undefined) {
            // write_reuse_object measures it by its stored length: copied without holding it
            stream = reuse.raw();
            streamLength = reuse.rawLength;
          } else for await (const c of reuse.raw()) held.push(c.slice());
        } else if (usable && p.deltaBase) {
          const d = p.delta ?? (await recomputeDelta(objects, p, coderOf(search || {})));
          baseId = p.deltaBase.id;
          kind = deltaKind(p.deltaBase, ofsDelta);
          held.push(deltaHeader(kind, d.length, offset, p.deltaBase, baseId).slice());
          for await (const c of compressBytes(d)) held.push(c.slice());
        } else {
          const o = await objects.get(p.id);
          if (!o) throw new MissingObjectError(`object ${p.id} is missing`);
          kind = TYPE_CODE[o.type];
          const head = entryHeader(kind, o.size).slice();
          held.push(head);
          if (o.type === "blob" && o.size > bigFileThreshold) {
            // the large blob case: git assumes it does not compress well, and it is measured
            // by its size whatever it compresses to
            if (!fits(head.length + o.size)) {
              await o.content[Symbol.asyncIterator]().return?.();
              break;
            }
            if (spool) stream = compressObject(o, p.id);
            else for await (const c of compressObject(o, p.id)) held.push(c.slice());
            streamLength = -1; // fits whatever its length
          } else for await (const c of compressObject(o, p.id)) held.push(c.slice());
        }
        let len = 0;
        for (const c of held) len += c.length;
        if (streamLength >= 0 && !fits(len + streamLength)) break;
        p.delta = undefined;
        const crc = new CRC32();
        for (const c of held) {
          crc.update(c);
          yield c;
        }
        if (stream) {
          let streamed = 0;
          for await (const c of stream) {
            crc.update(c);
            streamed += c.length;
            yield c;
          }
          len += streamed;
        }
        entries.push({
          id: p.id,
          offset,
          crc32: crc.getValue(),
          kind,
          ...(baseId ? { baseId } : {}),
          reused,
        });
        p.offset = offset;
        partOf.set(p, part);
        offset += len;
        writing.tick();
      }
    };
    const header = () => {
      const head = new Uint8Array(12);
      head.set([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2]);
      new DataView(head.buffer).setUint32(8, entries.length);
      return head;
    };
    if (!spool) {
      const chunks: Uint8Array[] = [];
      for await (const c of body()) chunks.push(c);
      chunks.unshift(header());
      const hasher = format.createUnsafeHasher();
      for (const c of chunks) hasher.update(c);
      chunks.push(hasher.digest());
      yield { chunks, count: entries.length, entries };
    } else {
      // the part's body in a `tmp_pack_*` file, read back behind its header with the trailer
      // hashed on the way; the file goes once the next part is asked for
      const spooled = await spill(body(), {
        files: spool.files,
        dir: spool.dir,
        memoryLimit: 0,
        name: () => `tmp_pack_${Math.random().toString(36).slice(2, 10)}`,
      });
      try {
        const head = header();
        yield {
          count: entries.length,
          entries,
          chunks: (async function* () {
            const hasher = format.createUnsafeHasher();
            hasher.update(head);
            yield head;
            for await (const c of spooled.read()) {
              hasher.update(c);
              yield c;
            }
            yield hasher.digest();
          })(),
        };
      } finally {
        await spooled.dispose();
      }
    }
    part++;
  }
  writing.stop();
}

/** OFS when the base is written in this pack and OFS deltas are on; REF otherwise. */
function deltaKind(base: Planned | undefined, ofsDelta: boolean): PackedEntryKind {
  return base && ofsDelta ? OFS_DELTA : REF_DELTA;
}

/** Where entry headers are built: `emit` copies them out before the next one is. */
const HEADER = new Uint8Array(64);
const OFS_SCRATCH = new Uint8Array(16);

function deltaHeader(
  kind: PackedEntryKind,
  size: number,
  at: number,
  base: Planned | undefined,
  baseId: ObjectId,
): Uint8Array {
  const n = putEntryHeader(kind, size);
  if (kind !== OFS_DELTA) {
    const raw = hexToBytes(baseId);
    HEADER.set(raw, n);
    return HEADER.subarray(0, n + raw.length);
  }
  // the back-offset: big-endian 7-bit groups, each continuation adding one
  let back = at - (base?.offset as number);
  let k = OFS_SCRATCH.length - 1;
  OFS_SCRATCH[k] = back & 127;
  back = Math.floor(back / 128);
  while (back > 0) {
    back--;
    OFS_SCRATCH[--k] = 0x80 | (back & 127);
    back = Math.floor(back / 128);
  }
  HEADER.set(OFS_SCRATCH.subarray(k), n);
  return HEADER.subarray(0, n + OFS_SCRATCH.length - k);
}

/** An entry header: kind and size (4 bits, then 7 per byte). */
function entryHeader(kind: number, size: number): Uint8Array {
  return HEADER.subarray(0, putEntryHeader(kind, size));
}

/** Writes an entry header into `HEADER`; its length. */
function putEntryHeader(kind: number, size: number): number {
  let n = 0;
  let b = (kind << 4) | (size & 15);
  let rest = Math.floor(size / 16);
  while (rest > 0) {
    HEADER[n++] = b | 0x80;
    b = rest & 127;
    rest = Math.floor(rest / 128);
  }
  HEADER[n++] = b;
  return n;
}

/**
 * Reused deltas whose bases form a cycle (copies from different packs, each a delta on the
 * other) cannot all be written as deltas: the first of each cycle is written whole.
 */
function breakReuseCycles(order: Planned[]) {
  const path: Planned[] = [];
  for (const start of order) {
    let p: Planned | undefined = start;
    while (p && p.mark === undefined) {
      p.mark = 1; // on the path
      path.push(p);
      const b: ObjectId | undefined = p.reuse?.baseId;
      p = b ? p.reuseBase : undefined;
      if (p && p.mark === 1) {
        p.reuse = undefined; // break the cycle here
        break;
      }
    }
    for (const x of path) x.mark = 2; // done
    path.length = 0;
  }
}

/**
 * The depth of each reused delta (its chain down to a whole object or a have); one that would
 * pass `maxDepth` is written whole instead (git's break_delta_chains), starting a new chain.
 * Then each object at the root of reused chains records the longest chain on it (`reusedAbove`),
 * so the search does not make it a delta those chains would pass the limit on.
 */
function limitReusedChains(order: Planned[], maxDepth: number) {
  const depthOf = (p: Planned): number => {
    if (p.mark === 3) return p.depth;
    p.mark = 3;
    const baseId = p.reuse && p.reuse.kind > 4 ? p.reuse.baseId : undefined;
    const base = baseId ? p.reuseBase : undefined;
    let d = baseId ? (base ? depthOf(base) + 1 : 1) : 0; // 1: on a have of a thin pack
    if (d > maxDepth) {
      p.reuse = undefined; // written whole: the chain is broken here
      d = 0;
    }
    p.depth = d;
    return d;
  };
  for (const p of order) depthOf(p);
  // each chain's root found once, for every delta on it
  const path: Planned[] = [];
  for (const p of order) {
    if (!(p.reuse && p.reuse.kind > 4)) continue;
    let root: Planned | undefined | null = p;
    while (root?.reuse && root.reuse.kind > 4 && root.reuse.baseId) {
      if (root.chainRoot !== undefined) {
        root = root.chainRoot;
        break;
      }
      path.push(root);
      root = root.reuseBase;
    }
    for (const x of path) x.chainRoot = root ?? null;
    path.length = 0;
    if (root) root.reusedAbove = Math.max(root.reusedAbove ?? 0, p.depth);
  }
}

/**
 * git's pack_name_hash (pack-objects.h): over the path's bytes, the last ones weigh most;
 * git's isspace bytes (tab, LF, CR, space: not VT or FF) are skipped. A path that is not ASCII
 * is hashed as its bytes (`encodeGitPath`: UTF-8, escaped bytes of a non-UTF-8 name back as
 * they are stored), so the hash is the one git computes from the tree entry's name.
 */
export function packNameHash(path: string | undefined): number {
  if (!path) return 0;
  let h = 0;
  for (let i = 0; i < path.length; i++) {
    const c = path.charCodeAt(i);
    if (c >= 0x80) return packNameHashBytes(encodeGitPath(path));
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) continue;
    h = ((h >>> 2) + (c << 24)) >>> 0;
  }
  return h;
}

/** git's pack_name_hash over raw name bytes (up to a NUL, as git's C string ends there). */
export function packNameHashBytes(bytes: Uint8Array): number {
  let h = 0;
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i] as number;
    if (c === 0) break;
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) continue;
    h = ((h >>> 2) + (c << 24)) >>> 0;
  }
  return h;
}

/** The type and size of each searchable object, read from its header. */
async function header(objects: PackObjectSource, p: Planned): Promise<boolean> {
  if (p.type !== undefined && p.size !== undefined) return true;
  // the entry headers when the store can answer from them (no delta chain applied)
  const h = objects.header ? await objects.header(p.id) : undefined;
  if (h) {
    p.type = h.type;
    p.size = h.size;
    return true;
  }
  const o = await objects.get(p.id);
  if (!o) {
    if (p.have) return false;
    throw new MissingObjectError(`object ${p.id} is missing`);
  }
  await o.content[Symbol.asyncIterator]().return?.();
  p.type = o.type;
  p.size = o.size;
  return true;
}

async function load(objects: PackObjectSource, id: ObjectId): Promise<Uint8Array> {
  const o = await objects.get(id);
  if (!o) throw new MissingObjectError(`object ${id} is missing`);
  const data = new Uint8Array(o.size);
  let at = 0;
  for await (const c of sized(o, id)) {
    data.set(c, at);
    at += c.length;
  }
  return data;
}

/** The delta encoder of the search: git's diff-delta.c, or the denser index (smaller deltas). */
interface DeltaCoder {
  index(base: Uint8Array): unknown;
  indexBytes(index: unknown): number;
  encode(index: unknown, target: Uint8Array, maxSize?: number): Uint8Array | undefined;
}

const GIT_CODER: DeltaCoder = {
  index: (base) => createGitDeltaIndex(base),
  indexBytes: (i) => gitDeltaIndexBytes(i as GitDeltaIndex),
  encode: (i, t, max) => encodeGitDelta(i as GitDeltaIndex, t, max),
};

const DENSE_CODER: DeltaCoder = {
  index: (base) => createDenseDeltaIndex(base),
  indexBytes: (i) => denseDeltaIndexBytes(i as DenseDeltaIndex),
  encode: (i, t, max) => encodeDenseDelta(i as DenseDeltaIndex, t, max),
};

const coderOf = (o: DeltaSearchOptions) => (o.deltaIndex === "dense" ? DENSE_CODER : GIT_CODER);

async function recomputeDelta(
  objects: PackObjectSource,
  p: Planned,
  coder: DeltaCoder,
): Promise<Uint8Array> {
  const base = await load(objects, (p.deltaBase as Planned).id);
  const target = await load(objects, p.id);
  const d = coder.encode(coder.index(base), target);
  if (!d) throw new Error(`delta of ${p.id} could not be computed again`);
  return d;
}

/** git's `struct unpacked`: a slot of the search window. */
interface WindowEntry {
  p: Planned;
  /** read on first use */
  data?: Uint8Array;
  index?: unknown;
  bytes: number;
  /** the slot's depth (git's `n->depth`): its delta chain once the search made it a delta */
  depth: number;
  /** the delta chosen so far (git's DELTA / DELTA_SIZE) */
  base?: WindowEntry;
  delta?: Uint8Array;
}

/** `bigFileThreshold`, else the memory profile's, else the default. */
function bigFileThresholdOf(options: WritePackOptions): number {
  return options.bigFileThreshold ?? options.memory?.bigFileThreshold ?? DEFAULT_BIG_FILE_THRESHOLD;
}

/** The delta search: off, or its options over the memory profile's window and delta cache. */
function deltaSearchOf(options: WritePackOptions): DeltaSearchOptions | undefined {
  const given = options.deltaSearch;
  if (!given) return undefined;
  const memory = options.memory;
  return {
    ...(memory?.deltaWindow !== undefined ? { windowMemory: memory.deltaWindow } : {}),
    ...(memory?.deltaCache !== undefined ? { deltaCacheSize: memory.deltaCache } : {}),
    ...(given === true ? {} : given),
  };
}

/** git's default core.bigFileThreshold, the limit of pack-objects' delta candidates. */
const GIT_BIG_FILE_THRESHOLD = 512 * 2 ** 20;

/**
 * try_delta's `max_size` before the comparison with 0, in git's unsigned arithmetic: a target
 * below twice the hash length (SHA-256 blobs of 50 to 63 bytes) wraps `trg_size / 2 - rawsz`
 * around, which leaves no limit at all.
 */
function scaledMaxSize(base: number, maxDepth: number, srcDepth: number, refDepth: number) {
  if (base >= 0) return Math.floor((base * (maxDepth - srcDepth)) / (maxDepth - refDepth + 1));
  const wrapped =
    (((2n ** 64n + BigInt(base)) * BigInt(maxDepth - srcDepth)) % 2n ** 64n) /
    BigInt(maxDepth - refDepth + 1);
  return Number(wrapped);
}

/**
 * git's find_deltas (builtin/pack-objects.c, single-threaded): candidates sorted as
 * type_size_sort (type, name hash and size descending, haves first), each tried by try_delta
 * against the previous `window` slots, most recent first, until one of another type; each
 * accepted delta replaces the one before (its `max_size` is the previous delta's size, scaled
 * by the depths), and the best base then moves up in the window, after the target, while a
 * target at the depth limit leaves the window at once. Objects reused as deltas are neither
 * targets nor bases; an object with reused deltas on it gets a lower depth limit (git's
 * check_delta_limit). Contents are read when a delta is first tried with them, and a target
 * stored whole in the pack its base is in is not tried again (git's try_delta under reused
 * deltas).
 */
async function searchDeltas(
  objects: PackObjectSource,
  order: Planned[],
  haves: Map<ObjectId, Planned>,
  o: DeltaSearchOptions,
  bigFileThreshold: number,
  rawLength: number,
  islands?: DeltaIslandRules,
  progress?: ProgressMonitor,
  /** the core.bigFileThreshold git's count follows (git's default when none is given) */
  progressBigFileThreshold?: number,
  stats?: PackMemoryStats,
) {
  const windowSize = o.window ?? 10;
  const depth = o.depth ?? 50;
  const maxObjectSize = Math.min(o.maxObjectSize ?? 16 * 2 ** 20, bigFileThreshold);
  const gitBigFileThreshold = progressBigFileThreshold ?? GIT_BIG_FILE_THRESHOLD;
  const windowMemory = o.windowMemory ?? 256 * 2 ** 20;
  const coder = coderOf(o);
  const deltaCacheSize = o.deltaCacheSize ?? 16 * 2 ** 20;
  let cacheLeft = deltaCacheSize;
  let peakHeld = 0;
  const noteHeld = () => {
    if (held > peakHeld) peakHeld = held;
  };
  if (stats) {
    stats.windowPeakBytes = 0;
    stats.deltaCachePeakBytes = 0;
  }
  if (windowSize <= 0 || depth <= 0) return;

  // haves only as bases for objects of the same type and name (git's preferred bases by path)
  const names = new Set(order.map((p) => p.nameHash));
  const bases = [...haves.values()].filter((h) => h.nameHash === 0 || names.has(h.nameHash));
  const candidates: Planned[] = [];
  // prepare_pack's should_attempt_deltas, for "Compressing objects" only: git's targets
  // (`nr_deltas`) and its list (`n`, the receiver's objects too) hold every object up to
  // core.bigFileThreshold, of 50 bytes or more, where our search stops at `maxObjectSize`
  let gitTargets = 0;
  let gitListed = 0;
  /** git's targets our search leaves out: counted as done once the search ends */
  let unsearched = 0;
  for (const p of [...order, ...bases]) {
    if (p.reuse && p.reuse.kind > 4) continue; // a reused delta
    if (p.noDelta) continue; // the delta attribute unset: neither target nor base
    if (!(await header(objects, p))) continue;
    const size = p.size as number;
    if (size >= MIN_DELTA_TARGET && size <= gitBigFileThreshold) {
      gitListed++;
      if (!p.have) {
        gitTargets++;
        if (size > maxObjectSize) unsearched++;
      }
    }
    // prepare_pack lists no object under 50 bytes, the receiver's ones included
    if (size > maxObjectSize || size < MIN_DELTA_TARGET) continue;
    candidates.push(p);
  }
  const rank = new Map(candidates.map((p, i) => [p, i]));
  // type_size_sort: every key descending (the type's order only groups them), then the list
  // order
  candidates.sort(
    (a, b) =>
      TYPE_CODE[b.type as ObjectTypeString] - TYPE_CODE[a.type as ObjectTypeString] ||
      (b.nameHash > a.nameHash ? 1 : b.nameHash < a.nameHash ? -1 : 0) ||
      // the receiver's objects first: bases for what follows (git's preferred_base)
      Number(b.have) - Number(a.have) ||
      (islands ? islands.compare(a.id, b.id) : 0) ||
      (b.size as number) - (a.size as number) ||
      (rank.get(a) as number) - (rank.get(b) as number),
  );

  // prepare_pack: "Compressing objects" over git's targets (not the receiver's objects), shown
  // only when there are targets and more than one object listed (`nr_deltas && n > 1`)
  const compressing =
    gitTargets > 0 && gitListed > 1
      ? startProgress(progress, "Compressing objects", gitTargets)
      : startProgress(undefined, "");
  // ll_find_deltas passes window + 1: the target's slot and `window` bases
  const slots = windowSize + 1;
  const array: (WindowEntry | undefined)[] = new Array(slots);
  let idx = 0;
  let count = 0;
  let held = 0;
  /** An entry's content, read the first time a delta is tried with it (git's try_delta). */
  const dataOf = async (w: WindowEntry): Promise<Uint8Array> => {
    if (!w.data) {
      w.data = await load(objects, w.p.id);
      w.bytes += w.data.length;
      held += w.data.length;
      noteHeld();
    }
    return w.data;
  };
  /** try_delta: -1 for another type (the search stops), 1 when `src` gives the best delta yet. */
  const tryDelta = async (trg: WindowEntry, src: WindowEntry, maxDepth: number) => {
    const p = trg.p;
    if (src.p.type !== p.type) return -1;
    // a delta between two objects of one pack, the target stored whole, was tried (and
    // discarded) when that pack was written; a have is always tried
    if (p.wholeIn !== undefined && p.wholeIn === src.p.wholeIn && !src.p.have) return 0;
    if (src.depth >= maxDepth) return 0;
    const trgSize = p.size as number;
    const srcSize = src.p.size as number;
    const maxSize = trg.delta
      ? scaledMaxSize(trg.delta.length, maxDepth, src.depth, trg.depth)
      : scaledMaxSize(Math.floor(trgSize / 2) - rawLength, maxDepth, src.depth, 1);
    if (maxSize <= 0) return 0;
    const sizeDiff = srcSize < trgSize ? trgSize - srcSize : 0;
    if (sizeDiff >= maxSize) return 0;
    if (trgSize < Math.floor(srcSize / 32)) return 0;
    if (islands && !islands.sameIsland(p.id, src.p.id)) return 0;
    const data = await dataOf(trg);
    const base = await dataOf(src);
    if (src.index === undefined) {
      src.index = coder.index(base);
      const extra = coder.indexBytes(src.index);
      src.bytes += extra;
      held += extra;
      noteHeld();
    }
    const d = coder.encode(src.index, data, maxSize);
    if (!d) return 0;
    // prefer only shallower same-sized deltas
    if (trg.delta && d.length === trg.delta.length && src.depth + 1 >= trg.depth) return 0;
    trg.delta = d;
    trg.base = src;
    trg.depth = src.depth + 1;
    return 1;
  };
  for (const p of candidates) {
    const old = array[idx];
    if (old) held -= old.bytes;
    const n: WindowEntry = { p, bytes: 0, depth: 0 };
    array[idx] = n;
    while (held > windowMemory && count > 1) {
      const tail = (idx + slots - count) % slots;
      held -= (array[tail] as WindowEntry).bytes;
      array[tail] = undefined;
      count--;
    }
    // no delta is computed to create objects not packed (the receiver's)
    if (!p.have) {
      // the reused deltas on p get as much deeper as p does
      const maxDepth = depth - (p.reusedAbove ?? 0);
      let bestBase = -1;
      if (maxDepth > 0) {
        for (let j = slots - 1; j > 0; j--) {
          let other = idx + j;
          if (other >= slots) other -= slots;
          const m = array[other];
          if (!m) break;
          const ret = await tryDelta(n, m, maxDepth);
          if (ret < 0) break;
          if (ret > 0) bestBase = other;
        }
      }
      compressing.tick();
      if (n.base && n.delta) {
        // a whole reused copy is replaced by the delta
        p.reuse = undefined;
        p.deltaBase = n.base.p;
        p.depth = n.depth;
        if (n.delta.length <= cacheLeft) {
          p.delta = n.delta;
          cacheLeft -= n.delta.length;
        }
        n.delta = undefined;
        n.base = undefined;
        // a target already at the depth limit is pointless in the window: its slot is reused
        if (maxDepth <= n.depth) continue;
        // move the best base up in the window, after the target, to keep it longer
        const swap = array[bestBase];
        let dist = (slots + idx - bestBase) % slots;
        let dst = bestBase;
        while (dist--) {
          const from = (dst + 1) % slots;
          array[dst] = array[from];
          dst = from;
        }
        array[dst] = swap;
      }
    }
    idx++;
    if (count + 1 < slots) count++;
    if (idx >= slots) idx = 0;
  }
  if (unsearched > 0) compressing.tick(unsearched);
  compressing.stop();
  if (stats) {
    stats.windowPeakBytes = peakHeld;
    // computed deltas stay until written: what the cache gave out is its peak
    stats.deltaCachePeakBytes = deltaCacheSize - cacheLeft;
  }
}

async function* once(d: Uint8Array): AsyncGenerator<Uint8Array> {
  yield d;
}

/** Entries up to this size are deflated synchronously, larger ones streamed. */
const SYNC_DEFLATE_LIMIT = 64 * 1024;

/** A small object's content (checked against its size), deflated in one synchronous call. */
async function* syncDeflated(
  o: GitObject,
  id: ObjectId,
  level: number,
): AsyncGenerator<Uint8Array> {
  let bytes: Uint8Array;
  if (o.bytes) {
    bytes = o.bytes;
    await o.content[Symbol.asyncIterator]().return?.();
    if (bytes.length > o.size) throw new Error(`object ${id} is longer than its size ${o.size}`);
    if (bytes.length < o.size) throw new Error(`object ${id} is shorter than its size ${o.size}`);
  } else {
    const chunks: Uint8Array[] = [];
    for await (const c of sized(o, id)) chunks.push(c);
    bytes = chunks.length === 1 ? (chunks[0] as Uint8Array) : concatBytes(chunks);
  }
  yield deflateSync([bytes], { level });
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let n = 0;
  for (const c of chunks) n += c.length;
  const out = new Uint8Array(n);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** An object's content, checked against its declared size. */
async function* sized(o: GitObject, id: ObjectId): AsyncGenerator<Uint8Array> {
  let n = 0;
  for await (const c of o.content) {
    n += c.length;
    if (n > o.size) throw new Error(`object ${id} is longer than its size ${o.size}`);
    yield c;
  }
  if (n !== o.size) throw new Error(`object ${id} is shorter than its size ${o.size}`);
}

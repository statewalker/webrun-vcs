/**
 * Reading a pack's reachability bitmap (`pack-<id>.bitmap`, git's bitmap format v1:
 * Documentation/technical/bitmap-format.adoc, pack-bitmap.c):
 *
 *  - the header: `BITM`, version 1, the options (`BITMAP_OPT_FULL_DAG` required,
 *    `BITMAP_OPT_HASH_CACHE`, `BITMAP_OPT_LOOKUP_TABLE`, `BITMAP_OPT_PSEUDO_MERGES`), the entry
 *    count and the checksum of the pack it belongs to;
 *  - four EWAH bitmaps of the objects of each type (commits, trees, blobs, tags);
 *  - one entry per selected commit: its position in the idx, an XOR offset (the entry's
 *    bitmap is stored XORed with the one that many entries before it), flags, the bitmap;
 *  - optional sections at the end, before the trailing hash: pseudo-merges (`pseudo-merge.ts`:
 *    each one's parents and their reach are read and checked; the per-commit table is not
 *    used, readers cascade over the list as git's `cascade_pseudo_merges`), the lookup table
 *    (entries are read in order anyway, which gives the same bitmaps) and the name-hash cache
 *    (one 32-bit path hash per object, in idx order).
 *
 * The pack checksum in the header and the trailing hash are the repository's object format's
 * (`rawLength` bytes; SHA-256 in a SHA-256 repository): the header is 12 bytes plus that width.
 * The pack's format (`BitmapPack.objectFormat`, SHA-1 when absent) decides, never the file.
 *
 * Bit `n` stands for the `n`-th object of the pack in pack order (by offset), which comes from
 * the pack's reverse index (`PackFile.packOrder`, computed from the idx's offsets).
 *
 * A file that cannot be used throws `PackBitmapError` with git's message (`corrupted bitmap
 * index file (wrong header)`, ...); callers fall back to walking, as git does. Unlike git, the
 * trailing checksum (git checks it only in fsck) and the pack checksum in the header (git
 * checks it only for multi-pack bitmaps) are checked on open, as a stale or damaged bitmap
 * would silently drop objects from served packs. A bitmap claiming more bits than the pack has
 * objects (its size or its runs) is refused too (`bitmap larger than its pack`), and readers
 * ignore bits at or above the pack's count, so a crafted file cannot allocate without bound or
 * mark objects outside the pack.
 */
import { EwahBitmap, RawBitmap } from "@statewalker/vcs-utils";
import { type ObjectFormat, SHA1_OBJECT_FORMAT } from "@statewalker/vcs-utils/hash";
import { bytesToHex } from "@statewalker/vcs-utils/hash/utils";
import type { ObjectId } from "../common/id/index.js";
import type { ObjectTypeString } from "../history/objects/object-types.js";

export const BITMAP_OPT_FULL_DAG = 0x1;
export const BITMAP_OPT_HASH_CACHE = 0x4;
export const BITMAP_OPT_LOOKUP_TABLE = 0x10;
export const BITMAP_OPT_PSEUDO_MERGES = 0x20;
/** git's MAX_XOR_OFFSET: an entry is XORed with one of the 160 before it at most. */
export const MAX_BITMAP_XOR_OFFSET = 160;
/** The header before the pack checksum: `BITM`, version, options, entry count. */
const HEADER_FIXED = 12;
const LOOKUP_TRIPLET = 16;

/** What a bitmap needs of its pack: the idx order, the pack order, lookups. */
export interface BitmapPack {
  readonly packId: string;
  readonly count: number;
  /**
   * The object format of the pack's repository (SHA-1 when absent): the width of the bitmap's
   * pack checksum and trailer, and the hash of the trailer
   */
  readonly objectFormat?: ObjectFormat;
  /** For each entry in pack order, its idx position. */
  packOrder(): Uint32Array;
  idAt(i: number): ObjectId;
  indexOf(id: ObjectId): number;
}

/** A bitmap file git would refuse; the message is git's (without `error: `). */
export class PackBitmapError extends Error {
  override name = "PackBitmapError";
}

/** One selected commit of a bitmap file, as stored. */
export interface PackBitmapEntry {
  /** The commit */
  id: ObjectId;
  /** Its position in the idx */
  indexPosition: number;
  /** The entry it is XORed with, as an offset back (0: none) */
  xorOffset: number;
  flags: number;
}

/** One pseudo-merge of a bitmap file: a set of commits and the objects they reach together. */
export interface PackBitmapPseudoMerge {
  /** Its parents, by pack position (commits of the pack) */
  readonly commits: EwahBitmap;
  /** What they reach, by pack position (a superset of `commits`) */
  readonly bitmap: EwahBitmap;
}

/** A pack's bitmap, read and checked. */
export interface PackBitmapIndex {
  readonly pack: BitmapPack;
  /** The header's options (`BITMAP_OPT_*`). */
  readonly options: number;
  /** The selected commits, in file order. */
  readonly entries: readonly PackBitmapEntry[];
  /**
   * The pseudo-merges (`BITMAP_OPT_PSEUDO_MERGES`), in file order: each one's parents and
   * what they reach, by pack position. Empty without the section.
   */
  readonly pseudoMerges: readonly PackBitmapPseudoMerge[];
  /** The objects of each type, by pack position. */
  readonly commits: EwahBitmap;
  readonly trees: EwahBitmap;
  readonly blobs: EwahBitmap;
  readonly tags: EwahBitmap;
  /** The name-hash cache, by idx position (with `BITMAP_OPT_HASH_CACHE`). */
  readonly hashes?: Uint32Array;
  /** Objects in the pack. */
  readonly count: number;
  /** The pack position of `id`, -1 when the pack does not hold it. */
  position(id: ObjectId): number;
  /** The id at pack position `pos`. */
  idAt(pos: number): ObjectId;
  /** The name hash of the object at pack position `pos` (0 without a cache). */
  nameHashAt(pos: number): number;
  /** The type of the object at pack position `pos`. */
  typeAt(pos: number): ObjectTypeString | undefined;
  /** Whether `id` has a stored bitmap. */
  has(id: ObjectId): boolean;
  /** The reachability bitmap of a selected commit (XOR chain resolved), or undefined. */
  bitmapFor(id: ObjectId): EwahBitmap | undefined;
}

/**
 * How a bitmap file is read. */
export interface ParsePackBitmapOptions {
  /**
   * Objects below the pack (an incremental multi-pack-index layer: `multiPackIndexLayerBitmap`),
   * whose bits come first: the bitmaps may span them and the pack's own objects. Default 0.
   */
  baseObjects?: number;
}

/**
 * Reads a `.bitmap` file of `pack`. Throws `PackBitmapError` (git's message) when it cannot be
 * used; `path` names the file in the checksum message.
 *
 * @example
 * ```typescript
 * const index = parsePackBitmap(bytes, pack, ".git/objects/pack/pack-1234.bitmap");
 * const reach = index.bitmapFor(tipCommit); // positions in pack order
 * ```
 */
export function parsePackBitmap(
  bytes: Uint8Array,
  pack: BitmapPack,
  path = "",
  readOptions: ParsePackBitmapOptions = {},
): PackBitmapIndex {
  const format = pack.objectFormat ?? SHA1_OBJECT_FORMAT;
  const HASH_SIZE = format.rawLength;
  const HEADER_SIZE = HEADER_FIXED + HASH_SIZE;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = bytes.length;
  if (size < HEADER_SIZE + HASH_SIZE)
    throw new PackBitmapError("corrupted bitmap index (too small)");
  if (bytes[0] !== 0x42 || bytes[1] !== 0x49 || bytes[2] !== 0x54 || bytes[3] !== 0x4d)
    throw new PackBitmapError("corrupted bitmap index file (wrong header)");
  const version = view.getUint16(4);
  if (version !== 1)
    throw new PackBitmapError(`unsupported version '${version}' for bitmap index file`);
  const options = view.getUint16(6);
  const entryCount = view.getUint32(8);
  const packChecksum = bytesToHex(bytes.subarray(HEADER_FIXED, HEADER_SIZE));
  if ((options & BITMAP_OPT_FULL_DAG) === 0)
    throw new PackBitmapError(
      "unsupported options for bitmap index file (Git requires BITMAP_OPT_FULL_DAG)",
    );
  const sum = format
    .createUnsafeHasher()
    .update(bytes.subarray(0, size - HASH_SIZE))
    .digest();
  for (let i = 0; i < HASH_SIZE; i++) {
    if (sum[i] !== bytes[size - HASH_SIZE + i])
      throw new PackBitmapError(`bitmap file '${path}' has invalid checksum`);
  }
  if (packChecksum !== pack.packId)
    throw new PackBitmapError("checksum doesn't match in pack and bitmap");

  const count = pack.count;
  let indexEnd = size - HASH_SIZE;
  let hashes: Uint32Array | undefined;
  if (options & BITMAP_OPT_HASH_CACHE) {
    const cacheSize = count * 4;
    if (cacheSize > indexEnd - HEADER_SIZE)
      throw new PackBitmapError("corrupted bitmap index file (too short to fit hash cache)");
    hashes = new Uint32Array(count);
    const at = indexEnd - cacheSize;
    for (let i = 0; i < count; i++) hashes[i] = view.getUint32(at + i * 4);
    indexEnd = at;
  }
  if (options & BITMAP_OPT_LOOKUP_TABLE) {
    const tableSize = entryCount * LOOKUP_TRIPLET;
    if (tableSize > indexEnd - HEADER_SIZE)
      throw new PackBitmapError("corrupted bitmap index file (too short to fit lookup table)");
    indexEnd -= tableSize;
  }
  let pseudoSection: { start: number; tableOffset: number; end: number } | undefined;
  if (options & BITMAP_OPT_PSEUDO_MERGES) {
    if (8 > indexEnd - HEADER_SIZE)
      throw new PackBitmapError(
        "corrupted bitmap index file (too short to fit pseudo-merge table header)",
      );
    const tableSize = Number(view.getBigUint64(indexEnd - 8));
    if (tableSize > indexEnd - HEADER_SIZE)
      throw new PackBitmapError(
        "corrupted bitmap index file (too short to fit pseudo-merge table)",
      );
    pseudoSection = {
      start: indexEnd - tableSize,
      tableOffset: tableSize >= 24 ? Number(view.getBigUint64(indexEnd - 16)) : 0,
      end: indexEnd,
    };
    indexEnd -= tableSize;
  }

  let pos = HEADER_SIZE;
  // no bitmap describes more objects than the pack has (git's never do; git does not check,
  // ours refuses a crafted one rather than expand its runs or size into memory)
  const maxWords = Math.ceil((count + (readOptions.baseObjects ?? 0)) / 64);
  const readEwah = (): EwahBitmap => {
    const r = EwahBitmap.read(bytes, pos, indexEnd);
    if (!r?.bitmap.isWellFormed())
      throw new PackBitmapError("failed to load bitmap index (corrupted?)");
    if (r.bitmap.bitSize > maxWords * 64 || r.bitmap.expandedWords() > maxWords)
      throw new PackBitmapError("corrupted bitmap index file (bitmap larger than its pack)");
    pos = r.next;
    return r.bitmap;
  };
  const commits = readEwah();
  const trees = readEwah();
  const blobs = readEwah();
  const tags = readEwah();

  const entries: PackBitmapEntry[] = [];
  const stored: EwahBitmap[] = [];
  const byId = new Map<ObjectId, number>();
  for (let i = 0; i < entryCount; i++) {
    if (indexEnd - pos < 6)
      throw new PackBitmapError(`corrupt ewah bitmap: truncated header for entry ${i}`);
    const indexPosition = view.getUint32(pos);
    const xorOffset = bytes[pos + 4] as number;
    const flags = bytes[pos + 5] as number;
    pos += 6;
    if (indexPosition >= count)
      throw new PackBitmapError(`corrupt ewah bitmap: commit index ${indexPosition} out of range`);
    if (xorOffset > MAX_BITMAP_XOR_OFFSET || xorOffset > i)
      throw new PackBitmapError("corrupted bitmap pack index");
    const id = pack.idAt(indexPosition);
    stored.push(readEwah());
    if (byId.has(id)) throw new PackBitmapError(`duplicate entry in bitmap index: '${id}'`);
    byId.set(id, i);
    entries.push({ id, indexPosition, xorOffset, flags });
  }

  const pseudoMerges = pseudoSection
    ? readPseudoMerges(bytes, view, pseudoSection, maxWords, commits)
    : [];

  // pack position <-> idx position
  const order = pack.packOrder();
  let inverse: Uint32Array | undefined;
  const packPosOf = (indexPos: number): number => {
    if (!inverse) {
      inverse = new Uint32Array(count);
      for (let p = 0; p < count; p++) inverse[order[p] as number] = p;
    }
    return inverse[indexPos] as number;
  };
  const resolved: (EwahBitmap | undefined)[] = new Array(entryCount);
  const resolve = (i: number): EwahBitmap => {
    // iterative down the XOR chain, then composed back up
    const chain: number[] = [];
    let k = i;
    while (resolved[k] === undefined) {
      chain.push(k);
      const off = (entries[k] as PackBitmapEntry).xorOffset;
      if (off === 0) break;
      k -= off;
    }
    let base: EwahBitmap | undefined = resolved[k];
    for (let c = chain.length - 1; c >= 0; c--) {
      const at = chain[c] as number;
      const own = stored[at] as EwahBitmap;
      base = base === undefined ? own : EwahBitmap.xor(own, base);
      resolved[at] = base;
    }
    return resolved[i] as EwahBitmap;
  };
  const typeBitmaps: [EwahBitmap, ObjectTypeString][] = [
    [commits, "commit"],
    [trees, "tree"],
    [blobs, "blob"],
    [tags, "tag"],
  ];
  let types: Uint8Array | undefined;
  const TYPE_NAMES: (ObjectTypeString | undefined)[] = [undefined, "commit", "tree", "blob", "tag"];

  return {
    pack,
    options,
    entries,
    pseudoMerges,
    commits,
    trees,
    blobs,
    tags,
    ...(hashes ? { hashes } : {}),
    count,
    position(id) {
      const i = pack.indexOf(id);
      return i < 0 ? -1 : packPosOf(i);
    },
    idAt: (p) => pack.idAt(order[p] as number),
    nameHashAt: (p) => (hashes ? (hashes[order[p] as number] as number) : 0),
    typeAt(p) {
      if (!types) {
        const t = new Uint8Array(count);
        typeBitmaps.forEach(([b], k) => {
          for (const bit of b.bits()) if (bit < count) t[bit] = k + 1;
        });
        types = t;
      }
      return TYPE_NAMES[types[p] as number];
    },
    has: (id) => byId.has(id),
    bitmapFor(id) {
      const i = byId.get(id);
      return i === undefined ? undefined : resolve(i);
    },
  };
}

/**
 * The pseudo-merges of a section (git's load_bitmap_header and use_pseudo_merge), checked
 * more than git checks them, since a wrong pseudo-merge drops objects from served packs: the
 * trailer's counts must fit the section, each pseudo-merge's offset must lie before the
 * commit table and its two bitmaps there, its parents must be commits of the pack (at least
 * one) and its bitmap must hold them. Anything else refuses the whole bitmap.
 */
function readPseudoMerges(
  bytes: Uint8Array,
  view: DataView,
  section: { start: number; tableOffset: number; end: number },
  maxWords: number,
  commitsOfPack: EwahBitmap,
): PackBitmapPseudoMerge[] {
  const { start, end } = section;
  const size = end - start;
  const bad = (what: string) =>
    new PackBitmapError(`corrupted bitmap index file, pseudo-merge table ${what}`);
  if (size < 24) throw bad("too short");
  const nr = view.getUint32(end - 24);
  const commitsNr = view.getUint32(end - 20);
  if (nr * 8 + 24 > size) throw bad("too short");
  const tableStart = start + section.tableOffset;
  if (section.tableOffset > size - 24 - nr * 8) throw bad("has a bad commit table offset");
  if (commitsNr * 12 > end - 24 - nr * 8 - tableStart) throw bad("has too many commits");
  const pack = RawBitmap.fromEwah(commitsOfPack);
  const out: PackBitmapPseudoMerge[] = [];
  const offsetsAt = end - 24 - nr * 8;
  for (let i = 0; i < nr; i++) {
    const at = Number(view.getBigUint64(offsetsAt + i * 8));
    if (at < start || at >= tableStart) throw bad("has an out-of-bounds pseudo-merge");
    const read = (from: number) => {
      const r = EwahBitmap.read(bytes, from, tableStart);
      if (!r?.bitmap.isWellFormed()) throw bad("has a corrupt pseudo-merge");
      if (r.bitmap.bitSize > maxWords * 64 || r.bitmap.expandedWords() > maxWords)
        throw new PackBitmapError("corrupted bitmap index file (bitmap larger than its pack)");
      return r;
    };
    const c = read(at);
    const b = read(c.next);
    const parents = RawBitmap.fromEwah(c.bitmap);
    if (parents.popcount() === 0 || !parents.isSubsetOf(pack))
      throw bad("has a pseudo-merge whose parents are not commits");
    if (!parents.isSubsetOf(RawBitmap.fromEwah(b.bitmap)))
      throw bad("has a pseudo-merge that does not reach its parents");
    out.push({ commits: c.bitmap, bitmap: b.bitmap });
  }
  return out;
}

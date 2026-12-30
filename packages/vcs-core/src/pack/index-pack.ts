/**
 * index-pack over FilesApi, after git's builtin/index-pack.c:
 *
 *   1. one sequential pass over the incoming stream while it is stored as `<packDir>/tmp_pack_*`
 *      (refused at its first 12 bytes if it is not a pack, bounded by `maxPackSize`): entry
 *      headers, delta bases, every zlib stream inflated once (stopping past the declared size),
 *      CRC-32 per entry, ids of non-delta objects, the trailer; an OFS_DELTA whose base is still
 *      among the recent contents (`RecentContents`, within `baseCacheBytes`) is resolved at once,
 *      which most are, since git writes a base just before its deltas;
 *   2. the deltas left resolved depth first from each base, through a byte-bounded base cache;
 *      entries are re-read through a few small windows over the stored pack (one storage read
 *      serves many), the deltas kept from phase 1 within `deltaStashBytes` not re-read at all;
 *   3. thin packs (`externalBase` given, git's `--fix-thin`): every REF_DELTA still unresolved,
 *      in pack order, has its base looked up once, verified (its content must hash to the id),
 *      appended as a whole object and its subtree resolved; the pack is then rewritten with the
 *      new entry count and trailer (git's fixup_pack_header_footer);
 *   4. `.idx` v2; the pack is renamed into place first, the idx last.
 *
 * Per-entry state lives in typed arrays (about 80 bytes an entry), so 200 000 objects fit in a
 * Durable Object. Any failure removes every temporary.
 */

import {
  OrderedMap,
  type ProgressMonitor,
  type ProgressTask,
  startProgress,
} from "@statewalker/vcs-utils";
import {
  CompressionError,
  compressBlockPako,
  createInflaterPool,
  type InflaterPool,
  inflateWhole,
  type StreamInflater,
} from "@statewalker/vcs-utils/compression";
import { applyGitDelta, DeltaError, DeltaResultTooLargeError } from "@statewalker/vcs-utils/diff";
import { type ObjectFormat, SHA1_OBJECT_FORMAT } from "@statewalker/vcs-utils/hash";
import { CRC32 } from "@statewalker/vcs-utils/hash/crc32";
import type { Hasher } from "@statewalker/vcs-utils/hash/hasher";
import { bytesToHex, hexToBytes } from "@statewalker/vcs-utils/hash/utils";
import { allocBytes } from "@statewalker/vcs-utils/streams";
import type { FilesApi } from "../common/files/index.js";
import type { ObjectId } from "../common/id/index.js";
import { CorruptObjectError } from "../history/objects/git-objects.js";
import type { ObjectTypeString } from "../history/objects/object-types.js";
import type { MemoryProfile, PackMemoryStats } from "./memory-profile.js";
import { encodePackMtimes } from "./pack-mtimes.js";
import { encodeReverseIndex } from "./pack-reverse-index.js";
import type { PackEntryInfo } from "./unpack-objects.js";

/** A pack refused by `installPack`: corrupt, hostile, over a limit, or with unresolvable deltas. */
export class PackError extends CorruptObjectError {
  override name = "PackError";
}

/**
 * A pack refused for an object larger than the import's `maxObjectSize`: an entry whose
 * header declares more, a delta whose result would be more, or a repository object over it
 * needed as a delta base. receive-pack tells it from other refusals by this class.
 */
export class ObjectTooLargeError extends PackError {
  override name = "ObjectTooLargeError";
  constructor(
    message: string,
    /** The object's size (declared, or the base's) */
    readonly size: number,
    /** The limit it is over */
    readonly limit: number,
  ) {
    super(message);
  }
}

/** The error a delta's {@link DeltaError} becomes in a pack at `offset`. */
export function deltaPackError(err: DeltaError, offset: number | undefined): PackError {
  const message = `delta at ${offset}: ${err.message}`;
  return err instanceof DeltaResultTooLargeError
    ? new ObjectTooLargeError(message, err.resultSize, err.maxSize)
    : new PackError(message);
}

/**
 * Looks up an object the receiver already has: a thin pack's missing REF_DELTA base. Return
 * `undefined` when the object is unknown. The content must hash to `id`, or the pack is refused.
 */
export type ExternalBase = (
  id: ObjectId,
) => Promise<{ type: ObjectTypeString; data: Uint8Array } | undefined>;

export interface InstallPackOptions {
  /** Completes thin packs from the local repository (git's `--fix-thin`). Without it they are refused. */
  externalBase?: ExternalBase;
  /** Largest object (or delta) accepted, by its header and by delta results. Default 1 GiB. */
  maxObjectSize?: number;
  /** Largest pack accepted, enforced while it is stored (git's `receive.maxInputSize`). Default: none. */
  maxPackSize?: number;
  /**
   * Bytes of contents kept to resolve deltas with, first while the pack arrives, then while the
   * deltas left are resolved; evicted bases are re-derived. Default 32 MiB.
   */
  baseCacheBytes?: number;
  /** Size of each window phase 2 reads the stored pack through. Default 64 KiB. */
  windowBytes?: number;
  /** Windows phase 2 keeps (the least recently used is replaced). Default 16. */
  windowCount?: number;
  /**
   * Bytes of inflated delta data kept from the first pass for phase 2, which then neither
   * re-reads nor inflates those deltas again (the others are, through the window). Default
   * 32 MiB; 0 keeps none.
   */
  deltaStashBytes?: number;
  /**
   * Limits for small hosts (`MemoryProfile`): `resolvedBaseCache`, `deltaStash` and
   * `maxObjectSize`, each used where the option of its own is not given.
   */
  memory?: MemoryProfile;
  /** Filled with the peaks of the resolved-base cache and the delta stash once resolved. */
  memoryStats?: PackMemoryStats;
  /**
   * Called for every received object once the whole pack is resolved (before it is
   * installed): the entries sent whole first, then the deltas, each group in pack order (the
   * order git's index-pack checks them in). Bases appended to complete a thin pack are local
   * objects, not reported.
   */
  onObject?: (id: ObjectId, type: ObjectTypeString, entry: PackEntryInfo) => void;
  /**
   * Called with the content of every received commit, tree and tag as soon as it is known
   * (an entry sent whole while the pack is parsed, a delta when it is resolved), in no
   * particular order; `content` is only valid during the call. What git's index-pack reads the
   * links of (`--check-self-contained-and-connected`, `--strict`) while the object is in memory.
   */
  onContent?: ObjectContentCallback;
  /**
   * Write `pack-<id>.rev` (RIDX v1) beside the pack, as git's index-pack does while
   * `pack.writeReverseIndex` is true (its default since 2.41). Default false here; the pack
   * set's `install` passes its own setting.
   */
  writeReverseIndex?: boolean;
  /**
   * Makes the pack a cruft pack: `pack-<id>.mtimes` holds this time (seconds) for each
   * object, renamed into place after the `.rev` and before the `.idx`, as git's pack-objects
   * `--cruft` writes it. When the same pack is installed already, its `.mtimes` is replaced.
   */
  mtimes?: (id: ObjectId) => number;
  /**
   * The repository's object format (default SHA-1): the hash of the objects and of the pack's
   * trailer, the width of REF_DELTA bases, of the idx's ids and of its checksums.
   */
  objectFormat?: ObjectFormat;
  /**
   * index-pack's progress (`-v`): `progressTitle` over the pack's entries as they are parsed,
   * then "Resolving deltas" over its deltas (shown only when it has some). A monitor that
   * throws stops the install, leaving nothing behind (as git's index-pack dying).
   */
  progress?: ProgressMonitor;
  /**
   * The first phase's title: "Receiving objects" (the default, git's `--stdin`), "Indexing
   * objects" (a pack file), or a caller's (`--progress-title`).
   */
  progressTitle?: string;
  /**
   * The base name's prefix (default `pack`): the files are `<namePrefix>-<id>.pack`/`.idx`, as
   * `git pack-objects <dir>/<namePrefix>` names them (the maintenance loose-objects task's
   * `loose-<id>.pack`). A name with a path separator is refused.
   */
  namePrefix?: string;
}

/** See `InstallPackOptions.onContent` (and `UnpackObjectsOptions.onContent`). */
export type ObjectContentCallback = (
  id: ObjectId,
  type: ObjectTypeString,
  content: Uint8Array,
) => void;

export interface InstalledPack {
  /** hex hash of the installed pack (its trailer); the files are `pack-<packId>.pack` / `.idx` */
  packId: string;
  /** objects in the installed pack (received and appended) */
  count: number;
  /** bases appended to complete a thin pack */
  appended: number;
  /** objects per type */
  types: Record<ObjectTypeString, number>;
}

/** One `.idx` entry. */
export interface PackIdxEntry {
  id: ObjectId;
  offset: number;
  crc32: number;
}

const TYPE_NAMES: (ObjectTypeString | undefined)[] = [undefined, "commit", "tree", "blob", "tag"];
const TYPE_CODE: Record<ObjectTypeString, number> = { commit: 1, tree: 2, blob: 3, tag: 4 };
const OFS_DELTA = 6;
const REF_DELTA = 7;
const SLICE = 1024; // inflater input per push: one push yields at most ~1 MiB
/**
 * Entries of at most this many bytes are inflated in one pass (`inflateWhole`) when their whole
 * stream is in the chunk at hand; the others, and those that fail there, are streamed.
 */
const WHOLE_INFLATE_MAX = 1 << 20;
/** The largest compressed extent a re-read collects before inflating in one pass. */
const WHOLE_EXTENT_MAX = 1 << 16;

/** A buffer reused for data only read while it is inflated (hashed, never kept). */
class Scratch {
  private buf = new Uint8Array(4096);
  take(size: number): Uint8Array {
    if (size > this.buf.length) {
      let n = this.buf.length;
      while (n < size) n *= 2;
      this.buf = new Uint8Array(n);
    }
    return this.buf.subarray(0, size);
  }
}
/** smallest possible entry: a 1-byte header and an 8-byte zlib stream (empty, fixed block) */
const MIN_ENTRY = 9;
const hex = bytesToHex;

/** `<type> <size>\0`, the header an object id hashes first. */
function objectHeaderBytes(type: ObjectTypeString, size: number): Uint8Array {
  const digits = String(size);
  const out = new Uint8Array(type.length + digits.length + 2);
  let o = 0;
  for (let k = 0; k < type.length; k++) out[o++] = type.charCodeAt(k);
  out[o++] = 0x20;
  for (let k = 0; k < digits.length; k++) out[o++] = digits.charCodeAt(k);
  out[o] = 0;
  return out;
}

const objectId = (type: ObjectTypeString, data: Uint8Array, format: ObjectFormat) =>
  format.hashObject(objectHeaderBytes(type, data.length), data);

/**
 * Struct-of-arrays entry table. Entries are in pack order (offsets ascending), appended bases
 * after the received ones; entry i ends where entry i+1 starts (the last at `dataEnd`).
 */
class Entries {
  n = 0;
  offset: Float64Array;
  size: Float64Array; // inflated size of the entry data (object or delta)
  crc: Uint32Array;
  /** OFS: base entry (phase 1); REF: the entry it was resolved against; -1 for whole objects */
  base: Int32Array;
  kind: Uint8Array; // 1-4, 6, 7
  type: Uint8Array; // resolved type 1-4, 0 while unresolved
  hdr: Uint8Array; // header length: data starts at offset + hdr
  oid: Uint8Array; // `raw` bytes per entry, once resolved
  refOid: Uint8Array; // `raw` bytes per entry, REF_DELTA base ids
  /** bytes of an id: the object format's raw length */
  readonly raw: number;
  constructor(
    public cap: number,
    readonly format: ObjectFormat = SHA1_OBJECT_FORMAT,
  ) {
    this.raw = format.rawLength;
    this.offset = new Float64Array(cap);
    this.size = new Float64Array(cap);
    this.crc = new Uint32Array(cap);
    this.base = new Int32Array(cap);
    this.kind = new Uint8Array(cap);
    this.type = new Uint8Array(cap);
    this.hdr = new Uint8Array(cap);
    this.oid = new Uint8Array(cap * this.raw);
    this.refOid = new Uint8Array(cap * this.raw);
  }
  /** Room for `more` entries beyond `n`. */
  reserve(more: number) {
    if (this.n + more > this.cap) this.growTo(this.n + more);
  }
  /** Reallocates every array to `cap` entries, one array at a time (transient: one array). */
  growTo(cap: number) {
    if (cap <= this.cap) return;
    const g = <T extends Float64Array | Uint32Array | Int32Array | Uint8Array>(a: T, w = 1): T => {
      const b = new (a.constructor as new (n: number) => T)(cap * w);
      b.set(a);
      return b;
    };
    this.offset = g(this.offset);
    this.size = g(this.size);
    this.crc = g(this.crc);
    this.base = g(this.base);
    this.kind = g(this.kind);
    this.type = g(this.type);
    this.hdr = g(this.hdr);
    this.oid = g(this.oid, this.raw);
    this.refOid = g(this.refOid, this.raw);
    this.cap = cap;
  }
  /** The hex id of entry `i` (resolved) */
  idOf(i: number): string {
    return hex(this.oid.subarray(i * this.raw, (i + 1) * this.raw));
  }
  /** The hex base id of REF_DELTA entry `i` */
  refIdOf(i: number): string {
    return hex(this.refOid.subarray(i * this.raw, (i + 1) * this.raw));
  }
  /** index of the entry at `offset`, or -1 (binary search over the first `n` entries) */
  at(offset: number): number {
    let lo = 0;
    let hi = this.n - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const o = this.offset[mid] as number;
      if (o === offset) return mid;
      if (o < offset) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  }
}

/** compares `raw`-byte ids a[ai*raw..] and b[bi*raw..] */
function cmpOid(a: Uint8Array, ai: number, b: Uint8Array, bi: number, raw: number): number {
  const x = ai * raw;
  const y = bi * raw;
  for (let k = 0; k < raw; k++) {
    const d = (a[x + k] as number) - (b[y + k] as number);
    if (d) return d;
  }
  return 0;
}

/**
 * Sequential reader over a pack without its trailer: tracks position, the pack hash and the
 * entry CRC.
 * Consumed bytes reach the CRC and the hash in runs (`account`, before the CRC or the hash is
 * read and before the chunk is replaced), not byte by byte: an entry header is a few bytes,
 * and a hash update per byte costs more than the entry's own inflate.
 */
class SequentialReader {
  pos = 0;
  private readonly crc = new CRC32();
  private chunk: Uint8Array = new Uint8Array(0);
  private at = 0;
  /** `chunk[mark, at)` is consumed but not yet in the CRC and the hash */
  private mark = 0;
  private readonly it: AsyncIterator<Uint8Array>;
  private readonly hasher: Hasher;
  constructor(source: AsyncIterable<Uint8Array>, format: ObjectFormat) {
    this.it = source[Symbol.asyncIterator]();
    this.hasher = format.createUnsafeHasher();
  }
  /** Feeds the consumed bytes not yet accounted for to the CRC and the hash. */
  private account() {
    if (this.at <= this.mark) return;
    const bytes = this.chunk.subarray(this.mark, this.at);
    this.crc.update(bytes);
    this.hasher.update(bytes);
    this.mark = this.at;
  }
  /** Starts the CRC of an entry. */
  resetCrc() {
    this.account();
    this.crc.reset();
  }
  /** The CRC of the bytes consumed since `resetCrc`. */
  crcValue(): number {
    this.account();
    return this.crc.getValue();
  }
  /** The hash of the bytes consumed. */
  digest(): Uint8Array {
    this.account();
    return this.hasher.digest();
  }
  private async fill(): Promise<boolean> {
    while (this.at >= this.chunk.length) {
      this.account();
      const r = await this.it.next();
      if (r.done) return false;
      this.chunk = r.value;
      this.at = 0;
      this.mark = 0;
    }
    return true;
  }
  /** The next byte when the current chunk has one (no await), else -1. */
  byteNow(): number {
    if (this.at >= this.chunk.length) return -1;
    this.pos++;
    return this.chunk[this.at++] as number;
  }
  async byte(): Promise<number> {
    const b = this.byteNow();
    if (b >= 0) return b;
    if (!(await this.fill())) throw new PackError(`pack truncated at ${this.pos}`);
    return this.byteNow();
  }
  async bytes(n: number): Promise<Uint8Array> {
    const out = new Uint8Array(n);
    let o = 0;
    while (o < n) {
      if (!(await this.fill())) throw new PackError(`pack truncated at ${this.pos}`);
      const k = Math.min(n - o, this.chunk.length - this.at);
      out.set(this.chunk.subarray(this.at, this.at + k), o);
      this.at += k;
      this.pos += k;
      o += k;
    }
    return out;
  }
  /**
   * Inflates a zlib stream that lies whole in the current chunk into `into`, which it must
   * fill exactly, and consumes it: true then. False, consuming nothing, otherwise (the stream
   * runs past the chunk, is corrupt, or inflates to another size): the caller inflates it with
   * `inflate`, which reports any error as it always has.
   */
  inflateWholeInChunk(into: Uint8Array): boolean {
    if (this.at >= this.chunk.length) return false;
    let r: { length: number; consumed: number };
    try {
      r = inflateWhole(this.chunk.subarray(this.at), { into });
    } catch {
      return false;
    }
    if (r.length !== into.length) return false;
    this.at += r.consumed;
    this.pos += r.consumed;
    return true;
  }
  async inflate(inflater: StreamInflater, sink: (out: Uint8Array) => void): Promise<void> {
    for (;;) {
      if (!(await this.fill()))
        throw new PackError(`pack truncated inside a zlib stream at ${this.pos}`);
      const slice = this.chunk.subarray(this.at, Math.min(this.chunk.length, this.at + SLICE));
      const r = inflater.push(slice);
      for (const o of r.out) sink(o);
      const used = r.done ? r.consumed : slice.length;
      this.at += used;
      this.pos += used;
      if (r.done) return;
    }
  }
  async close(): Promise<void> {
    await this.it.return?.();
  }
}

/**
 * Inflated delta data kept from phase 1 (`deltaStashBytes`), in slabs: one offset per entry,
 * the length being the entry's size. Deltas past the budget are not kept (phase 2 reads them
 * again), nor the large ones, each of which would push out hundreds of small ones: a small
 * delta costs as much to go back for as a large one.
 */
class DeltaStash {
  private static readonly SLAB = 2 ** 20;
  private readonly slabs: Uint8Array[] = [];
  private used = DeltaStash.SLAB; // in the last slab
  private at: Int32Array = new Int32Array(0); // slab * SLAB + offset + 1, 0 none
  private left: number;
  private readonly largest: number;
  constructor(budget: number) {
    this.left = budget;
    this.largest = Math.min(DeltaStash.SLAB, Math.max(2 ** 14, Math.floor(budget / 512)));
  }
  /** bytes of the slabs allocated (`PackMemoryStats.deltaStashPeakBytes`) */
  get allocatedBytes(): number {
    return this.slabs.length * DeltaStash.SLAB;
  }
  /** Room for the data of entry `i` (`size` bytes), or undefined when it is not kept. */
  reserve(i: number, size: number): Uint8Array | undefined {
    if (size === 0 || size > this.largest || size > this.left) return undefined;
    if (i >= this.at.length) {
      const grown = new Int32Array(Math.max(4096, this.at.length * 2, i + 1));
      grown.set(this.at);
      this.at = grown;
    }
    if (this.used + size > DeltaStash.SLAB) {
      if ((this.slabs.length + 1) * DeltaStash.SLAB > 2 ** 31 - 1) return undefined;
      this.slabs.push(new Uint8Array(DeltaStash.SLAB));
      this.used = 0;
    }
    const k = this.slabs.length - 1;
    this.at[i] = k * DeltaStash.SLAB + this.used + 1;
    const out = (this.slabs[k] as Uint8Array).subarray(this.used, this.used + size);
    this.used += size;
    this.left -= size;
    return out;
  }
  /** Forgets entry `i` (its data turned out not to be whole). */
  drop(i: number) {
    if (i < this.at.length) this.at[i] = 0;
  }
  /** The kept data of entry `i` (`size` bytes), if any. */
  get(i: number, size: number): Uint8Array | undefined {
    const a = i < this.at.length ? (this.at[i] as number) : 0;
    if (a === 0) return undefined;
    const o = a - 1;
    const k = Math.floor(o / DeltaStash.SLAB);
    const from = o - k * DeltaStash.SLAB;
    return (this.slabs[k] as Uint8Array).subarray(from, from + size);
  }
  release() {
    this.slabs.length = 0;
    this.at = new Int32Array(0);
  }
}

/**
 * Hands chunks to a consumer one at a time: `give` settles once the consumer is done with the
 * chunk (it asks for the next one, or stopped), so the producer may reuse it.
 */
class Handoff implements AsyncIterable<Uint8Array> {
  private chunk: Uint8Array | undefined;
  private over = false;
  private error: { reason: unknown } | undefined;
  private wake: (() => void) | undefined;
  private taken: (() => void) | undefined;
  /** False once the consumer stopped: what is given goes nowhere. */
  wanted = true;
  give(chunk: Uint8Array): Promise<void> {
    if (!this.wanted) return Promise.resolve();
    return new Promise((resolve) => {
      this.chunk = chunk;
      this.taken = resolve;
      this.signal();
    });
  }
  end(): void {
    this.over = true;
    this.signal();
  }
  fail(reason: unknown): void {
    if (this.over) return;
    this.error = { reason };
    this.end();
  }
  private signal(): void {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }
  private release(): void {
    const taken = this.taken;
    this.taken = undefined;
    taken?.();
  }
  stop(): void {
    this.wanted = false;
    this.release();
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
    try {
      for (;;) {
        while (!this.chunk && !this.over) {
          await new Promise<void>((resolve) => {
            this.wake = resolve;
          });
        }
        if (this.error) throw this.error.reason;
        const chunk = this.chunk;
        if (!chunk) return;
        this.chunk = undefined;
        yield chunk;
        this.release();
      }
    } finally {
      this.stop();
    }
  }
}

/** What the parser learns first, for a refusal worded by the whole pack's length. */
interface PackHeader {
  /** objects the header declares */
  count?: number;
}

/** A pack parsed to its last declared entry. */
interface ParsedEntries<T> {
  /** where the last entry ends */
  end: number;
  /** the hex hash of the bytes up to there */
  digest: string;
  result: T;
}

/** The chunks a pack is parsed and stored in: gathered up to this size from smaller ones. */
const SPOOL_CHUNK = 2 ** 17;

/**
 * Stores the pack at `path` and parses it as it goes by (phase 1): the stored pack is not read
 * back. The parser gets the pack without its trailer, the last bytes of the stream. A pack it
 * refuses is still read to its end (not stored any further), so that a sender is not cut off
 * and a failing or oversized stream is reported as such.
 */
async function spoolAndParse<T>(
  files: FilesApi,
  path: string,
  source: AsyncIterable<Uint8Array>,
  format: ObjectFormat,
  parse: (pack: AsyncIterable<Uint8Array>, header: PackHeader) => Promise<ParsedEntries<T>>,
): Promise<T & { packLen: number; packId: string }> {
  const raw = format.rawLength;
  const feed = new Handoff();
  let refused: { reason: unknown } | undefined;
  const header: PackHeader = {};
  const parsing = parse(feed, header).then(
    (parsed) => {
      feed.stop();
      return parsed;
    },
    (reason) => {
      refused = { reason };
      feed.stop();
      return undefined;
    },
  );
  let packLen = 0;
  // `buf` holds `carry` bytes already stored that the parser has not seen (they may be the
  // trailer), then the bytes gathered since
  let buf = new Uint8Array(raw + SPOOL_CHUNK);
  let carry = 0;
  let fill = 0;
  let ended = false;
  async function* spool(): AsyncGenerator<Uint8Array> {
    async function* flush(): AsyncGenerator<Uint8Array> {
      const parsed = Math.max(0, fill - raw);
      if (parsed > 0) await feed.give(buf.subarray(0, parsed));
      if (!refused) {
        const stored = buf.slice(carry, fill);
        buf.copyWithin(0, parsed, fill);
        yield stored;
      } else buf.copyWithin(0, parsed, fill);
      carry = fill - parsed;
      fill = carry;
    }
    for await (const chunk of source) {
      packLen += chunk.length;
      for (let at = 0; at < chunk.length; ) {
        const n = Math.min(chunk.length - at, buf.length - fill);
        buf.set(chunk.subarray(at, at + n), fill);
        fill += n;
        at += n;
        if (fill === buf.length) yield* flush();
      }
    }
    if (fill > carry) yield* flush();
    ended = true;
    feed.end();
  }
  try {
    await files.write(path, spool());
    if (!ended) throw new PackError("pack was not stored");
  } catch (reason) {
    feed.fail(reason);
    await parsing;
    throw reason;
  }
  const parsed = await parsing;
  const trailer = hex(buf.subarray(0, carry));
  buf = new Uint8Array(0);
  if (packLen < 12 + raw) throw new PackError("pack too short");
  if ((header.count ?? 0) > Math.floor((packLen - 12 - raw) / MIN_ENTRY)) {
    throw new PackError(
      `pack declares ${header.count} entries, more than its ${packLen} bytes can hold (truncated?)`,
    );
  }
  if (!parsed) throw (refused as unknown as { reason: unknown }).reason;
  const { end, digest, result } = parsed;
  if (end !== packLen - raw) {
    throw new PackError(
      `${packLen - raw - end} bytes after the last entry (junk after the pack, or a wrong count)`,
    );
  }
  if (trailer !== digest)
    throw new PackError(`pack checksum mismatch: trailer ${trailer}, content ${digest}`);
  return { ...result, packLen, packId: trailer };
}
/**
 * The contents most recently met while a pack is parsed, at most `limit` bytes, by entry: the
 * bases of the deltas that follow. git's writer puts a base right before the deltas made
 * against it, so most deltas find theirs here and need no second look at the pack.
 */
class RecentContents {
  private readonly contents = new OrderedMap<number, Uint8Array>();
  private held = 0;
  peakHeld = 0;
  /** contents over this are not kept: one of them would push out hundreds of others */
  readonly largest: number;
  constructor(private readonly limit: number) {
    this.largest = Math.floor(limit / 4);
  }
  /** The content of entry `i`, now the most recent. */
  get(i: number): Uint8Array | undefined {
    return this.contents.touch(i);
  }
  add(i: number, content: Uint8Array): void {
    const size = content.length + OBJECT_OVERHEAD;
    if (size > this.largest) return;
    while (this.held + size > this.limit) {
      this.held -= (this.contents.oldestValue()?.length ?? 0) + OBJECT_OVERHEAD;
      this.contents.deleteOldest();
    }
    this.contents.set(i, content);
    this.held += size;
    if (this.held > this.peakHeld) this.peakHeld = this.held;
  }
  release(): void {
    this.contents.clear();
    this.held = 0;
  }
}

/** Phase 1: one pass over the pack without its trailer, as it is stored. */
async function parse(
  source: AsyncIterable<Uint8Array>,
  declared: PackHeader,
  options: ParseOptions,
): Promise<ParsedEntries<{ t: Entries; pool: InflaterPool; resolved: number }>> {
  const pool = createInflaterPool();
  const r = new SequentialReader(source, options.format);
  try {
    return await parseWith(r, declared, pool, options);
  } finally {
    await r.close();
  }
}

interface ParseOptions {
  maxObjectSize: number;
  stash: DeltaStash;
  recent: RecentContents;
  format: ObjectFormat;
  onContent?: ObjectContentCallback;
  progress?: { monitor?: ProgressMonitor; title: string };
}

async function parseWith(
  r: SequentialReader,
  declared: PackHeader,
  pool: InflaterPool,
  { maxObjectSize, stash, recent, format, onContent, progress }: ParseOptions,
): Promise<ParsedEntries<{ t: Entries; pool: InflaterPool; resolved: number }>> {
  const raw = format.rawLength;
  const head = await r.bytes(12);
  if (String.fromCharCode(...head.subarray(0, 4)) !== "PACK")
    throw new PackError("not a pack (bad signature)");
  const view = new DataView(head.buffer, head.byteOffset, 12);
  const version = view.getUint32(4);
  const count = view.getUint32(8);
  if (version !== 2 && version !== 3) throw new PackError(`unsupported pack version ${version}`);
  declared.count = count;
  // Tables start small and grow (capped at the declared count) as entries are parsed:
  // a header can claim any number of entries, and only parsed entries earn memory.
  const t = new Entries(Math.min(count, 4096), format);
  const scratch = new Scratch();
  let resolved = 0;
  const parsing = startProgress(progress?.monitor, progress?.title ?? "", count);
  for (let i = 0; i < count; i++) {
    if (i === t.cap) {
      t.growTo(Math.min(count, t.cap * 2));
    }
    r.resetCrc();
    const offset = r.pos;
    let b = r.byteNow();
    if (b < 0) b = await r.byte();
    const kind = (b >> 4) & 7;
    if (!TYPE_NAMES[kind] && kind !== OFS_DELTA && kind !== REF_DELTA)
      throw new PackError(`bad object type ${kind} at ${offset}`);
    let size = b & 0x0f;
    let mul = 16;
    while (b & 0x80) {
      b = r.byteNow();
      if (b < 0) b = await r.byte();
      size += (b & 0x7f) * mul;
      mul *= 128;
      if (mul > 2 ** 53) throw new PackError(`object size overflow at ${offset}`);
    }
    if (size > maxObjectSize) {
      throw new ObjectTooLargeError(
        `entry at ${offset} declares ${size} bytes, over the limit of ${maxObjectSize}`,
        size,
        maxObjectSize,
      );
    }
    t.offset[i] = offset;
    t.kind[i] = kind;
    t.size[i] = size;
    t.base[i] = -1;
    if (kind === OFS_DELTA) {
      b = r.byteNow();
      if (b < 0) b = await r.byte();
      let back = b & 0x7f;
      while (b & 0x80) {
        b = r.byteNow();
        if (b < 0) b = await r.byte();
        back = (back + 1) * 128 + (b & 0x7f);
        if (back > offset) break; // already before the pack start: refused below
      }
      const baseOffset = offset - back;
      t.n = i; // search only the entries before this one
      const bi = back === 0 || baseOffset < 12 ? -1 : t.at(baseOffset);
      if (bi < 0) {
        throw new PackError(`OFS_DELTA at ${offset} points to ${baseOffset}, not an earlier entry`);
      }
      t.base[i] = bi;
    } else if (kind === REF_DELTA) {
      t.refOid.set(await r.bytes(raw), i * raw);
    }
    t.hdr[i] = r.pos - offset;
    let got = 0;
    const typeName = TYPE_NAMES[kind];
    const header = typeName ? objectHeaderBytes(typeName, size) : undefined;
    let objHash: Hasher | undefined;
    let oid: Uint8Array | undefined;
    // the base of a delta that can be resolved now
    const baseAt = t.base[i] as number;
    const base = baseAt >= 0 && size <= WHOLE_INFLATE_MAX ? recent.get(baseAt) : undefined;
    // an object sent whole is kept while it inflates as the base of the deltas to come, and a
    // commit, tree or tag for `onContent`
    const content = typeName
      ? size + OBJECT_OVERHEAD <= recent.largest || (onContent && typeName !== "blob")
        ? allocBytes(size)
        : undefined
      : base
        ? scratch.take(size) // applied below
        : stash.reserve(i, size); // a delta's data, kept for phase 2
    // in one pass when the whole stream is in the chunk at hand (most entries are small), else
    // streamed as it arrives
    const whole = size <= WHOLE_INFLATE_MAX ? (content ?? scratch.take(size)) : undefined;
    if (whole && r.inflateWholeInChunk(whole)) {
      got = size;
      // the whole object at hand: its id in one call
      if (header) oid = format.hashObject(header, whole);
    } else {
      if (header) objHash = format.createHasher().update(header);
      const inflater = pool.acquire();
      try {
        await r.inflate(inflater, (out) => {
          got += out.length;
          // stop at the first byte past the declared size: never inflate a bomb to its end
          if (got > size)
            throw new PackError(`entry at ${offset} inflates past its declared ${size} bytes`);
          objHash?.update(out);
          content?.set(out, got - out.length);
        });
      } catch (err) {
        inflater.abort();
        stash.drop(i);
        // zlib errors are the pack's; storage errors (EIO…) pass through unchanged
        if (err instanceof CompressionError) {
          throw new PackError(`entry at ${offset}: ${(err as Error).message}`);
        }
        throw err;
      }
    }
    if (got !== size)
      throw new PackError(`entry at ${offset} inflates to ${got} bytes, header says ${size}`);
    t.crc[i] = r.crcValue();
    if (header) {
      t.oid.set(oid ?? (objHash as Hasher).digest(), i * raw);
      t.type[i] = kind;
      if (content) {
        if (onContent && typeName !== "blob") {
          onContent(t.idOf(i), typeName as ObjectTypeString, content);
        }
        recent.add(i, content);
      }
    } else if (base && content) {
      const type = t.type[baseAt] as number;
      const name = TYPE_NAMES[type] as ObjectTypeString;
      let data: Uint8Array | undefined;
      try {
        data = applyGitDelta(base, content, maxObjectSize, allocBytes);
      } catch (err) {
        if (!(err instanceof DeltaError)) throw err;
        // reported by phase 2, once the pack is known to be whole
        stash.reserve(i, size)?.set(content);
      }
      if (data) {
        t.type[i] = type;
        t.oid.set(objectId(name, data, format), i * raw);
        resolved++;
        if (onContent && name !== "blob") onContent(t.idOf(i), name, data);
        recent.add(i, data);
      }
    }
    parsing.update(i + 1);
  }
  parsing.stop();
  t.n = count;
  return { end: r.pos, digest: hex(r.digest()), result: { t, pool, resolved } };
}

/**
 * Ranged reads through a few small windows: an entry that fits is served from a window holding
 * it, else a window is read from the entry on (one storage read of `windowBytes`), replacing the
 * least recently used of `windowCount`; larger entries are read directly. Phase 2 jumps between
 * a base and its deltas all over the pack, so several short windows hit more often than one
 * long one, and short reads are cheap (the Node FilesApi serves reads of up to 64 KiB
 * synchronously; a longer window mostly reads bytes nobody asks for).
 */
class WindowReader {
  private readonly paths: string[] = [];
  private readonly starts: number[] = [];
  private readonly bufs: (Uint8Array | null)[] = [];
  private readonly used: number[] = [];
  private clock = 0;
  constructor(
    private readonly files: FilesApi,
    private readonly windowBytes: number,
    private readonly windowCount: number,
  ) {}
  async *range(
    path: string,
    fileEnd: number,
    start: number,
    length: number,
  ): AsyncGenerator<Uint8Array> {
    if (length > this.windowBytes / 2) {
      yield* this.files.read(path, { start, length });
      return;
    }
    let k = -1;
    for (let w = 0; w < this.bufs.length; w++) {
      const b = this.bufs[w];
      const from = this.starts[w] as number;
      if (b && path === this.paths[w] && start >= from && start + length <= from + b.length) {
        k = w;
        break;
      }
    }
    if (k < 0) {
      // the least recently used window (or a new one) is replaced: released before the read
      k = this.bufs.length < this.windowCount ? this.bufs.length : 0;
      for (let w = 1; w < this.bufs.length && this.bufs.length >= this.windowCount; w++)
        if ((this.used[w] as number) < (this.used[k] as number)) k = w;
      this.bufs[k] = null;
      const want = Math.min(this.windowBytes, fileEnd - start);
      const nb = new Uint8Array(want);
      let o = 0;
      for await (const c of this.files.read(path, { start, length: want })) {
        if (o + c.length > want) throw new PackError(`${path} grew while reading`);
        nb.set(c, o);
        o += c.length;
      }
      if (o < length) throw new PackError(`${path} truncated at ${start + o}`);
      this.bufs[k] = nb.subarray(0, o);
      this.paths[k] = path;
      this.starts[k] = start;
    }
    this.used[k] = ++this.clock;
    const w = this.bufs[k] as Uint8Array;
    const from = this.starts[k] as number;
    yield w.subarray(start - from, start - from + length);
  }
  release() {
    this.bufs.length = 0;
    this.paths.length = 0;
    this.starts.length = 0;
    this.used.length = 0;
  }
}

/** Bytes [start, start + length) of the logical pack (received part, then appended entries). */
type RangeRead = (start: number, length: number) => AsyncIterable<Uint8Array>;

/** Inflates one entry's data (exactly `size` bytes). */
async function loadEntry(
  read: RangeRead,
  t: Entries,
  i: number,
  end: number,
  inflater: StreamInflater,
): Promise<Uint8Array> {
  const size = t.size[i] as number; // ≤ maxObjectSize, checked when the entry was parsed
  const offset = t.offset[i] as number;
  const dataStart = offset + (t.hdr[i] as number);
  const out = allocBytes(size);
  let o = 0;
  let done = false;
  try {
    let source: AsyncIterable<Uint8Array> | Iterable<Uint8Array> = read(dataStart, end - dataStart);
    if (size <= WHOLE_INFLATE_MAX && end - dataStart <= WHOLE_EXTENT_MAX) {
      // the extent at once: inflated in one pass when it comes as one chunk and inflates to
      // exactly its size; else streamed from the chunks read (errors reported as always). The
      // compressed extent is bounded too: a small object padded with empty deflate blocks can
      // span far more than it inflates to, and such an extent keeps streaming as before
      const chunks: Uint8Array[] = [];
      for await (const c of source) chunks.push(c);
      if (chunks.length === 1) {
        try {
          if (inflateWhole(chunks[0] as Uint8Array, { into: out }).length === size) {
            inflater.abort();
            return out;
          }
        } catch {
          // streamed below
        }
      }
      source = chunks;
    }
    for await (const c of source) {
      for (let at = 0; at < c.length && !done; at += SLICE) {
        const r = inflater.push(c.subarray(at, at + SLICE));
        for (const x of r.out) {
          if (o + x.length > out.length) throw new PackError(`entry at ${offset} grew on re-read`);
          out.set(x, o);
          o += x.length;
        }
        done = r.done;
      }
    }
  } catch (err) {
    inflater.abort();
    if (err instanceof CompressionError) {
      throw new PackError(`entry at ${offset} could not be re-read: ${(err as Error).message}`);
    }
    throw err; // PackError, or a storage error, unchanged
  }
  if (!done || o !== size) {
    inflater.abort();
    throw new PackError(`entry at ${offset} could not be re-read`);
  }
  return out;
}

/** heap bytes of a Uint8Array beyond its data (object + backing store header), counted in the budget */
const OBJECT_OVERHEAD = 96;

/**
 * Phase 2 (and thin completion): resolution state shared by every root. Memory, as git's
 * index-pack (delta_base_cache_limit, prune_base_data / get_base_data):
 *  - a frame whose children are all taken is released BEFORE its last child is descended into,
 *    so a linear chain holds the current base and the new result, not the whole chain;
 *  - frames below the top keep their content only within `baseCacheBytes`; an evicted base is
 *    re-derived by following base links (`t.base`) to a cached frame or a whole object, and the
 *    bases rebuilt on the way are kept in their frames (git's get_base_data).
 * The stack itself is typed arrays (entry, type, child cursors: 17 bytes a level) and the frames'
 * contents one array slot each, so a 100 000-deep comb costs a few MiB, not an object per level.
 * Children are taken REF children last-first, then OFS children last-first.
 */
class Resolver {
  private readonly ofsHead: Int32Array; // last OFS child (in pack order) of an entry, -1 none
  private readonly ofsNext: Int32Array; // previous OFS child of the same base
  private readonly refs: Int32Array; // REF_DELTA entries sorted by (base id, position)
  private readonly depthOf: Int32Array; // entry → its stack level, -1 when not on the stack
  private sI = new Int32Array(64);
  private sType = new Uint8Array(64);
  private sOfs = new Int32Array(64); // next OFS child to take, -1 none
  private sRef = new Int32Array(64); // next REF child position in `refs` (counting down)
  private sRefLo = new Int32Array(64); // first REF child position
  /** Resolved entries with an unresolved delta somewhere below them, not gone through yet */
  private readonly below: Uint8Array;
  private readonly contents: (Uint8Array | null)[] = [];
  private depth = 0;
  private evictFrom = 0; // levels below this hold no content
  private held = 0;
  /** the most `held` reached (`PackMemoryStats.resolvedBasePeakBytes`) */
  peakHeld = 0;
  constructor(
    private readonly t: Entries,
    private readonly load: (i: number) => Uint8Array | Promise<Uint8Array>,
    private readonly opts: {
      maxObjectSize: number;
      baseCacheBytes: number;
      onContent?: ObjectContentCallback;
      /** "Resolving deltas": one unit per delta resolved */
      resolving?: ProgressTask;
    },
  ) {
    const n = t.n;
    this.ofsHead = new Int32Array(n).fill(-1);
    this.ofsNext = new Int32Array(n).fill(-1);
    this.depthOf = new Int32Array(n).fill(-1);
    let refCount = 0;
    for (let i = 0; i < n; i++) {
      if (t.kind[i] === OFS_DELTA) {
        const b = t.base[i] as number;
        this.ofsNext[i] = this.ofsHead[b] as number;
        this.ofsHead[b] = i;
      } else if (t.kind[i] === REF_DELTA) refCount++;
    }
    const refs = new Int32Array(refCount);
    let k = 0;
    for (let i = 0; i < n; i++) if (t.kind[i] === REF_DELTA) refs[k++] = i;
    refs.sort((a, b) => cmpOid(t.refOid, a, t.refOid, b, t.raw) || a - b);
    this.refs = refs;
    // an entry's offset base comes before it, so one pass from the end sees every subtree
    this.below = new Uint8Array(n);
    for (let i = n - 1; i >= 0; i--) {
      if (!t.type[i]) continue;
      if (!this.below[i] && this.hasWork(i)) this.below[i] = 1;
      if (this.below[i] && t.kind[i] === OFS_DELTA) this.below[t.base[i] as number] = 1;
    }
  }
  /** Distinct base ids of the REF_DELTAs still unresolved (an upper bound on appended bases). */
  distinctUnresolvedBases(): number {
    const t = this.t;
    let count = 0;
    let last = -1;
    for (const c of this.refs) {
      if (t.type[c]) continue;
      if (last < 0 || cmpOid(t.refOid, last, t.refOid, c, t.raw) !== 0) count++;
      last = c;
    }
    return count;
  }
  /** [lo, hi) of the REF children of entry i (by its resolved id) */
  private refRange(i: number): [number, number] {
    const t = this.t;
    let lo = 0;
    let hi = this.refs.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (cmpOid(t.refOid, this.refs[mid] as number, t.oid, i, t.raw) < 0) lo = mid + 1;
      else hi = mid;
    }
    let end = lo;
    while (
      end < this.refs.length &&
      cmpOid(t.refOid, this.refs[end] as number, t.oid, i, t.raw) === 0
    )
      end++;
    return [lo, end];
  }
  private hasChildren(i: number): boolean {
    const [lo, hi] = this.refRange(i);
    return hi > lo || (i < this.ofsHead.length && (this.ofsHead[i] as number) >= 0);
  }
  /** Whether a delta made against entry `i` is still unresolved. */
  private hasWork(i: number): boolean {
    const t = this.t;
    const [lo, hi] = this.refRange(i);
    for (let k = lo; k < hi; k++) if (!t.type[this.refs[k] as number]) return true;
    if (i >= this.ofsHead.length) return false;
    for (let c = this.ofsHead[i] as number; c >= 0; c = this.ofsNext[c] as number) {
      if (!t.type[c]) return true;
    }
    return false;
  }
  private hasMore(d: number): boolean {
    return (this.sRef[d] as number) >= (this.sRefLo[d] as number) || (this.sOfs[d] as number) >= 0;
  }
  private nextChild(d: number): number {
    const r = this.sRef[d] as number;
    if (r >= (this.sRefLo[d] as number)) {
      this.sRef[d] = r - 1;
      return this.refs[r] as number;
    }
    const c = this.sOfs[d] as number;
    if (c >= 0) this.sOfs[d] = this.ofsNext[c] as number;
    return c;
  }
  private patch(base: Uint8Array, d: Uint8Array, at: number) {
    try {
      return applyGitDelta(base, d, this.opts.maxObjectSize, allocBytes);
    } catch (err) {
      // only format errors become PackError; anything else (e.g. allocation failure) is not ours
      if (err instanceof DeltaError) throw deltaPackError(err, at);
      throw err;
    }
  }
  private levelOf(i: number): number {
    if (i < this.depthOf.length) return this.depthOf[i] as number;
    // appended entries are only ever roots (level 0)
    return this.depth > 0 && this.sI[0] === i ? 0 : -1;
  }
  private setContent(d: number, c: Uint8Array | null) {
    const old = this.contents[d];
    if (old) this.held -= old.length + OBJECT_OVERHEAD;
    this.contents[d] = c;
    if (c) {
      this.held += c.length + OBJECT_OVERHEAD;
      if (this.held > this.peakHeld) this.peakHeld = this.held;
      if (d < this.evictFrom) this.evictFrom = d;
    }
  }
  private evict() {
    for (let d = this.evictFrom; d < this.depth - 1 && this.held > this.opts.baseCacheBytes; d++) {
      if (this.contents[d]) this.setContent(d, null);
      this.evictFrom = d + 1;
    }
  }
  private push(i: number, type: number, content: Uint8Array) {
    const d = this.depth;
    if (d === this.sI.length) {
      const grow = <T extends Int32Array | Uint8Array>(a: T): T => {
        const b = new (a.constructor as new (n: number) => T)(a.length * 2);
        b.set(a);
        return b;
      };
      this.sI = grow(this.sI);
      this.sType = grow(this.sType);
      this.sOfs = grow(this.sOfs);
      this.sRef = grow(this.sRef);
      this.sRefLo = grow(this.sRefLo);
    }
    const [lo, hi] = this.refRange(i);
    this.sI[d] = i;
    this.sType[d] = type;
    this.sRefLo[d] = lo;
    this.sRef[d] = hi - 1;
    this.sOfs[d] = i < this.ofsHead.length ? (this.ofsHead[i] as number) : -1;
    if (i < this.depthOf.length) this.depthOf[i] = d;
    this.depth++;
    this.setContent(d, content);
    this.evict();
  }
  private pop() {
    const d = --this.depth;
    const i = this.sI[d] as number;
    if (i < this.depthOf.length) this.depthOf[i] = -1;
    this.setContent(d, null);
    this.contents.length = d;
    if (this.evictFrom > d) this.evictFrom = d;
  }
  private async derive(i: number): Promise<Uint8Array> {
    const t = this.t;
    const chain: number[] = [];
    let cur = i;
    let content: Uint8Array | undefined;
    for (;;) {
      const lv = this.levelOf(cur);
      const c = lv >= 0 ? this.contents[lv] : null;
      if (c) {
        content = c;
        break;
      }
      if (t.kind[cur] !== OFS_DELTA && t.kind[cur] !== REF_DELTA) {
        content = await this.load(cur);
        break;
      }
      chain.push(cur);
      cur = t.base[cur] as number;
      if (cur < 0) throw new PackError(`cannot re-derive the base of the entry at ${t.offset[i]}`);
    }
    for (let k = chain.length - 1; k >= 0; k--) {
      const c = chain[k] as number;
      content = this.patch(content, await this.load(c), t.offset[c] as number);
      const lv = k > 0 ? this.levelOf(c) : -1;
      if (lv >= 0 && !this.contents[lv]) {
        this.setContent(lv, content);
        this.evict();
      }
    }
    return content;
  }
  /**
   * Resolves every delta left below the resolved entry `root` (content given, or derived), going
   * down through the deltas resolved while the pack arrived: each is derived once, from the base
   * at hand, however many deltas hang along a chain.
   */
  async resolveFrom(root: number, content?: Uint8Array): Promise<void> {
    const t = this.t;
    if (!(root < this.below.length ? this.below[root] : this.hasWork(root))) return;
    if (root < this.below.length) this.below[root] = 0;
    this.push(root, t.type[root] as number, content ?? (await this.derive(root)));
    while (this.depth) {
      const d = this.depth - 1;
      const child = this.nextChild(d);
      if (child < 0) {
        this.pop();
        continue;
      }
      // Reachable again through a second base with the same id (a duplicate object). git 2.43
      // refuses such packs ("already resolved (duplicate base)"); later git accepts them and
      // so do we: the delta resolves to the same object.
      const resolved = t.type[child] !== 0;
      if (resolved) {
        if (!this.below[child]) continue;
        this.below[child] = 0;
      }
      let base = this.contents[d] ?? null;
      if (!base) {
        base = await this.derive(this.sI[d] as number);
        this.setContent(d, base);
        this.evict();
      }
      const type = this.sType[d] as number;
      const result = this.patch(base, await this.load(child), t.offset[child] as number);
      if (resolved) {
        // resolved as the pack arrived: only gone through to what is left below it
        if (!this.hasMore(d)) this.pop();
        this.push(child, type, result);
        continue;
      }
      t.type[child] = type;
      t.base[child] = this.sI[d] as number;
      t.oid.set(objectId(TYPE_NAMES[type] as ObjectTypeString, result, t.format), child * t.raw);
      this.opts.resolving?.tick();
      if (this.opts.onContent && TYPE_NAMES[type] !== "blob") {
        this.opts.onContent(t.idOf(child), TYPE_NAMES[type] as ObjectTypeString, result);
      }
      if (!this.hasMore(d)) this.pop(); // release the parent before descending
      if (this.hasChildren(child)) this.push(child, type, result);
    }
  }
}

/** The entries in idx order; ties (duplicate objects) stay in pack order, as git's sort does. */
function idxOrder(t: Entries): Uint32Array {
  const order = new Uint32Array(t.n);
  for (let i = 0; i < t.n; i++) order[i] = i;
  order.sort((a, b) => cmpOid(t.oid, a, t.oid, b, t.raw) || a - b);
  return order;
}

/** `.idx` version 2 over the first `n` entries of a table, laid out as git's write_idx_file. */
function writeIdxFrom(
  t: Entries,
  packChecksum: Uint8Array,
  order: Uint32Array = idxOrder(t),
): Uint8Array {
  const n = t.n;
  const raw = t.raw;
  let large = 0;
  for (let i = 0; i < n; i++) if ((t.offset[i] as number) > 0x7fffffff) large++;
  const size = 8 + 256 * 4 + n * raw + n * 4 + n * 4 + large * 8 + 2 * raw;
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  out.set([0xff, 0x74, 0x4f, 0x63], 0);
  v.setUint32(4, 2);
  const fan = new Uint32Array(256);
  for (let i = 0; i < n; i++) (fan[t.oid[i * raw] as number] as number)++;
  let acc = 0;
  for (let i = 0; i < 256; i++) {
    acc += fan[i] as number;
    v.setUint32(8 + i * 4, acc);
  }
  let p = 8 + 1024;
  for (const i of order) {
    out.set(t.oid.subarray(i * raw, i * raw + raw), p);
    p += raw;
  }
  for (const i of order) {
    v.setUint32(p, t.crc[i] as number);
    p += 4;
  }
  let li = 0;
  const largeAt: number[] = [];
  for (const i of order) {
    const off = t.offset[i] as number;
    if (off > 0x7fffffff) {
      v.setUint32(p, (0x80000000 | li++) >>> 0);
      largeAt.push(off);
    } else v.setUint32(p, off);
    p += 4;
  }
  for (const off of largeAt) {
    v.setUint32(p, Math.floor(off / 2 ** 32));
    v.setUint32(p + 4, off >>> 0);
    p += 8;
  }
  out.set(packChecksum.subarray(0, raw), p);
  p += raw;
  out.set(t.format.createUnsafeHasher().update(out.subarray(0, p)).digest(), p);
  return out;
}

/**
 * A pack index (`.idx` version 2) laid out byte for byte as `git index-pack` writes it: entries
 * sorted by id (duplicates in the given order), the fan-out table, CRC-32s, 31-bit offsets with
 * 64-bit offsets past 2 GiB, the pack checksum and the index's own hash, in the repository's
 * object format `format` (default SHA-1): ids and the checksum of another width are refused.
 */
export function writePackIdx(
  entries: readonly PackIdxEntry[],
  packChecksum: Uint8Array,
  format: ObjectFormat = SHA1_OBJECT_FORMAT,
): Uint8Array {
  if (packChecksum.length !== format.rawLength) {
    throw new PackError(`pack checksum of ${packChecksum.length} bytes in a ${format.name} pack`);
  }
  const t = new Entries(entries.length, format);
  entries.forEach((e, i) => {
    if (e.id.length !== 2 * t.raw) throw new PackError(`not a ${format.name} object id: ${e.id}`);
    t.oid.set(hexToBytes(e.id), i * t.raw);
    t.offset[i] = e.offset;
    t.crc[i] = e.crc32;
  });
  t.n = entries.length;
  return writeIdxFrom(t, packChecksum);
}

/** pack entry header for a whole object */
function objectHeader(type: number, size: number): Uint8Array {
  const out: number[] = [];
  let b = (type << 4) | (size & 15);
  let s = Math.floor(size / 16);
  while (s) {
    out.push(b | 0x80);
    b = s & 127;
    s = Math.floor(s / 128);
  }
  out.push(b);
  return Uint8Array.from(out);
}

const rand = () => hex(crypto.getRandomValues(new Uint8Array(6)));

async function* guardedPack(
  source: AsyncIterable<Uint8Array>,
  maxPackSize: number,
): AsyncGenerator<Uint8Array> {
  let total = 0;
  let head = new Uint8Array(0);
  for await (const chunk of source) {
    total += chunk.length;
    if (total > maxPackSize) throw new PackError(`pack over the limit of ${maxPackSize} bytes`);
    if (head.length < 12) {
      const next = new Uint8Array(Math.min(12, head.length + chunk.length));
      next.set(head);
      next.set(chunk.subarray(0, next.length - head.length), head.length);
      head = next;
      if (head.length === 12) {
        const v = new DataView(head.buffer);
        if (v.getUint32(0) !== 0x5041434b) throw new PackError("not a pack: no PACK signature");
        const version = v.getUint32(4);
        if (version !== 2 && version !== 3)
          throw new PackError(`unsupported pack version ${version}`);
      }
    }
    yield chunk;
  }
}

/** Appended entries are batched: written to `tmp_thin_*` files of about this size. */
const BATCH = 2 ** 20;

/**
 * Appended entries, in offset order, as segments of the logical pack: written files of up to
 * BATCH bytes (an entry larger than BATCH gets a file of its own) and one in-memory batch being
 * filled. A fetch needing hundreds of bases writes a few files, not one per base.
 */
class AppendedStore {
  readonly segments: { start: number; length: number; path: string | null }[] = [];
  private buf: Uint8Array | null = null;
  private fill = 0;
  private k = 0;
  constructor(
    private readonly files: FilesApi,
    private readonly prefix: string,
    public end: number,
  ) {}
  get paths(): string[] {
    return this.segments.flatMap((g) => (g.path ? [g.path] : []));
  }
  /** Every path this store may have written or be writing (for cleanup on failure). */
  get allPaths(): string[] {
    return Array.from({ length: this.k }, (_, j) => `${this.prefix}${j}`);
  }
  async add(parts: Uint8Array[], total: number): Promise<void> {
    if (total > BATCH) {
      await this.flush();
      const path = `${this.prefix}${this.k++}`;
      this.segments.push({ start: this.end, length: total, path });
      await this.files.write(path, parts);
      this.end += total;
      return;
    }
    if (this.fill + total > BATCH) await this.flush();
    if (!this.buf) this.buf = new Uint8Array(BATCH);
    if (this.fill === 0) this.segments.push({ start: this.end, length: 0, path: null });
    for (const x of parts) {
      this.buf.set(x, this.fill);
      this.fill += x.length;
    }
    (this.segments[this.segments.length - 1] as { length: number }).length += total;
    this.end += total;
  }
  async flush(): Promise<void> {
    if (this.fill === 0) return;
    const g = this.segments[this.segments.length - 1] as { path: string | null };
    const path = `${this.prefix}${this.k++}`;
    await this.files.write(path, [(this.buf as Uint8Array).subarray(0, this.fill)]);
    g.path = path;
    this.fill = 0;
  }
  release() {
    this.buf = null;
  }
  /** Bytes [start, start + length) of the appended part. */
  read(win: WindowReader, start: number, length: number): AsyncIterable<Uint8Array> {
    let lo = 0;
    let hi = this.segments.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if ((this.segments[mid]?.start as number) <= start) lo = mid;
      else hi = mid - 1;
    }
    const g = this.segments[lo] as { start: number; length: number; path: string | null };
    if (start + length > g.start + g.length)
      throw new PackError(`appended entry at ${start} crosses its segment`);
    if (g.path) return win.range(g.path, g.length, start - g.start, length);
    const at = start - g.start;
    const view = (this.buf as Uint8Array).subarray(at, at + length);
    return (async function* () {
      yield view;
    })();
  }
}

/**
 * Thin completion (git's fix_unresolved_deltas): REF_DELTAs still unresolved, in pack order; each
 * missing base id is looked up once (a miss is remembered), verified, appended as a pack entry (it
 * becomes entry n of the completed pack) and its subtree resolved at once, so a later delta on a
 * thin delta's result is already resolved. The table grows once, by the number of distinct
 * missing ids. `externalBase` should refuse objects over `maxObjectSize` itself: the data is
 * materialised before it can be checked here.
 */
async function completeThin(
  t: Entries,
  resolver: Resolver,
  externalBase: ExternalBase,
  store: AppendedStore,
  maxObjectSize: number,
) {
  const received = t.n;
  t.reserve(resolver.distinctUnresolvedBases());
  const misses = new Set<string>();
  for (let i = 0; i < received; i++) {
    if (t.kind[i] !== REF_DELTA || t.type[i]) continue;
    const id = t.refIdOf(i);
    if (misses.has(id)) continue;
    const base = await externalBase(id);
    if (!base) {
      misses.add(id); // reported with the other unresolved deltas
      continue;
    }
    const code = TYPE_CODE[base.type];
    if (!code) throw new PackError(`base ${id}: unknown type ${base.type}`);
    if (base.data.length > maxObjectSize)
      throw new ObjectTooLargeError(
        `base ${id} is larger than the limit of ${maxObjectSize}`,
        base.data.length,
        maxObjectSize,
      );
    const actual = hex(objectId(base.type, base.data, t.format));
    if (actual !== id) throw new PackError(`base ${id} from the repository hashes to ${actual}`);
    // zlib level 6, as pako's default: valid for git, not byte-identical to git's own zlib
    const parts = [objectHeader(code, base.data.length), compressBlockPako(base.data)];
    const crc = new CRC32();
    let total = 0;
    for (const x of parts) {
      total += x.length;
      crc.update(x);
    }
    const start = store.end;
    await store.add(parts, total);
    t.reserve(1);
    const k = t.n++;
    t.offset[k] = start;
    t.kind[k] = code;
    t.type[k] = code;
    t.size[k] = base.data.length;
    t.hdr[k] = (parts[0] as Uint8Array).length;
    t.crc[k] = crc.getValue();
    t.base[k] = -1;
    t.oid.set(t.refOid.subarray(i * t.raw, (i + 1) * t.raw), k * t.raw);
    await resolver.resolveFrom(k, base.data);
  }
  await store.flush();
}

/**
 * The completed pack: the received pack with the new entry count, then the appended entries, and
 * the SHA-1 of it all (git's fixup_pack_header_footer). The received part is re-hashed with its
 * original header on the way and must still match its trailer (the file did not change).
 */
async function* completedPack(
  files: FilesApi,
  tmpPack: string,
  receivedEnd: number,
  receivedTrailer: string,
  count: number,
  appended: string[],
  done: (trailer: Uint8Array) => void,
  format: ObjectFormat,
): AsyncGenerator<Uint8Array> {
  const h = format.createUnsafeHasher();
  const original = format.createUnsafeHasher();
  const head = new Uint8Array(12);
  let o = 0;
  for await (const c of files.read(tmpPack, { start: 0, length: 12 })) {
    head.set(c, o);
    o += c.length;
  }
  original.update(head);
  const fixed = head.slice();
  new DataView(fixed.buffer).setUint32(8, count);
  h.update(fixed);
  yield fixed;
  for await (const c of files.read(tmpPack, { start: 12, length: receivedEnd - 12 })) {
    original.update(c);
    h.update(c);
    yield c;
  }
  if (hex(original.digest()) !== receivedTrailer)
    throw new PackError("the stored pack changed while it was being completed");
  for (const path of appended) {
    for await (const c of files.read(path)) {
      h.update(c);
      yield c;
    }
  }
  const trailer = h.digest();
  done(trailer);
  yield trailer;
}

/**
 * Installs a pack received as a byte stream into `packDir`, as `git index-pack --stdin
 * [--fix-thin]` does: the stream is stored as a temporary, checked and indexed, thin packs are
 * completed through `externalBase`, then `pack-<id>.pack` and — last — `pack-<id>.idx` are
 * renamed into place. A corrupt or hostile pack is refused with `PackError`, leaving nothing.
 */
export async function installPack(
  files: FilesApi,
  packDir: string,
  source: AsyncIterable<Uint8Array>,
  options: InstallPackOptions = {},
): Promise<InstalledPack> {
  if (options.namePrefix !== undefined && !/^[A-Za-z0-9._-]+$/.test(options.namePrefix))
    throw new Error(`invalid pack name prefix: ${options.namePrefix}`);
  const memory = options.memory ?? {};
  const maxObjectSize = options.maxObjectSize ?? memory.maxObjectSize ?? 2 ** 30;
  const format = options.objectFormat ?? SHA1_OBJECT_FORMAT;
  const baseCacheBytes = options.baseCacheBytes ?? memory.resolvedBaseCache ?? 32 * 2 ** 20;
  const maxPackSize = options.maxPackSize ?? Number.POSITIVE_INFINITY;
  const windowBytes = options.windowBytes ?? 2 ** 16;
  const windowCount = Math.max(1, options.windowCount ?? 16);
  const stash = new DeltaStash(options.deltaStashBytes ?? memory.deltaStash ?? 32 * 2 ** 20);
  const dir = packDir.replace(/\/+$/, "");
  const id = rand();
  const tmpPack = `${dir}/tmp_pack_${id}`;
  const tmpIdx = `${dir}/tmp_idx_${id}`;
  const tmpRev = `${dir}/tmp_rev_${id}`;
  const tmpMtimes = `${dir}/tmp_mtimes_${id}`;
  const tmpFixed = `${dir}/tmp_pack_${id}_fixed`;
  const win = new WindowReader(files, windowBytes, windowCount);
  let appended: AppendedStore | undefined;
  try {
    const recent = new RecentContents(baseCacheBytes);
    const parsed = await spoolAndParse(
      files,
      tmpPack,
      guardedPack(source, maxPackSize),
      format,
      (pack, header) =>
        parse(pack, header, {
          maxObjectSize,
          stash,
          recent,
          format,
          onContent: options.onContent,
          progress: {
            monitor: options.progress,
            title: options.progressTitle ?? "Receiving objects",
          },
        }),
    );
    const { t, packLen } = parsed;
    const recentPeak = recent.peakHeld;
    recent.release();
    const stats = await files.stats(tmpPack);
    if (stats?.kind !== "file" || stats.size !== packLen)
      throw new PackError("pack was not stored");
    // threaded_second_pass: "Resolving deltas" over the pack's deltas
    let deltas = 0;
    for (let i = 0; i < t.n; i++) if (t.kind[i] === OFS_DELTA || t.kind[i] === REF_DELTA) deltas++;
    const resolving = startProgress(
      deltas > 0 ? options.progress : undefined,
      "Resolving deltas",
      deltas,
    );
    if (parsed.resolved > 0) resolving.update(parsed.resolved);
    const received = t.n;
    const dataEnd = packLen - format.rawLength;
    appended = new AppendedStore(files, `${dir}/tmp_thin_${id}_`, dataEnd);
    const store = appended;
    const read: RangeRead = (start, length) =>
      start < dataEnd ? win.range(tmpPack, packLen, start, length) : store.read(win, start, length);
    const endOf = (i: number) => {
      if (i + 1 < t.n) return t.offset[i + 1] as number;
      return i < received ? dataEnd : store.end;
    };
    const resolver = new Resolver(
      t,
      (i) =>
        (i < received ? stash.get(i, t.size[i] as number) : undefined) ??
        loadEntry(read, t, i, endOf(i), parsed.pool.acquire()),
      {
        maxObjectSize,
        baseCacheBytes,
        ...(options.onContent ? { onContent: options.onContent } : {}),
        resolving,
      },
    );
    for (let i = 0; i < received; i++) {
      if (t.type[i] && t.kind[i] !== OFS_DELTA && t.kind[i] !== REF_DELTA) {
        await resolver.resolveFrom(i);
      }
    }
    if (options.externalBase)
      await completeThin(t, resolver, options.externalBase, store, maxObjectSize);
    resolving.stop();
    if (options.memoryStats) {
      options.memoryStats.resolvedBasePeakBytes = Math.max(recentPeak, resolver.peakHeld);
      options.memoryStats.deltaStashPeakBytes = stash.allocatedBytes;
    }
    store.release();
    win.release();
    stash.release();
    let missing = 0;
    let firstRef = -1;
    for (let i = 0; i < received; i++) {
      if (t.type[i]) continue;
      missing++;
      if (firstRef < 0 && t.kind[i] === REF_DELTA) firstRef = i;
    }
    if (missing) {
      throw new PackError(
        firstRef >= 0
          ? `${missing} unresolved deltas (thin pack? first missing base ${t.refIdOf(firstRef)})`
          : `${missing} deltas could not be resolved`,
      );
    }
    if (options.onObject) {
      for (const delta of [false, true]) {
        for (let i = 0; i < received; i++) {
          const isDelta = t.kind[i] === OFS_DELTA || t.kind[i] === REF_DELTA;
          if (isDelta !== delta) continue;
          options.onObject(t.idOf(i), TYPE_NAMES[t.type[i] as number] as ObjectTypeString, {
            index: i,
            delta,
          });
        }
      }
    }
    let packChecksum = hexToBytes(parsed.packId);
    let packFile = tmpPack;
    const appendedCount = t.n - received;
    if (appendedCount) {
      let fixed: Uint8Array | undefined;
      await files.write(
        tmpFixed,
        completedPack(
          files,
          tmpPack,
          dataEnd,
          parsed.packId,
          t.n,
          store.paths,
          (trailer) => {
            fixed = trailer;
          },
          format,
        ),
      );
      if (!fixed) throw new PackError("the completed pack was not written");
      packChecksum = fixed;
      packFile = tmpFixed;
      await files.remove(tmpPack);
      for (const path of store.paths) await files.remove(path);
    }
    const packId = hex(packChecksum);
    const order = idxOrder(t);
    // entries are in pack order here: the idx position of each (git's write_rev_file)
    const reverseIndex = () => {
      const rev = new Uint32Array(t.n);
      for (let k = 0; k < t.n; k++) rev[order[k] as number] = k;
      return encodeReverseIndex(rev, packChecksum, format);
    };
    const idx = writeIdxFrom(t, packChecksum, order);
    const types: Record<ObjectTypeString, number> = { commit: 0, tree: 0, blob: 0, tag: 0 };
    for (let i = 0; i < t.n; i++) types[TYPE_NAMES[t.type[i] as number] as ObjectTypeString]++;
    const result: InstalledPack = { packId, count: t.n, appended: appendedCount, types };
    const name = `${dir}/${options.namePrefix ?? "pack"}-${packId}`;
    const mtimesOf = options.mtimes;
    const mtimesBytes = mtimesOf
      ? encodePackMtimes(
          Array.from(order, (i) => mtimesOf(t.idOf(i))),
          packChecksum,
          format,
        )
      : undefined;
    if ((await files.exists(`${name}.pack`)) && (await files.exists(`${name}.idx`))) {
      // the same pack is already installed (a repeated fetch): keep it, as git does
      await files.remove(packFile);
      if (options.writeReverseIndex && !(await files.exists(`${name}.rev`))) {
        // index-pack's rename_tmp_packfile: an existing .rev is kept, a missing one installed.
        // It describes this very pack (the name is its checksum), beside its .pack and .idx.
        await files.write(tmpRev, [reverseIndex()]);
        if (!(await files.move(tmpRev, `${name}.rev`))) throw new Error(`could not move ${tmpRev}`);
      }
      if (mtimesBytes) {
        // the same cruft pack written again: its times are the new ones
        await files.write(tmpMtimes, [mtimesBytes]);
        if (!(await files.move(tmpMtimes, `${name}.mtimes`)))
          throw new Error(`could not move ${tmpMtimes}`);
      }
      return result;
    }
    await files.write(tmpIdx, [idx]);
    if (options.writeReverseIndex) await files.write(tmpRev, [reverseIndex()]);
    if (mtimesBytes) await files.write(tmpMtimes, [mtimesBytes]);
    // The pack goes first, then its reverse index, then its idx (git's pack_copy_priority):
    // readers ignore a pack without an idx. A leftover pack-<id>.pack from a crash is
    // replaced here (move overwrites).
    if (!(await files.move(packFile, `${name}.pack`)))
      throw new Error(`could not move ${packFile}`);
    if (options.writeReverseIndex && !(await files.move(tmpRev, `${name}.rev`))) {
      await safeRemove(files, `${name}.pack`);
      throw new Error(`could not move ${tmpRev}`);
    }
    if (mtimesBytes && !(await files.move(tmpMtimes, `${name}.mtimes`))) {
      await safeRemove(files, `${name}.pack`);
      if (options.writeReverseIndex) await safeRemove(files, `${name}.rev`);
      throw new Error(`could not move ${tmpMtimes}`);
    }
    if (!(await files.move(tmpIdx, `${name}.idx`))) {
      await safeRemove(files, `${name}.pack`); // no orphan pack without its idx
      if (options.writeReverseIndex) await safeRemove(files, `${name}.rev`);
      if (mtimesBytes) await safeRemove(files, `${name}.mtimes`);
      throw new Error(`could not move ${tmpIdx}`);
    }
    return result;
  } catch (e) {
    win.release();
    stash.release();
    appended?.release();
    for (const p of [tmpPack, tmpIdx, tmpRev, tmpMtimes, tmpFixed, ...(appended?.allPaths ?? [])]) {
      await safeRemove(files, p);
    }
    throw e;
  }
}

/**
 * Removes the `tmp_*` files of the pack directory last modified more than `olderThanMs` before
 * `now` (git prune's rule for `objects/pack/tmp_*`: an install interrupted by a crash or an
 * evicted Durable Object leaves them behind). Young temporaries may belong to an install in
 * progress and are kept; `pack-*` and other files are never touched. Returns the removed paths.
 */
export async function sweepPackTemporaries(
  files: FilesApi,
  packDir: string,
  olderThanMs: number,
  now: number = Date.now(),
): Promise<string[]> {
  const dir = packDir.replace(/\/+$/, "");
  if (!(await files.exists(dir))) return [];
  const limit = now - olderThanMs;
  const stale: string[] = [];
  for await (const e of files.list(dir)) {
    if (
      e.kind === "file" &&
      e.name.startsWith("tmp_") &&
      e.lastModified !== undefined &&
      e.lastModified < limit
    )
      stale.push(`${dir}/${e.name}`);
  }
  const removed: string[] = [];
  for (const p of stale) if (await files.remove(p)) removed.push(p);
  return removed;
}

/** Remove a file, ignoring any failure (cleanup must not hide the original error). */
async function safeRemove(files: FilesApi, path: string): Promise<void> {
  try {
    await files.remove(path);
  } catch {
    // best effort
  }
}

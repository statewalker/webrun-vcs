import { objectIdToBytes } from "@statewalker/vcs-core";
import {
  compareGitPaths,
  decodeGitPath,
  encodeGitPath,
  foldAsciiCase,
  hasEscapedBytes,
} from "@statewalker/vcs-utils/encoding";
import {
  type ObjectFormat,
  SHA1_OBJECT_FORMAT,
  SHA256_OBJECT_FORMAT,
} from "@statewalker/vcs-utils/hash";
import type { MergeStageValue, StagingEntry } from "./types.js";

/**
 * Git index file format constants.
 *
 * Index file format (DIRC = "DirCache"):
 * - Header: 12 bytes (signature + version + entry count)
 * - Entries: variable (62 bytes header + path + padding each)
 * - Extensions: optional (TREE, etc.)
 * - Checksum: the repository's hash (20 bytes SHA-1, 32 bytes SHA-256)
 *
 * Each entry's object id and the trailer take the object format's raw length, so the
 * fixed part of an entry is 62 bytes in SHA-1 and 74 in SHA-256 (git's `ondisk_cache_entry`
 * sized by `the_hash_algo->rawsz`).
 */

/** Index file signature "DIRC" */
export const INDEX_SIGNATURE = 0x44495243;

/** Index version 2 - minimum supported */
export const INDEX_VERSION_2 = 2;

/** Index version 3 - supports extended flags */
export const INDEX_VERSION_3 = 3;

/** Index version 4 - path compression */
export const INDEX_VERSION_4 = 4;

/** Header size in bytes */
const HEADER_SIZE = 12;

/** Bit positions in entry header (those after the object id are in {@link IndexLayout}) */
const P_CTIME = 0;
const P_MTIME = 8;
const P_DEV = 16;
const P_INO = 20;
const P_MODE = 24;
const P_UID = 28;
const P_GID = 32;
const P_SIZE = 36;
const P_OBJECTID = 40;

/**
 * Where an entry's fields after its object id are, and how long the trailer is, in one object
 * format (git sizes `ondisk_cache_entry` by `rawsz`).
 */
interface IndexLayout {
  format: ObjectFormat;
  /** Bytes of a raw id */
  rawLength: number;
  /** The flags word (after the object id) */
  pFlags: number;
  /** The extended flags word */
  pFlags2: number;
  /** Entry info length without extended flags */
  infoLen: number;
  /** Entry info length with extended flags */
  infoLenExtended: number;
  /** The trailing checksum's size */
  checksumSize: number;
  /**
   * The fewest bytes an entry takes: its fixed part, then a version 4 name's varint and NUL
   * (a version 2/3 name's NUL and padding take more)
   */
  minEntrySize: number;
}

function makeLayout(format: ObjectFormat): IndexLayout {
  const raw = format.rawLength;
  return {
    format,
    rawLength: raw,
    pFlags: P_OBJECTID + raw,
    pFlags2: P_OBJECTID + raw + 2,
    infoLen: P_OBJECTID + raw + 2,
    infoLenExtended: P_OBJECTID + raw + 4,
    checksumSize: raw,
    minEntrySize: P_OBJECTID + raw + 4,
  };
}

const SHA1_LAYOUT = makeLayout(SHA1_OBJECT_FORMAT);
const SHA256_LAYOUT = makeLayout(SHA256_OBJECT_FORMAT);

/** The layout of an index in `format` (SHA-1 when undefined). */
function layoutOf(format: ObjectFormat | undefined): IndexLayout {
  return format?.name === "sha256" ? SHA256_LAYOUT : SHA1_LAYOUT;
}

/** Maximum path length stored in flags (12 bits) */
const NAME_MASK = 0xfff;

/** Extended flags bit in P_FLAGS */
const EXTENDED = 0x4000;

/** Assume-valid flag bit */
const ASSUME_VALID = 0x8000;

/** Intent-to-add flag (in extended flags) */
const INTENT_TO_ADD = 0x20000000;

/** Skip-worktree flag (in extended flags) */
const SKIP_WORKTREE = 0x40000000;

/** Extended flags mask */
const EXTENDED_FLAGS = INTENT_TO_ADD | SKIP_WORKTREE;

/** TREE extension signature */
const _EXT_TREE = 0x54524545;

/**
 * Supported index versions.
 */
export type IndexVersion = typeof INDEX_VERSION_2 | typeof INDEX_VERSION_3 | typeof INDEX_VERSION_4;

/**
 * Parsed index file result.
 */
export interface ParsedIndex {
  version: IndexVersion;
  entries: StagingEntry[];
  /**
   * The signatures of the extensions after the entries, in file order (`TREE`, `REUC`, `link`
   * for a split index, ...). Their contents are not parsed. When one is required
   * (lowercase), `entries` are not validated: they are incomplete or need that
   * extension to be read.
   */
  extensions: string[];
  /**
   * The extensions themselves, signature and payload (a copy), in file order. Pass
   * them through `carryIndexExtensions` before writing them back with
   * `encodeIndexFile`.
   */
  extensionData: IndexExtension[];
  /** The entries' bytes, with `keepEncoding` (versions 2 and 3) */
  encoding?: IndexEncoding;
}

/**
 * Entries as encoded in an index's bytes, for the next write of the index to copy instead of
 * encoding them again: `entries[i]` (an entry object, never changed in place) is written as
 * `buffer[offsets[i], end)`, where `end` is the next entry's start (`offsets[entries.length]`
 * ends the last). A negative offset is the complement (`~start`) of bytes that are not to be
 * copied (not as the encoder would write them). Only a write of the same version copies them.
 */
export interface IndexEncoding {
  entries: readonly StagingEntry[];
  buffer: Uint8Array;
  offsets: Int32Array;
  version: IndexVersion;
  /** The raw id length of the entries' bytes (20 when absent): copied only into the same */
  rawLength?: number;
}

/** Options of {@link parseIndexFile}. */
export interface ParseIndexOptions {
  /**
   * Describe where each version 2/3 entry's bytes are (`ParsedIndex.encoding`), so that a
   * write of the entries copies them instead of encoding them (an index read and written by
   * a command keeps most of its entries). The caller hands `data` over: it must never change
   * afterwards.
   */
  keepEncoding?: boolean;
  /**
   * Check the trailing hash against the content (default true). git checks it only in
   * `fsck` (read-cache.c `verify_hdr` with `verify_index_checksum`, set by fsck alone), and
   * never for a null trailer (`index.skipHash`); index reads elsewhere pass false.
   */
  verifyChecksum?: boolean;
  /**
   * The repository's object format: the width of entry ids, of the ids in extensions and of
   * the trailer (default SHA-1)
   */
  objectFormat?: ObjectFormat;
}

/**
 * An index file git refuses to read: `lines` are what git prints on stderr before it exits
 * with status 128 (read-cache.c `do_read_index`: `verify_hdr`'s error then `die("index file
 * corrupt")`, or `create_from_disk`'s own death). Thrown by {@link parseIndexFile} for a bad
 * signature, version or trailing hash (`verifyChecksum`), and for entries or names that do not
 * fit in the file (git reads past its mapping there; ours refuses).
 *
 * @example
 * ```typescript
 * try { await parseIndexFile(bytes, { verifyChecksum: true }); }
 * catch (e) { if (e instanceof IndexCorruptError) console.error(e.lines.join("\n")); }
 * ```
 */
export class IndexCorruptError extends Error {
  override name = "IndexCorruptError";
  /** git's exit status */
  readonly exitCode = 128;
  constructor(
    message: string,
    /** git's stderr lines, without newlines */
    readonly lines: readonly string[] = ["fatal: index file corrupt"],
  ) {
    super(message);
  }

  /**
   * git's stderr lines when the command reads the index file as `path` (most lines do not
   * name it; see {@link IndexTooSmallError}).
   */
  linesAt(_path: string): readonly string[] {
    return this.lines;
  }
}

/**
 * An index file smaller than its header and trailer (read-cache.c do_read_index: `fatal:
 * <path>: index file smaller than expected`, exit 128); the path is the command's name for
 * the index file ({@link linesAt}).
 */
export class IndexTooSmallError extends IndexCorruptError {
  override name = "IndexTooSmallError";
  constructor() {
    super("Index file too small", ["fatal: index file smaller than expected"]);
  }

  override linesAt(path: string): readonly string[] {
    return [`fatal: ${path}: index file smaller than expected`];
  }
}

/** git's `index file corrupt` death after an error line of `verify_hdr` */
function corruptIndex(message: string, gitError?: string): IndexCorruptError {
  return new IndexCorruptError(
    message,
    gitError === undefined
      ? ["fatal: index file corrupt"]
      : [`error: ${gitError}`, "fatal: index file corrupt"],
  );
}

/** An index extension as stored: a four-character signature and its payload. */
export interface IndexExtension {
  signature: string;
  data: Uint8Array;
}

/** The end of index entries extension's signature (read-cache.c `CACHE_EXT_ENDOFINDEXENTRIES`). */
export const END_OF_INDEX_ENTRIES_EXTENSION = "EOIE";
/** The index entry offset table's signature (read-cache.c `CACHE_EXT_INDEXENTRYOFFSETTABLE`). */
export const INDEX_ENTRY_OFFSET_TABLE_EXTENSION = "IEOT";
/** Entries per thread git aims at when `index.threads` is true (read-cache.c `THREAD_COST`). */
const THREAD_COST = 10000;

/**
 * The configuration behind the offset extensions, as git reads it when it writes an index
 * (read-cache.c `record_eoie`, `record_ieot`, `git_config_get_index_threads`).
 */
export interface IndexOffsetSettings {
  /** `index.recordEndOfIndexEntries`; undefined (unset): follows `index.threads` */
  recordEndOfIndexEntries?: boolean;
  /** `index.recordOffsetTable`; undefined (unset): follows `index.threads` */
  recordOffsetTable?: boolean;
  /** `index.threads` as git reads it: true is 0, false is 1, a number itself; undefined unset */
  threads?: number;
  /** The processors online (git's `online_cpus`), for `index.threads=true` (default 1) */
  onlineCpus?: number;
}

/** Which offset extensions a write records (see {@link indexOffsetExtensionsOf}). */
export interface IndexOffsetExtensions {
  /** EOIE: where the entries end and a hash of the other extensions' headers, written last */
  endOfEntries: boolean;
  /** IEOT: the entries per block (git's `ieot_entries`), written first; 0 for no table */
  blockEntries: number;
}

/**
 * The offset extensions git's `do_write_index` writes for an index of `entryCount` entries:
 * EOIE when `index.recordEndOfIndexEntries` says so, else when `index.threads` is set to
 * anything but 1; IEOT only when `index.threads` is set to anything but 1 and
 * `index.recordOffsetTable` (else that same rule) allows it, and only for two blocks or more
 * (`index.threads=true`: one per 10000 entries, at most one less than the processors; a number:
 * that many, at most one per entry, a negative one per entry). Undefined when neither is
 * written.
 *
 * @example
 * ```typescript
 * indexOffsetExtensionsOf({ threads: 2 }, 10); // { endOfEntries: true, blockEntries: 5 }
 * ```
 */
export function indexOffsetExtensionsOf(
  settings: IndexOffsetSettings,
  entryCount: number,
): IndexOffsetExtensions | undefined {
  const threaded = settings.threads !== undefined && settings.threads !== 1;
  const endOfEntries = settings.recordEndOfIndexEntries ?? threaded;
  const recordTable = settings.recordOffsetTable ?? threaded;
  const threads = settings.threads ?? 1;
  let blockEntries = 0;
  if (threads !== 1 && recordTable) {
    let blocks: number;
    if (threads === 0) {
      blocks = Math.trunc(entryCount / THREAD_COST);
      const cpus = settings.onlineCpus ?? 1;
      if (blocks > cpus - 1) blocks = cpus - 1;
    } else {
      blocks = threads;
      // (git compares the int with the unsigned `cache_nr`: a negative count is past it too)
      if (blocks < 0 || blocks > entryCount) blocks = entryCount;
    }
    if (blocks > 1) blockEntries = Math.ceil(entryCount / blocks);
  }
  if (!endOfEntries && blockEntries === 0) return undefined;
  return { endOfEntries, blockEntries };
}

/**
 * What git prints when it reads an index file under `index.threads` (read-cache.c
 * `do_read_index`): with more than one thread (`true` is one per 10000 entries, at most the
 * processors online), a valid EOIE (`read_eoie_extension`) takes one of them, and with more
 * than one left the IEOT is read (`read_ieot_extension`), whose `error()` lines git prints
 * before it goes on reading the entries without it: `error: invalid IEOT version <n>` (`%d`
 * of the 32-bit word) and `error: invalid number of IEOT entries 0`. Empty when git prints
 * nothing (fewer threads, no or a garbled EOIE, no IEOT, a valid one).
 *
 * @example
 * ```typescript
 * indexOffsetReadErrors(bytes, { threads: 3 }, SHA1_OBJECT_FORMAT);
 * // ["error: invalid IEOT version -559038737"]
 * ```
 */
export function indexOffsetReadErrors(
  data: Uint8Array,
  settings: Pick<IndexOffsetSettings, "threads" | "onlineCpus">,
  format: ObjectFormat,
): string[] {
  if (data.length < 12) return [];
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let threads = settings.threads ?? 1;
  if (threads === 0) {
    threads = Math.trunc(view.getUint32(8) / THREAD_COST);
    const cpus = settings.onlineCpus ?? 1;
    if (threads > cpus) threads = cpus;
  }
  if (threads <= 1) return [];
  const start = endOfEntriesOffset(data, view, format);
  if (start === undefined) return [];
  // the EOIE's thread loads the extensions
  if (--threads <= 1) return [];
  const raw = format.rawLength;
  let at = start;
  let ext: { at: number; size: number } | undefined;
  while (at + 8 <= data.length - raw) {
    const size = view.getUint32(at + 4);
    if (signatureAt(data, at) === INDEX_ENTRY_OFFSET_TABLE_EXTENSION) {
      ext = { at: at + 8, size };
      break;
    }
    at += 8 + size;
  }
  if (!ext || ext.at + 4 > data.length) return [];
  const version = view.getInt32(ext.at);
  if (version !== 1) return [`error: invalid IEOT version ${version}`];
  if (ext.size >= 4 && Math.trunc((ext.size - 4) / 8) === 0) {
    return ["error: invalid number of IEOT entries 0"];
  }
  return [];
}

/** The four bytes at `at` as a signature. */
function signatureAt(data: Uint8Array, at: number): string {
  return String.fromCharCode(
    data[at] as number,
    data[at + 1] as number,
    data[at + 2] as number,
    data[at + 3] as number,
  );
}

/**
 * read-cache.c `read_eoie_extension`: where the extensions start, from an EOIE that is last,
 * of the right size, pointing between the header and itself, whose hash of the extension
 * headers matches and whose walk ends at it; undefined otherwise. Its size is SHA-1's in
 * every repository (git's `EOIE_SIZE`), so a SHA-256 index's EOIE is never valid here.
 */
function endOfEntriesOffset(
  data: Uint8Array,
  view: DataView,
  format: ObjectFormat,
): number | undefined {
  const raw = format.rawLength;
  // read-cache.c's EOIE_SIZE is 4 + GIT_SHA1_RAWSZ whatever the hash: git's reader never
  // takes the 36-byte EOIE its SHA-256 writer writes, so no IEOT is read there
  const eoieSize = 4 + 20;
  const withHeader = 8 + eoieSize;
  if (data.length < 12 + withHeader + raw) return undefined;
  const eoie = data.length - withHeader - raw;
  if (signatureAt(data, eoie) !== END_OF_INDEX_ENTRIES_EXTENSION) return undefined;
  if (view.getUint32(eoie + 4) !== eoieSize) return undefined;
  const offset = view.getUint32(eoie + 8);
  if (offset < 12 || offset >= eoie) return undefined;
  const hasher = format.createUnsafeHasher();
  let at = offset;
  while (at < eoie) {
    if (at + 8 > data.length) return undefined;
    hasher.update(data.subarray(at, at + 8));
    at += 8 + view.getUint32(at + 4);
  }
  const hash = hasher.digest();
  const stored = data.subarray(eoie + 12, eoie + 12 + raw);
  for (let i = 0; i < raw; i++) if (hash[i] !== stored[i]) return undefined;
  return at === eoie ? offset : undefined;
}

/**
 * The extensions as written: IEOT first (`starts[i]`, the byte offset of entry `i`, at every
 * `blockEntries`-th entry, with the block's entry count), then `extensions`, then EOIE (the
 * offset where the entries end, then the hash of every other extension's 8-byte header),
 * as `do_write_index` lays them out. A given EOIE or IEOT (carried from a read) is left out.
 */
function withOffsetExtensions(
  extensions: readonly IndexExtension[],
  tables: IndexOffsetExtensions | undefined,
  starts: ArrayLike<number>,
  count: number,
  entriesEnd: number,
  layout: IndexLayout,
): readonly IndexExtension[] {
  if (!tables) return extensions;
  const out: IndexExtension[] = [];
  const block = tables.blockEntries;
  if (block > 0 && count > 0) {
    const blocks = Math.ceil(count / block);
    const data = new Uint8Array(4 + 8 * blocks);
    const view = new DataView(data.buffer);
    view.setUint32(0, 1); // IEOT_VERSION
    for (let k = 0; k < blocks; k++) {
      const first = k * block;
      view.setUint32(4 + 8 * k, starts[first] as number);
      view.setUint32(8 + 8 * k, Math.min(block, count - first));
    }
    out.push({ signature: INDEX_ENTRY_OFFSET_TABLE_EXTENSION, data });
  }
  for (const ext of extensions) {
    if (
      ext.signature !== END_OF_INDEX_ENTRIES_EXTENSION &&
      ext.signature !== INDEX_ENTRY_OFFSET_TABLE_EXTENSION
    ) {
      out.push(ext);
    }
  }
  if (tables.endOfEntries) {
    // (not an object id: the hash git's write_index_ext_header feeds, the same bytes)
    const hasher = layout.format.createUnsafeHasher();
    const head = new Uint8Array(8);
    const headView = new DataView(head.buffer);
    for (const ext of out) {
      for (let i = 0; i < 4; i++) head[i] = ext.signature.charCodeAt(i);
      headView.setUint32(4, ext.data.length);
      hasher.update(head);
    }
    const data = new Uint8Array(4 + layout.rawLength);
    new DataView(data.buffer).setUint32(0, entriesEnd);
    data.set(hasher.digest(), 4);
    out.push({ signature: END_OF_INDEX_ENTRIES_EXTENSION, data });
  }
  return out;
}

/**
 * Parse Git index file format.
 *
 * Supports versions 2, 3, and 4.
 *
 * @param data Raw index file bytes
 * @returns Parsed index with version and entries
 * @throws Error on invalid format or checksum mismatch
 */
export async function parseIndexFile(
  data: Uint8Array,
  options: ParseIndexOptions = {},
): Promise<ParsedIndex> {
  const layout = layoutOf(options.objectFormat);
  const CHECKSUM_SIZE = layout.checksumSize;
  if (data.length < HEADER_SIZE + CHECKSUM_SIZE) {
    throw new IndexTooSmallError();
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let offset = 0;

  // Parse header (verify_hdr; git prints the signature as the host reads it, little-endian)
  const signature = view.getUint32(offset);
  if (signature !== INDEX_SIGNATURE) {
    throw corruptIndex(
      `Invalid index file signature: expected DIRC, got ${signature.toString(16)}`,
      `bad signature 0x${view.getUint32(offset, true).toString(16).padStart(8, "0")}`,
    );
  }
  offset += 4;

  const version = view.getUint32(offset) as IndexVersion;
  if (version < INDEX_VERSION_2 || version > INDEX_VERSION_4) {
    throw corruptIndex(`Unsupported index version: ${version}`, `bad index version ${version | 0}`);
  }
  offset += 4;

  const entryCount = view.getUint32(offset);
  offset += 4;
  // every entry takes at least MIN_ENTRY_SIZE bytes: a count the file cannot hold is corrupt
  // (checked before anything is allocated for the entries)
  if (entryCount > (data.length - HEADER_SIZE - CHECKSUM_SIZE) / layout.minEntrySize) {
    throw corruptIndex(`Index file corrupt: ${entryCount} entries in ${data.length} bytes`);
  }

  // Verify checksum before parsing entries (verify_hdr: a null trailer is index.skipHash's)
  if (options.verifyChecksum !== false) {
    const storedChecksum = data.subarray(data.length - CHECKSUM_SIZE);
    if (storedChecksum.some((b) => b !== 0)) {
      const computedChecksum = await layout.format.digest(
        data.subarray(0, data.length - CHECKSUM_SIZE),
      );
      if (!arraysEqual(storedChecksum, computedChecksum)) {
        throw corruptIndex("Index file checksum mismatch", "bad index file sha1 signature");
      }
    }
  }

  // Parse entries, in one pass over the bytes (no result object per entry besides the entry)
  const entries: StagingEntry[] = new Array(entryCount);
  let previousPath = "";
  // the entries whose paths still need `validatePath` (a short ASCII path is checked as its
  // bytes are read, see pathAt)
  let unchecked: number[] | undefined;

  // where each entry's bytes start (a version 2/3 write copies them, see IndexEncoding);
  // complemented for an entry whose extended-flags word the encoder would not write as read
  const offsets =
    options.keepEncoding === true && version !== INDEX_VERSION_4
      ? new Int32Array(entryCount + 1)
      : undefined;
  for (let i = 0; i < entryCount; i++) {
    const entry = parseEntry(data, view, offset, version, previousPath, layout);
    entries[i] = entry;
    if (!parsedPathChecked) {
      unchecked ??= [];
      unchecked.push(i);
    }
    if (offsets) offsets[i] = parsedExtendedAsRead ? offset : ~offset;
    previousPath = entry.path;
    offset = parsedEnd;
  }
  if (offsets) offsets[entryCount] = offset;
  if (offset > data.length - CHECKSUM_SIZE) {
    throw corruptIndex(`Index file corrupt: entries end past the checksum (at ${offset})`);
  }

  // Extensions: a 4-byte signature and a 4-byte size, then the data, up to the checksum
  const extensions: string[] = [];
  const extensionData: IndexExtension[] = [];
  const end = data.length - CHECKSUM_SIZE;
  while (offset + 8 <= end) {
    const size = view.getUint32(offset + 4);
    // a size past the checksum: not an extension git wrote; stop (the entries are complete)
    if (offset + 8 + size > end) break;
    const signature = String.fromCharCode(...data.subarray(offset, offset + 4));
    extensions.push(signature);
    extensionData.push({ signature, data: data.slice(offset + 8, offset + 8 + size) });
    offset += 8 + size;
  }

  // A required extension we do not understand (a split index's `link`) changes what
  // the entries mean: entries there may legitimately have empty paths. Leave them
  // as they are; callers refuse such an index (see `assertWritableIndexExtensions`).
  if (unchecked && !extensions.some((sig) => !/^[A-Z]/.test(sig))) {
    for (const i of unchecked) validatePath((entries[i] as StagingEntry).path);
  }

  return {
    version,
    entries,
    extensions,
    extensionData,
    // (the entries' list as parsed: the caller may edit the one it is given)
    ...(offsets
      ? {
          encoding: {
            entries: entries.slice(),
            buffer: data,
            offsets,
            version,
            rawLength: layout.rawLength,
          },
        }
      : {}),
  };
}

/** The char codes of "0" to "f". */
const HEX_CHARS = Array.from("0123456789abcdef", (c) => c.charCodeAt(0));
/** The char codes of the id {@link hexIdAt} is converting, by raw length (it never awaits). */
const ID_CHARS_20: number[] = new Array(40).fill(0);
const ID_CHARS_32: number[] = new Array(64).fill(0);

/** The hex object id of the `rawLength` bytes at `data[at]` (no view per id). */
function hexIdAt(data: Uint8Array, at: number, rawLength = 20): string {
  const chars = rawLength === 32 ? ID_CHARS_32 : ID_CHARS_20;
  for (let i = 0; i < rawLength; i++) {
    const b = data[at + i] as number;
    chars[2 * i] = HEX_CHARS[b >> 4] as number;
    chars[2 * i + 1] = HEX_CHARS[b & 15] as number;
  }
  return String.fromCharCode.apply(null, chars);
}

/** Arrays of each length up to {@link SHORT_PATH}, reused to build ASCII paths. */
const SHORT_PATH = 96;
const PATH_CHARS: number[][] = Array.from({ length: SHORT_PATH + 1 }, (_, n) =>
  new Array(n).fill(0),
);

/**
 * The path in the `length` bytes at `data[at]` ({@link decodeGitPath}): a short ASCII one
 * built from its char codes without a view of the bytes, any other decoded as bytes. Sets
 * {@link parsedPathChecked} when the bytes read pass {@link validAsciiPath} (no empty
 * component, no `.git` one in any case, no NUL), so that the path needs no `validatePath`.
 */
function pathAt(data: Uint8Array, at: number, length: number): string {
  if (length <= SHORT_PATH && length > 0) {
    const chars = PATH_CHARS[length] as number[];
    let ascii = true;
    let valid = true;
    let start = 0;
    for (let k = 0; k < length; k++) {
      const c = data[at + k] as number;
      if (c >= 0x80) {
        ascii = false;
        break;
      }
      chars[k] = c;
      if (c === 0x2f) {
        if (k === start || isDotGit(data, at + start, k - start)) valid = false;
        start = k + 1;
      } else if (c === 0) valid = false;
    }
    if (ascii) {
      if (start === length || isDotGit(data, at + start, length - start)) valid = false;
      parsedPathChecked = valid;
      return String.fromCharCode.apply(null, chars);
    }
  }
  parsedPathChecked = false;
  return decodeGitPath(data.subarray(at, at + length));
}

/** Whether the `len` bytes at `data[at]` are `.git` in any case */
function isDotGit(data: Uint8Array, at: number, len: number): boolean {
  return (
    len === 4 &&
    data[at] === 0x2e &&
    ((data[at + 1] as number) | 0x20) === 0x67 &&
    ((data[at + 2] as number) | 0x20) === 0x69 &&
    ((data[at + 3] as number) | 0x20) === 0x74
  );
}

/** Where the entry {@link parseEntry} last parsed ends (no result object per entry). */
let parsedEnd = 0;
/** Whether the path of the entry {@link parseEntry} last parsed is known valid already */
let parsedPathChecked = false;
/**
 * Whether the entry {@link parseEntry} last parsed has the extended-flags word exactly when
 * the encoder would write one (see `IndexEncoding`)
 */
let parsedExtendedAsRead = true;

/**
 * Parse a single index entry (its end in {@link parsedEnd}).
 */
function parseEntry(
  data: Uint8Array,
  view: DataView,
  offset: number,
  version: IndexVersion,
  previousPath: string,
  layout: IndexLayout,
): StagingEntry {
  const startOffset = offset;
  // the entry's fixed part (and its name, checked below) must end before the trailer
  const end = data.length - layout.checksumSize;
  if (offset + layout.infoLen > end) {
    throw corruptIndex(`Index file corrupt: entry at ${offset} past the end of the entries`);
  }

  // Timestamps (ctime, mtime - each 8 bytes: seconds + nanoseconds)
  const ctimeSeconds = view.getUint32(offset);
  const ctimeNanos = view.getUint32(offset + 4);
  offset += 8;

  const mtimeSeconds = view.getUint32(offset);
  const mtimeNanos = view.getUint32(offset + 4);
  offset += 8;

  // Device and inode
  const dev = view.getUint32(offset);
  offset += 4;
  const ino = view.getUint32(offset);
  offset += 4;

  // Mode
  const mode = view.getUint32(offset);
  offset += 4;

  // UID and GID (kept, so a rewrite does not make git see every entry as changed)
  const uid = view.getUint32(offset);
  const gid = view.getUint32(offset + 4);
  offset += 8;

  // Size
  const size = view.getUint32(offset);
  offset += 4;

  // Object ID (the format's raw length)
  const objectId = hexIdAt(data, offset, layout.rawLength);
  offset += layout.rawLength;

  // Flags (2 bytes)
  const flags = view.getUint16(offset);
  offset += 2;

  const stage = ((flags >> 12) & 0x3) as MergeStageValue;
  const hasExtended = (flags & EXTENDED) !== 0;
  const assumeValid = (flags & ASSUME_VALID) !== 0;
  const nameLength = flags & NAME_MASK;

  // Extended flags (version 3+, if EXTENDED bit set)
  let intentToAdd = false;
  let skipWorktree = false;

  if (hasExtended) {
    if (offset + 2 > end) {
      throw corruptIndex(`Index file corrupt: entry at ${startOffset} past the end of the entries`);
    }
    const extFlags = view.getUint16(offset) << 16;
    offset += 2;
    intentToAdd = (extFlags & INTENT_TO_ADD) !== 0;
    skipWorktree = (extFlags & SKIP_WORKTREE) !== 0;

    // Check for unsupported extended flags (create_from_disk's death)
    if ((extFlags & ~EXTENDED_FLAGS) !== 0) {
      throw new IndexCorruptError(`Unrecognized extended flags: ${extFlags.toString(16)}`, [
        `fatal: unknown index entry format 0x${(extFlags >>> 0).toString(16).padStart(8, "0")}`,
      ]);
    }
  }

  // Path parsing
  let path: string;

  if (version === INDEX_VERSION_4) {
    // Version 4: path compression
    // Read varint for bytes to remove from previous path
    const { value: toRemove, bytesRead } = readVarint(data, offset, end);
    offset += bytesRead;

    // Read null-terminated path suffix
    const { bytes: suffix, nextOffset: pathEnd } = readNullTerminated(data, offset, end);
    offset = pathEnd;

    // Reconstruct path: prefix from previous + suffix (counted in bytes)
    const previous = encodeGitPath(previousPath);
    const prefixLen = previous.length - toRemove;
    if (prefixLen < 0) {
      throw new IndexCorruptError(
        `Invalid path compression: removing ${toRemove} from ${previous.length} bytes`,
        [`fatal: malformed name field in the index, near path '${previousPath}'`],
      );
    }
    const whole = new Uint8Array(prefixLen + suffix.length);
    whole.set(previous.subarray(0, prefixLen));
    whole.set(suffix, prefixLen);
    path = decodeGitPath(whole);
    parsedPathChecked = false;
  } else {
    // Version 2/3: uncompressed path, its length from the flags (CE_NAMEMASK) unless 0xfff
    let length = nameLength;
    if (nameLength === NAME_MASK) {
      // Long path (>= 0xfff bytes): up to its NUL (create_from_disk's strlen)
      const { value: pathStr, nextOffset: pathEnd } = readNullTerminated(data, offset, end);
      path = pathStr;
      parsedPathChecked = false;
      length = pathEnd - 1 - offset;
    } else {
      // Short path
      if (offset + nameLength > end) {
        throw corruptIndex(`Index file corrupt: name of entry at ${startOffset} past the end`);
      }
      path = pathAt(data, offset, nameLength);
    }

    // The entry's size as git works it out (ondisk_ce_size): the name and one NUL, padded to
    // 8 bytes, whatever the byte after the name holds
    offset = startOffset + ((offset - startOffset + length + 8) & ~7);
  }

  // Paths are validated by the caller, once the extensions are known

  // Convert timestamps to milliseconds
  const mtime = mtimeSeconds * 1000 + Math.floor(mtimeNanos / 1_000_000);
  const ctime = ctimeSeconds * 1000 + Math.floor(ctimeNanos / 1_000_000);

  const entry: StagingEntry = {
    path,
    mode,
    objectId,
    stage,
    size,
    mtime,
    ctime,
    dev,
    ino,
    mtimeNs: mtimeNanos,
    ctimeNs: ctimeNanos,
    uid,
    gid,
    assumeValid,
    intentToAdd,
    skipWorktree,
  };

  parsedEnd = offset;
  parsedExtendedAsRead = hasExtended === (intentToAdd || skipWorktree);
  return entry;
}

/** Entries are gathered into chunks of about this many bytes before they are yielded. */
const INDEX_CHUNK_SIZE = 64 * 1024;

/**
 * Encode entries in Git index format, as chunks.
 *
 * Entries are validated and sorted by (path, stage) before anything is yielded,
 * so an invalid path or object id throws here and not halfway through a write. The chunks
 * (the header, entries gathered into about 64 KiB pieces, then the trailing
 * SHA-1, computed as they go) are produced as they are pulled, so an index is
 * never built as one buffer.
 *
 * @example
 * ```typescript
 * await files.write(".git/index", encodeIndexFile(entries));
 * ```
 *
 * @param entries Entries to encode (sorted here; the array is not changed)
 * @param version Index version (default: 2)
 * @param extensions Extensions written after the entries, as given (see `carryIndexExtensions`)
 * @returns The index file's bytes, chunk by chunk; the last chunk is the 20-byte checksum
 * @throws Error when a path is invalid; InvalidObjectIdError when an object id is not 40 lowercase hex
 */
export function encodeIndexFile(
  entries: readonly StagingEntry[],
  version: IndexVersion = INDEX_VERSION_2,
  extensions: readonly IndexExtension[] = [],
  objectFormat?: ObjectFormat,
): Iterable<Uint8Array> {
  const layout = layoutOf(objectFormat);
  const written = writtenVersion(entries, version);
  const sortedEntries = checkedSorted(entries, extensions, written === INDEX_VERSION_4, layout);
  if (written === INDEX_VERSION_4) return encodeSorted(sortedEntries, written, extensions, layout);
  // encoded (and so checked) now, before the first chunk is asked for
  const { out, size } = encodeFlat(sortedEntries, written, extensions, 0, layout);
  return chunked(out, size, layout);
}

/**
 * The index file's bytes as one buffer, the checksum hashed by Web Crypto where the runtime
 * has it (the bytes `encodeIndexFile` yields, joined). For a write of the whole file at once
 * (an index lock created holding it): a large index is copied once and hashed natively.
 * The buffer is the caller's own: changing it never reaches a later encode.
 *
 * @example
 * ```typescript
 * const { bytes, checksum } = await encodeIndexFileBytes(entries);
 * ```
 *
 * @throws as `encodeIndexFile`, before anything is encoded
 */
export async function encodeIndexFileBytes(
  entries: readonly StagingEntry[],
  version: IndexVersion = INDEX_VERSION_2,
  extensions: readonly IndexExtension[] = [],
  options: {
    source?: IndexEncoding;
    sparseDirectories?: boolean;
    /**
     * Write a null trailer instead of the hash (`index.skipHash`, implied by
     * `feature.manyFiles`: do_write_index's `skip_hash`); the checksum returned is that null one
     */
    skipHash?: boolean;
    /** The repository's object format (default SHA-1) */
    objectFormat?: ObjectFormat;
    /** The EOIE and IEOT extensions to write (see `indexOffsetExtensionsOf`) */
    offsetExtensions?: IndexOffsetExtensions;
  } = {},
): Promise<{ bytes: Uint8Array; checksum: Uint8Array; encoding?: IndexEncoding }> {
  const layout = layoutOf(options.objectFormat);
  const CHECKSUM_SIZE = layout.checksumSize;
  const written = writtenVersion(entries, version);
  const sparse = options.sparseDirectories === true;
  const sortedEntries = checkedSorted(
    entries,
    extensions,
    written === INDEX_VERSION_4,
    layout,
    sparse,
  );
  if (written === INDEX_VERSION_4) {
    const bytes = concatBytes([
      ...encodeSorted(sortedEntries, written, extensions, layout, options.offsetExtensions),
    ]);
    if (options.skipHash) bytes.fill(0, bytes.length - CHECKSUM_SIZE);
    return { bytes, checksum: bytes.subarray(bytes.length - CHECKSUM_SIZE) };
  }
  const source =
    options.source?.version === written && (options.source.rawLength ?? 20) === layout.rawLength
      ? options.source
      : undefined;
  const offsets = new Int32Array(sortedEntries.length + 1);
  const { out, size } = encodeFlat(
    sortedEntries,
    written,
    extensions,
    CHECKSUM_SIZE,
    layout,
    source,
    offsets,
    sparse,
    options.offsetExtensions,
  );
  // (a null trailer: `out` is zeroed past `size`)
  if (!options.skipHash) out.set(await layout.format.digest(out.subarray(0, size)), size);
  // the entries' records point into `out` (a later encode copies their bytes from there):
  // the caller gets a copy, so changing it cannot slip into a later index under a valid
  // checksum
  const bytes = out.slice();
  return {
    bytes,
    checksum: bytes.subarray(size),
    encoding: {
      entries: sortedEntries,
      buffer: out,
      offsets,
      version: written,
      rawLength: layout.rawLength,
    },
  };
}

/**
 * A version 2/3 index without its checksum, written into one buffer (with `spare` bytes
 * left at its end for the checksum): the sizes summed first, then each entry written in
 * place (an ASCII path character by character, the object id from its hex), no buffer per
 * entry. An entry written before is copied from where its bytes were last written.
 */
function encodeFlat(
  sortedEntries: readonly StagingEntry[],
  version: IndexVersion,
  extensions: readonly IndexExtension[],
  spare: number,
  layout: IndexLayout,
  source?: IndexEncoding,
  /** filled with where each entry starts in `out` (and where the entries end) */
  offsets?: Int32Array,
  /** sparse directory entries (mode 040000, a trailing slash) allowed */
  sparseDirectories = false,
  /** the offset extensions to add (IEOT before `extensions`, EOIE after) */
  tables?: IndexOffsetExtensions,
): { out: Uint8Array; size: number } {
  const count = sortedEntries.length;
  // the path's bytes for a path that is not ASCII (undefined: ASCII, written as it is)
  const encodedPaths: Array<Uint8Array | undefined> = new Array(count);
  const known: Array<EncodedEntry | undefined> = new Array(count);
  // the source's bytes of each entry it has (start; -1 none), found walking both in order
  const fromSource = source ? new Int32Array(count).fill(-1) : undefined;
  const fromSourceEnd = source ? new Int32Array(count) : undefined;
  const sourceEntries = source?.entries ?? [];
  const sourceOffsets = source?.offsets;
  const sourceCount = sourceOffsets ? Math.min(sourceEntries.length, sourceOffsets.length - 1) : 0;
  let j = 0;
  let size = HEADER_SIZE;
  // where each entry starts, for an IEOT
  const starts = tables && tables.blockEntries > 0 ? new Int32Array(count) : undefined;
  for (let i = 0; i < count; i++) {
    const entry = sortedEntries[i] as StagingEntry;
    if (starts) starts[i] = size;
    if (fromSource && sourceOffsets) {
      // the source's entries before this one are gone; one at its path was replaced
      let found = false;
      while (j < sourceCount) {
        const s = sourceEntries[j] as StagingEntry;
        if (s === entry) {
          found = true;
          j++;
          break;
        }
        const order = comparePaths(s.path, entry.path) || s.stage - entry.stage;
        if (order > 0) break;
        j++;
        if (order === 0) break;
      }
      const start = found ? (sourceOffsets[j - 1] as number) : -1;
      if (start >= 0) {
        // the next entry's start ends it
        const next = sourceOffsets[j] as number;
        const end = next >= 0 ? next : ~next;
        fromSource[i] = start;
        (fromSourceEnd as Int32Array)[i] = end;
        size += end - start;
        continue;
      }
    }
    const record = encodedEntries.get(entry);
    // (a buffer handed away since, detached, holds nothing any more)
    if (
      record &&
      record.version === version &&
      record.rawLength === layout.rawLength &&
      record.buffer.length > 0
    ) {
      known[i] = record;
      size += record.length;
      continue;
    }
    const path = entry.path;
    validateEntryPath(entry, sparseDirectories);
    let pathLength = path.length;
    if (!isAscii(path)) {
      const bytes = encodeGitPath(path);
      encodedPaths[i] = bytes;
      pathLength = bytes.length;
    }
    const infoLen = hasExtendedFlags(entry) ? layout.infoLenExtended : layout.infoLen;
    size += (infoLen + pathLength + 8) & ~7;
  }
  const allExtensions = withOffsetExtensions(extensions, tables, starts ?? [], count, size, layout);
  for (const ext of allExtensions) size += 8 + ext.data.length;

  const out = new Uint8Array(size + spare);
  const view = new DataView(out.buffer);
  view.setUint32(0, INDEX_SIGNATURE);
  view.setUint32(4, version);
  view.setUint32(8, count);
  let at = HEADER_SIZE;
  // entries encoded next to each other before are copied in one run
  let runBuffer: Uint8Array | undefined;
  let runStart = 0;
  let runEnd = 0;
  let runAt = 0;
  const flushRun = () => {
    if (runBuffer) out.set(runBuffer.subarray(runStart, runEnd), runAt);
    runBuffer = undefined;
  };
  for (let i = 0; i < count; i++) {
    const entry = sortedEntries[i] as StagingEntry;
    if (offsets) offsets[i] = at;
    const start = fromSource ? (fromSource[i] as number) : -1;
    if (start >= 0) {
      const end = (fromSourceEnd as Int32Array)[i] as number;
      const buffer = (source as IndexEncoding).buffer;
      if (runBuffer === buffer && runEnd === start) {
        runEnd = end;
      } else {
        flushRun();
        runBuffer = buffer;
        runStart = start;
        runEnd = end;
        runAt = at;
      }
      at += end - start;
      continue;
    }
    const record = known[i];
    if (record) {
      if (runBuffer === record.buffer && runEnd === record.offset) {
        runEnd += record.length;
      } else {
        flushRun();
        runBuffer = record.buffer;
        runStart = record.offset;
        runEnd = runStart + record.length;
        runAt = at;
      }
      // the bytes now live here: the record follows them, so an older buffer is let go
      record.buffer = out;
      record.offset = at;
      at += record.length;
      continue;
    }
    flushRun();
    const hasExtended = hasExtendedFlags(entry);
    const infoLen = hasExtended ? layout.infoLenExtended : layout.infoLen;
    const bytes = encodedPaths[i];
    const path = entry.path;
    const pathLength = bytes ? bytes.length : path.length;
    writeEntryHeader(view, at, entry, pathLength, hasExtended, layout);
    // objectIdToBytes throws the error for an id that is none
    if (!writeObjectId(out, at + P_OBJECTID, entry.objectId, layout.rawLength)) {
      objectIdToBytes(entry.objectId, layout.rawLength);
    }
    const pathAt = at + infoLen;
    if (bytes) out.set(bytes, pathAt);
    else for (let k = 0; k < pathLength; k++) out[pathAt + k] = path.charCodeAt(k);
    // the NUL and the padding are zero already
    const length = (infoLen + pathLength + 8) & ~7;
    encodedEntries.set(entry, {
      version,
      rawLength: layout.rawLength,
      buffer: out,
      offset: at,
      length,
    });
    at += length;
  }
  flushRun();
  if (offsets) offsets[count] = at;
  for (const ext of allExtensions) {
    for (let i = 0; i < 4; i++) out[at + i] = ext.signature.charCodeAt(i);
    view.setUint32(at + 4, ext.data.length);
    out.set(ext.data, at + 8);
    at += 8 + ext.data.length;
  }
  return { out, size };
}

/** Whether `s` holds a surrogate (where UTF-16 order and byte order may disagree). */
const hasSurrogate = (s: string) => SURROGATE_CHAR.test(s);
const SURROGATE_CHAR = /[\ud800-\udfff]/;

/** Whether `s` is all ASCII (its UTF-8 bytes are its characters). */
function isAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x7f) return false;
  return true;
}

/** The value of each hex digit by character code (-1: none; lowercase only, as git writes). */
const HEX_DIGIT = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i < 10; i++) table[48 + i] = i;
  for (let i = 0; i < 6; i++) table[97 + i] = 10 + i;
  return table;
})();

/**
 * The `rawLength` bytes of the object id `id` written at `at`; false (bytes undefined) when
 * it is not `2 * rawLength` lowercase hex digits.
 */
function writeObjectId(out: Uint8Array, at: number, id: string, rawLength = 20): boolean {
  if (typeof id !== "string" || id.length !== 2 * rawLength) return false;
  for (let i = 0; i < rawLength; i++) {
    const c1 = id.charCodeAt(2 * i);
    const c2 = id.charCodeAt(2 * i + 1);
    const hi = c1 < 128 ? (HEX_DIGIT[c1] as number) : -1;
    const lo = c2 < 128 ? (HEX_DIGIT[c2] as number) : -1;
    if ((hi | lo) < 0) return false;
    out[at + i] = (hi << 4) | lo;
  }
  return true;
}

/** The entries checked (paths, ids, extension names) and in the index's order. */
function checkedSorted(
  entries: readonly StagingEntry[],
  extensions: readonly IndexExtension[],
  checkEntries: boolean,
  layout: IndexLayout,
  sparseDirectories = false,
): StagingEntry[] {
  // versions 2 and 3 check each entry as they write it (encodeFlat), before any byte is out
  for (const entry of checkEntries ? entries : []) {
    // an entry encoded before was checked then (entries are never changed in place)
    if (encodedEntries.has(entry)) continue;
    validateEntryPath(entry, sparseDirectories);
    objectIdToBytes(entry.objectId, layout.rawLength);
  }
  for (const ext of extensions) {
    if (!/^[\x21-\x7e]{4}$/.test(ext.signature)) {
      throw new Error(`Invalid index extension signature: ${JSON.stringify(ext.signature)}`);
    }
  }
  const order = (a: StagingEntry, b: StagingEntry) => {
    const pathCmp = comparePaths(a.path, b.path);
    if (pathCmp !== 0) return pathCmp;
    return a.stage - b.stage;
  };
  // an index is mostly given in its order already: checked in one pass before a sort. The
  // engine's string order (UTF-16 code units) is the bytes' order unless a surrogate makes
  // the difference: a pair it calls ordered is checked again only then
  let sorted = true;
  for (let i = 1; i < entries.length && sorted; i++) {
    const a = entries[i - 1] as StagingEntry;
    const b = entries[i] as StagingEntry;
    sorted = a.path < b.path && !hasSurrogate(a.path) && !hasSurrogate(b.path);
    if (!sorted) sorted = order(a, b) < 0;
  }
  return sorted ? [...entries] : [...entries].sort(order);
}

/**
 * The version git writes an index of `entries` in, asked for `version` (`do_write_index`):
 * versions 2 and 3 differ only in allowing extended flags, so the header says 3 exactly when
 * an entry has one (skip-worktree, intent-to-add) and 2 otherwise; version 4 stays 4.
 */
function writtenVersion(entries: readonly StagingEntry[], version: IndexVersion): IndexVersion {
  if (version !== INDEX_VERSION_2 && version !== INDEX_VERSION_3) return version;
  return entries.some(hasExtendedFlags) ? INDEX_VERSION_3 : INDEX_VERSION_2;
}

/** Whether an entry needs the extended flags word (git's CE_EXTENDED_FLAGS). */
function hasExtendedFlags(entry: StagingEntry): boolean {
  return entry.intentToAdd === true || entry.skipWorktree === true;
}

/** The first `size` bytes of `out` in chunks of {@link INDEX_CHUNK_SIZE}, then their hash. */
function* chunked(out: Uint8Array, size: number, layout: IndexLayout): Generator<Uint8Array> {
  const hasher = layout.format.createUnsafeHasher();
  for (let at = 0; at < size; at += INDEX_CHUNK_SIZE) {
    // a copy: the entries' records point into `out` (see encodeIndexFileBytes)
    const chunk = out.slice(at, Math.min(size, at + INDEX_CHUNK_SIZE));
    hasher.update(chunk);
    yield chunk;
  }
  yield hasher.digest();
}

function* encodeSorted(
  sortedEntries: StagingEntry[],
  version: IndexVersion,
  extensions: readonly IndexExtension[],
  layout: IndexLayout,
  tables?: IndexOffsetExtensions,
): Generator<Uint8Array> {
  const hasher = layout.format.createUnsafeHasher();

  const header = new Uint8Array(HEADER_SIZE);
  const headerView = new DataView(header.buffer);
  headerView.setUint32(0, INDEX_SIGNATURE);
  headerView.setUint32(4, version);
  headerView.setUint32(8, sortedEntries.length);

  let pending: Uint8Array[] = [header];
  let pendingLength = header.length;
  const take = (): Uint8Array => {
    const chunk = pending.length === 1 ? (pending[0] as Uint8Array) : concatBytes(pending);
    pending = [];
    pendingLength = 0;
    hasher.update(chunk);
    return chunk;
  };

  let previousPath = "";
  const block = tables?.blockEntries ?? 0;
  const starts = block > 0 ? new Int32Array(sortedEntries.length) : undefined;
  let total = HEADER_SIZE;
  for (let i = 0; i < sortedEntries.length; i++) {
    const entry = sortedEntries[i] as StagingEntry;
    if (starts) starts[i] = total;
    // an IEOT block starts its names afresh (do_write_index zeroes previous_name's first byte)
    const restart = block > 0 && i > 0 && i % block === 0;
    const entryBytes = serializeEntry(entry, previousPath, layout, restart);
    pending.push(entryBytes);
    pendingLength += entryBytes.length;
    total += entryBytes.length;
    previousPath = entry.path;
    if (pendingLength >= INDEX_CHUNK_SIZE) yield take();
  }
  const allExtensions = withOffsetExtensions(
    extensions,
    tables,
    starts ?? [],
    sortedEntries.length,
    total,
    layout,
  );
  for (const ext of allExtensions) {
    const head = new Uint8Array(8);
    for (let i = 0; i < 4; i++) head[i] = ext.signature.charCodeAt(i);
    new DataView(head.buffer).setUint32(4, ext.data.length);
    pending.push(head, ext.data);
    pendingLength += 8 + ext.data.length;
    if (pendingLength >= INDEX_CHUNK_SIZE) yield take();
  }
  if (pendingLength > 0) yield take();

  yield hasher.digest();
}

/**
 * Serialize entries to Git index format, as one buffer.
 *
 * The bytes `encodeIndexFile` yields, joined. To write an index, pass
 * `encodeIndexFile` to `FilesApi.write` instead.
 *
 * @param entries Entries to serialize (will be sorted)
 * @param version Index version (default: 2)
 * @returns Serialized index file bytes
 */
export async function serializeIndexFile(
  entries: readonly StagingEntry[],
  version: IndexVersion = INDEX_VERSION_2,
  extensions: readonly IndexExtension[] = [],
  objectFormat?: ObjectFormat,
): Promise<Uint8Array> {
  return concatBytes([...encodeIndexFile(entries, version, extensions, objectFormat)]);
}

/**
 * Compare paths using Git's canonical ordering.
 */
function comparePaths(a: string, b: string): number {
  // the order of the paths' bytes (an escaped byte of a non-UTF-8 name included)
  return compareGitPaths(a, b);
}

/**
 * Serialize a single index entry.
 */
/**
 * The version 2/3 bytes of entries already encoded, by entry object and version. An index
 * written again and again (a rebase's picks) keeps most of its entry objects: only the
 * entries a command replaced are encoded afresh. Entries are never changed in place.
 */
const encodedEntries = new WeakMap<StagingEntry, EncodedEntry>();

/**
 * Where an entry's version 2/3 bytes were last written: `length` bytes at `offset` of
 * `buffer` (an index file's bytes). Moved to each new buffer the entry is written to, so a
 * buffer is kept only by the entries last written there.
 */
interface EncodedEntry {
  version: IndexVersion;
  /** The raw id length of the object format the bytes were written in */
  rawLength: number;
  buffer: Uint8Array;
  offset: number;
  length: number;
}

/**
 * Lets `copy`, a new entry object built from `source` (an index builder copies the entries
 * it keeps), reuse the bytes `source` was encoded to, when every field the encoding reads is
 * the same in both. A rewrite of a large index then encodes only what changed.
 */
export function reuseEntryEncoding(source: object, copy: StagingEntry): void {
  const known = encodedEntries.get(source as StagingEntry);
  if (!known) return;
  const a = source as StagingEntry;
  if (
    a.path === copy.path &&
    a.mode === copy.mode &&
    a.objectId === copy.objectId &&
    a.stage === copy.stage &&
    a.size === copy.size &&
    a.mtime === copy.mtime &&
    a.ctime === copy.ctime &&
    a.mtimeNs === copy.mtimeNs &&
    a.ctimeNs === copy.ctimeNs &&
    a.dev === copy.dev &&
    a.ino === copy.ino &&
    a.uid === copy.uid &&
    a.gid === copy.gid &&
    a.assumeValid === copy.assumeValid &&
    a.intentToAdd === copy.intentToAdd &&
    a.skipWorktree === copy.skipWorktree
  ) {
    encodedEntries.set(copy, known);
  }
}

function serializeEntry(
  entry: StagingEntry,
  previousPath: string,
  layout: IndexLayout,
  /** nothing shared with the previous name: all of it removed (an IEOT block's first entry) */
  restart = false,
): Uint8Array {
  const pathBytes = encodeGitPath(entry.path);
  // only an entry with an extended flag carries the word ("reduce extended entries")
  return serializeEntryV4(entry, pathBytes, previousPath, hasExtendedFlags(entry), layout, restart);
}

/**
 * Serialize entry for version 4 (path compression).
 */
function serializeEntryV4(
  entry: StagingEntry,
  pathBytes: Uint8Array,
  previousPath: string,
  hasExtended: boolean,
  layout: IndexLayout,
  restart = false,
): Uint8Array {
  // Find common prefix
  let commonLen = 0;
  const prevBytes = encodeGitPath(previousPath);
  const minLen = restart ? 0 : Math.min(pathBytes.length, prevBytes.length);

  while (commonLen < minLen && pathBytes[commonLen] === prevBytes[commonLen]) {
    commonLen++;
  }

  const toRemove = prevBytes.length - commonLen;
  const suffix = pathBytes.subarray(commonLen);

  // Encode varint for bytes to remove
  const varintBytes = encodeVarint(toRemove);

  const infoLen = hasExtended ? layout.infoLenExtended : layout.infoLen;
  const totalLen = infoLen + varintBytes.length + suffix.length + 1; // +1 for null

  const buffer = new Uint8Array(totalLen);
  const view = new DataView(buffer.buffer);

  writeEntryHeader(view, 0, entry, pathBytes.length, hasExtended, layout);
  buffer.set(objectIdToBytes(entry.objectId, layout.rawLength), P_OBJECTID);

  let offset = infoLen;
  buffer.set(varintBytes, offset);
  offset += varintBytes.length;
  buffer.set(suffix, offset);
  // Last byte is already 0 (null terminator)

  return buffer;
}

/**
 * The seconds and nanoseconds to record for a time of `ms` milliseconds whose exact
 * nanoseconds within the second may be known (`ns`). A time in milliseconds is a double that
 * cannot hold nanoseconds at today's dates (about 244 ns of resolution), so `ms` can round
 * across a millisecond, or even a second (.999999931 reads as the next second). The exact
 * nanoseconds win whenever they are within a few milliseconds of `ms`, and the seconds are
 * taken from them; otherwise `ms` alone decides.
 */
function timeParts(ms: number, ns: number | undefined): void {
  const approx = (((ms % 1000) + 1000) % 1000) * 1e6;
  if (ns !== undefined && Number.isInteger(ns) && ns >= 0 && ns < 1e9) {
    const distance = Math.abs(approx - ns);
    if (Math.min(distance, 1e9 - distance) < 2e6) {
      timeSeconds = Math.round((ms - ns / 1e6) / 1000);
      timeNanos = ns;
      return;
    }
  }
  timeSeconds = Math.floor(ms / 1000);
  timeNanos = Math.min(999_999_999, Math.max(0, Math.floor(approx)));
}

/** What the last {@link timeParts} gave (no array per call). */
let timeSeconds = 0;
let timeNanos = 0;

/**
 * Write entry header (62 or 64 bytes).
 */
function writeEntryHeader(
  view: DataView,
  at: number,
  entry: StagingEntry,
  pathLength: number,
  hasExtended: boolean,
  layout: IndexLayout = SHA1_LAYOUT,
): void {
  // ctime, mtime: seconds and nanoseconds (the exact nanoseconds when known, see timeParts)
  const ctime = entry.ctime ?? entry.mtime;
  const ctimeNs = entry.ctime === undefined ? entry.mtimeNs : entry.ctimeNs;
  timeParts(ctime, ctimeNs);
  view.setUint32(at + P_CTIME, timeSeconds);
  view.setUint32(at + P_CTIME + 4, timeNanos);
  timeParts(entry.mtime, entry.mtimeNs);
  view.setUint32(at + P_MTIME, timeSeconds);
  view.setUint32(at + P_MTIME + 4, timeNanos);

  view.setUint32(at + P_DEV, entry.dev ?? 0);
  view.setUint32(at + P_INO, entry.ino ?? 0);
  view.setUint32(at + P_MODE, entry.mode);
  view.setUint32(at + P_UID, (entry.uid ?? 0) >>> 0);
  view.setUint32(at + P_GID, (entry.gid ?? 0) >>> 0);
  view.setUint32(at + P_SIZE, entry.size);

  // flags (the object id is written by the caller)
  const nameLen = Math.min(pathLength, NAME_MASK);
  let flags = (entry.stage << 12) | nameLen;
  if (hasExtended) flags |= EXTENDED;
  if (entry.assumeValid) flags |= ASSUME_VALID;
  view.setUint16(at + layout.pFlags, flags);

  // extended flags
  if (hasExtended) {
    let extFlags = 0;
    if (entry.intentToAdd) extFlags |= INTENT_TO_ADD >>> 16;
    if (entry.skipWorktree) extFlags |= SKIP_WORKTREE >>> 16;
    view.setUint16(at + layout.pFlags2, extFlags);
  }
}

/**
 * Read a varint from data.
 */
function readVarint(
  data: Uint8Array,
  offset: number,
  end: number = data.length,
): { value: number; bytesRead: number } {
  let value = 0;
  let bytesRead = 0;

  const next = (): number => {
    if (offset + bytesRead >= end) {
      throw corruptIndex(`Index file corrupt: name field at ${offset} past the end`);
    }
    return data[offset + bytesRead++] as number;
  };
  let b = next();
  value = b & 0x7f;

  while ((b & 0x80) !== 0) {
    value++;
    b = next();
    // (a number no name could be stripped by: refused by the caller)
    value = value * 128 + (b & 0x7f);
    if (value > 0x7fffffff) value = 0x7fffffff;
  }

  return { value, bytesRead };
}

/**
 * Encode a number as varint.
 */
function encodeVarint(value: number): Uint8Array {
  if (value < 0) {
    throw new Error("Varint value must be non-negative");
  }

  const bytes: number[] = [];
  bytes.push(value & 0x7f);
  value >>>= 7;

  while (value > 0) {
    value--;
    bytes.unshift(0x80 | (value & 0x7f));
    value >>>= 7;
  }

  return new Uint8Array(bytes);
}

/**
 * Read null-terminated string from data.
 */
function readNullTerminated(
  data: Uint8Array,
  offset: number,
  limit: number = data.length,
): { value: string; bytes: Uint8Array; nextOffset: number } {
  const end = data.subarray(0, limit).indexOf(0, offset);
  if (end < 0) {
    throw corruptIndex(`Index file corrupt: unterminated name at ${offset}`);
  }

  const bytes = data.subarray(offset, end);
  const value = decodeGitPath(bytes);

  return { value, bytes, nextOffset: end + 1 }; // +1 to skip null
}

/**
 * Check the path of an entry: a sparse directory entry (`sparseDirectories`, mode 040000) has
 * one trailing slash after an otherwise valid path.
 */
function validateEntryPath(entry: StagingEntry, sparseDirectories: boolean): void {
  if (sparseDirectories && entry.mode === 0o040000 && entry.path.endsWith("/")) {
    validatePath(entry.path.slice(0, -1));
  } else validatePath(entry.path);
}

/**
 * Check the paths of entries read from an index whose entries could not be checked as they
 * were parsed (a split or sparse index, see `ParsedIndex.extensions`), once they are merged
 * or expanded: as {@link parseIndexFile} checks an ordinary index's.
 *
 * @throws Error naming the first invalid path
 */
export function validateIndexEntryPaths(entries: readonly StagingEntry[]): void {
  for (const entry of entries) validatePath(entry.path);
}

/**
 * Validate path for index entry.
 */
function validatePath(path: string): void {
  if (validAsciiPath(path)) return;
  if (!path) {
    throw new Error("Empty path");
  }
  if (path.startsWith("/")) {
    throw new Error(`Invalid path: ${path} (starts with /)`);
  }
  if (path.endsWith("/")) {
    throw new Error(`Invalid path: ${path} (ends with /)`);
  }
  if (path.includes("//")) {
    throw new Error(`Invalid path: ${path} (contains //)`);
  }
  if (path.includes("\0")) {
    throw new Error(`Invalid path: ${path} (contains null)`);
  }
  // only the strings `decodeGitPath` makes stand for bytes (see `validateEntryName` in trees)
  if (hasEscapedBytes(path) && decodeGitPath(encodeGitPath(path)) !== path) {
    throw new Error(`Invalid path: ${JSON.stringify(path)} (lone surrogate)`);
  }

  // Check for .git in path components
  const components = path.split("/");
  for (const comp of components) {
    if (foldAsciiCase(comp) === ".git") {
      throw new Error(`Invalid path: ${path} (contains .git)`);
    }
  }
}

/**
 * The common case of {@link validatePath} in one pass: an ASCII path without an empty
 * component, a NUL or a `.git` component (any case). False sends the path to the full check
 * (which then names what is wrong).
 */
function validAsciiPath(path: string): boolean {
  const n = path.length;
  let start = 0;
  for (let i = 0; i <= n; i++) {
    const c = i < n ? path.charCodeAt(i) : 0x2f;
    if (c === 0x2f) {
      const len = i - start;
      if (len === 0) return false;
      if (
        len === 4 &&
        path.charCodeAt(start) === 0x2e &&
        (path.charCodeAt(start + 1) | 0x20) === 0x67 &&
        (path.charCodeAt(start + 2) | 0x20) === 0x69 &&
        (path.charCodeAt(start + 3) | 0x20) === 0x74
      ) {
        return false;
      }
      start = i + 1;
    } else if (c === 0 || c > 0x7f) {
      return false;
    }
  }
  return true;
}

/**
 * Compare two byte arrays for equality.
 */
function arraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Concatenate byte arrays.
 */
function concatBytes(arrays: Uint8Array[]): Uint8Array {
  const totalLength = arrays.reduce((sum, arr) => sum + arr.length, 0);
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const arr of arrays) {
    result.set(arr, offset);
    offset += arr.length;
  }
  return result;
}

/** One entry of {@link encodeIndexInOrder}: the entry, written under `path` (empty: stripped). */
export interface OrderedIndexItem {
  entry: StagingEntry;
  /** The name written; `""` for a split index's replacement entry (git's `CE_STRIP_NAME`). */
  path: string;
}

/**
 * An index file's bytes with its entries in the order given and under the names given, no
 * entry checked or sorted (git's `do_write_index` over a split index's `cache[]`:
 * replacements with stripped names first, in shared-index order, then the new entries).
 * Versions 2 and 3 are chosen by the entries written, as {@link encodeIndexFile} does.
 *
 * @example
 * ```typescript
 * const { bytes } = await encodeIndexInOrder([{ entry, path: "" }], 2, [link]);
 * ```
 *
 * `skipHash` writes a null trailer (`index.skipHash`); `objectFormat` sizes the ids and the
 * trailer (default SHA-1).
 */
export async function encodeIndexInOrder(
  items: readonly OrderedIndexItem[],
  version: IndexVersion,
  extensions: readonly IndexExtension[],
  options: {
    skipHash?: boolean;
    objectFormat?: ObjectFormat;
    /** The EOIE and IEOT extensions to write (see `indexOffsetExtensionsOf`) */
    offsetExtensions?: IndexOffsetExtensions;
  } = {},
): Promise<{ bytes: Uint8Array; checksum: Uint8Array }> {
  const layout = layoutOf(options.objectFormat);
  const written = writtenVersion(
    items.map((i) => i.entry),
    version,
  );
  const parts: Uint8Array[] = [];
  const header = new Uint8Array(HEADER_SIZE);
  const headerView = new DataView(header.buffer);
  headerView.setUint32(0, INDEX_SIGNATURE);
  headerView.setUint32(4, written);
  headerView.setUint32(8, items.length);
  parts.push(header);
  let previous: Uint8Array = new Uint8Array(0);
  const block = options.offsetExtensions?.blockEntries ?? 0;
  const starts = block > 0 ? new Int32Array(items.length) : undefined;
  let total = HEADER_SIZE;
  for (let n = 0; n < items.length; n++) {
    const { entry, path } = items[n] as OrderedIndexItem;
    if (starts) starts[n] = total;
    // an IEOT block starts its names afresh (do_write_index zeroes previous_name's first byte)
    const restart = block > 0 && n > 0 && n % block === 0;
    const id = objectIdToBytes(entry.objectId, layout.rawLength);
    const name = encodeGitPath(path);
    const hasExtended = hasExtendedFlags(entry);
    const infoLen = hasExtended ? layout.infoLenExtended : layout.infoLen;
    if (written === INDEX_VERSION_4) {
      let common = 0;
      while (
        !restart &&
        common < name.length &&
        common < previous.length &&
        name[common] === previous[common]
      )
        common++;
      const varint = encodeVarint(previous.length - common);
      const out = new Uint8Array(infoLen + varint.length + name.length - common + 1);
      writeEntryHeader(new DataView(out.buffer), 0, entry, name.length, hasExtended, layout);
      out.set(id, P_OBJECTID);
      out.set(varint, infoLen);
      out.set(name.subarray(common), infoLen + varint.length);
      parts.push(out);
      total += out.length;
      previous = name;
    } else {
      const out = new Uint8Array((infoLen + name.length + 8) & ~7);
      writeEntryHeader(new DataView(out.buffer), 0, entry, name.length, hasExtended, layout);
      out.set(id, P_OBJECTID);
      out.set(name, infoLen);
      parts.push(out);
      total += out.length;
    }
  }
  const allExtensions = withOffsetExtensions(
    extensions,
    options.offsetExtensions,
    starts ?? [],
    items.length,
    total,
    layout,
  );
  for (const ext of allExtensions) {
    const head = new Uint8Array(8);
    for (let i = 0; i < 4; i++) head[i] = ext.signature.charCodeAt(i);
    new DataView(head.buffer).setUint32(4, ext.data.length);
    parts.push(head, ext.data);
  }
  const body = concatBytes(parts);
  const bytes = new Uint8Array(body.length + layout.checksumSize);
  bytes.set(body);
  if (!options.skipHash) bytes.set(await layout.format.digest(body), body.length);
  return { bytes, checksum: bytes.subarray(body.length) };
}

/** Scratch buffers of {@link sameOnDiskEntryData}. */
const COMPARE_A = new DataView(new ArrayBuffer(SHA1_LAYOUT.infoLenExtended));
const COMPARE_B = new DataView(new ArrayBuffer(SHA1_LAYOUT.infoLenExtended));

/**
 * Whether two entries are written with the same data apart from their names: stat data,
 * mode, object id and the on-disk flags (git's `compare_ce_content`, which a split index
 * write uses to tell a copy of a shared entry from a changed one).
 */
export function sameOnDiskEntryData(a: StagingEntry, b: StagingEntry): boolean {
  if (a.objectId !== b.objectId) return false;
  const extA = hasExtendedFlags(a);
  if (extA !== hasExtendedFlags(b)) return false;
  writeEntryHeader(COMPARE_A, 0, a, 0, extA);
  writeEntryHeader(COMPARE_B, 0, b, 0, extA);
  // (written in the SHA-1 layout without their ids: the ids are compared above)
  const len = extA ? SHA1_LAYOUT.infoLenExtended : SHA1_LAYOUT.infoLen;
  for (let i = 0; i < len; i++) {
    if (i >= P_OBJECTID && i < SHA1_LAYOUT.pFlags) continue;
    if (COMPARE_A.getUint8(i) !== COMPARE_B.getUint8(i)) return false;
  }
  return true;
}

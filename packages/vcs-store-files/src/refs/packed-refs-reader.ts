/**
 * Packed refs reader
 *
 * Reads the packed-refs file which stores multiple refs in a single file.
 * Format:
 * - Lines starting with '#' are comments
 * - First line may be "# pack-refs with: peeled"
 * - Regular lines: "<SHA-1> <ref-name>"
 * - Peeled tag lines: "^<SHA-1>" (immediately follows the tag ref)
 *
 * Based on:
 * - jgit/org.eclipse.jgit/src/org/eclipse/jgit/internal/storage/file/RefDirectory.java
 */

import {
  createPeeledRef,
  createPeeledTagRef,
  createRef,
  type FilesApi,
  joinPath,
  type LinkStats,
  OBJECT_ID_STRING_LENGTH,
  type ObjectId,
  PACKED_REFS,
  PACKED_REFS_HEADER,
  PACKED_REFS_PEELED,
  type PosixFilesApi,
  type Ref,
  RefStorage,
  readFile,
} from "@statewalker/vcs-core";
import { decodeGitPath, encodeGitPath } from "@statewalker/vcs-utils/encoding";
import { isBeyondSymlinkError } from "@statewalker/vcs-utils/files";

/**
 * A packed-refs file git refuses to read (packed-backend.c `create_snapshot`): git dies
 * through `die_invalid_line` wherever it reads packed-refs (a listing, a lookup the loose
 * refs do not answer, a transaction, pack-refs). {@link message} names the file by the
 * store's path; commands name it as git does (`.git/packed-refs`) through
 * {@link packedRefsLineMessage}.
 */
export abstract class PackedRefsInvalidLineError extends Error {
  /** git's word for the refusal: `unterminated` or `unexpected` */
  abstract readonly kind: "unterminated" | "unexpected";

  constructor(
    /** The packed-refs file as the store's FilesApi names it */
    readonly path: string,
    /** The refused line, without its newline */
    readonly line: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The last line of packed-refs has no newline (`verify_buffer_safe`, `die_unterminated_line`):
 * `unterminated line in <path>: <line>`.
 */
export class PackedRefsUnterminatedLineError extends PackedRefsInvalidLineError {
  readonly kind = "unterminated";

  constructor(path: string, line: string) {
    super(path, line, unterminatedLineMessage(path, line));
    this.name = "PackedRefsUnterminatedLineError";
  }
}

/**
 * A line of packed-refs git refuses before reading any ref (`die_invalid_line`: `unexpected
 * line in <path>: <line>`): a first line starting with `#` that is not `# pack-refs with:`,
 * a last record shorter than the hex width plus 2 with its newline (`verify_buffer_safe`),
 * or, in a file whose header does not claim `sorted`, a record's first line shorter than the
 * hex width plus 2 (`sort_snapshot`).
 */
export class PackedRefsUnexpectedLineError extends PackedRefsInvalidLineError {
  readonly kind = "unexpected";

  constructor(path: string, line: string) {
    super(path, line, packedRefsLineMessage("unexpected", path, line));
    this.name = "PackedRefsUnexpectedLineError";
  }
}

/**
 * packed-backend.c's `die_invalid_line`/`die_unterminated_line` message for `path` (without
 * `fatal: `): the line cut to 75 bytes and `...` when it has 80 or more.
 */
export function packedRefsLineMessage(
  kind: "unterminated" | "unexpected",
  path: string,
  line: string,
): string {
  // (git counts bytes: a cut inside a UTF-8 sequence keeps its bytes as escapes)
  const bytes = encodeGitPath(line);
  const shown = bytes.length < 80 ? line : `${decodeGitPath(bytes.subarray(0, 75))}...`;
  return `${kind} line in ${path}: ${shown}`;
}

/** packed-backend.c `die_unterminated_line`'s message for `path` (without `fatal: `). */
export function unterminatedLineMessage(path: string, line: string): string {
  return packedRefsLineMessage("unterminated", path, line);
}

/**
 * Refuses packed-refs text whose last line has no newline, as git does before reading any
 * of it (`verify_buffer_safe`); an empty file is no refs.
 *
 * @throws PackedRefsUnterminatedLineError
 */
export function assertPackedRefsTerminated(text: string, path: string): void {
  if (text.length === 0 || text.endsWith("\n")) return;
  throw new PackedRefsUnterminatedLineError(path, text.slice(text.lastIndexOf("\n") + 1));
}

/** The length in bytes of `text` (decoded with `decodeGitPath`) when under `limit`. */
function byteLengthBelow(text: string, limit: number): boolean {
  // a character is at least one byte
  return text.length < limit && encodeGitPath(text).length < limit;
}

/**
 * Refuses packed-refs text as packed-backend.c's `create_snapshot` does before reading any
 * ref (git 2.43, 2.5x and master alike): the header (`# pack-refs with:` when the first line
 * starts with `#`), `verify_buffer_safe` (the last line terminated, the last record, a ref
 * line and the `^` line after it, at least `hexLength + 2` bytes with its newline) and, when
 * the header does not claim `sorted`, `sort_snapshot` (every record's first line at least
 * `hexLength + 2` bytes). An empty file is no refs.
 *
 * @param hexLength The repository's object id width in hex digits (40, or 64 for SHA-256)
 * @throws PackedRefsUnterminatedLineError
 * @throws PackedRefsUnexpectedLineError
 */
export function verifyPackedRefs(text: string, path: string, hexLength = 40): void {
  if (text.length === 0) return;
  let start = 0;
  let sorted = false;
  if (text.startsWith("#")) {
    const eol = text.indexOf("\n");
    if (eol < 0) throw new PackedRefsUnterminatedLineError(path, text);
    const header = text.slice(0, eol);
    if (!header.startsWith("# pack-refs with:")) {
      throw new PackedRefsUnexpectedLineError(path, header);
    }
    sorted = header.slice("# pack-refs with:".length).split(" ").includes("sorted");
    start = eol + 1;
  }
  if (start === text.length) return;
  // verify_buffer_safe: find_start_of_record backs over a `^` line to its ref line; an
  // unterminated or short record goes to die_invalid_line, which says `unterminated` only
  // when the record holds no newline (else `unexpected`, naming its first line)
  const lineStart = (at: number) => (at <= 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1);
  let last = Math.max(start, lineStart(text.length - 1));
  while (last > start && text[last] === "^") last = Math.max(start, lineStart(last - 1));
  const record = text.slice(last);
  if (!text.endsWith("\n") || byteLengthBelow(record, hexLength + 2)) {
    const eol = record.indexOf("\n");
    if (eol < 0) throw new PackedRefsUnterminatedLineError(path, record);
    throw new PackedRefsUnexpectedLineError(path, record.slice(0, eol));
  }
  if (sorted) return;
  // sort_snapshot: each record's first line, its `^` line kept with it
  let pos = start;
  while (pos < text.length) {
    const eol = text.indexOf("\n", pos);
    const line = text.slice(pos, eol);
    if (byteLengthBelow(line, hexLength + 2)) throw new PackedRefsUnexpectedLineError(path, line);
    pos = eol + 1;
    if (text[pos] === "^") pos = text.indexOf("\n", pos) + 1;
  }
}

/**
 * Parsed packed-refs result
 */
export interface PackedRefs {
  /** All refs from packed-refs file */
  readonly refs: Ref[];
  /** Whether the file has peeled data */
  readonly peeled: boolean;
}

/**
 * Read and parse the packed-refs file
 *
 * @param files File system API
 * @param gitDir Path to .git directory
 * @returns Parsed refs and metadata
 */
export async function readPackedRefs(
  files: FilesApi,
  gitDir: string,
  options: {
    strict?: boolean;
    /** The repository's object id width in hex digits (40, or 64 for SHA-256) */
    hexLength?: number;
  } = {},
): Promise<PackedRefs> {
  const packedRefsPath = joinPath(gitDir, PACKED_REFS);

  let content: string;
  if (options.strict) {
    // Only a missing file is no packed refs: a failed read or a bad line throws
    if ((await files.stats(packedRefsPath))?.kind !== "file") return { refs: [], peeled: false };
    const text = decodeGitPath(await readFile(files, packedRefsPath));
    verifyPackedRefs(text, packedRefsPath, options.hexLength);
    const parsed = parsePackedRefs(text);
    for (const r of parsed.refs) {
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(r.objectId ?? "") || !r.name) {
        throw new Error(`Invalid packed ref ${r.name || "(no name)"} in ${PACKED_REFS}`);
      }
    }
    return parsed;
  }
  try {
    const data = await readFile(files, packedRefsPath);
    content = decodeGitPath(data);
  } catch (error) {
    // beneath a symbolic link is an error, never "no packed refs"
    if (isBeyondSymlinkError(error)) throw error;
    // File doesn't exist or can't be read
    return { refs: [], peeled: false };
  }

  verifyPackedRefs(content, packedRefsPath, options.hexLength);
  return parsePackedRefs(content);
}

/**
 * Parse packed-refs file content
 *
 * @param content File content as string
 * @returns Parsed refs and metadata
 */
export function parsePackedRefs(content: string): PackedRefs {
  const refs: Ref[] = [];
  let peeled = false;
  let lastRef: Ref | undefined;

  // Normalize line endings and split
  const lines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");

  for (let line of lines) {
    // Trim any remaining whitespace
    line = line.trim();
    if (line.length === 0) continue;

    const firstChar = line.charAt(0);

    // Comment or header line
    if (firstChar === "#") {
      if (line.startsWith(PACKED_REFS_HEADER)) {
        const traits = line.substring(PACKED_REFS_HEADER.length);
        peeled = traits.includes(PACKED_REFS_PEELED);
      }
      continue;
    }

    // Peeled tag line (starts with ^)
    if (firstChar === "^") {
      if (lastRef === undefined) {
        throw new Error("Peeled line before ref in packed-refs");
      }
      if (lastRef.objectId === undefined) {
        throw new Error("Peeled line for ref without objectId");
      }

      const peeledId = line.substring(1).trim().toLowerCase() as ObjectId;
      // Replace the last ref with a peeled tag version
      refs[refs.length - 1] = createPeeledTagRef(
        lastRef.name,
        lastRef.objectId,
        peeledId,
        RefStorage.PACKED,
      );
      continue;
    }

    // Regular ref line: "<SHA-1> <ref-name>"
    const spaceIdx = line.indexOf(" ");
    if (spaceIdx < 0) {
      throw new Error(`Invalid packed-refs line: ${line}`);
    }

    const objectId = line.substring(0, spaceIdx).toLowerCase() as ObjectId;
    const name = line.substring(spaceIdx + 1);

    // Validate object ID length (40 hex chars, 64 in a SHA-256 repository)
    if (objectId.length !== OBJECT_ID_STRING_LENGTH && objectId.length !== 64) {
      throw new Error(
        `Invalid object ID in packed-refs: "${objectId}" (length ${objectId.length}, expected ${OBJECT_ID_STRING_LENGTH})`,
      );
    }

    // If the file is marked as peeled, refs without ^ lines are non-tags
    const ref = peeled
      ? createPeeledRef(name, objectId, RefStorage.PACKED)
      : createRef(name, objectId, RefStorage.PACKED);

    refs.push(ref);
    lastRef = ref;
  }

  return { refs, peeled };
}

/**
 * Find a specific ref in packed-refs
 *
 * @param files File system API
 * @param gitDir Path to .git directory
 * @param refName Name of ref to find
 * @returns The ref if found, undefined otherwise
 */
export async function findPackedRef(
  files: FilesApi,
  gitDir: string,
  refName: string,
  options: { hexLength?: number } = {},
): Promise<Ref | undefined> {
  const path = joinPath(gitDir, PACKED_REFS);
  const stats = await (files as Partial<PosixFilesApi>).lstat?.(path);
  const cached = snapshots.get(files);
  if (cached && stats && cached.key === snapshotKey(path, stats, options.hexLength)) {
    return cached.refs.get(refName);
  }
  snapshots.delete(files);
  const readAt = Date.now();
  const { refs } = await readPackedRefs(files, gitDir, options);
  const found = refs.find((r) => r.name === refName);
  if (stats?.kind === "file" && stats.lastModified < readAt - SNAPSHOT_AGE) {
    // the first entry of a name wins, as in the search above
    const byName = new Map<string, Ref>();
    for (const r of refs) if (!byName.has(r.name)) byName.set(r.name, r);
    snapshots.set(files, { key: snapshotKey(path, stats, options.hexLength), refs: byName });
  }
  return found;
}

/**
 * The packed-refs last looked into through each FilesApi (git's packed-refs snapshot, validated
 * by `stat_validity_check`): looking up many refs reads the file once. A file modified less than
 * `SNAPSHOT_AGE` milliseconds before it is read is not kept, since a second write within the
 * storage's timestamp resolution would leave the same stat data.
 */
const snapshots = new WeakMap<FilesApi, { key: string; refs: Map<string, Ref> }>();
const SNAPSHOT_AGE = 2000;

function snapshotKey(path: string, s: LinkStats, hexLength: number | undefined): string {
  return [
    path,
    hexLength,
    s.kind,
    s.size,
    s.lastModified,
    s.mtimeNs,
    s.ctime,
    s.ctimeNs,
    s.dev,
    s.ino,
  ].join("\0");
}

/**
 * Check if a ref exists in packed-refs
 *
 * @param files File system API
 * @param gitDir Path to .git directory
 * @param refName Name of ref to check
 * @returns True if the ref exists
 */
export async function hasPackedRef(
  files: FilesApi,
  gitDir: string,
  refName: string,
): Promise<boolean> {
  const ref = await findPackedRef(files, gitDir, refName);
  return ref !== undefined;
}

/**
 * Reference reader
 *
 * Reads Git refs from loose files and packed-refs.
 * Loose refs take precedence over packed refs.
 *
 * Based on:
 * - jgit/org.eclipse.jgit/src/org/eclipse/jgit/internal/storage/file/RefDirectory.java
 */

import {
  compareRefNames,
  createRef,
  createSymbolicRef,
  type FilesApi,
  HEAD,
  isSymbolicRef,
  isValidRefName,
  joinPath,
  OBJECT_ID_STRING_LENGTH,
  type ObjectId,
  R_REFS,
  type Ref,
  RefStorage,
  readFile,
  SYMREF_PREFIX,
  type SymbolicRef,
} from "@statewalker/vcs-core";
import { decodeGitPath } from "@statewalker/vcs-utils/encoding";
import { isBeyondSymlinkError } from "@statewalker/vcs-utils/files";
import { findPackedRef, readPackedRefs } from "./packed-refs-reader.js";

/**
 * At most 5 refs are read along a chain of symbolic refs (git's SYMREF_MAXDEPTH in
 * `refs_resolve_ref_unsafe`): 4 symbolic refs and the ref they end at. A longer chain
 * resolves to nothing, as `for-each-ref` and `rev-parse` read it.
 */
const MAX_SYMREF_READS = 5;

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** How refs are listed. */
export interface ReadRefsOptions {
  /**
   * Throw on a ref that cannot be read or is malformed (an empty file, content that is not an
   * object id or `ref: <target>`, a broken packed-refs), instead of skipping it. repack and gc
   * list refs this way: a ref they skipped would stop being a root, and its objects would be
   * deleted, so they abort as `git gc` does.
   */
  strict?: boolean;
  /** The repository's object id width in hex digits (40, or 64 for SHA-256) */
  hexLength?: number;
}

/**
 * Read a single ref by name
 *
 * @param files File system API
 * @param gitDir Path to .git directory
 * @param refName Name of ref to read (e.g., "refs/heads/main" or "HEAD")
 * @returns The ref if found, undefined otherwise
 */
export async function readRef(
  files: FilesApi,
  gitDir: string,
  refName: string,
  options: ReadRefsOptions = {},
): Promise<Ref | SymbolicRef | undefined> {
  // a name git's check_refname_format refuses (`refs/heads/x.lock`, `a..b`) names no ref
  // (refs_resolve_ref_unsafe), whatever file lies there
  if (!isValidRefName(refName, { allowOneLevel: true })) return undefined;
  // Try reading as loose ref first
  const looseRef = await readLooseRef(files, gitDir, refName);
  if (looseRef !== undefined) {
    return looseRef;
  }

  // Fall back to packed-refs
  return findPackedRef(files, gitDir, refName, options);
}

/**
 * Read a loose ref from its file
 *
 * @param files File system API
 * @param gitDir Path to .git directory
 * @param refName Name of ref to read
 * @returns The ref if found, undefined otherwise
 */
export async function readLooseRef(
  files: FilesApi,
  gitDir: string,
  refName: string,
  options: ReadRefsOptions = {},
): Promise<Ref | SymbolicRef | undefined> {
  const refPath = joinPath(gitDir, refName);

  let content: Uint8Array;
  if (options.strict) {
    // Only a missing file is no ref; a failed read or a broken ref is an error
    if ((await files.stats(refPath))?.kind !== "file") return undefined;
    content = await readFile(files, refPath);
    if (content.length === 0) {
      // A missing file reads as no bytes too: if the ref was deleted after the stat, it is no
      // ref (git's files_read_raw_ref goes back to its lstat when the open finds no file)
      if ((await files.stats(refPath))?.kind !== "file") return undefined;
      content = await readFile(files, refPath);
      if (content.length === 0) throw new Error(`Invalid ref ${refName}: empty file`);
    }
    const ref = parseRefContent(refName, content);
    if (!isSymbolicRef(ref) && !OID.test(ref.objectId ?? "")) {
      throw new Error(`Invalid ref content in ${refName}: not an object id`);
    }
    return ref;
  }
  try {
    content = await readFile(files, refPath);
  } catch (error) {
    // a ref beneath a symbolic link is an error, never "no ref" (an empty repository)
    if (isBeyondSymlinkError(error)) throw error;
    return undefined;
  }

  if (content.length === 0) {
    return undefined;
  }

  return parseRefContent(refName, content);
}

/**
 * Parse ref file content
 *
 * @param refName Name of the ref
 * @param content File content as bytes
 * @returns Parsed ref or symbolic ref
 */
export function parseRefContent(refName: string, content: Uint8Array): Ref | SymbolicRef {
  // Check for symbolic ref (starts with "ref: ")
  if (isSymbolicRefContent(content)) {
    // Decode and extract target
    const str = decodeGitPath(content);
    const target = str.substring(SYMREF_PREFIX.length).trim();
    // (a target that is no valid ref name, `ref: ` alone included, is read as it stands, as
    // git's files_read_raw_ref reads it; resolving it finds nothing)
    return createSymbolicRef(refName, target, RefStorage.LOOSE);
  }

  // An object id at the start of the file, then the end or whitespace (git's
  // parse_loose_ref_contents: `parse_oid_hex`, then `*p == '\0' || isspace(*p)`); anything
  // else (`zoo<id>`, `<id>012345 junk`, an empty line) is a broken ref
  const str = decodeGitPath(content);
  if (str.trim().length < OBJECT_ID_STRING_LENGTH) {
    throw new Error(`Invalid ref content in ${refName}: too short`);
  }
  // a SHA-256 id (64 hex digits), else a SHA-1 one (40)
  const id = /^(?:[0-9a-fA-F]{64}|[0-9a-fA-F]{40})(?=\s|$)/.exec(str)?.[0];
  if (id === undefined) throw new Error(`Invalid ref content in ${refName}: not an object id`);
  return createRef(refName, id.toLowerCase() as ObjectId, RefStorage.LOOSE);
}

/**
 * Check if content starts with "ref: "
 */
function isSymbolicRefContent(buf: Uint8Array): boolean {
  if (buf.length < 6) return false;
  return (
    buf[0] === 0x72 && // 'r'
    buf[1] === 0x65 && // 'e'
    buf[2] === 0x66 && // 'f'
    buf[3] === 0x3a && // ':'
    buf[4] === 0x20 // ' '
  );
}

/**
 * Resolve a ref to its final target
 *
 * Follows symbolic refs until reaching a non-symbolic ref.
 *
 * @param files File system API
 * @param gitDir Path to .git directory
 * @param refOrName Ref object or name to resolve
 * @returns The resolved ref, or undefined if it can't be resolved
 */
export async function resolveRef(
  files: FilesApi,
  gitDir: string,
  refOrName: string | Ref | SymbolicRef,
  options: ReadRefsOptions = {},
): Promise<Ref | undefined> {
  let current: Ref | SymbolicRef | undefined;

  if (typeof refOrName === "string") {
    current = await readRef(files, gitDir, refOrName, options);
  } else {
    current = refOrName;
  }

  let reads = 1;

  while (current !== undefined && isSymbolicRef(current)) {
    if (reads >= MAX_SYMREF_READS) {
      throw new Error(`Symbolic ref depth exceeded for ${current.name}`);
    }
    current = await readRef(files, gitDir, current.target, options);
    reads++;
  }

  return current as Ref | undefined;
}

/**
 * Read all refs under a prefix
 *
 * @param files File system API
 * @param gitDir Path to .git directory
 * @param prefix Optional prefix to filter refs (e.g., "refs/heads/")
 * @returns Array of refs
 */
export async function readAllRefs(
  files: FilesApi,
  gitDir: string,
  prefix: string = R_REFS,
  options: ReadRefsOptions = {},
): Promise<(Ref | SymbolicRef)[]> {
  const refs: (Ref | SymbolicRef)[] = [];

  // Read HEAD if no prefix or prefix matches
  if (prefix === "" || HEAD.startsWith(prefix)) {
    const headRef = options.strict
      ? await readLooseRef(files, gitDir, HEAD, options)
      : await readRef(files, gitDir, HEAD);
    if (headRef !== undefined) {
      refs.push(headRef);
    }
  }

  // When prefix is empty, read from refs/ to avoid reading the entire git directory
  const refsPrefix = prefix === "" ? R_REFS : prefix;

  // Loose refs, then packed-refs, then loose refs again: a batch that commits in
  // between (moving loose refs into packed-refs) changes the loose set, and the
  // read is retried, so a listing never combines old and new states.
  const sameLoose = (a: (Ref | SymbolicRef)[], b: (Ref | SymbolicRef)[]) =>
    a.length === b.length && a.every((r, i) => JSON.stringify(r) === JSON.stringify(b[i]));
  for (let attempt = 0; attempt < 20; attempt++) {
    const loose: (Ref | SymbolicRef)[] = [];
    await readLooseRefsRecursive(files, gitDir, refsPrefix, loose, options);
    const { refs: packedRefs } = await readPackedRefs(files, gitDir, options);
    const again: (Ref | SymbolicRef)[] = [];
    await readLooseRefsRecursive(files, gitDir, refsPrefix, again, options);
    if (!sameLoose(loose, again)) continue;
    const looseNames = new Set(loose.map((r) => r.name));
    const merged = [...loose];
    for (const packedRef of packedRefs) {
      if (!looseNames.has(packedRef.name) && packedRef.name.startsWith(prefix)) {
        merged.push(packedRef);
      }
    }
    // in git's order: loose and packed refs merged by name (refs/ref-cache.c, the packed
    // iterator), whichever store holds each
    merged.sort((a, b) => compareRefNames(a.name, b.name));
    refs.push(...merged);
    return refs;
  }
  throw new Error("refs kept changing while listing them");
}

/**
 * Recursively read loose refs from a directory
 */
async function readLooseRefsRecursive(
  files: FilesApi,
  gitDir: string,
  prefix: string,
  refs: (Ref | SymbolicRef)[],
  options: ReadRefsOptions = {},
): Promise<void> {
  const dirPath = joinPath(gitDir, prefix);

  if (options.strict) {
    // Every failure propagates: a ref that is skipped stops being a root
    if ((await files.stats(dirPath))?.kind !== "directory") return;
    for await (const entry of files.list(dirPath)) {
      const entryPath = prefix.endsWith("/") ? `${prefix}${entry.name}` : `${prefix}/${entry.name}`;
      if (entry.kind === "directory") {
        await readLooseRefsRecursive(files, gitDir, entryPath, refs, options);
      } else if (!entry.name.endsWith(".lock") && !entry.name.startsWith(".")) {
        const ref = await readLooseRef(files, gitDir, entryPath, options);
        if (ref !== undefined) refs.push(ref);
      }
    }
    return;
  }

  try {
    for await (const entry of files.list(dirPath)) {
      // Don't use joinPath for ref names - it normalizes to absolute paths
      // Ref names should be relative (e.g., "refs/heads/main" not "/refs/heads/main")
      const entryPath = prefix.endsWith("/") ? `${prefix}${entry.name}` : `${prefix}/${entry.name}`;

      try {
        if (entry.kind === "directory") {
          // Recurse into subdirectory
          await readLooseRefsRecursive(files, gitDir, entryPath, refs);
        } else if (!entry.name.endsWith(".lock") && !entry.name.startsWith(".")) {
          // A ref file. `<ref>.lock` is another writer's pending update, and no ref
          // name starts with "." (git's loose-ref scan skips such names too).
          const ref = await readLooseRef(files, gitDir, entryPath);
          if (ref !== undefined) {
            refs.push(ref);
          }
        }
      } catch (error) {
        if (isBeyondSymlinkError(error)) throw error;
        // Skip unreadable entries
      }
    }
  } catch (error) {
    if (isBeyondSymlinkError(error)) throw error;
    return; // Directory doesn't exist
  }
}

/**
 * Check if a loose ref exists
 *
 * @param files File system API
 * @param gitDir Path to .git directory
 * @param refName Name of ref to check
 * @returns True if the loose ref exists
 */
export async function hasLooseRef(
  files: FilesApi,
  gitDir: string,
  refName: string,
): Promise<boolean> {
  const refPath = joinPath(gitDir, refName);
  return files.exists(refPath);
}

/**
 * Get refs by prefix
 *
 * @param files File system API
 * @param gitDir Path to .git directory
 * @param prefix Prefix to filter refs
 * @returns Array of refs matching the prefix
 */
export async function getRefsByPrefix(
  files: FilesApi,
  gitDir: string,
  prefix: string,
): Promise<(Ref | SymbolicRef)[]> {
  return readAllRefs(files, gitDir, prefix);
}

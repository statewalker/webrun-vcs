import type { FilesApi, PosixFilesApi } from "@statewalker/vcs-utils/files";

/**
 * How long a run's lstat-cache view trusts a directory it verified not to be a link before
 * checking it again (the loose staging store's window).
 */
const VERIFIED_MAX_AGE_MS = 1000;

/**
 * `files` as a view for one run of operations (a gc, a repack) that checks each leading
 * directory for links once rather than on every call (`PosixFilesApi.withLstatCache`, git's
 * per-command lstat cache): on Node every read, write and unlink otherwise lstats each
 * component of its path. `files` itself where the FilesApi has no such view (a browser's).
 *
 * @example
 * ```typescript
 * const view = lstatCachedFiles(files);
 * await view.remove(".git/objects/ab/cdef..."); // ".git", "objects", "ab" checked once a run
 * ```
 */
export function lstatCachedFiles(files: FilesApi): FilesApi {
  return (files as PosixFilesApi).withLstatCache?.({ maxAgeMs: VERIFIED_MAX_AGE_MS }) ?? files;
}

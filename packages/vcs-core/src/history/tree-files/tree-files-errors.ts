/**
 * The errors of a tree-backed FilesApi (`createTreeFilesApi`).
 */

/**
 * Thrown by `createTreeFilesApi` when its source names no tree: a missing object, a ref that
 * does not resolve, a blob, or a tag chain ending at a blob.
 *
 * @example
 * ```typescript
 * try {
 *   await createTreeFilesApi(history, { tree: blobId });
 * } catch (error) {
 *   if (error instanceof TreeSourceError) console.log(error.reason); // "blob"
 * }
 * ```
 */
export class TreeSourceError extends Error {
  /** The source as given */
  readonly source: string;
  /**
   * Why it names no tree: nothing there (`missing`: no such object, or a ref that does not
   * resolve), a blob (`blob`), or an object of no known type (`unknown`)
   */
  readonly reason: "missing" | "blob" | "unknown";
  readonly code = "ENOTTREE";

  constructor(source: string, reason: TreeSourceError["reason"], message?: string) {
    super(message ?? `${source} does not name a tree (${reason})`);
    this.name = "TreeSourceError";
    this.source = source;
    this.reason = reason;
  }
}

/**
 * Thrown (as a rejection) by every write method of a read-only FilesApi: the view is pinned to
 * a tree, and nothing is ever written to the object store. Its `code` is POSIX's `EROFS`.
 */
export class ReadOnlyFilesError extends Error {
  /** The operation refused (`write`, `mkdir`, `remove`, ...) */
  readonly operation: string;
  /** The path it was asked for */
  readonly path: string;
  readonly code = "EROFS";

  constructor(operation: string, path: string) {
    super(`EROFS: read-only file system, ${operation} '${path}'`);
    this.name = "ReadOnlyFilesError";
    this.operation = operation;
    this.path = path;
  }
}

/** Whether `error` is a {@link ReadOnlyFilesError} (also across package copies). */
export function isReadOnlyFilesError(error: unknown): error is ReadOnlyFilesError {
  return (error as Error | undefined)?.name === "ReadOnlyFilesError";
}

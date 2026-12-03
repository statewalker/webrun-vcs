/**
 * An index file that could not be read when its repository was opened: git reads the index
 * only in the commands that use it (`repo_read_index`), so a corrupt index breaks those
 * commands, never the opening of the repository or a command that does not read it.
 */

import { IndexCorruptError } from "./index-format.js";
import type { Staging } from "./staging.js";

/** What {@link deferIndexReadError} gives: the guarded staging and its read. */
export interface DeferredIndexRead {
  /**
   * The staging, every read of its entries refused (`death` of the read's error) while its
   * file still cannot be read; replacing the whole index (`readTree`, `clear`) ends that
   */
  readonly staging: Staging;
  /**
   * Reads the index file again while it could not be read (a command starting to use the
   * index, git's `repo_read_index`), throwing `death` of the error while it still fails; a
   * no-op once it was read or replaced
   */
  readStaging(): Promise<void>;
  /** The error of the last failed read, undefined once the index was read or replaced */
  readonly error: unknown;
}

/**
 * Keeps the error of a failed first read of `staging`'s index file (an `IndexCorruptError`)
 * for the commands that read the index, instead of failing whoever opened it: the staging
 * given back reads its file again before any read of its entries and fails with
 * `death(error)` while that fails, as git dies in `do_read_index` whoever reads the index,
 * instead of showing an empty index. A file repaired since is read; replacing the whole
 * index (`readTree`, `clear`: `read-tree <tree>`, `read-tree --empty`, which git runs without
 * reading it) ends the refusal, and a later failing `read()` starts it again (git reads the
 * index per process).
 *
 * @example
 * ```typescript
 * let deferred: DeferredIndexRead | undefined;
 * try {
 *   await staging.read();
 * } catch (error) {
 *   if (!(error instanceof IndexCorruptError)) throw error;
 *   deferred = deferIndexReadError(staging, error);
 * }
 * const usable = deferred?.staging ?? staging; // log works, ls-files dies with git's line
 * ```
 */
export function deferIndexReadError(
  staging: Staging,
  error: unknown,
  /** The error commands throw for the read's error (default: as it is) */
  death: (error: unknown) => unknown = (e) => e,
): DeferredIndexRead {
  let readError: unknown = error;
  const readStaging = async (): Promise<void> => {
    if (readError === undefined) return;
    try {
      await staging.read();
    } catch (failure) {
      if (failure instanceof IndexCorruptError) readError = failure;
      throw death(failure);
    }
    readError = undefined;
  };
  const guarded = new Proxy(staging, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      const method = value as (...args: unknown[]) => unknown;
      if (GUARDED_READS.has(key)) {
        return async (...args: unknown[]) => {
          if (readError !== undefined) await readStaging();
          return method.apply(target, args);
        };
      }
      if (key === "entries") {
        return (...args: unknown[]) =>
          (async function* () {
            if (readError !== undefined) await readStaging();
            yield* method.apply(target, args) as AsyncIterable<unknown>;
          })();
      }
      if (key === "entryList" || key === "createEditor") {
        return (...args: unknown[]) => {
          if (readError !== undefined) throw death(readError);
          return method.apply(target, args);
        };
      }
      if (key === "readTree" || key === "clear") {
        return async (...args: unknown[]) => {
          const result = await method.apply(target, args);
          readError = undefined;
          return result;
        };
      }
      if (key === "read") {
        return async () => {
          try {
            await method.apply(target, []);
          } catch (failure) {
            if (failure instanceof IndexCorruptError) readError = failure;
            throw failure;
          }
          readError = undefined;
        };
      }
      return method.bind(target);
    },
  });
  return {
    staging: guarded,
    readStaging,
    get error() {
      return readError;
    },
  };
}

/** The index reads {@link deferIndexReadError} refuses while the file cannot be read. */
const GUARDED_READS = new Set<PropertyKey>([
  "getEntryCount",
  "hasEntry",
  "getEntry",
  "getEntries",
  "hasConflicts",
  "getConflictedPaths",
  "writeTree",
  "setEntry",
  "removeEntry",
  "resolveConflict",
]);

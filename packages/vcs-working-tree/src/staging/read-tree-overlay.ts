import type { StagingEntry } from "./types.js";

/**
 * A tree read over the entries already staged (`ReadTreeOptions.keepExisting`): every entry
 * of `read` replaces a staged one of its path and stage, the others stay, as native
 * `git read-tree T1 T2` (no `-m`) lays T2 over T1. Unsorted: the caller sorts.
 *
 * ```typescript
 * overlayTreeEntries([a1, b], [a2, c]); // [b, a2, c]
 * ```
 */
export function overlayTreeEntries<T extends StagingEntry>(
  existing: readonly T[],
  read: readonly T[],
): T[] {
  const taken = new Set(read.map((e) => `${e.stage}:${e.path}`));
  return [...existing.filter((e) => !taken.has(`${e.stage}:${e.path}`)), ...read];
}

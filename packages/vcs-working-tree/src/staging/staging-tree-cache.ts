/**
 * The cache-tree of a staging store that keeps its entries in a database (SQL, KV, memory):
 * held in memory only, never stored, so no stored format changes with it. `writeTree` takes
 * the directories no edit touched since the last `writeTree` from it, and stores only the
 * trees on the edited paths.
 *
 * ```typescript
 * const cache = new StagingTreeCache();
 * cache.check(storedStamp); // another writer since: forget everything
 * const id = await cache.writeTree(trees, entries); // stage-0, intent-to-add left out
 * cache.stamp(storedStamp);
 * cache.changed(before, after); // per entry an edit wrote or removed
 * ```
 *
 * The stamp is the store's own mark of its last write (its stored update time): a cache
 * describes the entries as they were at its stamp, and is dropped when the stored mark is
 * another one (an edit through another instance over the same database) or there is none.
 */

import type { ObjectId, Trees } from "@statewalker/vcs-core";
import { type CacheTree, invalidateCacheTreePath, writeTreeOfEntries } from "./cache-tree.js";
import type { StagingEntry } from "./types.js";

export class StagingTreeCache {
  private tree: CacheTree | undefined;
  private mark: number | undefined;

  /** Drop the cache unless `stamp` is the one it was taken at; none: always drop it. */
  check(stamp: number | undefined): void {
    if (stamp === undefined || stamp !== this.mark) this.tree = undefined;
  }

  /** The cache describes the entries as stored with `stamp`. */
  stamp(stamp: number | undefined): void {
    this.mark = stamp;
  }

  /** Forget every tree (the entries were replaced or cleared). */
  clear(): void {
    this.tree = undefined;
  }

  /**
   * An entry changed from `before` to `after` (undefined: absent): the directories above
   * its path are invalid when the change is one a tree sees.
   */
  changed(before: StagingEntry | undefined, after: StagingEntry | undefined): void {
    if (!this.tree) return;
    if (
      before &&
      after &&
      before.mode === after.mode &&
      before.objectId === after.objectId &&
      !before.intentToAdd === !after.intentToAdd
    ) {
      return;
    }
    const path = (after ?? before)?.path;
    if (path !== undefined) invalidateCacheTreePath(this.tree, path);
  }

  /** Store the tree of `entries` (stage-0, intent-to-add left out), reusing valid directories. */
  async writeTree(
    trees: Pick<Trees, "store" | "has">,
    entries: readonly StagingEntry[],
  ): Promise<ObjectId> {
    const tree = await writeTreeOfEntries(trees, entries, this.tree);
    this.tree = tree;
    return tree.id;
  }
}

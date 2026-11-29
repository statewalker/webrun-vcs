/**
 * git's `refresh_index(REFRESH_QUIET)` over a staging area's entries (read-cache.c's
 * `refresh_cache_ent` for each one):
 *
 * ```ts
 * const refresh = await refreshIndexEntries(staging, worktree, { trust, fsmonitor });
 * if (refresh.unmerged.length > 0) refuse();
 * await applyIndexStatUpdates(staging, refresh.updates); // in memory, written with the index
 * ```
 *
 * An entry whose stat no longer matches its file but whose content still does takes the
 * file's current stat; a changed entry is left as it is and nothing is printed. Unmerged
 * paths are reported once each. Skip-worktree and assume-unchanged entries, the ones the
 * file system monitor holds valid, intent-to-add entries and gitlinks are never stat'ed.
 */

import { FileMode } from "@statewalker/vcs-core";
import {
  applyStatUpdate,
  compareWithWorktree,
  type FsmonitorState,
  type IndexStatUpdate,
  type Staging,
  type StagingEntry,
  statUpdateOf,
  type Worktree,
  type WorktreeModeTrust,
  withWorktreeEntries,
} from "@statewalker/vcs-working-tree";

export interface IndexRefreshOptions {
  /** What the worktree's modes and stat fields can be trusted for (`worktreeModeTrust`) */
  trust: WorktreeModeTrust;
  /**
   * The index's file system monitor state: a valid entry is taken as up to date unseen,
   * and an entry found up to date by its stat is marked valid (`mark_fsmonitor_valid`)
   */
  fsmonitor?: FsmonitorState;
}

export interface IndexRefreshResult {
  /** The fresh stats of the entries proved clean by reading them */
  updates: IndexStatUpdate[];
  /** The unmerged paths, once each, in index order */
  unmerged: string[];
}

/** `refresh_index(REFRESH_QUIET)`: what the refresh would store (see the module comment). */
export async function refreshIndexEntries(
  staging: Staging,
  worktree: Worktree,
  options: IndexRefreshOptions,
): Promise<IndexRefreshResult> {
  const { trust, fsmonitor } = options;
  const entries: StagingEntry[] = [];
  for await (const entry of staging.entryList?.() ?? staging.entries()) entries.push(entry);
  const indexTime = staging.getUpdateTime();
  // refresh_cache_ent passes over what it cannot or need not stat
  const stated = (entry: StagingEntry) =>
    entry.stage === 0 &&
    !entry.skipWorktree &&
    !entry.assumeValid &&
    !entry.intentToAdd &&
    entry.mode !== FileMode.GITLINK &&
    !fsmonitor?.isValid(entry);
  const updates: IndexStatUpdate[] = [];
  const unmerged: string[] = [];
  for await (const { item: entry, current } of withWorktreeEntries(worktree, entries, stated)) {
    if (entry.stage !== 0) {
      if (unmerged[unmerged.length - 1] !== entry.path) unmerged.push(entry.path);
      continue;
    }
    if (!stated(entry)) continue;
    const compared = await compareWithWorktree(worktree, entry, { trust, indexTime }, current);
    if (compared.kind) continue;
    const update = statUpdateOf(entry, compared);
    if (update && !update.smudge) {
      // replaced (its stat stored): no longer fsmonitor-valid (replace_index_entry)
      if (!sameStatAsEntry(entry, update)) {
        updates.push(update);
        continue;
      }
    }
    // up to date as it is: mark_fsmonitor_valid
    fsmonitor?.markValid(entry);
  }
  return { updates, unmerged };
}

/** Stores the stats of a refresh in the staging area, in memory (compare-and-set per entry). */
export async function applyIndexStatUpdates(
  staging: Staging,
  updates: readonly IndexStatUpdate[],
): Promise<void> {
  if (updates.length === 0) return;
  const now = Date.now();
  const editor = staging.createEditor();
  for (const update of updates) {
    editor.add({
      path: update.path,
      apply: (existing) => applyStatUpdate(existing, update, now) ?? existing,
    });
  }
  await editor.finish();
}

/** Whether a stat update would store exactly what the entry holds. */
function sameStatAsEntry(entry: StagingEntry, update: IndexStatUpdate): boolean {
  const same = (a: number | undefined, b: number | undefined) => b === undefined || a === b;
  return (
    entry.size === update.size &&
    entry.mtime === update.mtime &&
    same(entry.mtimeNs, update.mtimeNs) &&
    same(entry.ctime, update.ctime) &&
    same(entry.ctimeNs, update.ctimeNs) &&
    same(entry.dev, update.dev) &&
    same(entry.ino, update.ino) &&
    same(entry.uid, update.uid) &&
    same(entry.gid, update.gid)
  );
}

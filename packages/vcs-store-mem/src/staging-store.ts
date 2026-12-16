import type { ObjectId, Trees } from "@statewalker/vcs-core";
import { FileMode } from "@statewalker/vcs-core";
import { compareGitPaths } from "@statewalker/vcs-utils/encoding";
import type {
  IndexBuilder,
  IndexEdit,
  IndexEditor,
  MergeStageValue,
  ReadTreeOptions,
  Staging,
  StagingEntry,
  StagingEntryOptions,
} from "@statewalker/vcs-working-tree";
import {
  dropFileReplacedByDirectory,
  EntriesAsRead,
  type IndexWriteListener,
  IndexWriteListeners,
  keepMatchingEntries,
  keepMatchingMode,
  MergeStage,
  overlayTreeEntries,
  type RacyCheck,
  RemoveStagingStages,
  StagingTreeCache,
  smudgeRacilyClean,
  verifyTreePaths,
} from "@statewalker/vcs-working-tree";

/**
 * In-memory staging store implementation.
 *
 * Provides a pure in-memory staging area for testing and ephemeral operations.
 * No persistence - data is lost when the instance is garbage collected.
 *
 * All entries are kept sorted by (path, stage) for binary search.
 */
export class MemoryStagingStore implements Staging {
  private _entries: StagingEntry[] = [];
  private updateTime: number = Date.now();
  private racyCheck?: RacyCheck;
  /** The entries as last read or written: only these are checked for smudging */
  private readonly asRead = new EntriesAsRead();
  /** The trees of the last writeTree (webrun-vcs#891); every edit goes through this instance */
  private readonly treeCache = new StagingTreeCache();

  // ============ Reading Operations ============

  async getEntry(path: string, stage?: MergeStageValue): Promise<StagingEntry | undefined> {
    const actualStage = stage ?? MergeStage.MERGED;
    const index = this.findEntry(path, actualStage);
    return index >= 0 ? this._entries[index] : undefined;
  }

  async getEntryByStage(path: string, stage: MergeStageValue): Promise<StagingEntry | undefined> {
    return this.getEntry(path, stage);
  }

  async getEntries(path: string): Promise<StagingEntry[]> {
    const result: StagingEntry[] = [];
    for (const stage of [MergeStage.MERGED, MergeStage.BASE, MergeStage.OURS, MergeStage.THEIRS]) {
      const entry = await this.getEntryByStage(path, stage);
      if (entry) result.push(entry);
    }
    return result;
  }

  async hasEntry(path: string): Promise<boolean> {
    for (const stage of [MergeStage.MERGED, MergeStage.BASE, MergeStage.OURS, MergeStage.THEIRS]) {
      if (this.findEntry(path, stage) >= 0) return true;
    }
    return false;
  }

  async getEntryCount(): Promise<number> {
    return this._entries.length;
  }

  async *listEntries(): AsyncIterable<StagingEntry> {
    for (const entry of this._entries) {
      yield entry;
    }
  }

  async *listEntriesUnder(prefix: string): AsyncIterable<StagingEntry> {
    const normalizedPrefix = prefix.endsWith("/") ? prefix : `${prefix}/`;
    for (const entry of this._entries) {
      if (entry.path.startsWith(normalizedPrefix) || entry.path === prefix) {
        yield entry;
      }
    }
  }

  async hasConflicts(): Promise<boolean> {
    return this._entries.some((e) => e.stage !== MergeStage.MERGED);
  }

  async *getConflictPaths(): AsyncIterable<string> {
    const seen = new Set<string>();
    for (const entry of this._entries) {
      if (entry.stage !== MergeStage.MERGED && !seen.has(entry.path)) {
        seen.add(entry.path);
        yield entry.path;
      }
    }
  }

  async setEntry(entry: StagingEntryOptions): Promise<void> {
    const editor = this.createEditor();
    editor.upsert(entry);
    await editor.finish();
  }

  async removeEntry(path: string, stage?: MergeStageValue): Promise<boolean> {
    const editor = this.createEditor();
    if (stage === undefined) {
      // Remove all stages for this path
      const hadEntry = await this.hasEntry(path);
      editor.remove(path);
      await editor.finish();
      return hadEntry;
    } else {
      // Remove specific stage
      const hadEntry = (await this.getEntry(path, stage)) !== undefined;
      editor.remove(path, stage);
      await editor.finish();
      return hadEntry;
    }
  }

  async *entries(options?: {
    prefix?: string;
    stages?: MergeStageValue[];
  }): AsyncIterable<StagingEntry> {
    const prefix = options?.prefix;
    const stages = options?.stages;

    for (const entry of this._entries) {
      // Filter by prefix if specified
      if (prefix) {
        const normalizedPrefix = prefix.endsWith("/") ? prefix : `${prefix}/`;
        if (!entry.path.startsWith(normalizedPrefix) && entry.path !== prefix) {
          continue;
        }
      }

      // Filter by stages if specified
      if (stages && !stages.includes(entry.stage)) {
        continue;
      }

      yield entry;
    }
  }

  async getConflictedPaths(): Promise<string[]> {
    const paths: string[] = [];
    const seen = new Set<string>();
    for (const entry of this._entries) {
      if (entry.stage !== MergeStage.MERGED && !seen.has(entry.path)) {
        seen.add(entry.path);
        paths.push(entry.path);
      }
    }
    return paths;
  }

  async resolveConflict(
    path: string,
    resolution: "ours" | "theirs" | "base" | StagingEntry,
  ): Promise<void> {
    const editor = this.createEditor();

    if (typeof resolution === "string") {
      // Resolution is a stage name
      let stage: MergeStageValue;
      switch (resolution) {
        case "base":
          stage = MergeStage.BASE;
          break;
        case "ours":
          stage = MergeStage.OURS;
          break;
        case "theirs":
          stage = MergeStage.THEIRS;
          break;
        default:
          throw new Error(`Invalid resolution: ${resolution}`);
      }

      // Find entry at the specified stage
      const entry = await this.getEntry(path, stage);
      if (!entry) {
        throw new Error(`No entry at stage ${stage} for path: ${path}`);
      }

      // Create stage 0 entry from chosen stage
      editor.upsert({
        ...entry,
        stage: MergeStage.MERGED,
      });
    } else {
      // Resolution is a complete entry
      editor.upsert({
        ...resolution,
        stage: MergeStage.MERGED,
      });
    }

    await editor.finish();
  }

  // ============ Writing Operations ============

  createBuilder(): IndexBuilder {
    return new MemoryStagingBuilder(this);
  }

  createEditor(): IndexEditor {
    return new MemoryStagingEditor(this);
  }

  async clear(): Promise<void> {
    this._entries = [];
    this.treeCache.clear();
    this.updateTime = Date.now();
  }

  // ============ Tree Operations ============

  async writeTree(trees: Trees): Promise<ObjectId> {
    if (await this.hasConflicts()) {
      throw new Error("Cannot write tree with unresolved conflicts");
    }

    // an intent-to-add entry is no part of the tree (git's update_one skips it)
    const stage0 = this._entries.filter((e) => e.stage === MergeStage.MERGED && !e.intentToAdd);
    // never a tree with two entries of one name (git's verify_cache)
    verifyTreePaths(stage0);
    // the directories no edit touched since the last writeTree keep their trees
    return this.treeCache.writeTree(trees, stage0);
  }

  async readTree(trees: Trees, treeId: ObjectId, options?: ReadTreeOptions): Promise<void> {
    const before = options?.keepMatching ? this._entries : undefined;
    this.treeCache.clear();
    const existing = this._entries;
    this._entries = [];

    const prefix = options?.prefix ?? "";
    const stage = options?.stage ?? MergeStage.MERGED;

    await this.addTreeRecursive(trees, treeId, prefix, stage);
    if (options?.keepExisting) this._entries = overlayTreeEntries(existing, this._entries);
    this.sortEntries();
    if (before) {
      this._entries = keepMatchingEntries(before, this._entries, keepMatchingMode(options));
    }
    this.updateTime = Date.now();
  }

  private async addTreeRecursive(
    trees: Trees,
    treeId: ObjectId,
    prefix: string,
    stage: MergeStageValue,
  ): Promise<void> {
    const treeEntries = await trees.load(treeId);
    if (!treeEntries) return;

    for await (const entry of treeEntries) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;

      if (entry.mode === FileMode.TREE) {
        const start = this._entries.length;
        await this.addTreeRecursive(trees, entry.id, path, stage);
        dropFileReplacedByDirectory(this._entries, start, path, stage);
      } else {
        this._entries.push({
          path,
          mode: entry.mode,
          objectId: entry.id,
          stage,
          size: 0,
          mtime: 0,
        });
      }
    }
  }

  // ============ Persistence (No-op for in-memory) ============

  async read(): Promise<void> {
    // nothing to load; the entries are now as read
    this.asRead.remember(this._entries);
    this.writeListeners.remember(this._entries);
  }

  async write(): Promise<void> {
    // git's smudging of racily clean entries, against the time of the last write
    this._entries = await smudgeRacilyClean(this._entries, this.updateTime, this.racyCheck, (e) =>
      this.asRead.has(e),
    );
    this.asRead.remember(this._entries);
    this.updateTime = Date.now();
    await this.writeListeners.tell(this._entries);
  }

  /** Told after each `write()` (see `Staging.addWriteListener`). */
  private readonly writeListeners = new IndexWriteListeners();

  addWriteListener(listener: IndexWriteListener): () => void {
    return this.writeListeners.add(listener, () => this._entries);
  }

  /**
   * Sets the check every write applies to racily clean entries (git's smudging): an entry
   * kept from before the write, whose mtime second is not older than the last write and
   * whose content changed behind a matching stat, is stored with size 0.
   */
  setRacyCheck(check: RacyCheck | undefined): void {
    this.racyCheck = check;
  }

  async isOutdated(): Promise<boolean> {
    return false; // In-memory is never outdated
  }

  getUpdateTime(): number {
    return this.updateTime;
  }

  // ============ Internal Methods ============

  /**
   * Binary search for entry by (path, stage).
   * Returns index if found, or -(insertionPoint + 1) if not found.
   */
  private findEntry(path: string, stage: MergeStageValue): number {
    let low = 0;
    let high = this._entries.length - 1;

    while (low <= high) {
      const mid = (low + high) >>> 1;
      const entry = this._entries[mid];
      const cmp = this.compareEntry(entry, path, stage);

      if (cmp < 0) {
        low = mid + 1;
      } else if (cmp > 0) {
        high = mid - 1;
      } else {
        return mid;
      }
    }

    return -(low + 1);
  }

  private compareEntry(entry: StagingEntry, path: string, stage: MergeStageValue): number {
    const pathCmp = comparePaths(entry.path, path);
    if (pathCmp !== 0) return pathCmp;
    return entry.stage - stage;
  }

  private sortEntries(): void {
    this._entries.sort((a, b) => {
      const pathCmp = comparePaths(a.path, b.path);
      if (pathCmp !== 0) return pathCmp;
      return a.stage - b.stage;
    });
  }

  /**
   * @internal - Used by builder/editor: a write. Entries kept from before it are smudged
   * when racily clean and changed (against the time of the previous write), as git does.
   */
  async _replaceEntries(newEntries: StagingEntry[]): Promise<void> {
    // the paths whose entries changed are no longer in the tree cache's trees
    const old = new Map(this._entries.map((e) => [`${e.stage}:${e.path}`, e]));
    for (const entry of newEntries) {
      const key = `${entry.stage}:${entry.path}`;
      this.treeCache.changed(old.get(key), entry);
      old.delete(key);
    }
    for (const entry of old.values()) this.treeCache.changed(entry, undefined);
    this._entries = await smudgeRacilyClean(newEntries, this.updateTime, this.racyCheck, (e) =>
      this.asRead.has(e),
    );
    this.updateTime = Date.now();
  }

  /** @internal - Used by builder/editor */
  _getEntries(): StagingEntry[] {
    return this._entries;
  }
}

/**
 * Builder for bulk staging area modifications.
 */
class MemoryStagingBuilder implements IndexBuilder {
  private _entries: StagingEntry[] = [];
  private keeping: Array<{ start: number; count: number }> = [];

  constructor(private readonly store: MemoryStagingStore) {}

  add(options: StagingEntryOptions): void {
    // Validate mode is set
    if (!options.mode) {
      throw new Error(`FileMode not set for path ${options.path}`);
    }

    const entry: StagingEntry = {
      path: options.path,
      mode: options.mode,
      objectId: options.objectId,
      stage: options.stage ?? MergeStage.MERGED,
      size: options.size ?? 0,
      mtime: options.mtime ?? Date.now(),
      ctime: options.ctime,
      dev: options.dev,
      ino: options.ino,
      mtimeNs: options.mtimeNs,
      ctimeNs: options.ctimeNs,
      uid: options.uid,
      gid: options.gid,
      assumeValid: options.assumeValid,
      intentToAdd: options.intentToAdd,
      skipWorktree: options.skipWorktree,
    };

    this._entries.push(entry);
  }

  keep(startIndex: number, count: number): void {
    this.keeping.push({ start: startIndex, count });
  }

  async addTree(
    trees: Trees,
    treeId: ObjectId,
    prefix: string,
    stage: MergeStageValue = MergeStage.MERGED,
  ): Promise<void> {
    await this.addTreeRecursive(trees, treeId, prefix, stage);
  }

  private async addTreeRecursive(
    trees: Trees,
    treeId: ObjectId,
    prefix: string,
    stage: MergeStageValue,
  ): Promise<void> {
    const treeEntries = await trees.load(treeId);
    if (!treeEntries) return;
    for await (const entry of treeEntries) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;

      if (entry.mode === FileMode.TREE) {
        await this.addTreeRecursive(trees, entry.id, path, stage);
      } else {
        this.add({
          path,
          mode: entry.mode,
          objectId: entry.id,
          stage,
        });
      }
    }
  }

  async finish(): Promise<void> {
    // Merge kept entries from existing index
    const existingEntries = this.store._getEntries();
    for (const { start, count } of this.keeping) {
      for (let i = 0; i < count; i++) {
        if (start + i < existingEntries.length) {
          this._entries.push(existingEntries[start + i]);
        }
      }
    }

    // Sort entries by (path, stage)
    this._entries.sort((a, b) => {
      const pathCmp = comparePaths(a.path, b.path);
      if (pathCmp !== 0) return pathCmp;
      return a.stage - b.stage;
    });

    // Check for duplicates
    for (let i = 1; i < this._entries.length; i++) {
      const prev = this._entries[i - 1];
      const curr = this._entries[i];
      if (prev.path === curr.path && prev.stage === curr.stage) {
        throw new Error(`Duplicate entry: ${curr.path} stage ${curr.stage}`);
      }
    }

    // Validate stage constraints
    this.validateStages();

    // Replace store entries
    await this.store._replaceEntries(this._entries);
  }

  private validateStages(): void {
    const pathStages = new Map<string, Set<MergeStageValue>>();

    for (const entry of this._entries) {
      if (!pathStages.has(entry.path)) {
        pathStages.set(entry.path, new Set());
      }
      pathStages.get(entry.path)?.add(entry.stage);
    }

    for (const [path, stages] of pathStages) {
      if (stages.has(MergeStage.MERGED) && stages.size > 1) {
        throw new Error(`Invalid stages for ${path}: stage 0 cannot coexist with other stages`);
      }
    }
  }
}

/**
 * Editor for targeted staging area modifications.
 */
class MemoryStagingEditor implements IndexEditor {
  private edits: IndexEdit[] = [];

  constructor(private readonly store: MemoryStagingStore) {}

  add(edit: IndexEdit): void {
    this.edits.push(edit);
  }

  remove(path: string, stage?: MergeStageValue): void {
    // every stage of the path, or only the one given
    this.edits.push(new RemoveStagingStages(path, stage));
  }

  upsert(entry: StagingEntryOptions): void {
    this.edits.push({
      path: entry.path,
      apply: () => ({
        ...entry,
        stage: entry.stage ?? MergeStage.MERGED,
        size: entry.size ?? 0,
        mtime: entry.mtime ?? Date.now(),
      }),
    });
  }

  async finish(): Promise<void> {
    // Sort edits by path
    this.edits.sort((a, b) => comparePaths(a.path, b.path));

    const existingEntries = this.store._getEntries();
    const newEntries: StagingEntry[] = [];

    let entryIndex = 0;
    let editIndex = 0;

    while (entryIndex < existingEntries.length || editIndex < this.edits.length) {
      const entry = existingEntries[entryIndex];
      const edit = this.edits[editIndex];

      if (!edit) {
        newEntries.push(entry);
        entryIndex++;
      } else if (!entry) {
        const result = edit.apply(undefined);
        if (result) newEntries.push(result);
        editIndex++;
      } else {
        const cmp = comparePaths(entry.path, edit.path);

        if (cmp < 0) {
          // Check for tree deletion
          if (isDeleteTree(edit) && entry.path.startsWith(`${edit.path}/`)) {
            entryIndex++;
          } else {
            newEntries.push(entry);
            entryIndex++;
          }
        } else if (cmp > 0) {
          const result = edit.apply(undefined);
          if (result) newEntries.push(result);
          editIndex++;
        } else {
          if (edit instanceof RemoveStagingStages) {
            // the path's stages but the removed ones
            while (
              entryIndex < existingEntries.length &&
              existingEntries[entryIndex].path === edit.path
            ) {
              if (edit.keeps(existingEntries[entryIndex])) {
                newEntries.push(existingEntries[entryIndex]);
              }
              entryIndex++;
            }
          } else if (isResolveConflict(edit)) {
            this.applyConflictResolution(existingEntries, entryIndex, edit, newEntries);
            while (
              entryIndex < existingEntries.length &&
              existingEntries[entryIndex].path === edit.path
            ) {
              entryIndex++;
            }
          } else {
            const result = edit.apply(entry);
            if (result) newEntries.push(result);
            entryIndex++;
          }
          editIndex++;
        }
      }
    }

    await this.store._replaceEntries(newEntries);
  }

  private applyConflictResolution(
    entries: StagingEntry[],
    startIndex: number,
    edit: IndexEdit & { chooseStage?: MergeStageValue },
    output: StagingEntry[],
  ): void {
    let chosen: StagingEntry | undefined;
    let i = startIndex;

    while (i < entries.length && entries[i].path === edit.path) {
      if (edit.chooseStage !== undefined && entries[i].stage === edit.chooseStage) {
        chosen = entries[i];
      }
      i++;
    }

    if (chosen) {
      output.push({
        ...chosen,
        stage: MergeStage.MERGED,
      });
    }
  }
}

/**
 * Compare paths using Git's canonical ordering.
 */
function comparePaths(a: string, b: string): number {
  // the order of the paths' bytes (git's), an escaped byte of a non-UTF-8 name included
  return compareGitPaths(a, b);
}

/**
 * Type guard for DeleteStagingTree edit.
 */
function isDeleteTree(edit: IndexEdit): edit is IndexEdit & { path: string } {
  return edit.constructor.name === "DeleteStagingTree";
}

/**
 * Type guard for ResolveStagingConflict edit.
 */
function isResolveConflict(edit: IndexEdit): edit is IndexEdit & { chooseStage: MergeStageValue } {
  return "chooseStage" in edit;
}

/**
 * SQL-backed GC strategy.
 *
 * Implements GcStrategy for SQL-backed repositories:
 * - prune: remove unreachable objects from typed stores
 * - compact: rewrites inline blob rows that compress well as one compressed chunk row each
 *   (webrun-vcs#890)
 * - deltify: no-op; the native schema has no delta representation
 * - getStats: count objects across stores
 * - sweepStale: placeholder rows of interrupted SQL native blob writes
 * - collectRoots: the objects a staging holds (all its stages), when one is given
 */

import type {
  CompactResult,
  DeltaCandidatePair,
  GcRoots,
  GcStrategy,
  History,
  ObjectId,
  StorageStats,
} from "@statewalker/vcs-core";
import type { Staging } from "@statewalker/vcs-working-tree";

export interface SqlGcStrategyOptions {
  /** A staging whose entries are gc roots, so a staged blob outlives gc */
  staging?: Pick<Staging, "entries">;
}

/**
 * GcStrategy for SQL-backed repositories.
 *
 * Prunes objects through the History's typed stores (blobs, trees,
 * commits, tags). Each store's `remove()` handles the appropriate
 * SQL DELETE operations.
 *
 * @example
 * ```typescript
 * const strategy = new SqlGcStrategy(history, { staging: new SQLStaging(db) });
 * const orchestrator = new GcOrchestrator(history, strategy);
 * await orchestrator.run();
 * ```
 */
export class SqlGcStrategy implements GcStrategy {
  constructor(
    private readonly history: History,
    private readonly options: SqlGcStrategyOptions = {},
  ) {}

  async collectRoots(): Promise<GcRoots> {
    const roots: ObjectId[] = [];
    const staging = this.options.staging;
    if (staging) for await (const entry of staging.entries()) roots.push(entry.objectId);
    return { roots };
  }

  async prune(unreachableIds: Set<string>): Promise<number> {
    let removed = 0;
    for (const id of unreachableIds) {
      // Try each store — only one will have the object
      if (await this.history.blobs.remove(id)) {
        removed++;
      } else if (await this.history.trees.remove(id)) {
        removed++;
      } else if (await this.history.commits.remove(id)) {
        removed++;
      } else if (await this.history.tags.remove(id)) {
        removed++;
      }
    }
    return removed;
  }

  /**
   * Rewrite the inline blob rows that compress well as compressed chunk rows (`compactInline`
   * of the native blob store). No packs: `objectsPacked` counts the rows rewritten.
   */
  async compact(): Promise<CompactResult> {
    const blobs = this.history.blobs as { compactInline?(): Promise<number> };
    const rewritten = (await blobs.compactInline?.()) ?? 0;
    return { packsCreated: 0, objectsPacked: rewritten, packsMerged: 0 };
  }

  async deltify(_candidates: DeltaCandidatePair[]): Promise<number> {
    // no delta representation in the native schema yet (webrun-vcs#890); GcOrchestrator
    // passes no candidates either
    return 0;
  }

  /**
   * Leftovers of interrupted writes in the blob store, when it can sweep them
   * (`SqlNativeBlobStore.sweepStale`). Raw-store leftovers (`createSqlObjectStores`)
   * are swept by `GcOrchestrator` through `history.objects.sweepStale`.
   */
  async sweepStale(olderThanMs: number): Promise<number> {
    const blobs = this.history.blobs as {
      sweepStale?(o: { olderThanMs: number }): Promise<number>;
    };
    return (await blobs.sweepStale?.({ olderThanMs })) ?? 0;
  }

  async getStats(): Promise<StorageStats> {
    let count = 0;
    for await (const _ of this.history.blobs.keys()) count++;
    for await (const _ of this.history.trees.keys()) count++;
    for await (const _ of this.history.commits.keys()) count++;
    for await (const _ of this.history.tags.keys()) count++;

    return {
      looseObjectCount: count,
      packedObjectCount: 0,
      totalSize: 0, // Would require summing row sizes
      packCount: 0,
    };
  }
}

/**
 * GcStrategy for repositories whose objects live in a KV store (`createKvObjectStores`).
 *
 * ```typescript
 * const kv = new MemoryKVAdapter();
 * const stores = createKvObjectStores({ kv });
 * const strategy = new KvGcStrategy(kv, { staging: new KVStaging(kv) });
 * await new GcOrchestrator(history, strategy).run();
 * ```
 *
 * - prune: removes each unreachable object's key (with its chunks);
 * - compact, deltify: nothing to do, KV stores keep one value per object and no packs;
 * - getStats: counts the objects and their stored sizes;
 * - collectRoots: the objects a staging holds (all its stages), so a staged blob outlives gc.
 *
 * Leftovers of interrupted writes are swept by `GcOrchestrator` through
 * `history.objects.sweepStale` (KvRawStore), not here.
 */

import type {
  CompactResult,
  DeltaCandidatePair,
  GcRoots,
  GcStrategy,
  ObjectId,
  StorageStats,
} from "@statewalker/vcs-core";
import type { Staging } from "@statewalker/vcs-working-tree";
import { KvRawStore } from "./binary-storage/index.js";
import type { KVStore } from "./kv-store.js";

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface KvGcStrategyOptions {
  /** The key prefix the objects were stored under (`createKvObjectStores`'s, "objects:") */
  prefix?: string;
  /** A staging whose entries are gc roots */
  staging?: Pick<Staging, "entries">;
}

export class KvGcStrategy implements GcStrategy {
  private readonly storage: KvRawStore;
  private readonly staging?: Pick<Staging, "entries">;

  constructor(kv: KVStore, options: KvGcStrategyOptions = {}) {
    this.storage = new KvRawStore(kv, options.prefix ?? "objects:");
    this.staging = options.staging;
  }

  async prune(unreachableIds: Set<ObjectId>): Promise<number> {
    let removed = 0;
    for (const id of unreachableIds) {
      if (await this.storage.remove(id)) removed++;
    }
    return removed;
  }

  async compact(): Promise<CompactResult> {
    return { packsCreated: 0, objectsPacked: 0, packsMerged: 0 };
  }

  async deltify(_candidates: DeltaCandidatePair[]): Promise<number> {
    return 0;
  }

  async getStats(): Promise<StorageStats> {
    let count = 0;
    let totalSize = 0;
    for await (const key of this.storage.keys()) {
      // objects only, not temporaries nor a quarantine
      if (!OBJECT_ID.test(key)) continue;
      count++;
      const size = await this.storage.size(key);
      if (size >= 0) totalSize += size;
    }
    return { looseObjectCount: count, packedObjectCount: 0, totalSize, packCount: 0 };
  }

  async collectRoots(): Promise<GcRoots> {
    const roots: ObjectId[] = [];
    if (this.staging) {
      for await (const entry of this.staging.entries()) roots.push(entry.objectId);
    }
    return { roots };
  }
}

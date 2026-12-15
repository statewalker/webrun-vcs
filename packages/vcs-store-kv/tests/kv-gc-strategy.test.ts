/**
 * KvGcStrategy: garbage collection for repositories whose objects live in a KV store
 * (createKvObjectStores), with GcOrchestrator (webrun-vcs#890).
 */
import {
  createGitObjects,
  createHistoryFromComponents,
  FileMode,
  GcOrchestrator,
  rawStorageStaging,
} from "@statewalker/vcs-core";
import { describe, expect, it } from "vitest";
import { MemoryKVAdapter } from "../src/adapters/memory-adapter.js";
import { KvRawStore } from "../src/binary-storage/kv-raw-store.js";
import { KvGcStrategy } from "../src/kv-gc-strategy.js";
import { KVStaging } from "../src/kv-staging-store.js";

const text = (s: string) => new TextEncoder().encode(s);
const person = { name: "T", email: "t@t", timestamp: 1, tzOffset: "+0000" };

async function repo() {
  const kv = new MemoryKVAdapter();
  const objects = createGitObjects(rawStorageStaging(new KvRawStore(kv, "objects:")));
  const history = createHistoryFromComponents({ objects, refs: { type: "memory" } });
  const kept = await history.blobs.store([text("kept")]);
  const tree = await history.trees.store([
    { name: "a.txt", mode: FileMode.REGULAR_FILE, id: kept },
  ]);
  const commit = await history.commits.store({
    tree,
    parents: [],
    author: person,
    committer: person,
    message: "one\n",
  });
  await history.refs.set("refs/heads/main", commit);
  const loose = await history.blobs.store([text("unreachable")]);
  return { kv, history, kept, tree, commit, loose };
}

describe("KvGcStrategy (webrun-vcs#890)", () => {
  it("prunes the unreachable objects and keeps the reachable ones", async () => {
    const { kv, history, kept, tree, commit, loose } = await repo();
    const strategy = new KvGcStrategy(kv);
    expect((await strategy.getStats()).looseObjectCount).toBe(4);

    await new GcOrchestrator(history, strategy).run({ pruneExpireMs: 0 });

    expect(await history.blobs.has(loose)).toBe(false);
    expect(await history.blobs.has(kept)).toBe(true);
    expect(await history.trees.has(tree)).toBe(true);
    expect(await history.commits.has(commit)).toBe(true);
    const stats = await strategy.getStats();
    expect(stats.looseObjectCount).toBe(3);
    expect(stats.totalSize).toBeGreaterThan(0);
  });

  it("keeps the blobs a staging holds", async () => {
    const { kv, history, loose } = await repo();
    const staging = new KVStaging(kv);
    await staging.setEntry({ path: "b.txt", mode: FileMode.REGULAR_FILE, objectId: loose });

    await new GcOrchestrator(history, new KvGcStrategy(kv, { staging })).run({ pruneExpireMs: 0 });

    expect(await history.blobs.has(loose)).toBe(true);
  });

  it("reads objects under another key prefix", async () => {
    const kv = new MemoryKVAdapter();
    const objects = createGitObjects(rawStorageStaging(new KvRawStore(kv, "repo1:")));
    const history = createHistoryFromComponents({ objects, refs: { type: "memory" } });
    const loose = await history.blobs.store([text("x")]);
    expect(await new KvGcStrategy(kv).prune(new Set([loose]))).toBe(0);
    expect(await new KvGcStrategy(kv, { prefix: "repo1:" }).prune(new Set([loose]))).toBe(1);
    expect(await history.blobs.has(loose)).toBe(false);
  });
});

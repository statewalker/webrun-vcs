/**
 * `createTreeFilesApi` over the KV stores (statewalker/webrun-vcs#276).
 */

import { createTreeFilesApiTests } from "@statewalker/vcs-testing";
import { MemoryKVAdapter } from "../src/adapters/memory-adapter.js";
import { KVRefStore } from "../src/kv-ref-store.js";
import { createKvObjectStores } from "../src/object-storage/index.js";

createTreeFilesApiTests("KV", async () => {
  const kv = new MemoryKVAdapter();
  return { history: { ...createKvObjectStores({ kv }), refs: new KVRefStore(kv) } };
});

/**
 * `createTreeFilesApi` over the SQL stores (statewalker/webrun-vcs#276): the git-object stores
 * and the native (parsed) ones.
 */

import { createTreeFilesApiTests } from "@statewalker/vcs-testing";
import { SqlJsAdapter } from "../src/adapters/sql-js-adapter.js";
import { initializeSchema } from "../src/migrations/index.js";
import {
  SqlNativeBlobStoreImpl,
  SqlNativeCommitStoreImpl,
  SqlNativeTagStoreImpl,
  SqlNativeTreeStoreImpl,
} from "../src/native/index.js";
import { createSqlObjectStores } from "../src/object-storage/index.js";
import { SQLRefStore } from "../src/ref-store.js";

async function createTestDb() {
  const db = await SqlJsAdapter.create();
  await initializeSchema(db);
  return db;
}

createTreeFilesApiTests("SQL object stores", async () => {
  const db = await createTestDb();
  return {
    history: { ...createSqlObjectStores({ db }), refs: new SQLRefStore(db) },
    cleanup: () => db.close(),
  };
});

createTreeFilesApiTests("SQL native stores", async () => {
  const db = await createTestDb();
  return {
    history: {
      blobs: new SqlNativeBlobStoreImpl(db),
      trees: new SqlNativeTreeStoreImpl(db),
      commits: new SqlNativeCommitStoreImpl(db),
      tags: new SqlNativeTagStoreImpl(db),
      refs: new SQLRefStore(db),
    },
    cleanup: () => db.close(),
  };
});

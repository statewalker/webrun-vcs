/**
 * SQL-based storage for StateWalker VCS
 *
 * Provides persistent object storage using SQL databases (primarily SQLite).
 * Implements the repository pattern with delta compression support.
 *
 * @example A History in SQLite (sql.js)
 * ```typescript
 * import { createHistory } from "@statewalker/vcs-core";
 * import { registerSqlHistoryFactory } from "@statewalker/vcs-store-sql";
 * import { SqlJsAdapter } from "@statewalker/vcs-store-sql/adapters/sql-js";
 *
 * registerSqlHistoryFactory();
 * const history = await createHistory("sql", { db: await SqlJsAdapter.create() });
 * await history.initialize(); // runs initializeSchema
 * const id = await history.blobs.store([new TextEncoder().encode("Hello, World!")]);
 * await history.close(); // closes the database
 * ```
 */

// Binary storage (new architecture)
export * from "./binary-storage/index.js";
// Database client interface
export * from "./database-client.js";
// GC strategy for SQL storage
export * from "./gc-strategy.js";
// Migrations
export * from "./migrations/index.js";
// Native SQL stores with query capabilities
export * from "./native/index.js";
// Object storage (new architecture)
export * from "./object-storage/index.js";
export * from "./ref-store.js";
// Storage backend (unified interface)
export * from "./register-backend.js";
export * from "./sql-delta-api.js";
// Paths in TEXT columns
export * from "./sql-path.js";
export * from "./sql-storage-backend.js";
export * from "./sql-tree-delta-api.js";
export * from "./staging-store.js";
// Synchronization utilities
export * from "./sync.js";

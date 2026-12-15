# @statewalker/vcs-store-sql

StateWalker VCS stores on SQLite (or any SQL database you wrap in a four-method `DatabaseClient`):
Git objects in normalized tables, refs, the staging area, blob and tree deltas, schema migrations,
and a `HistoryWithOperations` factory. A `sql.js` adapter is included, so it runs in the browser
and in Node without native modules.

## Why it exists

A repository kept in files or a key-value store can only be searched by walking every object.
Storing commits, trees and tags as rows makes questions like "commits by this author", "commits
in this date range", "trees that contain this blob" or "files named `*.ts`" indexed SQL queries.
SQLite also gives transactions and a single-file database that can be exported and reopened. The
`DatabaseClient` interface keeps the stores independent of a specific driver.

## How to use

```bash
pnpm add @statewalker/vcs-store-sql sql.js
```

`sql.js` (`>=1.14.1`) is an optional peer dependency, needed only for the bundled `SqlJsAdapter`.
With your own `DatabaseClient` you do not need it.

| Entry point | Gives |
| --- | --- |
| `@statewalker/vcs-store-sql` | Stores, schema, factory, sync helpers (below) |
| `@statewalker/vcs-store-sql/adapters/sql-js` | `SqlJsAdapter` (sql.js / SQLite in WebAssembly); browser and Node |

Typical setup:

1. Open a database: `const db = await SqlJsAdapter.create()` (empty) or `SqlJsAdapter.open(bytes)`.
2. Create the tables: `await initializeSchema(db)`.
3. Create the stores: `createSqlNativeStores(db)` for objects, plus `new SQLRefStore(db)` and
   `new SQLStaging(db)`.

| Export | What it is |
| --- | --- |
| `DatabaseClient`, `ExecuteResult` (types) | Driver contract: `query`, `execute`, `transaction`, `close`. |
| `initializeSchema(db)`, `checkSchemaVersion(db)`, `getSchemaVersion(db)`, `rollbackMigration(db, version)`, `migrations` | Versioned schema (currently version 10). A database of a newer schema version than this build's is refused, never misread: `initializeSchema` throws before migrating, and `checkSchemaVersion` checks without migrating (what `autoMigrate: false` runs). |
| `createSqlNativeStores(db)` | `{ commits, trees, blobs, tags }` in normalized tables with **Git-compatible SHA-1 ids** and query methods; commits and tags whose bytes the columns cannot rebuild keep them (`storeRaw`). |
| `toSqlPath`, `fromSqlPath` | The escaping of paths that are not UTF-8 in TEXT columns (drivers turn lone surrogates into U+FFFD). |
| `SqlNativeCommitStoreImpl`, `SqlNativeTreeStoreImpl`, `SqlNativeBlobStoreImpl`, `SqlNativeTagStoreImpl` | The classes behind `createSqlNativeStores`. |
| `SQLRefStore` | `Refs` in table `vcs_ref`; a batch of ref updates is planned and written in one transaction, with its reflog lines (table `vcs_reflog`, migration 5). |
| `SQLStaging` | `Staging` (the index) in table `staging_entry`; an edit writes only the entries that change, and `writeTree` stores only the trees on paths edited since its last call. `addWriteListener` tells each `write()` with the paths changed since the last one (`IndexWrite`), which a working copy's `index-changed` events use. |
| `createSqlObjectStores({ db, tableName? })` | `{ objects, blobs, trees, commits, tags }`: Git-format bytes in one key/value table (default `raw_objects`), Git ids, no query methods. |
| `SQLHistoryFactory`, `registerSqlHistoryFactory()` | Build a `HistoryWithOperations` directly, or register it as the `"sql"` backend for `createHistory("sql", { db })` from `@statewalker/vcs-core`. |
| `SqlDeltaApi`, `SqlTreeDeltaApi` | `DeltaApi` for blobs (table `blob_delta`) and structural tree deltas (`tree_delta`, `tree_delta_entry`). |
| `SqlRawStore`, `SqlDeltaStore`, `SqlBinStore` + `createSqlRawStore` / `createSqlDeltaStore` / `createSqlBinStore` | `RawStorage` / `DeltaStore` / `BinStore` on tables `raw_store` and `delta_store` (names configurable). |
| `importToNative`, `exportToGit`, `syncObjects` | Copy objects between any `History` and the native SQL stores. |
| `SqlGcStrategy(history, { staging? })` | `GcStrategy` for a `History` of the native stores: `prune()` deletes rows; `compact()` rewrites old inline blob rows that compress well as compressed chunk rows; `deltify()` does nothing. The entries of `staging` are gc roots, so a staged blob no commit holds yet survives gc. |
| `createGitObjects`, `GitObjects`, `createBlobs`, `createTrees`, `createCommits`, `createTags` | Re-exported from `@statewalker/vcs-core`. |

## Examples

### A repository in SQLite

```ts
import { FileMode } from "@statewalker/vcs-core";
import {
  createSqlNativeStores,
  initializeSchema,
  SQLRefStore,
  SQLStaging,
} from "@statewalker/vcs-store-sql";
import { SqlJsAdapter } from "@statewalker/vcs-store-sql/adapters/sql-js";

const db = await SqlJsAdapter.create();
await initializeSchema(db);

const stores = createSqlNativeStores(db);
const refs = new SQLRefStore(db);
const staging = new SQLStaging(db);

const blobId = await stores.blobs.store([new TextEncoder().encode("hello\n")]);
// "ce013625030ba8dba906f756967f9e9ca394464a", same as `git hash-object`
await staging.setEntry({ path: "README.md", mode: FileMode.REGULAR_FILE, objectId: blobId });
const treeId = await staging.writeTree(stores.trees);

const who = { name: "Ada", email: "ada@example.com", timestamp: 1700000000, tzOffset: "+0000" };
const commitId = await stores.commits.store({
  tree: treeId,
  parents: [],
  author: who,
  committer: who,
  message: "init\n",
});

await refs.set("refs/heads/main", commitId);
await refs.setSymbolic("HEAD", "refs/heads/main");
await refs.resolve("HEAD"); // { name: "refs/heads/main", objectId: commitId, ... }
```

### Queries

```ts
for await (const id of stores.commits.findByAuthor("ada@example.com")) console.log(id);
for await (const id of stores.commits.findByDateRange(new Date("2023-01-01"), new Date())) console.log(id);
for await (const id of stores.commits.searchMessage("init")) console.log(id);
for await (const id of stores.commits.getAncestors(commitId)) console.log(id); // excludes commitId
for await (const id of stores.trees.findTreesWithBlob(blobId)) console.log(id);
for await (const hit of stores.trees.findByNamePattern("%.md")) console.log(hit.treeId, hit.entry.name);
for await (const id of stores.tags.findByTagger("ada@example.com")) console.log(id);
await stores.commits.count();
await stores.blobs.totalSize(); // bytes
```

Name patterns (`trees.findByNamePattern`, `tags.findByNamePattern`) are SQL `LIKE` patterns: `%`
for any run of characters, `_` for one character. `*` and `?` are matched literally.

### Save the database and open it again

```ts
import { SQLRefStore } from "@statewalker/vcs-store-sql";
import { SqlJsAdapter } from "@statewalker/vcs-store-sql/adapters/sql-js";
import { readFile } from "@statewalker/vcs-utils/files";

// any FilesApi: OPFS in the browser, createNodeFilesApi() on Node
await files.write("repo.sqlite", [db.export()]); // sql.js keeps the database in memory
await db.close();

const reopened = await SqlJsAdapter.open(await readFile(files, "repo.sqlite"));
await new SQLRefStore(reopened).resolve("HEAD");
```

In the browser, pass `{ wasmUrl }` to `create`/`open` to say where `sql-wasm.wasm` is served, or
`{ sqlJs }` to reuse an already initialized sql.js module.

### As a `HistoryWithOperations`

```ts
import { createHistory } from "@statewalker/vcs-core";
import { registerSqlHistoryFactory } from "@statewalker/vcs-store-sql";
import { SqlJsAdapter } from "@statewalker/vcs-store-sql/adapters/sql-js";

registerSqlHistoryFactory();
// the config is typed SQLStorageBackendConfig: this package adds "sql" to vcs-core's
// HistoryBackendConfigs, so a missing `db` or an unknown key is a type error
const history = await createHistory("sql", { db: await SqlJsAdapter.create() });
await history.initialize(); // runs initializeSchema
// history.blobs / trees / commits / tags / refs / delta / serialization
await history.close(); // closes the database
```

Read "What will surprise you" below before using this path where Git ids matter.

### Garbage collection

```ts
import { GcOrchestrator } from "@statewalker/vcs-core";
import { SqlGcStrategy, SQLStaging } from "@statewalker/vcs-store-sql";

const strategy = new SqlGcStrategy(history, { staging: new SQLStaging(db) });
await new GcOrchestrator(history, strategy).run({ compact: true });
// { prunedObjects, reachableObjects, compactResult: { objectsPacked: <rows compressed>, ... }, ... }
```

`history` is the `HistoryWithOperations` above. Roots are every ref, HEAD, the reflogs and the
staging's entries (all stages).
`compact: true` converts inline blob rows written before 0.18 (see "Large blobs are chunked and
compressed").

### Copying objects in from another store

```ts
import { createMemoryHistory } from "@statewalker/vcs-core";
import { createSqlNativeStores, importToNative, syncObjects } from "@statewalker/vcs-store-sql";

const source = createMemoryHistory();
await source.initialize();
const id = await source.blobs.store([new TextEncoder().encode("x")]);

const copied = await importToNative(source, createSqlNativeStores(db), syncObjects([id], "blob"));
// 1; objects already present are skipped and not counted
```

`exportToGit(nativeStores, history, objects)` copies in the other direction.

### A custom `DatabaseClient`

```ts
import type { DatabaseClient } from "@statewalker/vcs-store-sql";

class MyClient implements DatabaseClient {
  async query<T>(sql: string, params?: unknown[]): Promise<T[]> {
    throw new Error(`run ${sql} with ${params?.length ?? 0} params, return rows as objects`);
  }
  async execute(sql: string, params?: unknown[]) {
    /* run statement */
    return { lastInsertRowId: 0, changes: 0 };
  }
  async transaction<T>(fn: (client: DatabaseClient) => Promise<T>): Promise<T> {
    // wait for the transaction in flight; BEGIN; const r = await fn(tx); COMMIT; return r
    // (ROLLBACK on throw); tx.transaction(inner) joins this transaction
    return fn(this);
  }
  async close() {}
}
```

`transaction` must isolate concurrent callers: on a single connection, queue a transaction behind
the one in flight rather than running it inside it, and make plain `query` / `execute` wait for it
too (`SqlJsAdapter` does both). Atomic ref batches depend on it. Inside `fn`, use only the client
it is given: calling the outer client from there waits for the transaction to end, and hangs.

The SQL the stores issue is SQLite dialect (`INSERT OR REPLACE`, `AUTOINCREMENT`, recursive CTEs
for ancestry), so a client for another engine has to accept it.

## Internals

### Schema

`initializeSchema` creates `schema_version` and applies every migration above the stored version,
each in its own transaction:

| Version | Name | Creates |
| --- | --- | --- |
| 1 | `initial_schema` | `object`, `delta`, `metadata` |
| 2 | `delta_content_table` | `delta_content` |
| 3 | `high_level_stores` | `tree`, `tree_entry`, `vcs_commit`, `commit_parent`, `vcs_tag`, `vcs_ref`, `staging_entry` |
| 4 | `extended_query_indexes` | indexes on author/committer email and time, message, tag name/tagger/type, `tree_entry.object_id` |
| 5 | `reflog` | `vcs_reflog` |
| 6 | `raw_store_chunks` | adds `chunk_count` and `chunk_token` to existing `raw_objects` / `raw_store` tables and creates their `<table>_chunk` tables |
| 7 | `shallow_commits` | `vcs_shallow` (git's `shallow` file) |
| 8 | `staging_meta` | `staging_meta` (the index time racy checks compare with) |
| 9 | `sql_path_escape` | escapes `staging_entry.path` and `tree_entry.name` (`toSqlPath`) |
| 10 | `raw_commit_tag_bytes` | adds `raw` to `vcs_commit` and `vcs_tag`: the bytes of a commit or tag the columns would rebuild otherwise |

No store reads or writes the version 1 and 2 tables. Other tables are created on first use by the
store that owns them: `vcs_blob` and `vcs_blob_chunk` (native blobs), `blob_delta`, `tree_delta`,
`tree_delta_entry` (`SqlDeltaApi`), `raw_store` / `raw_objects` (`SqlRawStore`), `delta_store`
(`SqlDeltaStore`). Migrations are split on `;`, so a migration body must not contain a semicolon
inside a string literal.

A database whose stored version is above the last migration this build knows was written by a
newer build and may hold rows this one cannot read: `initializeSchema` refuses it before applying
anything, and `createHistory`/`createOperations` with `autoMigrate: false` refuse it on
`initialize()` (`checkSchemaVersion`).

### Why commits, trees and tags are rows, not blobs

The native stores keep each commit field in a column, parents in `commit_parent`, and each tree
entry in `tree_entry`. That is what makes the query methods indexed lookups and lets
`getAncestors` run as one recursive SQL query instead of loading commits one by one. The Git id is
still computed by serializing the object in Git format and hashing it with SHA-1, so ids match
`git` and objects can be exchanged with other backends.

`createSqlObjectStores` is the other option: Git-format bytes under their id in one key/value
table. Use it when you only need Git-compatible storage in SQLite and no queries.

### Large blobs are chunked and compressed

A blob up to 256 KiB that deflate shrinks by 10% or more is stored as one compressed chunk row
in `vcs_blob_chunk` (the shape of a large blob with one chunk, so every published reader reads
it; no schema change); any other small blob stays inline in `vcs_blob`, uncompressed. Rows
written inline by older versions read as they are; `SqlGcStrategy.compact()` (`GcOrchestrator`
with `compact: true`) rewrites those that compress well. Larger blobs are split into
256 KiB chunks in `vcs_blob_chunk`, each compressed with `compressBlock` from
`@statewalker/vcs-utils`, written as they stream in and read back one row at a time on `load`.
256 KiB keeps each row a reasonable BLOB for SQLite while bounding memory per chunk.

```typescript
const blobs = new SqlNativeBlobStoreImpl(db);
await blobs.store(file.stream(), file.size); // hashed while its chunks are written: one pass
await blobs.store(response.body); // unknown size: chunks first, then read back to hash
```

With the size, the SHA-1 is computed while the chunks are written under a temporary
`tmp:<random hex>` row, which is renamed to the blob id at the end (or dropped when that blob already
exists). Without it, the database itself is the spool: the chunks are written first, then read
back to compute the id, because a git id hashes the size before the content.

### Raw storage is chunked too

`SqlRawStore` keeps a value up to one chunk (256 KiB by default) in one row of its table, the
layout older versions used for every value. A longer value is written as `(token, seq)` rows of
`<table>_chunk` while it streams in; its main row then holds the size, the chunk count and the
token. `load()` reads only the chunk rows a range touches. `move(from, to)` updates one small
row, so `rawStorageStaging` streams a git object into a temporary key and renames it.
`SqlRawStore` upgrades a table of the old layout on first use (adding the two columns and the
chunk table), and migration 6 does the same for `raw_objects` and `raw_store`; old rows keep
reading as they are. Rolling migration 6 back loses data: the rows of values kept in chunks
(`chunk_token` set) are deleted, since the old layout cannot express them, and the chunk tables
are dropped; single-row values stay.

### Leftovers of interrupted writes

Chunk rows are inserted before their value's row is published, outside a transaction, so a process
that dies mid-write leaves chunk rows no row references; `SqlRawStore.sweepStale({ olderThanMs })`
removes them once their token (a `timestampedId`) is older than `olderThanMs`. The native blob
store's `sweepStale` removes `tmp:*` placeholder rows older than that (by `created_at`) with their
chunks, and chunk rows of no blob. Neither touches a write running in this process.
`GcOrchestrator` reaches the raw store through `history.objects.sweepStale` and the native blobs
through `SqlGcStrategy.sweepStale`.

Overwrites of a raw key are last writer wins, and a reader streaming a value while it is
overwritten or removed may fail with `Missing chunk`. Git objects never meet this:
`rawStorageStaging` keeps an id that is already stored instead of writing it again.

### What will surprise you

- **`SQLHistoryFactory` (`createHistory("sql", …)`) keeps objects as rows, not Git bytes.** Trees,
  commits and tags are rebuilt from columns on read. A commit or tag whose bytes the columns
  would not rebuild exactly (an extra header such as `mergetag` or `change-id`, text that is not
  UTF-8) keeps them in its row's `raw` column when it arrives as bytes (`storeRaw`, which received
  packs go through), so its id is kept; one stored as a parsed model is encoded from the model.
  Rows written before migration 10 lost such headers for good. Its capabilities report
  `nativeGitFormat: false`. The SQL stores hold SHA-1 repositories only.
- `SQLRefStore.compareAndSwap` is a one-command `batch`: on a symbolic ref such as `HEAD` it
  checks and moves the branch the ref points to, in one transaction.
- `SqlDeltaApi.startBatch()` / `endBatch()` only count nesting; each write commits on its own and
  `cancelBatch()` does not roll anything back. `endBatch()` without `startBatch()` throws
  `No batch in progress`. `listDeltas()` reports `ratio: 0`.
- `SqlJsAdapter.transaction()` runs one transaction at a time: a second one waits for the first,
  and plain statements wait too. Inside `fn`, use only the client passed to it; calling the outer
  adapter's `transaction` there waits for itself and never runs.
- `SqlGcStrategy.getStats()` reports `totalSize: 0`; it counts objects only.
- `sql.js` keeps the whole database in memory. Nothing is on disk until you `export()` it.

### Errors

| Situation | Error |
| --- | --- |
| A database of a newer schema version (`initializeSchema`, `checkSchemaVersion`) | `database schema version <n> is newer than this build's (<latest>): open it with a newer @statewalker/vcs-store-sql` |
| `createHistory("sql", {})` without `db` | `SQL backend requires a database client. Provide 'db' in config, e.g., { db: await SqlJsAdapter.create() }` |
| `staging.writeTree()` with conflict stages | `Cannot write tree with unresolved conflicts` |
| `staging.readTree()` of a missing tree | `Tree not found` |
| Index builder: missing mode / duplicate / stage 0 with stages 1-3 | `FileMode not set for path <path>` / `Duplicate entry: <path> stage <n>` / `Invalid stages for <path>: stage 0 cannot coexist with other stages` |
| `resolveConflict()` without an entry at that stage | `No entry at stage <n> for path: <path>` |
| Symbolic ref chain or nested tag chain deeper than 100 | `Symbolic ref chain too deep (> 100)` / `Tag chain too deep (> 100)` |
| `getParents()` of a missing commit | `Commit <id> not found` |
| Blob delta chain longer than 50 | `Delta chain would exceed max depth (50)` |
| `importToNative` / `exportToGit` with an id missing in the source | `Commit not found: <id>` (or `Tree` / `Blob` / `Tag`) |
| `SqlRawStore.load()` of a missing key | `Key not found: <key>` |

### Dependencies

- `@statewalker/vcs-core`: store interfaces, Git object encoding, `HistoryImpl` /
  `HistoryWithOperationsImpl`, the backend registry, ancestry algorithms.
- `@statewalker/vcs-utils`: SHA-1, block compression, the `Delta` type, git path encoding.
- `@statewalker/vcs-working-tree`: the `Staging` interface.
- `sql.js` (optional peer): only for `@statewalker/vcs-store-sql/adapters/sql-js`, loaded with a
  dynamic `import()` so the main entry does not pull it in.

## License

MIT

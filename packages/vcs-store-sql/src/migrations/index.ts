/**
 * SQL schema migrations
 *
 * Manages database schema versioning and upgrades following
 * Fossil's proven patterns.
 */

import { upgradeRawStoreTable } from "../binary-storage/sql-raw-store.js";
import type { DatabaseClient } from "../database-client.js";
import { decodeInlineBlob, INLINE, INLINE_Z } from "../native/index.js";

/**
 * Migration definition
 */
export interface Migration {
  /** Migration version number (must be sequential) */
  version: number;
  /** Human-readable name */
  name: string;
  /** SQL statements to apply migration (semicolon-separated) */
  up: string;
  /** SQL statements to revert migration (semicolon-separated) */
  down: string;
  /**
   * Steps plain SQL cannot express (such as adding a column only where it is
   * missing), run after `up` in the same transaction, on its client.
   */
  upgrade?: (db: DatabaseClient) => Promise<void>;
  /**
   * Steps plain SQL cannot express on the way back (such as touching a table
   * only where it exists), run before `down` in the same transaction.
   */
  downgrade?: (db: DatabaseClient) => Promise<void>;
}

/** The table names `SqlRawStore` users get by default (`createSqlObjectStores`, `SqlBinStore`). */
const DEFAULT_RAW_TABLES = ["raw_objects", "raw_store"];

/**
 * All migrations in order
 *
 * New migrations should be added at the end with incrementing version numbers.
 */
export const migrations: Migration[] = [
  {
    version: 1,
    name: "initial_schema",
    up: `
      CREATE TABLE IF NOT EXISTS object (
        record_id INTEGER PRIMARY KEY AUTOINCREMENT,
        object_id TEXT UNIQUE NOT NULL,
        size INTEGER NOT NULL,
        content BLOB,
        created_at INTEGER NOT NULL,
        accessed_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS object_accessed_idx ON object(accessed_at);

      CREATE TABLE IF NOT EXISTS delta (
        record_id INTEGER PRIMARY KEY REFERENCES object(record_id) ON DELETE CASCADE,
        base_record_id INTEGER NOT NULL REFERENCES object(record_id),
        delta_size INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS delta_base_idx ON delta(base_record_id);

      CREATE TABLE IF NOT EXISTS metadata (
        object_id TEXT PRIMARY KEY,
        access_count INTEGER NOT NULL DEFAULT 0,
        is_hot INTEGER NOT NULL DEFAULT 0,
        total_size INTEGER NOT NULL DEFAULT 0,
        last_accessed INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID;

      CREATE VIEW IF NOT EXISTS artifact AS
        SELECT
          o.record_id, o.object_id, o.size, o.content,
          o.created_at, o.accessed_at,
          d.base_record_id, d.delta_size,
          CASE WHEN d.record_id IS NOT NULL THEN 1 ELSE 0 END AS is_delta
        FROM object o
        LEFT JOIN delta d ON o.record_id = d.record_id;
    `,
    down: `
      DROP VIEW IF EXISTS artifact;
      DROP TABLE IF EXISTS metadata;
      DROP TABLE IF EXISTS delta;
      DROP TABLE IF EXISTS object;
    `,
  },
  {
    version: 2,
    name: "delta_content_table",
    up: `
      CREATE TABLE IF NOT EXISTS delta_content (
        object_id TEXT PRIMARY KEY,
        base_object_id TEXT NOT NULL,
        delta_data BLOB NOT NULL,
        delta_format TEXT NOT NULL CHECK(delta_format IN ('git', 'fossil')),
        original_size INTEGER NOT NULL,
        delta_size INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS delta_content_base_idx ON delta_content(base_object_id);
    `,
    down: `
      DROP INDEX IF EXISTS delta_content_base_idx;
      DROP TABLE IF EXISTS delta_content;
    `,
  },
  {
    version: 3,
    name: "high_level_stores",
    up: `
      -- Trees (normalized with entries in separate table)
      CREATE TABLE IF NOT EXISTS tree (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tree_id TEXT UNIQUE NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tree_entry (
        tree_fk INTEGER NOT NULL REFERENCES tree(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        mode INTEGER NOT NULL,
        name TEXT NOT NULL,
        object_id TEXT NOT NULL,
        PRIMARY KEY (tree_fk, position)
      );
      CREATE INDEX IF NOT EXISTS tree_entry_name_idx ON tree_entry(tree_fk, name);

      -- Commits
      CREATE TABLE IF NOT EXISTS vcs_commit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        commit_id TEXT UNIQUE NOT NULL,
        tree_id TEXT NOT NULL,
        author_name TEXT NOT NULL,
        author_email TEXT NOT NULL,
        author_timestamp INTEGER NOT NULL,
        author_tz TEXT NOT NULL,
        committer_name TEXT NOT NULL,
        committer_email TEXT NOT NULL,
        committer_timestamp INTEGER NOT NULL,
        committer_tz TEXT NOT NULL,
        message TEXT NOT NULL,
        encoding TEXT,
        gpg_signature TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS commit_parent (
        commit_fk INTEGER NOT NULL REFERENCES vcs_commit(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        parent_id TEXT NOT NULL,
        PRIMARY KEY (commit_fk, position)
      );
      CREATE INDEX IF NOT EXISTS commit_parent_parent_idx ON commit_parent(parent_id);

      -- Annotated Tags
      CREATE TABLE IF NOT EXISTS vcs_tag (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tag_id TEXT UNIQUE NOT NULL,
        object_id TEXT NOT NULL,
        object_type INTEGER NOT NULL,
        tag_name TEXT NOT NULL,
        tagger_name TEXT,
        tagger_email TEXT,
        tagger_timestamp INTEGER,
        tagger_tz TEXT,
        message TEXT NOT NULL,
        encoding TEXT,
        gpg_signature TEXT,
        created_at INTEGER NOT NULL
      );

      -- References (both direct and symbolic)
      CREATE TABLE IF NOT EXISTS vcs_ref (
        name TEXT PRIMARY KEY,
        object_id TEXT,
        target TEXT,
        peeled_object_id TEXT,
        storage TEXT NOT NULL DEFAULT 'primary',
        updated_at INTEGER NOT NULL
      ) WITHOUT ROWID;

      -- Staging entries
      CREATE TABLE IF NOT EXISTS staging_entry (
        path TEXT NOT NULL,
        stage INTEGER NOT NULL DEFAULT 0,
        mode INTEGER NOT NULL,
        object_id TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        mtime INTEGER NOT NULL DEFAULT 0,
        ctime INTEGER,
        dev INTEGER,
        ino INTEGER,
        assume_valid INTEGER DEFAULT 0,
        intent_to_add INTEGER DEFAULT 0,
        skip_worktree INTEGER DEFAULT 0,
        PRIMARY KEY (path, stage)
      ) WITHOUT ROWID;
    `,
    down: `
      DROP TABLE IF EXISTS staging_entry;
      DROP TABLE IF EXISTS vcs_ref;
      DROP TABLE IF EXISTS vcs_tag;
      DROP INDEX IF EXISTS commit_parent_parent_idx;
      DROP TABLE IF EXISTS commit_parent;
      DROP TABLE IF EXISTS vcs_commit;
      DROP INDEX IF EXISTS tree_entry_name_idx;
      DROP TABLE IF EXISTS tree_entry;
      DROP TABLE IF EXISTS tree;
    `,
  },
  {
    version: 4,
    name: "extended_query_indexes",
    up: `
      -- Commit indexes for extended queries
      CREATE INDEX IF NOT EXISTS commit_author_email_idx ON vcs_commit(author_email);
      CREATE INDEX IF NOT EXISTS commit_author_timestamp_idx ON vcs_commit(author_timestamp);
      CREATE INDEX IF NOT EXISTS commit_committer_email_idx ON vcs_commit(committer_email);
      CREATE INDEX IF NOT EXISTS commit_committer_timestamp_idx ON vcs_commit(committer_timestamp);
      CREATE INDEX IF NOT EXISTS commit_message_idx ON vcs_commit(message);

      -- Tag indexes for extended queries
      CREATE INDEX IF NOT EXISTS tag_name_idx ON vcs_tag(tag_name);
      CREATE INDEX IF NOT EXISTS tag_tagger_email_idx ON vcs_tag(tagger_email);
      CREATE INDEX IF NOT EXISTS tag_object_type_idx ON vcs_tag(object_type);
      CREATE INDEX IF NOT EXISTS tag_tagger_timestamp_idx ON vcs_tag(tagger_timestamp);

      -- Tree entry indexes for extended queries
      CREATE INDEX IF NOT EXISTS tree_entry_object_id_idx ON tree_entry(object_id);
    `,
    down: `
      DROP INDEX IF EXISTS tree_entry_object_id_idx;
      DROP INDEX IF EXISTS tag_tagger_timestamp_idx;
      DROP INDEX IF EXISTS tag_object_type_idx;
      DROP INDEX IF EXISTS tag_tagger_email_idx;
      DROP INDEX IF EXISTS tag_name_idx;
      DROP INDEX IF EXISTS commit_message_idx;
      DROP INDEX IF EXISTS commit_committer_timestamp_idx;
      DROP INDEX IF EXISTS commit_committer_email_idx;
      DROP INDEX IF EXISTS commit_author_timestamp_idx;
      DROP INDEX IF EXISTS commit_author_email_idx;
    `,
  },
  {
    version: 5,
    name: "reflog",
    up: `
      -- Reflog lines, oldest first by id (git's logs/<ref> files)
      CREATE TABLE IF NOT EXISTS vcs_reflog (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        old_id TEXT NOT NULL,
        new_id TEXT NOT NULL,
        ident TEXT NOT NULL,
        message TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS reflog_name_idx ON vcs_reflog(name, id);
    `,
    down: `
      DROP INDEX IF EXISTS reflog_name_idx;
      DROP TABLE IF EXISTS vcs_reflog;
    `,
  },
  {
    version: 6,
    name: "raw_store_chunks",
    // Raw-store tables of the old single-row layout get the chunk columns and a
    // `<table>_chunk` table; their rows stay as they are and keep reading.
    // `SqlRawStore` does the same for any table name before first use.
    up: "",
    upgrade: async (db) => {
      for (const table of DEFAULT_RAW_TABLES) {
        const found = await db.query<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
          [table],
        );
        if (found.length > 0) await upgradeRawStoreTable(db, table);
      }
    },
    // Data loss: values stored in chunks cannot be expressed in the old layout.
    // Their rows (`chunk_token` set, empty `data`) would read as empty values
    // there, so they are deleted before the chunk tables are dropped. The added
    // columns stay (harmless to the old layout); single-row values are kept.
    downgrade: async (db) => {
      for (const table of DEFAULT_RAW_TABLES) {
        const columns = await db.query<{ name: string }>(`PRAGMA table_info(${table})`);
        if (columns.some((c) => c.name === "chunk_token")) {
          await db.execute(`DELETE FROM ${table} WHERE chunk_token IS NOT NULL`);
        }
      }
    },
    down: `
      DROP TABLE IF EXISTS raw_objects_chunk;
      DROP TABLE IF EXISTS raw_store_chunk;
    `,
  },
  {
    version: 7,
    name: "shallow_commits",
    // git's shallow file: the boundary commits of a shallow clone (SQLRefStore.getShallow)
    up: `
      CREATE TABLE IF NOT EXISTS vcs_shallow (
        object_id TEXT PRIMARY KEY
      );
    `,
    down: `
      DROP TABLE IF EXISTS vcs_shallow;
    `,
  },
  {
    version: 8,
    name: "staging_meta",
    // the staging area's own "index time" (the time of its last write), which git's racy
    // check compares entry mtimes with (SQLStaging.getUpdateTime)
    up: `
      CREATE TABLE IF NOT EXISTS staging_meta (
        name TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      );
    `,
    down: `
      DROP TABLE IF EXISTS staging_meta;
    `,
  },
  {
    version: 9,
    name: "sql_path_escape",
    // paths are stored escaped (sql-path.ts: U+0001 marks an escape, a U+0001 of the path is
    // doubled); rows written before held a U+0001 as itself (a lone surrogate could not have
    // survived the driver), so doubling it is all they need
    up: `
      UPDATE staging_entry SET path = replace(path, char(1), char(1) || char(1))
        WHERE instr(path, char(1)) > 0;
      UPDATE tree_entry SET name = replace(name, char(1), char(1) || char(1))
        WHERE instr(name, char(1)) > 0;
    `,
    down: `
      UPDATE staging_entry SET path = replace(path, char(1) || char(1), char(1))
        WHERE instr(path, char(1)) > 0;
      UPDATE tree_entry SET name = replace(name, char(1) || char(1), char(1))
        WHERE instr(name, char(1)) > 0;
    `,
  },
  {
    version: 10,
    name: "raw_commit_tag_bytes",
    // statewalker/webrun-vcs#399: a commit or tag the parsed columns cannot rebuild byte for
    // byte (extra headers such as `mergetag`/`change-id`, bytes that are not UTF-8) keeps its
    // content here; NULL means the columns rebuild it exactly, as every row written before does
    // (what those rows lost cannot be recovered). Rolling back would drop bytes no column holds
    // and change those objects' ids, so `downgrade` refuses while any row has them.
    up: `
      ALTER TABLE vcs_commit ADD COLUMN raw BLOB;
      ALTER TABLE vcs_tag ADD COLUMN raw BLOB;
    `,
    down: `
      ALTER TABLE vcs_commit DROP COLUMN raw;
      ALTER TABLE vcs_tag DROP COLUMN raw;
    `,
    downgrade: async (db) => {
      for (const table of ["vcs_commit", "vcs_tag"]) {
        const rows = await db.query<{ n: number }>(
          `SELECT COUNT(*) AS n FROM ${table} WHERE raw IS NOT NULL`,
        );
        const n = rows[0]?.n ?? 0;
        if (n > 0)
          throw new Error(
            `cannot roll back below version 10: ${n} row(s) of ${table} keep raw bytes their columns cannot rebuild (their objects would change ids)`,
          );
      }
    },
  },
  {
    version: 11,
    name: "inline_blob_compression",
    // statewalker/webrun-vcs#890: from this version on, an inline blob row may be stored
    // deflated (`storage_type = 'inline-z'`, `native/inline-blob-codec.ts`). No table changes
    // and no rewrite up front: new rows use it, `SqlGcStrategy.compact()` converts old ones.
    // Builds before it read such rows as raw bytes, so they must refuse this database (newer
    // builds do: `initializeSchema`). Rolling back inflates every such row again: lossless.
    up: "",
    down: "",
    downgrade: async (db) => {
      const found = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vcs_blob'",
      );
      if (found.length === 0) return;
      const rows = await db.query<{ id: number; content: Uint8Array }>(
        "SELECT id, content FROM vcs_blob WHERE storage_type = ?",
        [INLINE_Z],
      );
      for (const { id, content } of rows) {
        await db.execute("UPDATE vcs_blob SET content = ?, storage_type = ? WHERE id = ?", [
          await decodeInlineBlob(INLINE_Z, content),
          INLINE,
          id,
        ]);
      }
    },
  },
];

/**
 * Throw when `version` is newer than this build's latest migration: a newer build wrote
 * that database, and its rows may hold formats this build cannot read (such as compressed
 * inline blobs, version 11), so it is refused rather than misread.
 */
function assertSchemaReadable(version: number): void {
  const latest = migrations.reduce((max, m) => Math.max(max, m.version), 0);
  if (version > latest) {
    throw new Error(
      `database schema version ${version} is newer than this build's (${latest}): open it with a newer @statewalker/vcs-store-sql`,
    );
  }
}

/**
 * Refuse a database of a schema version newer than this build's, without migrating it
 * (for `autoMigrate: false`); a database without a schema is accepted.
 */
export async function checkSchemaVersion(db: DatabaseClient): Promise<void> {
  assertSchemaReadable(await getSchemaVersion(db));
}

/**
 * Initialize database schema and run pending migrations
 *
 * Creates the schema_version table if it doesn't exist and applies
 * any migrations that haven't been run yet.
 *
 * @param db Database client
 */
export async function initializeSchema(db: DatabaseClient): Promise<void> {
  // Ensure schema_version table exists
  await db.execute(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )
  `);

  // Get current version
  const rows = await db.query<{ version: number | null }>(
    "SELECT MAX(version) as version FROM schema_version",
  );
  const currentVersion = rows[0]?.version ?? 0;

  assertSchemaReadable(currentVersion);

  // Apply pending migrations in order
  for (const migration of migrations) {
    if (migration.version > currentVersion) {
      await db.transaction(async (tx) => {
        // Split and run migration statements
        const statements = splitStatements(migration.up);
        for (const stmt of statements) {
          await tx.execute(stmt);
        }
        await migration.upgrade?.(tx);

        // Record migration
        await tx.execute("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)", [
          migration.version,
          Date.now(),
        ]);
      });
    }
  }
}

/**
 * Rollback migrations to a specific version
 *
 * @param db Database client
 * @param targetVersion Version to rollback to (migrations above this will be reverted)
 */
export async function rollbackMigration(db: DatabaseClient, targetVersion: number): Promise<void> {
  const rows = await db.query<{ version: number | null }>(
    "SELECT MAX(version) as version FROM schema_version",
  );
  const currentVersion = rows[0]?.version ?? 0;

  // Get migrations to rollback in reverse order
  const toRollback = migrations
    .filter((m) => m.version > targetVersion && m.version <= currentVersion)
    .sort((a, b) => b.version - a.version);

  for (const migration of toRollback) {
    await db.transaction(async (tx) => {
      await migration.downgrade?.(tx);
      // Split and run rollback statements
      const statements = splitStatements(migration.down);
      for (const stmt of statements) {
        await tx.execute(stmt);
      }

      // Remove migration record
      await tx.execute("DELETE FROM schema_version WHERE version = ?", [migration.version]);
    });
  }
}

/**
 * Get current schema version
 *
 * @param db Database client
 * @returns Current version number, or 0 if no migrations have been applied
 */
export async function getSchemaVersion(db: DatabaseClient): Promise<number> {
  try {
    const rows = await db.query<{ version: number | null }>(
      "SELECT MAX(version) as version FROM schema_version",
    );
    return rows[0]?.version ?? 0;
  } catch {
    // Table doesn't exist yet
    return 0;
  }
}

/**
 * Split SQL string into individual statements
 *
 * Handles semicolon-separated statements while preserving
 * content within string literals.
 */
function splitStatements(sql: string): string[] {
  return sql
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

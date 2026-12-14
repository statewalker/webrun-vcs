/**
 * Compressed small blobs (webrun-vcs#890, as decided on #903): a blob of at most 256 KB that
 * deflate shrinks by 10% or more is stored as one compressed chunk row (`storage_type =
 * 'chunked'`), the shape every published reader already inflates; others stay inline.
 * `compact()` converts old inline rows. No schema change.
 */
import { collect, decompressBlock } from "@statewalker/vcs-utils";
import { describe, expect, it } from "vitest";
import { SqlJsAdapter } from "../src/adapters/sql-js-adapter.js";
import type { DatabaseClient } from "../src/database-client.js";
import { SqlGcStrategy } from "../src/gc-strategy.js";
import { getSchemaVersion, initializeSchema, migrations } from "../src/migrations/index.js";
import { encodeSmallBlob, SqlNativeBlobStoreImpl } from "../src/native/index.js";
import { SQLHistoryFactory } from "../src/sql-storage-backend.js";

const json = (n: number) =>
  new TextEncoder().encode(
    JSON.stringify({ state: `s${n}`, step: n, vars: { a: "x".repeat(40), b: [1, 2, 3] } }).repeat(
      20,
    ),
  );
/** Bytes deflate cannot shrink. */
const noise = (n: number) => {
  const out = new Uint8Array(n);
  let x = 2_463_534_242;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
};
const one = async function* (data: Uint8Array) {
  yield data;
};

/**
 * The read path of published vcs-store-sql 0.17.0 (`SqlNativeBlobStoreImpl.load` and
 * `chunksOf`, as in its dist): a row not `chunked` is its content as it is; a chunked one
 * is its chunk rows inflated in position order.
 */
async function readAsPublished(db: DatabaseClient, id: string): Promise<Uint8Array> {
  const rows = await db.query<{ id: number; content: Uint8Array | null; storage_type: string }>(
    "SELECT id, content, storage_type FROM vcs_blob WHERE blob_id = ?",
    [id],
  );
  const { id: fk, content, storage_type } = rows[0];
  if (storage_type !== "chunked") return content ?? new Uint8Array();
  const parts: Uint8Array[] = [];
  for (let position = 0; ; position++) {
    const chunk = await db.query<{ content: Uint8Array }>(
      "SELECT content FROM vcs_blob_chunk WHERE blob_fk = ? AND position = ?",
      [fk, position],
    );
    if (!chunk[0]) break;
    parts.push(await decompressBlock(chunk[0].content));
  }
  return collect(
    (async function* () {
      yield* parts;
    })(),
  );
}

async function shape(db: DatabaseClient, id: string) {
  const rows = await db.query<{
    id: number;
    storage_type: string;
    content: Uint8Array | null;
    size: number;
  }>("SELECT id, storage_type, content, size FROM vcs_blob WHERE blob_id = ?", [id]);
  const chunks = await db.query<{ n: number; bytes: number }>(
    "SELECT COUNT(*) AS n, COALESCE(SUM(compressed_length), 0) AS bytes FROM vcs_blob_chunk WHERE blob_fk = ?",
    [rows[0].id],
  );
  return { ...rows[0], chunks: Number(chunks[0].n), compressed: Number(chunks[0].bytes) };
}

async function read(store: SqlNativeBlobStoreImpl, id: string) {
  const content = await store.load(id);
  if (!content) throw new Error(`no blob ${id}`);
  return collect(content);
}

describe("small blob codec", () => {
  it("compresses what deflate shrinks by 10% or more, and keeps the rest as it is", async () => {
    const text = json(1);
    const z = await encodeSmallBlob(text);
    expect(z.storageType).toBe("chunked");
    if (z.storageType !== "chunked") throw new Error("unreachable");
    expect(z.chunk.length).toBeLessThan(text.length * 0.9);
    expect(await decompressBlock(z.chunk)).toEqual(text);

    const raw = noise(4_000);
    const kept = await encodeSmallBlob(raw);
    expect(kept).toEqual({ storageType: "inline", content: raw });
  });
});

describe("SqlNativeBlobStoreImpl: compressed small blobs", () => {
  it("stores one compressed chunk row with the same id, size and content", async () => {
    const db = await SqlJsAdapter.create();
    await initializeSchema(db);
    const store = new SqlNativeBlobStoreImpl(db);
    const text = json(2);

    const id = await store.store(one(text));
    expect(id).toBe(await new SqlNativeBlobStoreImpl(await SqlJsAdapter.create()).store(one(text)));
    const stored = await shape(db, id);
    expect(stored).toMatchObject({
      storage_type: "chunked",
      content: null,
      size: text.length,
      chunks: 1,
    });
    expect(stored.compressed).toBeLessThan(text.length);
    expect(await store.size(id)).toBe(text.length);
    expect(await read(store, id)).toEqual(text);

    const raw = noise(3_000);
    const rawId = await store.store(one(raw));
    expect(await shape(db, rawId)).toMatchObject({ storage_type: "inline", chunks: 0 });
    expect(await read(store, rawId)).toEqual(raw);
    await db.close();
  });

  it("a published (0.17.0) reader reads the new rows as they were written", async () => {
    const db = await SqlJsAdapter.create();
    await initializeSchema(db);
    const store = new SqlNativeBlobStoreImpl(db);
    for (const data of [json(3), noise(2_000), new Uint8Array(0), json(4).subarray(0, 50)]) {
      const id = await store.store(one(data));
      expect(await readAsPublished(db, id)).toEqual(data);
    }
    await db.close();
  });

  it("changes no schema version", async () => {
    const db = await SqlJsAdapter.create();
    await initializeSchema(db);
    expect(await getSchemaVersion(db)).toBe(Math.max(...migrations.map((m) => m.version)));
    expect(migrations.some((m) => m.version === 11)).toBe(false);
    await db.close();
  });

  it("compact() converts old inline rows, idempotently, readable by a published reader", async () => {
    const db = await SqlJsAdapter.create();
    await initializeSchema(db);
    // rows as earlier builds wrote them: inline, whatever their content
    const old = [json(5), json(6), noise(1_000)];
    const ids: string[] = [];
    for (const data of old) {
      const id = await new SqlNativeBlobStoreImpl(await SqlJsAdapter.create()).store(one(data));
      await db.execute(
        "CREATE TABLE IF NOT EXISTS vcs_blob (id INTEGER PRIMARY KEY AUTOINCREMENT, blob_id TEXT UNIQUE NOT NULL, content BLOB, size INTEGER NOT NULL, storage_type TEXT DEFAULT 'inline', created_at INTEGER NOT NULL)",
      );
      await db.execute(
        "INSERT INTO vcs_blob (blob_id, content, size, storage_type, created_at) VALUES (?, ?, ?, 'inline', 0)",
        [id, data, data.length],
      );
      ids.push(id);
    }
    const history = await new SQLHistoryFactory().createHistory({ db, autoMigrate: false });
    await history.initialize();

    const result = await new SqlGcStrategy(history).compact();
    expect(result.objectsPacked).toBe(2);
    expect(await shape(db, ids[0])).toMatchObject({
      storage_type: "chunked",
      content: null,
      chunks: 1,
    });
    expect(await shape(db, ids[2])).toMatchObject({ storage_type: "inline", chunks: 0 });
    for (const [i, id] of ids.entries()) {
      expect(await readAsPublished(db, id)).toEqual(old[i]);
      expect(await collect((await history.blobs.load(id)) as AsyncIterable<Uint8Array>)).toEqual(
        old[i],
      );
    }
    expect((await new SqlGcStrategy(history).compact()).objectsPacked).toBe(0);
    await db.close();
  });
});

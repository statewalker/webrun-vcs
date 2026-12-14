/**
 * Compressed inline blobs (webrun-vcs#890, option 1 as decided): a blob stored inline is
 * deflated (`inline-z`) when that saves at least 10%, once the database is at schema
 * version 11; older rows stay as they are until `compact()` converts them, and rolling
 * back below 11 inflates them again.
 */
import { collect } from "@statewalker/vcs-utils";
import { describe, expect, it } from "vitest";
import { SqlJsAdapter } from "../src/adapters/sql-js-adapter.js";
import { SqlGcStrategy } from "../src/gc-strategy.js";
import { initializeSchema, rollbackMigration } from "../src/migrations/index.js";
import { decodeInlineBlob, encodeInlineBlob, SqlNativeBlobStoreImpl } from "../src/native/index.js";
import { SQLHistoryFactory } from "../src/sql-storage-backend.js";

const json = (n: number) =>
  new TextEncoder().encode(
    JSON.stringify({
      state: `s${n}`,
      step: n,
      vars: { a: "x".repeat(40), b: [1, 2, 3, 4, 5] },
    }).repeat(20),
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

async function row(db: SqlJsAdapter, id: string) {
  const rows = await db.query<{ storage_type: string; content: Uint8Array; size: number }>(
    "SELECT storage_type, content, size FROM vcs_blob WHERE blob_id = ?",
    [id],
  );
  return rows[0];
}

async function read(store: SqlNativeBlobStoreImpl, id: string) {
  const content = await store.load(id);
  if (!content) throw new Error(`no blob ${id}`);
  return collect(content);
}

describe("inline blob codec", () => {
  it("deflates what deflate shrinks by 10% or more, and keeps the rest as it is", async () => {
    const text = json(1);
    const z = await encodeInlineBlob(text);
    expect(z.storageType).toBe("inline-z");
    expect(z.content.length).toBeLessThan(text.length * 0.9);
    expect(await decodeInlineBlob(z.storageType, z.content)).toEqual(text);

    const raw = noise(4_000);
    const kept = await encodeInlineBlob(raw);
    expect(kept.storageType).toBe("inline");
    expect(kept.content).toBe(raw);
    expect(await decodeInlineBlob("inline", raw)).toBe(raw);
  });
});

describe("SqlNativeBlobStoreImpl: compressed inline blobs", () => {
  it("stores inline-z at schema version 11, with the same id, size and content", async () => {
    const db = await SqlJsAdapter.create();
    await initializeSchema(db);
    const store = new SqlNativeBlobStoreImpl(db);
    const text = json(2);
    const plainDb = await SqlJsAdapter.create();
    const plainId = await new SqlNativeBlobStoreImpl(plainDb).store(one(text));

    const id = await store.store(one(text));
    expect(id).toBe(plainId);
    const stored = await row(db, id);
    expect(stored.storage_type).toBe("inline-z");
    expect(stored.content.length).toBeLessThan(text.length);
    expect(stored.size).toBe(text.length);
    expect(await store.size(id)).toBe(text.length);
    expect(await read(store, id)).toEqual(text);

    const raw = noise(3_000);
    const rawId = await store.store(one(raw));
    expect((await row(db, rawId)).storage_type).toBe("inline");
    expect(await read(store, rawId)).toEqual(raw);
    await db.close();
    await plainDb.close();
  });

  it("writes plain inline rows below version 11, and compact() converts them later", async () => {
    const db = await SqlJsAdapter.create();
    await initializeSchema(db);
    await rollbackMigration(db, 10);
    const old = new SqlNativeBlobStoreImpl(db);
    const ids = [await old.store(one(json(3))), await old.store(one(json(4)))];
    expect((await row(db, ids[0])).storage_type).toBe("inline");

    // upgrading rewrites nothing up front
    await initializeSchema(db);
    const history = await new SQLHistoryFactory().createHistory({ db, autoMigrate: false });
    expect((await row(db, ids[0])).storage_type).toBe("inline");

    const result = await new SqlGcStrategy(history).compact();
    expect(result.objectsPacked).toBe(2);
    for (const [i, id] of ids.entries()) {
      expect((await row(db, id)).storage_type).toBe("inline-z");
      expect(await collect((await history.blobs.load(id)) as AsyncIterable<Uint8Array>)).toEqual(
        json(3 + i),
      );
    }
    // idempotent
    expect((await new SqlGcStrategy(history).compact()).objectsPacked).toBe(0);
    await db.close();
  });

  it("rolling back below version 11 inflates the rows again, losslessly", async () => {
    const db = await SqlJsAdapter.create();
    await initializeSchema(db);
    const store = new SqlNativeBlobStoreImpl(db);
    const text = json(5);
    const id = await store.store(one(text));
    expect((await row(db, id)).storage_type).toBe("inline-z");

    await rollbackMigration(db, 10);
    const back = await row(db, id);
    expect(back.storage_type).toBe("inline");
    expect(back.content).toEqual(text);
    await db.close();
  });
});

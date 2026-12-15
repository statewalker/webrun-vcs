/**
 * SQLStaging edits touch only the rows that change, and writeTree stores only the trees on
 * the paths edited since its last call (webrun-vcs#891). The staging behaves as before:
 * every tree written is the one a fresh staging holding the same entries writes.
 */
import type { StagingEntryOptions } from "@statewalker/vcs-working-tree";
import { describe, expect, it, vi } from "vitest";
import { SqlJsAdapter } from "../src/adapters/sql-js-adapter.js";
import type { DatabaseClient } from "../src/database-client.js";
import { initializeSchema } from "../src/migrations/index.js";
import { SqlNativeTreeStoreImpl } from "../src/native/index.js";
import { SQLStaging } from "../src/staging-store.js";

const id = (n: number) => n.toString(16).padStart(40, "0");
const file = (path: string, n: number): StagingEntryOptions => ({
  path,
  mode: 0o100644,
  objectId: id(n),
  size: n,
  mtime: 1_000,
});

/** 10 directories of 20 files, every other one a level deeper, and a file at the top. */
function paths(): string[] {
  const out: string[] = ["top.txt"];
  for (let d = 0; d < 10; d++) {
    for (let f = 0; f < 20; f++) out.push(d % 2 === 0 ? `d${d}/sub/f${f}` : `d${d}/f${f}`);
  }
  return out;
}

/** `db`, counting the staging rows its statements insert, update or delete. */
function counting(db: DatabaseClient): { db: DatabaseClient; rows: () => number } {
  let rows = 0;
  const wrap = (client: DatabaseClient): DatabaseClient => ({
    query: (sql, params) => client.query(sql, params),
    execute: async (sql, params) => {
      const result = await client.execute(sql, params);
      if (/staging_entry/.test(sql)) rows += result.changes;
      return result;
    },
    transaction: (fn) => client.transaction((tx) => fn(wrap(tx))),
    close: () => client.close(),
  });
  return { db: wrap(db), rows: () => rows };
}

/** A staging over a database of its own. */
async function freshSQLStaging() {
  const db = await SqlJsAdapter.create();
  await initializeSchema(db);
  return new SQLStaging(db);
}

async function setup() {
  const raw = await SqlJsAdapter.create();
  await initializeSchema(raw);
  const { db, rows } = counting(raw);
  const trees = new SqlNativeTreeStoreImpl(raw);
  const staging = new SQLStaging(db);
  const builder = staging.createBuilder();
  paths().forEach((p, i) => {
    builder.add(file(p, i + 1));
  });
  await builder.finish();
  return { raw, db, rows, trees, staging };
}

/** The tree a fresh staging holding `staging`'s entries writes. */
type Trees = SqlNativeTreeStoreImpl;

async function plainTree(staging: SQLStaging, trees: Trees) {
  const db = await SqlJsAdapter.create();
  await initializeSchema(db);
  const fresh = new SQLStaging(db);
  const builder = fresh.createBuilder();
  for await (const entry of staging.listEntries()) builder.add(entry);
  await builder.finish();
  return fresh.writeTree(trees);
}

describe("SQLStaging: incremental edits (webrun-vcs#891)", () => {
  it("an editor's upsert and remove touch only their rows", async () => {
    const { rows, staging } = await setup();
    const before = rows();

    const editor = staging.createEditor();
    editor.upsert(file("d3/f7", 9_999));
    editor.upsert(file("d4/new.txt", 10_000));
    editor.remove("d5/f1");
    await editor.finish();

    expect(rows() - before).toBe(3);
    expect((await staging.getEntry("d3/f7"))?.objectId).toBe(id(9_999));
    expect((await staging.getEntry("d4/new.txt"))?.objectId).toBe(id(10_000));
    expect(await staging.getEntry("d5/f1")).toBeUndefined();
    expect(await staging.getEntryCount()).toBe(201);
  });

  it("setEntry and removeEntry touch one row each", async () => {
    const { rows, staging } = await setup();
    const before = rows();
    await staging.setEntry(file("top.txt", 7_777));
    expect(await staging.removeEntry("d1/f0")).toBe(true);
    expect(rows() - before).toBe(2);
  });

  it("a builder writing the same entries but one touches only that row", async () => {
    const { rows, staging } = await setup();
    const before = rows();
    const builder = staging.createBuilder();
    paths().forEach((p, i) => {
      builder.add(p === "d9/f3" ? file(p, 5_555) : file(p, i + 1));
    });
    await builder.finish();
    expect(rows() - before).toBe(1);
    expect((await staging.getEntry("d9/f3"))?.objectId).toBe(id(5_555));
  });

  it("writeTree after one edit stores only the trees on the edited path", async () => {
    const { staging, trees } = await setup();
    const first = await staging.writeTree(trees);
    expect(first).toBe(await plainTree(staging, trees));

    const editor = staging.createEditor();
    editor.upsert(file("d4/sub/f2", 4_242));
    await editor.finish();

    const store = vi.spyOn(trees, "store");
    const written = await staging.writeTree(trees);
    // d4/sub, d4 and the root
    expect(store).toHaveBeenCalledTimes(3);
    store.mockRestore();
    expect(written).not.toBe(first);
    expect(written).toBe(await plainTree(staging, trees));
  });

  it("writeTree rebuilds what another staging over the same database changed", async () => {
    const { db, staging, trees } = await setup();
    await staging.writeTree(trees);

    const other = new SQLStaging(db);
    await other.read();
    await other.setEntry(file("d6/sub/f0", 6_606));

    const written = await staging.writeTree(trees);
    expect(written).toBe(await plainTree(staging, trees));
  });

  it("writeTree after a removal, a file turned directory and a clear is a fresh staging's", async () => {
    const { staging, trees } = await setup();
    await staging.writeTree(trees);

    await staging.removeEntry("d1/f0");
    expect(await staging.writeTree(trees)).toBe(await plainTree(staging, trees));

    const editor = staging.createEditor();
    editor.remove("top.txt");
    editor.upsert(file("top.txt/inner", 31));
    await editor.finish();
    expect(await staging.writeTree(trees)).toBe(await plainTree(staging, trees));

    await staging.clear();
    await staging.setEntry(file("d1/f0", 1));
    expect(await staging.writeTree(trees)).toBe(await plainTree(staging, trees));
  });

  /** The tree of `staging`'s entries with `edits` applied, built apart (no write to it). */
  async function treeWith(staging: SQLStaging, trees: Trees, edits: StagingEntryOptions[]) {
    const fresh = await freshSQLStaging();
    const builder = fresh.createBuilder();
    for await (const entry of staging.listEntries()) builder.add(entry);
    await builder.finish();
    for (const edit of edits) await fresh.setEntry(edit);
    return fresh.writeTree(trees);
  }

  for (const keepExisting of [false, true]) {
    it(`writeTree rebuilds after another staging's readTree, its only write (keepExisting: ${keepExisting}; gate review, #898)`, async () => {
      const { db, staging, trees } = await setup();
      const first = await staging.writeTree(trees);
      const changed = await treeWith(staging, trees, [file("d3/f0", 3_303), file("d5/f0", 5_505)]);

      // keepExisting: the tree's paths under a prefix of their own, beside the entries
      await new SQLStaging(db).readTree(
        trees,
        changed,
        keepExisting ? { keepExisting, prefix: "extra" } : {},
      );

      expect(changed).not.toBe(first);
      expect(await staging.writeTree(trees)).toBe(
        keepExisting ? await plainTree(staging, trees) : changed,
      );
      await staging.setEntry(file("d7/f1", 7_707));
      expect(await staging.writeTree(trees)).toBe(await plainTree(staging, trees));
    });
  }

  it("writeTree rebuilds after another staging's readTree on a stopped clock (marks never repeat)", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    try {
      const { db, staging, trees } = await setup();
      // the builder's write left the mark at the stopped clock's time; the cache takes it
      const first = await staging.writeTree(trees);
      const changed = await treeWith(staging, trees, [file("d1/f0", 12)]);

      const other = new SQLStaging(db);
      await other.clear();
      await other.readTree(trees, changed);

      expect(changed).not.toBe(first);
      expect(await staging.writeTree(trees)).toBe(changed);
    } finally {
      now.mockRestore();
    }
  });

  it("writeTree of a staging another one edits while it lists is the tree of the entries it read", async () => {
    const { db, staging, trees } = await setup();
    await staging.writeTree(trees);
    const other = new SQLStaging(db);
    const list = staging.listEntries.bind(staging);
    let edited = false;
    vi.spyOn(staging, "listEntries").mockImplementation(async function* () {
      if (!edited) {
        edited = true;
        await other.setEntry(file("d1/f0", 9_999));
      }
      yield* list();
    });

    const written = await staging.writeTree(trees);
    expect(written).toBe(await plainTree(staging, trees));
  });

  it("writeTree rebuilds after another staging's clear and readTree", async () => {
    const { db, staging, trees } = await setup();
    const first = await staging.writeTree(trees);
    await staging.setEntry(file("top.txt", 8_808));
    const second = await staging.writeTree(trees);

    const other = new SQLStaging(db);
    await other.readTree(trees, first);
    expect(await staging.writeTree(trees)).toBe(first);
    expect(second).not.toBe(first);
  });
});

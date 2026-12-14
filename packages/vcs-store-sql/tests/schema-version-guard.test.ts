/**
 * A database written by a newer build (a schema version this build does not know) is
 * refused, never misread: its rows may hold formats this build cannot read
 * (webrun-vcs#890, compressed inline blobs).
 */
import { describe, expect, it } from "vitest";
import { SqlJsAdapter } from "../src/adapters/sql-js-adapter.js";
import { getSchemaVersion, initializeSchema, migrations } from "../src/migrations/index.js";

describe("initializeSchema refuses a newer schema", () => {
  it("throws on a database of a version above the latest migration", async () => {
    const db = await SqlJsAdapter.create();
    await initializeSchema(db);
    const latest = Math.max(...migrations.map((m) => m.version));
    await db.execute("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)", [
      latest + 1,
      Date.now(),
    ]);
    await expect(initializeSchema(db)).rejects.toThrow(/newer/);
    expect(await getSchemaVersion(db)).toBe(latest + 1);
    await db.close();
  });

  it("opens a database of the latest version", async () => {
    const db = await SqlJsAdapter.create();
    await initializeSchema(db);
    await expect(initializeSchema(db)).resolves.toBeUndefined();
    await db.close();
  });
});

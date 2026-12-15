/**
 * SqlGcStrategy with GcOrchestrator: unreachable objects go, reachable ones and the blobs a
 * staging holds stay (webrun-vcs#890).
 */
import { FileMode, GcOrchestrator } from "@statewalker/vcs-core";
import { describe, expect, it } from "vitest";
import { SqlJsAdapter } from "../src/adapters/sql-js-adapter.js";
import { SqlGcStrategy } from "../src/gc-strategy.js";
import { SQLHistoryFactory } from "../src/sql-storage-backend.js";
import { SQLStaging } from "../src/staging-store.js";

const text = (s: string) => new TextEncoder().encode(s);
const person = { name: "T", email: "t@t", timestamp: 1, tzOffset: "+0000" };

async function repo() {
  const db = await SqlJsAdapter.create();
  const history = await new SQLHistoryFactory().createHistory({ db });
  await history.initialize();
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
  return { db, history, kept, loose };
}

describe("SqlGcStrategy (webrun-vcs#890)", () => {
  it("prunes the unreachable objects and keeps the reachable ones", async () => {
    const { history, kept, loose } = await repo();
    await new GcOrchestrator(history, new SqlGcStrategy(history)).run({ pruneExpireMs: 0 });
    expect(await history.blobs.has(loose)).toBe(false);
    expect(await history.blobs.has(kept)).toBe(true);
    await history.close();
  });

  it("keeps the blobs a staging holds", async () => {
    const { db, history, loose } = await repo();
    const staging = new SQLStaging(db);
    await staging.setEntry({ path: "b.txt", mode: FileMode.REGULAR_FILE, objectId: loose });
    await new GcOrchestrator(history, new SqlGcStrategy(history, { staging })).run({
      pruneExpireMs: 0,
    });
    expect(await history.blobs.has(loose)).toBe(true);
    await history.close();
  });
});

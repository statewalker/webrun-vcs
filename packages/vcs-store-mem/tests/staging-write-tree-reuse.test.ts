/**
 * MemoryStagingStore.writeTree stores only the trees on the paths edited since its last call
 * (webrun-vcs#891), and writes the tree a fresh staging holding the same entries writes.
 */
import type { StagingEntryOptions } from "@statewalker/vcs-working-tree";
import { describe, expect, it, vi } from "vitest";
import { createMemoryObjectStores } from "../src/object-storage/index.js";
import { MemoryStagingStore } from "../src/staging-store.js";

const id = (n: number) => n.toString(16).padStart(40, "0");
const file = (path: string, n: number): StagingEntryOptions => ({
  path,
  mode: 0o100644,
  objectId: id(n),
  size: n,
  mtime: 1_000,
});

async function filled(): Promise<MemoryStagingStore> {
  const staging = new MemoryStagingStore();
  const builder = staging.createBuilder();
  builder.add(file("top.txt", 1));
  for (let d = 0; d < 10; d++) {
    for (let f = 0; f < 20; f++) builder.add(file(`d${d}/sub/f${f}`, 100 * d + f + 2));
  }
  await builder.finish();
  return staging;
}

async function plainTree(
  staging: MemoryStagingStore,
  trees: ReturnType<typeof createMemoryObjectStores>["trees"],
) {
  const fresh = new MemoryStagingStore();
  const builder = fresh.createBuilder();
  for await (const entry of staging.listEntries()) builder.add(entry);
  await builder.finish();
  return fresh.writeTree(trees);
}

describe("MemoryStagingStore.writeTree reuses unchanged trees (webrun-vcs#891)", () => {
  it("stores only the trees on the edited path", async () => {
    const { trees } = createMemoryObjectStores();
    const staging = await filled();
    const first = await staging.writeTree(trees);

    await staging.setEntry(file("d4/sub/f2", 4_242));
    const store = vi.spyOn(trees, "store");
    const written = await staging.writeTree(trees);
    // d4/sub, d4 and the root
    expect(store).toHaveBeenCalledTimes(3);
    store.mockRestore();
    expect(written).not.toBe(first);
    expect(written).toBe(await plainTree(staging, trees));
  });

  it("after a removal, a builder and a readTree, the tree is a fresh staging's", async () => {
    const { trees } = createMemoryObjectStores();
    const staging = await filled();
    const first = await staging.writeTree(trees);

    await staging.removeEntry("d1/sub/f0");
    expect(await staging.writeTree(trees)).toBe(await plainTree(staging, trees));

    const builder = staging.createBuilder();
    builder.add(file("only/one", 9));
    await builder.finish();
    expect(await staging.writeTree(trees)).toBe(await plainTree(staging, trees));

    await staging.readTree(trees, first);
    expect(await staging.writeTree(trees)).toBe(first);
  });
});

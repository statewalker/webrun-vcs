/**
 * Parametrized test suite for Staging implementations
 *
 * This suite tests the core Staging interface contract.
 * All storage implementations must pass these tests.
 */

import type { Trees } from "@statewalker/vcs-core";
import { FileMode } from "@statewalker/vcs-core";
import type { Staging, StagingEntry, StagingEntryOptions } from "@statewalker/vcs-working-tree";
import { MergeStage } from "@statewalker/vcs-working-tree";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * Context provided by the storage factory
 */
export interface StagingStoreTestContext {
  stagingStore: Staging;
  trees?: Trees;
  cleanup?: () => Promise<void>;
}

/**
 * Factory function to create a storage instance for testing
 */
export type StagingStoreFactory = () => Promise<StagingStoreTestContext>;

/**
 * Helper function to generate a fake object ID (for testing)
 */
function fakeObjectId(seed: string): string {
  // a valid (40 lowercase hex) id that differs per seed: five salted FNV-1a hashes
  let out = "";
  for (let salt = 0; salt < 5; salt++) {
    let h = 0x811c9dc5 ^ salt;
    for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 0x01000193);
    out += (h >>> 0).toString(16).padStart(8, "0");
  }
  return out;
}

/**
 * Helper function to create a staging entry
 */
function createEntry(path: string, options?: Partial<StagingEntryOptions>): StagingEntryOptions {
  return {
    path,
    mode: options?.mode ?? FileMode.REGULAR_FILE,
    objectId: options?.objectId ?? fakeObjectId(path),
    stage: options?.stage ?? MergeStage.MERGED,
    size: options?.size ?? 100,
    mtime: options?.mtime ?? Date.now(),
  };
}

/**
 * Helper function to collect staging entries into an array
 */
async function collectEntries(iterable: AsyncIterable<StagingEntry>): Promise<StagingEntry[]> {
  const entries: StagingEntry[] = [];
  for await (const entry of iterable) {
    entries.push(entry);
  }
  return entries;
}

/**
 * Create the StagingStore test suite with a specific factory
 *
 * @param name Name of the storage implementation (e.g., "Memory", "SQL", "KV")
 * @param factory Factory function to create storage instances
 */
export function createStagingStoreTests(name: string, factory: StagingStoreFactory): void {
  describe(`StagingStore [${name}]`, () => {
    let ctx: StagingStoreTestContext;

    beforeEach(async () => {
      ctx = await factory();
    });

    afterEach(async () => {
      await ctx.cleanup?.();
    });

    describe("Builder Pattern", () => {
      it("adds entries via builder", async () => {
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("file.txt"));
        builder.add(createEntry("dir/nested.txt"));
        await builder.finish();

        expect(await ctx.stagingStore.hasEntry("file.txt")).toBe(true);
        expect(await ctx.stagingStore.hasEntry("dir/nested.txt")).toBe(true);
      });

      it("replaces all entries on builder finish", async () => {
        // Initial entries
        const builder1 = ctx.stagingStore.createBuilder();
        builder1.add(createEntry("old.txt"));
        await builder1.finish();

        // Replace with new entries
        const builder2 = ctx.stagingStore.createBuilder();
        builder2.add(createEntry("new.txt"));
        await builder2.finish();

        expect(await ctx.stagingStore.hasEntry("old.txt")).toBe(false);
        expect(await ctx.stagingStore.hasEntry("new.txt")).toBe(true);
      });

      it("keeps specified entries from existing index", async () => {
        // Initial entries
        const builder1 = ctx.stagingStore.createBuilder();
        builder1.add(createEntry("keep.txt"));
        builder1.add(createEntry("remove.txt"));
        await builder1.finish();

        // Build new index, keeping first entry
        const builder2 = ctx.stagingStore.createBuilder();
        builder2.keep(0, 1); // Keep first entry
        builder2.add(createEntry("new.txt"));
        await builder2.finish();

        expect(await ctx.stagingStore.hasEntry("keep.txt")).toBe(true);
        expect(await ctx.stagingStore.hasEntry("remove.txt")).toBe(false);
        expect(await ctx.stagingStore.hasEntry("new.txt")).toBe(true);
      });

      it("throws on duplicate entries", async () => {
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("file.txt"));
        builder.add(createEntry("file.txt")); // Duplicate

        await expect(builder.finish()).rejects.toThrow();
      });

      it("validates stage constraints", async () => {
        const builder = ctx.stagingStore.createBuilder();
        // Stage 0 cannot coexist with other stages for same path
        builder.add(createEntry("file.txt", { stage: MergeStage.MERGED }));
        builder.add(createEntry("file.txt", { stage: MergeStage.OURS }));

        await expect(builder.finish()).rejects.toThrow();
      });
    });

    describe("Entry Retrieval", () => {
      it("gets entry by path", async () => {
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("file.txt", { objectId: fakeObjectId("content") }));
        await builder.finish();

        const entry = await ctx.stagingStore.getEntry("file.txt");
        expect(entry).toBeDefined();
        expect(entry?.path).toBe("file.txt");
        expect(entry?.objectId).toBe(fakeObjectId("content"));
      });

      it("returns undefined for missing entry", async () => {
        const entry = await ctx.stagingStore.getEntry("nonexistent.txt");
        expect(entry).toBeUndefined();
      });

      it("gets entry by stage", async () => {
        const builder = ctx.stagingStore.createBuilder();
        builder.add(
          createEntry("conflict.txt", { stage: MergeStage.BASE, objectId: fakeObjectId("base") }),
        );
        builder.add(
          createEntry("conflict.txt", { stage: MergeStage.OURS, objectId: fakeObjectId("ours") }),
        );
        builder.add(
          createEntry("conflict.txt", {
            stage: MergeStage.THEIRS,
            objectId: fakeObjectId("theirs"),
          }),
        );
        await builder.finish();

        const base = await ctx.stagingStore.getEntry("conflict.txt", MergeStage.BASE);
        const ours = await ctx.stagingStore.getEntry("conflict.txt", MergeStage.OURS);
        const theirs = await ctx.stagingStore.getEntry("conflict.txt", MergeStage.THEIRS);

        expect(base?.objectId).toBe(fakeObjectId("base"));
        expect(ours?.objectId).toBe(fakeObjectId("ours"));
        expect(theirs?.objectId).toBe(fakeObjectId("theirs"));
      });

      it("gets all entries for a path", async () => {
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("conflict.txt", { stage: MergeStage.BASE }));
        builder.add(createEntry("conflict.txt", { stage: MergeStage.OURS }));
        builder.add(createEntry("conflict.txt", { stage: MergeStage.THEIRS }));
        await builder.finish();

        const entries = await ctx.stagingStore.getEntries("conflict.txt");
        expect(entries.length).toBe(3);
      });
    });

    describe("Entry Listing", () => {
      it("lists all entries", async () => {
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("a.txt"));
        builder.add(createEntry("b.txt"));
        builder.add(createEntry("c.txt"));
        await builder.finish();

        const entries = await collectEntries(ctx.stagingStore.entries());
        expect(entries.length).toBe(3);
      });

      it("lists entries in sorted order", async () => {
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("z.txt"));
        builder.add(createEntry("a.txt"));
        builder.add(createEntry("m.txt"));
        await builder.finish();

        const entries = await collectEntries(ctx.stagingStore.entries());
        expect(entries[0].path).toBe("a.txt");
        expect(entries[1].path).toBe("m.txt");
        expect(entries[2].path).toBe("z.txt");
      });

      /**
       * JGit: DirCacheBuilderTest.testAdd_InGitSortOrder
       * Git sort order uses byte comparison with special handling for '/'
       */
      it("maintains Git sort order with special characters", async () => {
        // Git sort order: a- < a.b < a/b < a0b
        const paths = ["a-", "a.b", "a/b", "a0b"];
        const builder = ctx.stagingStore.createBuilder();
        for (const path of paths) {
          builder.add(createEntry(path));
        }
        await builder.finish();

        const entries = await collectEntries(ctx.stagingStore.entries());
        expect(entries.length).toBe(4);
        expect(entries[0].path).toBe("a-");
        expect(entries[1].path).toBe("a.b");
        expect(entries[2].path).toBe("a/b");
        expect(entries[3].path).toBe("a0b");
      });

      /**
       * JGit: DirCacheBuilderTest.testAdd_ReverseGitSortOrder
       * Entries added in reverse order should still be sorted
       */
      it("sorts entries added in reverse order", async () => {
        const paths = ["a-", "a.b", "a/b", "a0b"];
        const builder = ctx.stagingStore.createBuilder();
        // Add in reverse order
        for (let i = paths.length - 1; i >= 0; i--) {
          builder.add(createEntry(paths[i]));
        }
        await builder.finish();

        const entries = await collectEntries(ctx.stagingStore.entries());
        expect(entries.length).toBe(4);
        expect(entries[0].path).toBe("a-");
        expect(entries[1].path).toBe("a.b");
        expect(entries[2].path).toBe("a/b");
        expect(entries[3].path).toBe("a0b");
      });

      /**
       * JGit: DirCacheBasicTest.testFindOnEmpty
       * Finding entry on empty cache returns undefined
       */
      it("returns undefined when finding entry on empty cache", async () => {
        const entry = await ctx.stagingStore.getEntry("nonexistent");
        expect(entry).toBeUndefined();
      });

      it("lists entries under prefix", async () => {
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("src/a.txt"));
        builder.add(createEntry("src/b.txt"));
        builder.add(createEntry("test/c.txt"));
        await builder.finish();

        const srcEntries = await collectEntries(ctx.stagingStore.entries({ prefix: "src" }));
        expect(srcEntries.length).toBe(2);
        expect(srcEntries.every((e) => e.path.startsWith("src/"))).toBe(true);
      });

      it("returns entry count", async () => {
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("a.txt"));
        builder.add(createEntry("b.txt"));
        await builder.finish();

        expect(await ctx.stagingStore.getEntryCount()).toBe(2);
      });

      it("returns zero for empty staging", async () => {
        expect(await ctx.stagingStore.getEntryCount()).toBe(0);
      });
    });

    describe("Conflict Detection", () => {
      it("detects conflicts", async () => {
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("normal.txt", { stage: MergeStage.MERGED }));
        builder.add(createEntry("conflict.txt", { stage: MergeStage.BASE }));
        builder.add(createEntry("conflict.txt", { stage: MergeStage.OURS }));
        builder.add(createEntry("conflict.txt", { stage: MergeStage.THEIRS }));
        await builder.finish();

        expect(await ctx.stagingStore.hasConflicts()).toBe(true);
      });

      it("reports no conflicts when all stage 0", async () => {
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("a.txt", { stage: MergeStage.MERGED }));
        builder.add(createEntry("b.txt", { stage: MergeStage.MERGED }));
        await builder.finish();

        expect(await ctx.stagingStore.hasConflicts()).toBe(false);
      });

      it("lists conflict paths", async () => {
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("normal.txt", { stage: MergeStage.MERGED }));
        builder.add(createEntry("conflict1.txt", { stage: MergeStage.OURS }));
        builder.add(createEntry("conflict1.txt", { stage: MergeStage.THEIRS }));
        builder.add(createEntry("conflict2.txt", { stage: MergeStage.BASE }));
        builder.add(createEntry("conflict2.txt", { stage: MergeStage.OURS }));
        await builder.finish();

        const conflicts = await ctx.stagingStore.getConflictedPaths();

        expect(conflicts.length).toBe(2);
        expect(conflicts).toContain("conflict1.txt");
        expect(conflicts).toContain("conflict2.txt");
      });
    });

    describe("Clear", () => {
      it("clears all entries", async () => {
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("file.txt"));
        await builder.finish();

        await ctx.stagingStore.clear();

        expect(await ctx.stagingStore.getEntryCount()).toBe(0);
        expect(await ctx.stagingStore.hasEntry("file.txt")).toBe(false);
      });

      /**
       * JGit: DirCacheBuilderTest.testBuilderClear
       * Finishing an empty builder clears all existing entries
       */
      it("clears entries when empty builder is finished", async () => {
        // Add some entries first
        const builder1 = ctx.stagingStore.createBuilder();
        builder1.add(createEntry("a-"));
        builder1.add(createEntry("a.b"));
        builder1.add(createEntry("a/b"));
        builder1.add(createEntry("a0b"));
        await builder1.finish();

        expect(await ctx.stagingStore.getEntryCount()).toBe(4);

        // Finish an empty builder - should clear everything
        const builder2 = ctx.stagingStore.createBuilder();
        await builder2.finish();

        expect(await ctx.stagingStore.getEntryCount()).toBe(0);
      });

      /**
       * JGit: DirCacheBasicTest.testBuildThenClear
       * Build entries, verify hasConflicts, then clear
       */
      it("clears conflict state after clear", async () => {
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("file.txt", { stage: MergeStage.OURS }));
        builder.add(createEntry("file.txt", { stage: MergeStage.THEIRS }));
        await builder.finish();

        expect(await ctx.stagingStore.hasConflicts()).toBe(true);

        await ctx.stagingStore.clear();

        expect(await ctx.stagingStore.getEntryCount()).toBe(0);
        expect(await ctx.stagingStore.hasConflicts()).toBe(false);
      });
    });

    describe("Editor Pattern", () => {
      it("updates existing entry via editor", async () => {
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("file.txt", { objectId: fakeObjectId("old") }));
        await builder.finish();

        const editor = ctx.stagingStore.createEditor();
        editor.add({
          path: "file.txt",
          apply: (_existing) => ({
            path: "file.txt",
            mode: FileMode.REGULAR_FILE,
            objectId: fakeObjectId("new"),
            stage: MergeStage.MERGED,
            size: 100,
            mtime: Date.now(),
          }),
        });
        await editor.finish();

        const entry = await ctx.stagingStore.getEntry("file.txt");
        expect(entry?.objectId).toBe(fakeObjectId("new"));
      });

      it("deletes entry via editor returning undefined", async () => {
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("file.txt"));
        await builder.finish();

        const editor = ctx.stagingStore.createEditor();
        editor.add({
          path: "file.txt",
          apply: () => undefined,
        });
        await editor.finish();

        expect(await ctx.stagingStore.hasEntry("file.txt")).toBe(false);
      });

      it("adds new entry via editor", async () => {
        const editor = ctx.stagingStore.createEditor();
        editor.add({
          path: "new.txt",
          apply: () => ({
            path: "new.txt",
            mode: FileMode.REGULAR_FILE,
            objectId: fakeObjectId("new"),
            stage: MergeStage.MERGED,
            size: 100,
            mtime: Date.now(),
          }),
        });
        await editor.finish();

        expect(await ctx.stagingStore.hasEntry("new.txt")).toBe(true);
      });

      it("removes only the stage named (editor.remove and removeEntry)", async () => {
        const builder = ctx.stagingStore.createBuilder();
        for (const stage of [MergeStage.BASE, MergeStage.OURS, MergeStage.THEIRS]) {
          builder.add(createEntry("c.txt", { stage }));
          builder.add(createEntry("d.txt", { stage }));
        }
        await builder.finish();

        const editor = ctx.stagingStore.createEditor();
        editor.remove("c.txt", MergeStage.OURS);
        await editor.finish();
        expect((await ctx.stagingStore.getEntries("c.txt")).map((e) => e.stage)).toEqual([
          MergeStage.BASE,
          MergeStage.THEIRS,
        ]);

        expect(await ctx.stagingStore.removeEntry("d.txt", MergeStage.BASE)).toBe(true);
        expect(await ctx.stagingStore.removeEntry("d.txt", MergeStage.BASE)).toBe(false);
        expect((await ctx.stagingStore.getEntries("d.txt")).map((e) => e.stage)).toEqual([
          MergeStage.OURS,
          MergeStage.THEIRS,
        ]);

        expect(await ctx.stagingStore.removeEntry("d.txt")).toBe(true);
        expect(await ctx.stagingStore.hasEntry("d.txt")).toBe(false);
      });
    });

    describe("Entry Properties", () => {
      it("preserves file mode", async () => {
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("exec.sh", { mode: FileMode.EXECUTABLE_FILE }));
        builder.add(createEntry("regular.txt", { mode: FileMode.REGULAR_FILE }));
        builder.add(createEntry("link", { mode: FileMode.SYMLINK }));
        await builder.finish();

        expect((await ctx.stagingStore.getEntry("exec.sh"))?.mode).toBe(FileMode.EXECUTABLE_FILE);
        expect((await ctx.stagingStore.getEntry("regular.txt"))?.mode).toBe(FileMode.REGULAR_FILE);
        expect((await ctx.stagingStore.getEntry("link"))?.mode).toBe(FileMode.SYMLINK);
      });

      it("preserves size", async () => {
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("file.txt", { size: 12345 }));
        await builder.finish();

        expect((await ctx.stagingStore.getEntry("file.txt"))?.size).toBe(12345);
      });

      it("preserves mtime", async () => {
        const mtime = 1234567890000;
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("file.txt", { mtime }));
        await builder.finish();

        expect((await ctx.stagingStore.getEntry("file.txt"))?.mtime).toBe(mtime);
      });

      it("preserves optional flags", async () => {
        const builder = ctx.stagingStore.createBuilder();
        builder.add({
          ...createEntry("file.txt"),
          assumeValid: true,
          intentToAdd: true,
          skipWorktree: true,
        });
        await builder.finish();

        const entry = await ctx.stagingStore.getEntry("file.txt");
        expect(entry?.assumeValid).toBe(true);
        expect(entry?.intentToAdd).toBe(true);
        expect(entry?.skipWorktree).toBe(true);
      });

      it("preserves the whole stat data through a builder copy", async () => {
        const stat = { mtimeNs: 123, ctime: 5000, ctimeNs: 456, uid: 7, gid: 8 };
        const builder = ctx.stagingStore.createBuilder();
        builder.add({ ...createEntry("file.txt"), ...stat });
        await builder.finish();
        // the entry given again as a copy (as an index rewritten around other paths)
        const entry = await ctx.stagingStore.getEntry("file.txt");
        if (!entry) throw new Error("file.txt missing");
        // a store that keeps no such stat data (KV, SQL rows) has nothing to lose
        if (entry.mtimeNs === undefined) return;
        const again = ctx.stagingStore.createBuilder();
        again.add({ ...entry });
        await again.finish();
        const copied = await ctx.stagingStore.getEntry("file.txt");
        expect(copied?.mtimeNs).toBe(123);
        expect(copied?.ctimeNs).toBe(456);
        expect(copied?.uid).toBe(7);
        expect(copied?.gid).toBe(8);
      });
    });

    describe("Tree Operations", () => {
      it("writes tree from staging area", async () => {
        if (!ctx.trees) {
          // Skip test if treeStore not provided
          return;
        }

        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("file.txt"));
        builder.add(createEntry("dir/nested.txt"));
        await builder.finish();

        const treeId = await ctx.stagingStore.writeTree(ctx.trees);
        expect(treeId).toBeDefined();
        expect(typeof treeId).toBe("string");
      });

      it("throws writeTree with conflicts", async () => {
        if (!ctx.trees) {
          // Skip test if treeStore not provided
          return;
        }

        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("conflict.txt", { stage: MergeStage.OURS }));
        builder.add(createEntry("conflict.txt", { stage: MergeStage.THEIRS }));
        await builder.finish();

        await expect(ctx.stagingStore.writeTree(ctx.trees)).rejects.toThrow();
      });

      it("refuses a tree where a path is a file and a directory (git's verify_cache)", async () => {
        if (!ctx.trees) return;
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("a"));
        builder.add(createEntry("a/inner"));
        await builder.finish();

        await expect(ctx.stagingStore.writeTree(ctx.trees)).rejects.toThrow(
          "You have both a and a/inner",
        );
      });

      it("reads tree into staging area", async () => {
        if (!ctx.trees) {
          // Skip test if treeStore not provided
          return;
        }

        // Create a tree first
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("file.txt", { objectId: fakeObjectId("content") }));
        await builder.finish();

        const treeId = await ctx.stagingStore.writeTree(ctx.trees);

        // Clear and read back
        await ctx.stagingStore.clear();
        await ctx.stagingStore.readTree(ctx.trees, treeId);

        expect(await ctx.stagingStore.hasEntry("file.txt")).toBe(true);
      });

      it("keepExisting: the tree's entries replace staged ones of their path, others stay (webrun-vcs#904)", async () => {
        if (!ctx.trees) return;
        // native `git read-tree T1 T2` (no -m) overlays T2 on T1 so: a from T2, b from T1, c
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("a", { objectId: fakeObjectId("a1") }));
        builder.add(createEntry("b", { objectId: fakeObjectId("b") }));
        builder.add(createEntry("d/x", { objectId: fakeObjectId("x1") }));
        await builder.finish();
        const sub = await ctx.trees.store([
          { name: "x", mode: FileMode.REGULAR_FILE, id: fakeObjectId("x2") },
        ]);
        const treeId = await ctx.trees.store([
          { name: "a", mode: FileMode.EXECUTABLE_FILE, id: fakeObjectId("a2") },
          { name: "c", mode: FileMode.REGULAR_FILE, id: fakeObjectId("c") },
          { name: "d", mode: FileMode.TREE, id: sub },
        ]);
        await ctx.stagingStore.readTree(ctx.trees, treeId, { keepExisting: true });
        const entries = await collectEntries(ctx.stagingStore.entries());
        expect(
          entries.map((e) => `${e.mode.toString(8)} ${e.objectId} ${e.stage} ${e.path}`),
        ).toEqual([
          `100755 ${fakeObjectId("a2")} 0 a`,
          `100644 ${fakeObjectId("b")} 0 b`,
          `100644 ${fakeObjectId("c")} 0 c`,
          `100644 ${fakeObjectId("x2")} 0 d/x`,
        ]);
        expect(await ctx.stagingStore.getEntryCount()).toBe(4);
      });

      it("prefix: the tree's entries are staged under it (webrun-vcs#911)", async () => {
        if (!ctx.trees) return;
        // native `git read-tree --prefix=p/ T` stages T's `a` as `p/a`
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("b", { objectId: fakeObjectId("b") }));
        await builder.finish();
        const sub = await ctx.trees.store([
          { name: "x", mode: FileMode.REGULAR_FILE, id: fakeObjectId("x") },
        ]);
        const treeId = await ctx.trees.store([
          { name: "a", mode: FileMode.REGULAR_FILE, id: fakeObjectId("a") },
          { name: "d", mode: FileMode.TREE, id: sub },
        ]);
        await ctx.stagingStore.readTree(ctx.trees, treeId, { keepExisting: true, prefix: "p" });
        const entries = await collectEntries(ctx.stagingStore.entries());
        expect(entries.map((e) => `${e.objectId} ${e.stage} ${e.path}`)).toEqual([
          `${fakeObjectId("b")} 0 b`,
          `${fakeObjectId("a")} 0 p/a`,
          `${fakeObjectId("x")} 0 p/d/x`,
        ]);
        // the tree written back holds the read tree under `p`
        const written = await ctx.stagingStore.writeTree(ctx.trees);
        const top: { name: string; id: string }[] = [];
        for await (const e of (await ctx.trees.load(written)) ?? []) top.push(e);
        expect(top.map((e) => e.name)).toEqual(["b", "p"]);
        expect(top.find((e) => e.name === "p")?.id).toBe(treeId);
      });

      it("stage: the tree's entries are staged at that stage, beside stage 0 (webrun-vcs#911)", async () => {
        if (!ctx.trees) return;
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("a", { objectId: fakeObjectId("a0") }));
        await builder.finish();
        const treeId = await ctx.trees.store([
          { name: "a", mode: FileMode.REGULAR_FILE, id: fakeObjectId("a2") },
        ]);
        await ctx.stagingStore.readTree(ctx.trees, treeId, {
          keepExisting: true,
          stage: MergeStage.OURS,
        });
        const entries = await collectEntries(ctx.stagingStore.entries());
        expect(entries.map((e) => `${e.objectId} ${e.stage} ${e.path}`)).toEqual([
          `${fakeObjectId("a0")} 0 a`,
          `${fakeObjectId("a2")} 2 a`,
        ]);
        expect((await ctx.stagingStore.getEntry("a", MergeStage.OURS))?.objectId).toBe(
          fakeObjectId("a2"),
        );
      });

      it("reads a link and a directory of one name as the directory's files (webrun-vcs#247)", async () => {
        if (!ctx.trees) return;
        // a crafted tree (fsck: duplicateEntries) holding a link `d` and a directory `d`, and a
        // link `e` beside an empty directory `e`: add_index_entry's OK_TO_REPLACE lets `d/x`
        // replace the link, while an empty directory adds nothing and the link `e` stays
        const sub = await ctx.trees.store([
          { name: "x", mode: FileMode.REGULAR_FILE, id: fakeObjectId("x") },
        ]);
        const empty = await ctx.trees.store([]);
        let treeId: string;
        try {
          treeId = await ctx.trees.store([
            { name: "d", mode: FileMode.SYMLINK, id: fakeObjectId("link-d") },
            { name: "d", mode: FileMode.TREE, id: sub },
            { name: "e", mode: FileMode.SYMLINK, id: fakeObjectId("link-e") },
            { name: "e", mode: FileMode.TREE, id: empty },
          ]);
        } catch {
          // a tree store refusing duplicate names cannot hold the case
          return;
        }
        await ctx.stagingStore.readTree(ctx.trees, treeId);
        const entries = await collectEntries(ctx.stagingStore.entries());
        expect(entries.map((e) => `${e.mode.toString(8)} ${e.path}`)).toEqual([
          "100644 d/x",
          "120000 e",
        ]);
      });
    });

    describe("Persistence", () => {
      it("read and write do not throw", async () => {
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("file.txt"));
        await builder.finish();

        await expect(ctx.stagingStore.write()).resolves.not.toThrow();
        await expect(ctx.stagingStore.read()).resolves.not.toThrow();
      });

      it("isOutdated returns boolean", async () => {
        const result = await ctx.stagingStore.isOutdated();
        expect(typeof result).toBe("boolean");
      });

      it("getUpdateTime returns number", async () => {
        const result = ctx.stagingStore.getUpdateTime();
        expect(typeof result).toBe("number");
      });
    });

    describe("Path Handling", () => {
      it("handles deep nested paths", async () => {
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("a/b/c/d/e/file.txt"));
        await builder.finish();

        expect(await ctx.stagingStore.hasEntry("a/b/c/d/e/file.txt")).toBe(true);
      });

      it("handles unicode paths", async () => {
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("文件夹/文件.txt"));
        builder.add(createEntry("папка/файл.txt"));
        await builder.finish();

        expect(await ctx.stagingStore.hasEntry("文件夹/文件.txt")).toBe(true);
        expect(await ctx.stagingStore.hasEntry("папка/файл.txt")).toBe(true);
      });

      it("keeps paths that are no UTF-8, in byte order", async () => {
        // paths as the index holds them (`decodeGitPath`): a byte outside UTF-8 is U+DC00 + byte
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("dir\udcff/x.txt", { objectId: fakeObjectId("x") }));
        builder.add(createEntry("caf\udce9.txt", { objectId: fakeObjectId("latin1") }));
        builder.add(createEntry("café.txt", { objectId: fakeObjectId("utf8") }));
        builder.add(createEntry("a\u0001b", { objectId: fakeObjectId("ctl") }));
        await builder.finish();
        await ctx.stagingStore.write();
        await ctx.stagingStore.read();

        const paths = (await collectEntries(ctx.stagingStore.entries())).map((e) => e.path);
        expect(paths).toEqual(["a\u0001b", "café.txt", "caf\udce9.txt", "dir\udcff/x.txt"]);
        expect((await ctx.stagingStore.getEntry("caf\udce9.txt"))?.objectId).toBe(
          fakeObjectId("latin1"),
        );
        expect(await ctx.stagingStore.hasEntry("a\u0001b")).toBe(true);
        const under = await collectEntries(ctx.stagingStore.entries({ prefix: "dir\udcff" }));
        expect(under.map((e) => e.path)).toEqual(["dir\udcff/x.txt"]);

        // an edit finds its entry
        const editor = ctx.stagingStore.createEditor();
        editor.add({
          path: "caf\udce9.txt",
          apply: (entry) => (entry ? { ...entry, size: 7 } : undefined),
        });
        await editor.finish();
        expect((await ctx.stagingStore.getEntry("caf\udce9.txt"))?.size).toBe(7);

        if (ctx.trees) {
          // the tree written from the index reads back into the same entries
          const treeId = await ctx.stagingStore.writeTree(ctx.trees);
          await ctx.stagingStore.clear();
          await ctx.stagingStore.readTree(ctx.trees, treeId);
          const back = (await collectEntries(ctx.stagingStore.entries())).map((e) => e.path);
          expect(back).toEqual(paths);
          expect(await ctx.stagingStore.writeTree(ctx.trees)).toBe(treeId);
        }
      });

      it("handles paths with special characters", async () => {
        const builder = ctx.stagingStore.createBuilder();
        builder.add(createEntry("file-name_test.txt"));
        builder.add(createEntry("file.multiple.dots.txt"));
        await builder.finish();

        expect(await ctx.stagingStore.hasEntry("file-name_test.txt")).toBe(true);
        expect(await ctx.stagingStore.hasEntry("file.multiple.dots.txt")).toBe(true);
      });
    });

    describe("write listeners (statewalker/webrun-vcs#895)", () => {
      it("tells each write the paths whose entries changed", async () => {
        const staging = ctx.stagingStore;
        await staging.read();
        const seed = staging.createBuilder();
        seed.add(createEntry("a.txt"));
        seed.add(createEntry("d/b.txt"));
        seed.add(createEntry("d/c.txt"));
        await seed.finish();
        await staging.write();

        const writes: string[][] = [];
        const stop = staging.addWriteListener?.((write) => writes.push([...write.paths]));
        expect(stop).toBeTypeOf("function");

        // changed id, removed, added, a conflict's stages; an untouched entry is not told
        const editor = staging.createBuilder();
        editor.add(createEntry("a.txt", { objectId: fakeObjectId("a2") }));
        editor.add(createEntry("d/c.txt"));
        editor.add(createEntry("e.txt"));
        editor.add(createEntry("m.txt", { stage: MergeStage.BASE }));
        editor.add(createEntry("m.txt", { stage: MergeStage.OURS }));
        await editor.finish();
        await staging.write();
        expect(writes).toEqual([["a.txt", "d/b.txt", "e.txt", "m.txt"]]);

        // a write changing nothing tells no path; stat data alone is no change
        await staging.write();
        const restat = staging.createBuilder();
        for await (const e of staging.entries()) {
          restat.add({ ...e, size: e.size + 1, mtime: e.mtime + 5000 });
        }
        await restat.finish();
        await staging.write();
        expect(writes.slice(1)).toEqual([[], []]);

        // a mode or a flag is a change
        await staging.setEntry(createEntry("e.txt", { mode: FileMode.EXECUTABLE_FILE }));
        const flagged = await staging.getEntry("d/c.txt");
        if (!flagged) throw new Error("d/c.txt missing");
        await staging.setEntry({ ...flagged, skipWorktree: true });
        await staging.write();
        expect(writes[3]).toEqual(["d/c.txt", "e.txt"]);

        stop?.();
        await staging.setEntry(createEntry("z.txt"));
        await staging.write();
        expect(writes).toHaveLength(4);
      });

      it("compares with the index as read, and tells every listener", async () => {
        const staging = ctx.stagingStore;
        await staging.read();
        await staging.setEntry(createEntry("a.txt"));
        await staging.write();
        const first: string[][] = [];
        const second: string[][] = [];
        const stopFirst = staging.addWriteListener?.((w) => first.push([...w.paths]));
        staging.addWriteListener?.(() => {
          throw new Error("a failing listener");
        });
        const stopSecond = staging.addWriteListener?.((w) => second.push([...w.paths]));
        await staging.read();
        await staging.removeEntry("a.txt");
        await staging.setEntry(createEntry("b.txt"));
        await staging.write();
        expect(first).toEqual([["a.txt", "b.txt"]]);
        expect(second).toEqual(first);
        stopFirst?.();
        stopSecond?.();
      });
    });
  });
}

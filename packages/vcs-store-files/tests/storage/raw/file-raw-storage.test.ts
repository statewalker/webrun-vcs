import { createInMemoryFilesApi, type FilesApi } from "@statewalker/vcs-core";
import { describe, expect, it } from "vitest";
import { rawStorageConformanceTests } from "../../../../vcs-core/tests/storage/raw/raw-storage.conformance.test.js";
import { FileRawStorage } from "../../../src/storage/raw/index.js";

let files: FilesApi;

rawStorageConformanceTests(
  "FileRawStorage",
  async () => {
    files = createInMemoryFilesApi();
    return new FileRawStorage(files, "/objects", { compress: false });
  },
  async () => {
    // createInMemoryFilesApi cleanup is automatic (new instance each test)
  },
);

describe("FileRawStorage.remove (statewalker/webrun-vcs#889)", () => {
  it("removes with one call, no stats first: gc removes every packed loose object so", async () => {
    const base = createInMemoryFilesApi();
    const calls = { stats: 0, remove: 0 };
    const counted: FilesApi = Object.create(base);
    counted.stats = (p) => {
      calls.stats++;
      return base.stats(p);
    };
    counted.remove = (p) => {
      calls.remove++;
      return base.remove(p);
    };
    const storage = new FileRawStorage(counted, "/objects", { compress: false });
    await storage.store(
      "ab".repeat(20),
      (async function* () {
        yield new Uint8Array([1, 2, 3]);
      })(),
    );
    Object.assign(calls, { stats: 0, remove: 0 });
    expect(await storage.remove("ab".repeat(20))).toBe(true);
    expect(await storage.remove("cd".repeat(20))).toBe(false);
    expect(await storage.has("ab".repeat(20))).toBe(false);
    expect(calls).toEqual({ stats: 1, remove: 2 }); // the stats is has()'s
  });
});

describe("FileRawStorage.withCachedListing (statewalker/webrun-vcs#908)", () => {
  const enc = new TextEncoder();
  const once = (s: string) =>
    (async function* () {
      yield enc.encode(s);
    })();
  /** `base` counting list, stats and rmdir calls; rmdir as rmdir(2) when `withRmdir` */
  function counted(base: FilesApi, withRmdir: boolean) {
    const calls = { list: 0, stats: 0, rmdir: 0, remove: 0 };
    const files: FilesApi & { rmdir?: (p: string) => Promise<boolean> } = Object.create(base);
    files.list = (p, o) => {
      calls.list++;
      return base.list(p, o);
    };
    files.stats = (p) => {
      calls.stats++;
      return base.stats(p);
    };
    files.remove = (p) => {
      calls.remove++;
      return base.remove(p);
    };
    if (withRmdir)
      files.rmdir = async (p) => {
        calls.rmdir++;
        for await (const _ of base.list(p)) return false;
        return base.remove(p);
      };
    return { files, calls };
  }
  const keys = async (s: FileRawStorage) => {
    const out: string[] = [];
    for await (const k of s.keys()) out.push(k);
    return out.sort();
  };
  const A = `aa${"1".repeat(38)}`;
  const B = `aa${"2".repeat(38)}`;
  const C = `cc${"3".repeat(38)}`;

  it("lists the fan-out directories once, kept up to date by its own stores and removes", async () => {
    const base = createInMemoryFilesApi();
    const plain = new FileRawStorage(base, "/objects", { compress: false });
    await plain.store(A, once("a"));
    await plain.store(C, once("c"));
    await base.write("/objects/aa/tmp_obj_x", [enc.encode("t")]);
    const { files, calls } = counted(base, true);
    const storage = new FileRawStorage(files, "/objects", { compress: false }).withCachedListing();

    expect(await keys(storage)).toEqual([A, "aatmp_obj_x", C].sort());
    const first = calls.list; // the base directory and its two fan-out directories
    expect(first).toBe(3);
    await storage.store(B, once("b"));
    expect(await storage.remove(C)).toBe(true);
    expect(await keys(storage)).toEqual([A, B, "aatmp_obj_x"].sort());
    const prefixed: string[] = [];
    for await (const k of storage.keysWithPrefix("aa2")) prefixed.push(k);
    expect(prefixed).toEqual([B]);
    expect(calls.list).toBe(first);
    // what another writer adds is not listed unless noted
    await plain.store(`dd${"4".repeat(38)}`, once("d"));
    expect(await keys(storage)).not.toContain(`dd${"4".repeat(38)}`);
    storage.noteStored(`dd${"4".repeat(38)}`);
    expect(await keys(storage)).toContain(`dd${"4".repeat(38)}`);
    expect(calls.list).toBe(first);
  });

  it("removes only the fan-out directories it emptied, through rmdir, without listing them", async () => {
    const base = createInMemoryFilesApi();
    const plain = new FileRawStorage(base, "/objects", { compress: false });
    for (const k of [A, B, C]) await plain.store(k, once(k));
    const { files, calls } = counted(base, true);
    const storage = new FileRawStorage(files, "/objects", { compress: false }).withCachedListing();
    await keys(storage);
    Object.assign(calls, { list: 0, stats: 0, rmdir: 0, remove: 0 });
    await storage.remove(A);
    await storage.remove(C);
    await storage.removeEmptyDirectories([A, C]);
    // aa still holds B: left alone without a call; cc emptied: one rmdir
    expect(calls).toEqual({ list: 0, stats: 0, rmdir: 1, remove: 2 });
    expect(await base.exists("/objects/cc")).toBe(false);
    expect(await base.exists("/objects/aa")).toBe(true);
  });

  it("never removes a directory a concurrent writer filled since the listing", async () => {
    for (const withRmdir of [true, false]) {
      const base = createInMemoryFilesApi();
      const plain = new FileRawStorage(base, "/objects", { compress: false });
      await plain.store(C, once("c"));
      const { files } = counted(base, withRmdir);
      const storage = new FileRawStorage(files, "/objects", {
        compress: false,
      }).withCachedListing();
      await keys(storage);
      await storage.remove(C);
      const late = `cc${"5".repeat(38)}`;
      await plain.store(late, once("late"));
      await storage.removeEmptyDirectories([C]);
      expect(await plain.has(late)).toBe(true);
    }
  });
});

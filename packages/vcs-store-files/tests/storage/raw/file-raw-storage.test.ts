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

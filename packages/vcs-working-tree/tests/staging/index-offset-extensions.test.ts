/**
 * The EOIE and IEOT extensions as `do_write_index` writes them: which settings record them
 * (`indexOffsetExtensionsOf`), and their layout in the encoders' output. Byte equality with
 * native git is checked in vcs-commands/tests/index-offset-extensions-native.test.ts.
 */

import { SHA1_OBJECT_FORMAT, SHA256_OBJECT_FORMAT } from "@statewalker/vcs-utils/hash";
import { describe, expect, it } from "vitest";
import { carryIndexExtensions } from "../../src/staging/index-extensions.js";
import {
  encodeIndexFileBytes,
  encodeIndexInOrder,
  INDEX_VERSION_2,
  INDEX_VERSION_4,
  type IndexOffsetExtensions,
  indexOffsetExtensionsOf,
  indexOffsetReadErrors,
  parseIndexFile,
} from "../../src/staging/index-format.js";
import type { StagingEntry } from "../../src/staging/types.js";

function entries(n: number, idLength = 40): StagingEntry[] {
  return Array.from({ length: n }, (_, i) => ({
    path: `dir/file${String(i).padStart(3, "0")}`,
    mode: 0o100644,
    objectId: "e".repeat(idLength),
    stage: 0,
    size: i,
    mtime: 0,
  }));
}

describe("indexOffsetExtensionsOf", () => {
  it("writes nothing without the settings", () => {
    expect(indexOffsetExtensionsOf({}, 100)).toBeUndefined();
    expect(indexOffsetExtensionsOf({ threads: 1 }, 100)).toBeUndefined();
    // record_ieot alone: no table without index.threads
    expect(indexOffsetExtensionsOf({ recordOffsetTable: true }, 100)).toBeUndefined();
  });

  it("follows index.threads unless the record settings say otherwise", () => {
    expect(indexOffsetExtensionsOf({ threads: 3 }, 10)).toEqual({
      endOfEntries: true,
      blockEntries: 4,
    });
    expect(indexOffsetExtensionsOf({ recordEndOfIndexEntries: true }, 10)).toEqual({
      endOfEntries: true,
      blockEntries: 0,
    });
    expect(indexOffsetExtensionsOf({ threads: 3, recordEndOfIndexEntries: false }, 10)).toEqual({
      endOfEntries: false,
      blockEntries: 4,
    });
    expect(indexOffsetExtensionsOf({ threads: 3, recordOffsetTable: false }, 10)).toEqual({
      endOfEntries: true,
      blockEntries: 0,
    });
  });

  it("sizes the blocks as git does", () => {
    // true: one block per 10000 entries, at most one less than the processors
    expect(indexOffsetExtensionsOf({ threads: 0, onlineCpus: 4 }, 19_999)?.blockEntries).toBe(0);
    expect(indexOffsetExtensionsOf({ threads: 0, onlineCpus: 4 }, 25_000)?.blockEntries).toBe(
      12_500,
    );
    expect(indexOffsetExtensionsOf({ threads: 0, onlineCpus: 4 }, 90_000)?.blockEntries).toBe(
      30_000,
    );
    // a number: at most one block per entry; a negative one too (unsigned comparison)
    expect(indexOffsetExtensionsOf({ threads: 40 }, 3)?.blockEntries).toBe(1);
    expect(indexOffsetExtensionsOf({ threads: -2 }, 3)?.blockEntries).toBe(1);
    expect(indexOffsetExtensionsOf({ threads: 2 }, 1)).toEqual({
      endOfEntries: true,
      blockEntries: 0,
    });
  });
});

/** The extensions of an index's bytes, as parsed. */
async function extensionsOf(bytes: Uint8Array, sha256 = false) {
  const parsed = await parseIndexFile(bytes, sha256 ? { objectFormat: SHA256_OBJECT_FORMAT } : {});
  return parsed.extensionData;
}

const BOTH: IndexOffsetExtensions = { endOfEntries: true, blockEntries: 2 };

describe("EOIE and IEOT in the encoders", () => {
  it("puts IEOT first and EOIE last, offsets pointing at entries and extensions", async () => {
    const tree = { signature: "TREE", data: new Uint8Array([1, 2, 3]) };
    const { bytes } = await encodeIndexFileBytes(entries(5), INDEX_VERSION_2, [tree], {
      offsetExtensions: BOTH,
    });
    const exts = await extensionsOf(bytes);
    expect(exts.map((e) => e.signature)).toEqual(["IEOT", "TREE", "EOIE"]);
    const ieot = new DataView((exts[0] as { data: Uint8Array }).data.buffer);
    expect(ieot.getUint32(0)).toBe(1);
    // three blocks: 2, 2, 1 entries, each starting at an entry
    expect([ieot.getUint32(8), ieot.getUint32(16), ieot.getUint32(24)]).toEqual([2, 2, 1]);
    expect(ieot.getUint32(4)).toBe(12);
    const eoie = (exts[2] as { data: Uint8Array }).data;
    expect(eoie.length).toBe(24);
    const offset = new DataView(eoie.buffer).getUint32(0);
    // where the entries end: IEOT's signature
    expect(String.fromCharCode(...bytes.subarray(offset, offset + 4))).toBe("IEOT");
  });

  it("agrees between the encoders, version 4 included", async () => {
    for (const version of [INDEX_VERSION_2, INDEX_VERSION_4] as const) {
      const list = entries(7);
      const whole = await encodeIndexFileBytes(list, version, [], { offsetExtensions: BOTH });
      const ordered = await encodeIndexInOrder(
        list.map((entry) => ({ entry, path: entry.path })),
        version,
        [],
        { offsetExtensions: BOTH },
      );
      expect(ordered.bytes).toEqual(whole.bytes);
      const parsed = await parseIndexFile(whole.bytes);
      expect(parsed.entries.map((e) => e.path)).toEqual(list.map((e) => e.path));
    }
  });

  it("is dropped when carried and written afresh", async () => {
    const { bytes } = await encodeIndexFileBytes(entries(4), INDEX_VERSION_2, [], {
      offsetExtensions: BOTH,
    });
    const exts = await extensionsOf(bytes);
    expect(carryIndexExtensions(exts, [], false)).toEqual([]);
    // given back to an encoder, the old ones are left out
    const again = await encodeIndexFileBytes(entries(4), INDEX_VERSION_2, exts, {
      offsetExtensions: BOTH,
    });
    expect(again.bytes).toEqual(bytes);
  });

  it("SHA-256: EOIE holds a 32-byte hash", async () => {
    const { bytes } = await encodeIndexFileBytes(entries(3, 64), INDEX_VERSION_2, [], {
      objectFormat: SHA256_OBJECT_FORMAT,
      offsetExtensions: { endOfEntries: true, blockEntries: 0 },
    });
    const exts = await extensionsOf(bytes, true);
    expect(exts.map((e) => [e.signature, e.data.length])).toEqual([["EOIE", 36]]);
  });
});

describe("indexOffsetReadErrors", () => {
  /** An index of `n` entries with IEOT and EOIE, its IEOT version word set to `version`. */
  async function garbled(n: number, version: number, sha256 = false): Promise<Uint8Array> {
    const { bytes } = await encodeIndexFileBytes(
      entries(n, sha256 ? 64 : 40),
      INDEX_VERSION_2,
      [],
      {
        ...(sha256 ? { objectFormat: SHA256_OBJECT_FORMAT } : {}),
        offsetExtensions: { endOfEntries: true, blockEntries: 2 },
      },
    );
    const out = bytes.slice();
    const text = new TextDecoder("latin1").decode(out);
    const at = text.lastIndexOf("IEOT");
    new DataView(out.buffer).setInt32(at + 8, version);
    return out;
  }

  it("reports read_ieot_extension's error once the EOIE leaves two threads", async () => {
    const bytes = await garbled(6, 7);
    expect(indexOffsetReadErrors(bytes, { threads: 3 }, SHA1_OBJECT_FORMAT)).toEqual([
      "error: invalid IEOT version 7",
    ]);
    // two threads: one goes to the EOIE, the IEOT is never read; unset or 1: no threads
    expect(indexOffsetReadErrors(bytes, { threads: 2 }, SHA1_OBJECT_FORMAT)).toEqual([]);
    expect(indexOffsetReadErrors(bytes, {}, SHA1_OBJECT_FORMAT)).toEqual([]);
    expect(indexOffsetReadErrors(bytes, { threads: -1 }, SHA1_OBJECT_FORMAT)).toEqual([]);
  });

  it("SHA-256: git's EOIE_SIZE is SHA-1's, so its 36-byte EOIE is never taken", async () => {
    const bytes = await garbled(6, 7, true);
    expect(indexOffsetReadErrors(bytes, { threads: 3 }, SHA256_OBJECT_FORMAT)).toEqual([]);
  });
});

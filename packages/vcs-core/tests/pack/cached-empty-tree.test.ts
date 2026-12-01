/**
 * git's cached empty tree in pack exports (statewalker/webrun-vcs#719, #763): pack-objects
 * reads the empty tree from its cached objects when the repository does not store it, so a
 * want of it, or a commit naming it (`git commit-tree 4b825dc…` writes no tree), is packed
 * with a zero-length tree entry. Native twins: vcs-commands
 * tests/serve-unstored-empty-tree-native.test.ts.
 */

import {
  type ObjectFormat,
  SHA1_OBJECT_FORMAT,
  SHA256_OBJECT_FORMAT,
} from "@statewalker/vcs-utils/hash";
import { describe, expect, it } from "vitest";
import { createInMemoryFilesApi } from "../../src/common/files/index.js";
import { createBlobs } from "../../src/history/blobs/blobs.impl.js";
import { createCommits } from "../../src/history/commits/commits.impl.js";
import { HistoryImpl } from "../../src/history/history.impl.js";
import { createGitObjects } from "../../src/history/objects/git-objects.impl.js";
import { createMemoryRefs } from "../../src/history/refs/index.js";
import { createTags } from "../../src/history/tags/tags.impl.js";
import { createTrees } from "../../src/history/trees/trees.impl.js";
import { installPack, openPack, withCachedEmptyTree } from "../../src/pack/index.js";
import { DefaultSerializationApi } from "../../src/serialization/serialization-api.impl.js";
import { rawStorageStaging } from "../../src/storage/adapters/staging-blob-store.js";
import { MemoryRawStorage } from "../../src/storage/raw/memory-raw-storage.js";

const enc = new TextEncoder();

function repository(format: ObjectFormat) {
  const objects = createGitObjects(rawStorageStaging(new MemoryRawStorage()), {
    objectFormat: format,
  });
  const history = new HistoryImpl(
    createBlobs(objects),
    createTrees(objects),
    createCommits(objects),
    createTags(objects),
    createMemoryRefs(),
    { objects },
  );
  return { objects, serialization: new DefaultSerializationApi({ history }) };
}

async function bytesOf(stream: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const c of stream) parts.push(c);
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

async function* once(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  yield bytes;
}

/** The pack's objects by id and type, through index-pack. */
async function packedObjects(pack: Uint8Array, format: ObjectFormat) {
  const files = createInMemoryFilesApi();
  const { packId } = await installPack(files, "/pack", once(pack), { objectFormat: format });
  const opened = await openPack(files, `/pack/pack-${packId}.pack`, `/pack/pack-${packId}.idx`, {
    objectFormat: format,
  });
  const out: Record<string, string> = {};
  for (const id of opened.ids()) {
    const o = await opened.get(id);
    if (!o) throw new Error(`no ${id}`);
    await o.content[Symbol.asyncIterator]().return?.();
    out[id] = `${o.type} ${o.size}`;
  }
  return out;
}

describe("the cached empty tree in pack exports", () => {
  for (const format of [SHA1_OBJECT_FORMAT, SHA256_OBJECT_FORMAT]) {
    const name = format === SHA1_OBJECT_FORMAT ? "SHA-1" : "SHA-256";

    it(`${name}: packs a commit naming the unstored empty tree (#763)`, async () => {
      const { objects, serialization } = repository(format);
      const body = `tree ${format.emptyTreeId}\nauthor A <a@x> 1700000000 +0000\ncommitter A <a@x> 1700000000 +0000\n\nx\n`;
      const commit = await objects.putUnsized("commit", [enc.encode(body)]);
      expect(await objects.has(format.emptyTreeId)).toBe(false);
      const pack = await bytesOf(serialization.exportPack([commit], []));
      expect(await packedObjects(pack, format)).toEqual({
        [commit]: `commit ${body.length}`,
        [format.emptyTreeId]: "tree 0",
      });
      // the store is unchanged: the tree is still not stored
      expect(await objects.has(format.emptyTreeId)).toBe(false);
    });

    it(`${name}: packs a want of the unstored empty tree (#719)`, async () => {
      const { objects, serialization } = repository(format);
      const pack = await bytesOf(serialization.exportPack([format.emptyTreeId], []));
      expect(await packedObjects(pack, format)).toEqual({ [format.emptyTreeId]: "tree 0" });
      expect(await objects.has(format.emptyTreeId)).toBe(false);
    });
  }

  it("leaves a stored empty tree and other missing objects to the store", async () => {
    const { objects } = repository(SHA1_OBJECT_FORMAT);
    const source = withCachedEmptyTree(objects);
    expect(await source.get("1".repeat(40))).toBeUndefined();
    expect(await source.has(SHA1_OBJECT_FORMAT.emptyTreeId)).toBe(false);
    const stored = await objects.putUnsized("tree", []);
    expect(stored).toBe(SHA1_OBJECT_FORMAT.emptyTreeId);
    const o = await source.get(stored);
    expect(o?.type).toBe("tree");
    expect(await source.has(stored)).toBe(true);
  });

  // git finds the cached object before the packs and any promisor fetch: a lazy-fetch view's
  // `get` of the absent empty tree is never asked (it would fetch, or refuse to)
  it("answers the unstored empty tree without asking the store's get", async () => {
    const { objects } = repository(SHA1_OBJECT_FORMAT);
    const asked: string[] = [];
    const lazy = {
      objectFormat: SHA1_OBJECT_FORMAT,
      has: (id: string) => objects.has(id),
      get: async (id: string) => {
        asked.push(id);
        if (!(await objects.has(id))) throw new Error(`could not fetch ${id} from promisor remote`);
        return objects.get(id);
      },
      getNow: (id: string) => lazy.get(id),
    };
    const source = withCachedEmptyTree(lazy);
    expect((await source.get(SHA1_OBJECT_FORMAT.emptyTreeId))?.type).toBe("tree");
    expect((await source.getNow(SHA1_OBJECT_FORMAT.emptyTreeId))?.size).toBe(0);
    expect(asked).toEqual([]);
  });
});

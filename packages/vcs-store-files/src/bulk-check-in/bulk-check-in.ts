/**
 * Bulk check-in: a batch of new objects written as one pack instead of one loose file each,
 * as git's `odb transaction` (bulk-checkin.c) and fast-import do. A process that commits many
 * small objects at once (a step of a run: a few blobs, their trees, a commit) then pays for one
 * pack, its `.idx` and its `.rev`, not for a 4 KiB block, a file create and a directory entry per
 * object.
 *
 * Objects written through the batch are kept in memory until `commit()`; reads see them, then the
 * repository's. A batch is meant for what one commit adds: large blobs belong in `Blobs.store`
 * of the repository itself, which streams them.
 */
import {
  createGitObjects,
  createHistoryFromComponents,
  type GitObjects,
  type History,
  type InstalledPack,
  MemoryRawStorage,
  objectFormatOf,
  overlayObjects,
  rawStorageStaging,
  writePack,
} from "@statewalker/vcs-core";
import type { GitFilesBackendResult } from "../create-git-files-backend.js";
import { geometricRepack } from "../repack-geometric.js";

export interface BulkCheckInOptions {
  /**
   * After the pack is installed, run `git repack --geometric=<factor> -d` (`geometricRepack`),
   * which rolls the small packs up so that their count stays logarithmic in the number of
   * check-ins. Default: none (the caller repacks, or `gc --auto` does).
   */
  geometric?: number;
}

export interface BulkCheckInResult {
  /** Objects written to the pack (those the repository did not have). */
  count: number;
  /** The installed pack, when there was anything to write. */
  pack?: InstalledPack;
}

/** A batch of objects written as one pack. */
export interface BulkCheckIn {
  /** The batch's objects: writes stay in the batch, reads see the batch, then the repository. */
  readonly objects: GitObjects;
  /** A History over `objects`, with the repository's refs and commit-graph. */
  readonly history: History;
  /**
   * Write the batch's objects as one pack and install it (`.pack`, `.idx`, and `.rev` under
   * `pack.writeReverseIndex`), then close the batch. Move refs to the new objects only after it.
   */
  commit(): Promise<BulkCheckInResult>;
  /** Drop the batch's objects and close it. Safe to call more than once. */
  discard(): Promise<void>;
}

/**
 * Begin a bulk check-in over a files backend.
 *
 * @example
 * ```typescript
 * const backend = await createGitFilesBackend({ files });
 * const bulk = beginBulkCheckIn(backend, { geometric: 2 });
 * const blob = await bulk.history.blobs.store([bytes]);
 * const tree = await bulk.history.trees.store([{ name: "a.txt", mode: 0o100644, id: blob }]);
 * const commit = await bulk.history.commits.store({ tree, parents, author, committer, message });
 * await bulk.commit(); // one pack, then a geometric repack
 * await backend.history.refs.set("refs/heads/main", commit);
 * ```
 */
export function beginBulkCheckIn(
  backend: GitFilesBackendResult,
  options: BulkCheckInOptions = {},
): BulkCheckIn {
  // a repository with extensions.compatObjectFormat maps every new object's compatibility id
  // as it is written loose; objects arriving in a pack would get none
  if (backend.objects.compat)
    throw new Error("bulk check-in: not supported with extensions.compatObjectFormat");
  const objectFormat = objectFormatOf(backend.objects);
  let batch: GitObjects | undefined = createGitObjects(
    rawStorageStaging(new MemoryRawStorage()),
    objectFormat.name === "sha1" ? {} : { objectFormat },
  );
  const open = (): GitObjects => {
    if (!batch) throw new Error("bulk check-in closed");
    return batch;
  };
  // every write checks the batch is still open; the overlay skips published objects
  const guarded: GitObjects = {
    ...(batch.objectFormat ? { objectFormat: batch.objectFormat } : {}),
    put: (type, size, content) => open().put(type, size, content),
    putUnsized: (type, content) => open().putUnsized(type, content),
    putRaw: (id, raw) => open().putRaw(id, raw),
    getRaw: (id) => open().getRaw(id),
    get: (id, o) => open().get(id, o),
    header: async (id) => {
      const o = await open().get(id);
      return o && { type: o.type, size: o.size };
    },
    has: (id) => open().has(id),
    list: () => open().list(),
    remove: (id) => open().remove(id),
  };
  const objects = overlayObjects(guarded, backend.objects);
  const history = createHistoryFromComponents({
    objects,
    refs: backend.history.refs,
    ...(backend.history.commitGraph ? { commitGraph: backend.history.commitGraph } : {}),
  });

  return {
    objects,
    history,
    async commit() {
      const top = open();
      batch = undefined;
      const ids: string[] = [];
      for await (const id of top.list()) ids.push(id);
      if (ids.length === 0) return { count: 0 };
      const pack = await backend.packs.install(writePack(top, ids, { objectFormat }));
      if (options.geometric) await geometricRepack({ ...backend, geometric: options.geometric });
      return { count: ids.length, pack };
    },
    async discard() {
      batch = undefined;
    },
  };
}

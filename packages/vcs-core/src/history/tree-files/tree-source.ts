/**
 * The pieces `createTreeFilesApi` and `createOverlayTreeFilesApi` share: a source peeled to its
 * tree, and a ranged read of a blob. Internal to this folder (not exported by its index).
 */
import type { ReadOptions } from "@statewalker/vcs-utils/files";
import type { ObjectId } from "../../common/index.js";
import type { History } from "../history.js";
import { TreeSourceError } from "./tree-files-errors.js";

/** The stores a tree view reads: objects, and refs when its source is a ref name. */
export type TreeFilesHistory = Pick<History, "blobs" | "trees" | "commits" | "tags"> &
  Partial<Pick<History, "refs">>;

const FULL_ID = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;
/** Longest tag chain followed (git's `deref_tag` has no limit; a cycle is impossible by hash) */
const MAX_PEEL = 64;

export function errnoError(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

/** Peels a source to its tree (and the commit it went through), as git's `peel_to_type`. */
export async function resolveTreeSource(
  history: TreeFilesHistory,
  source: string,
): Promise<{ treeId: ObjectId; commitId?: ObjectId; lastModified?: number }> {
  let id: ObjectId;
  if (FULL_ID.test(source)) {
    id = source.toLowerCase();
  } else {
    const ref = history.refs ? await history.refs.resolve(source) : undefined;
    if (!ref?.objectId) {
      throw new TreeSourceError(source, "missing", `${source} does not resolve to an object`);
    }
    id = ref.objectId;
  }
  let commitId: ObjectId | undefined;
  let lastModified: number | undefined;
  for (let depth = 0; depth < MAX_PEEL; depth++) {
    if (await history.trees.has(id)) return { treeId: id, commitId, lastModified };
    if (await history.commits.has(id)) {
      const commit = await history.commits.load(id);
      if (!commit) break;
      commitId = id;
      lastModified = commit.committer.timestamp * 1000;
      id = commit.tree;
      continue;
    }
    if (await history.tags.has(id)) {
      const tag = await history.tags.load(id);
      if (!tag) break;
      id = tag.object;
      continue;
    }
    if (await history.blobs.has(id)) {
      throw new TreeSourceError(source, "blob", `${source} names a blob (${id}), not a tree`);
    }
    throw new TreeSourceError(source, "missing", `${source}: object ${id} is missing`);
  }
  throw new TreeSourceError(source, "unknown", `${source}: cannot peel ${id} to a tree`);
}

/** The bytes of blob `id` from `options.start`, at most `options.length` of them, streamed. */
export async function* readBlobRange(
  blobs: TreeFilesHistory["blobs"],
  id: ObjectId,
  path: string,
  options: ReadOptions,
): AsyncGenerator<Uint8Array> {
  const start = Math.max(0, options.start ?? 0);
  let remaining = options.length ?? Number.POSITIVE_INFINITY;
  if (remaining <= 0) return;
  const content = await blobs.load(id);
  if (!content) throw errnoError("EIO", `blob ${id} of '${path}' is missing`);
  const it = content[Symbol.asyncIterator]();
  let pos = 0;
  try {
    while (remaining > 0) {
      options.signal?.throwIfAborted();
      const step = await it.next();
      if (step.done) return;
      const chunk = step.value;
      const end = pos + chunk.length;
      if (end > start) {
        let part = chunk.subarray(Math.max(0, start - pos));
        if (part.length > remaining) part = part.subarray(0, remaining);
        remaining -= part.length;
        if (part.length > 0) yield part;
      }
      pos = end;
    }
  } finally {
    // stop the store's read (a packed blob's inflater) at the range's end
    await it.return?.();
  }
}

/**
 * Stores what a FilesApi holds as a git tree: the tree `git add -A && git write-tree` gives
 * for the same files on disk.
 */
import type { ObjectId, TreeEntry } from "@statewalker/vcs-core";
import { type FilesApi, joinPath, type PosixFilesApi } from "@statewalker/vcs-utils/files";
import type { ImageHistory } from "./image-history.js";

const TREE = 0o040000;
const REGULAR = 0o100644;
const EXECUTABLE = 0o100755;
const SYMLINK = 0o120000;

/** Options of {@link storeFilesAsTree}. */
export interface StoreFilesOptions {
  /** The directory of `files` that becomes the tree's root. Default `/`. */
  root?: string;
  /**
   * Called for every entry before it is stored, with its path below `root` (`/a/b`), its
   * git mode and, for a regular file, its size: throw to refuse the files.
   */
  check?(path: string, mode: number, size: number | undefined): void;
}

/**
 * Stores the files below `root` as a tree and gives its id, as `git add -A && git write-tree`
 * would over the same files: a regular file is a blob of mode 100644, or 100755 when the
 * FilesApi's `lstat` reports the owner's execute bit; a symbolic link (where `lstat` and
 * `readlink` exist) is a 120000 entry whose blob is the target; an empty directory is left
 * out, as git stores none. A FilesApi without `lstat` gives regular files only. Contents are
 * streamed into the blob store, never held whole.
 *
 * @example
 * ```typescript
 * const tree = await storeFilesAsTree(history, files);
 * ```
 */
export async function storeFilesAsTree(
  history: Pick<ImageHistory, "blobs" | "trees">,
  files: FilesApi,
  options: StoreFilesOptions = {},
): Promise<ObjectId> {
  const root = options.root ?? "/";
  const tree = await storeDirectory(history, files as PosixFilesApi, root, "", options);
  return tree ?? history.trees.getEmptyTreeId();
}

async function storeDirectory(
  history: Pick<ImageHistory, "blobs" | "trees">,
  files: PosixFilesApi,
  dir: string,
  relative: string,
  options: StoreFilesOptions,
): Promise<ObjectId | undefined> {
  const entries: TreeEntry[] = [];
  for (const { name, kind: listed } of await directEntries(files, dir)) {
    const path = joinPath(dir, name);
    const below = `${relative}/${name}`;
    const kind = listed ?? (files.lstat ? await files.lstat(path) : await files.stats(path))?.kind;
    if (kind === "directory") {
      options.check?.(below, TREE, undefined);
      const id = await storeDirectory(history, files, path, below, options);
      if (id !== undefined) entries.push({ name, mode: TREE, id });
      continue;
    }
    const stats = files.lstat ? await files.lstat(path) : undefined;
    if (stats?.kind === "symlink" && files.readlink) {
      const target = (await files.readlink(path)) ?? new Uint8Array(0);
      options.check?.(below, SYMLINK, target.length);
      entries.push({ name, mode: SYMLINK, id: await history.blobs.store([target]) });
      continue;
    }
    if (stats && stats.kind !== "file") continue;
    const mode = stats?.mode !== undefined && stats.mode & 0o100 ? EXECUTABLE : REGULAR;
    options.check?.(below, mode, stats?.size ?? (await files.stats(path))?.size);
    entries.push({ name, mode, id: await history.blobs.store(files.read(path)) });
  }
  if (entries.length === 0) return undefined;
  return history.trees.store(entries);
}

/** The direct entries of a directory: `listKinds` where the FilesApi has it, else `list`. */
async function directEntries(
  files: PosixFilesApi,
  dir: string,
): Promise<Array<{ name: string; kind?: string }>> {
  if (files.listKinds) return files.listKinds(dir);
  const out: Array<{ name: string; kind?: string }> = [];
  for await (const info of files.list(dir)) out.push({ name: info.name, kind: info.kind });
  return out;
}

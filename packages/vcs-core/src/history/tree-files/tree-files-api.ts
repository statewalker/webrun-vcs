/**
 * A read-only `PosixFilesApi` over a git tree: the files are the tree's entries, read through
 * the object store with no checkout and no worktree.
 */
import { OrderedMap } from "@statewalker/vcs-utils";
import {
  BeyondSymlinkError,
  type DirectoryEntry,
  type FileInfo,
  type FileStats,
  type LinkStats,
  type ListOptions,
  normalizePath,
  type PosixFilesApi,
  type ReadOptions,
} from "@statewalker/vcs-utils/files";
import type { ObjectId } from "../../common/index.js";
import type { History } from "../history.js";
import type { TreeEntry } from "../trees/index.js";
import { ReadOnlyFilesError, TreeSourceError } from "./tree-files-errors.js";

/** The stores a tree view reads: objects, and refs when its source is a ref name. */
export type TreeFilesHistory = Pick<History, "blobs" | "trees" | "commits" | "tags"> &
  Partial<Pick<History, "refs">>;

/** Options of {@link createTreeFilesApi}. */
export interface TreeFilesApiOptions {
  /**
   * What the view shows: a tree id, a commit id, an annotated tag id (peeled, tag chains
   * included) or a ref name the history's refs resolve (`refs/heads/main`, `HEAD`). It is
   * resolved once, when the view is created: the view never follows the ref later.
   */
  tree: string;
  /**
   * How many directories keep their entries in memory (least recently used dropped first).
   * Default 256.
   */
  cacheSize?: number;
}

/** A read-only FilesApi over one tree (see {@link createTreeFilesApi}). */
export interface TreeFilesApi extends PosixFilesApi {
  /** The tree the view shows */
  readonly treeId: ObjectId;
  /** The commit the source resolved through, when it named a commit or a tag of one */
  readonly commitId?: ObjectId;
  /**
   * The modification time every entry reports, in milliseconds: that commit's committer
   * time; undefined when the source named a tree (or a tag of one)
   */
  readonly lastModified?: number;
  lstat(path: string): Promise<LinkStats | undefined>;
  listKinds(path: string): Promise<DirectoryEntry[]>;
  readlink(path: string): Promise<Uint8Array | undefined>;
  /** Refused: {@link ReadOnlyFilesError} */
  createExclusive(
    path: string,
    content: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
  ): Promise<boolean>;
  /** Refused: {@link ReadOnlyFilesError} */
  append(path: string, content: Iterable<Uint8Array> | AsyncIterable<Uint8Array>): Promise<void>;
  /** Refused: {@link ReadOnlyFilesError} */
  touch(path: string, mtimeMs?: number): Promise<boolean>;
  /** Refused: {@link ReadOnlyFilesError} */
  chmod(path: string, mode: number): Promise<void>;
  /** Refused: {@link ReadOnlyFilesError} */
  symlink(target: Uint8Array, path: string): Promise<void>;
  /** Refused: {@link ReadOnlyFilesError} */
  rmdir(path: string): Promise<boolean>;
}

const TYPE_MASK = 0o170000;
const TREE = 0o040000;
const SYMLINK = 0o120000;
const GITLINK = 0o160000;
const FULL_ID = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;
/** Longest tag chain followed (git's `deref_tag` has no limit; a cycle is impossible by hash) */
const MAX_PEEL = 64;

type TreeNode = { name: string; mode: number; id: ObjectId };
type Directory = { entries: readonly TreeEntry[]; byName: Map<string, TreeEntry> };

function isTree(mode: number): boolean {
  return (mode & TYPE_MASK) === TREE;
}
function isSymlink(mode: number): boolean {
  return (mode & TYPE_MASK) === SYMLINK;
}
function isGitlink(mode: number): boolean {
  return (mode & TYPE_MASK) === GITLINK;
}
/** A gitlink is an empty directory, as `git checkout` leaves an uninitialised submodule. */
function isDirectoryLike(mode: number): boolean {
  return isTree(mode) || isGitlink(mode);
}

function errnoError(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

/**
 * A read-only FilesApi whose files are the entries of a git tree, read through the object
 * store (no checkout, no worktree). The source (a tree, commit or annotated tag id, or a ref
 * name) is resolved once, when the view is created: the view is pinned.
 *
 * - `list` (recursive too), `listKinds`, `stats`, `lstat`, `exists`, `read` (with `start` and
 *   `length`) and `readlink` read the tree. A subtree is read only when a path reaches it, and
 *   blob content streams from the store: a ranged read stops pulling the content at the
 *   range's end.
 * - A 120000 entry is a symbolic link whose target is its blob's bytes; its `lstat` kind is
 *   `symlink`, `stats` and `list` report a file of the target's size, `read` yields nothing.
 * - `lstat`'s `mode` is the entry's git mode (100644, 100755, 120000, 040000, 160000).
 * - A gitlink (160000) is an empty directory, as `git checkout` leaves an uninitialised
 *   submodule.
 * - Names that are not UTF-8 are given as `decodeGitPath`'s escapes, as the tree store reads them.
 * - Every entry's `lastModified` is the commit's committer time when the source named a commit
 *   or a tag of one; else undefined (`lstat` reports 0).
 * - In a partial clone, `list` and `stats` fetch nothing (a blob the store lacks is reported
 *   without a size); `read`, `readlink` and `lstat` (whose `size` is required) of such a file
 *   fetch its blob through the store's lazy fetch.
 * - Every write method rejects with {@link ReadOnlyFilesError} and writes nothing.
 *
 * Throws {@link TreeSourceError} when the source names no tree (a blob, a missing object, a ref
 * that does not resolve).
 *
 * @example
 * ```typescript
 * const files = await createTreeFilesApi(history, { tree: "refs/heads/main" });
 * for await (const info of files.list("/src", { recursive: true })) console.log(info.path);
 * const text = await readText(files, "/README.md");
 * ```
 */
export async function createTreeFilesApi(
  history: TreeFilesHistory,
  options: TreeFilesApiOptions,
): Promise<TreeFilesApi> {
  const { treeId, commitId, lastModified } = await resolveTreeSource(history, options.tree);
  return new TreeFilesApiImpl(
    history,
    treeId,
    commitId,
    lastModified,
    Math.max(1, options.cacheSize ?? 256),
  );
}

/** Peels a source to its tree (and the commit it went through), as git's `peel_to_type`. */
async function resolveTreeSource(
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

class TreeFilesApiImpl implements TreeFilesApi {
  readonly refusesBeyondLinks = true;
  readonly pathSeparators = "/";
  private readonly directories = new OrderedMap<ObjectId, Promise<Directory>>();
  private readonly root: TreeNode;

  constructor(
    private readonly history: TreeFilesHistory,
    readonly treeId: ObjectId,
    readonly commitId: ObjectId | undefined,
    readonly lastModified: number | undefined,
    private readonly cacheSize: number,
  ) {
    this.root = { name: "", mode: TREE, id: treeId };
  }

  // ---- reads ----

  async *read(path: string, options: ReadOptions = {}): AsyncIterable<Uint8Array> {
    const node = await this.locate(path);
    if (!node) throw errnoError("ENOENT", `no such file, read '${path}'`);
    if (isDirectoryLike(node.mode)) throw errnoError("EISDIR", `is a directory, read '${path}'`);
    if (isSymlink(node.mode)) return;
    const start = Math.max(0, options.start ?? 0);
    let remaining = options.length ?? Number.POSITIVE_INFINITY;
    if (remaining <= 0) return;
    const content = await this.history.blobs.load(node.id);
    if (!content) throw errnoError("EIO", `blob ${node.id} of '${path}' is missing`);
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

  async *list(path: string, options: ListOptions = {}): AsyncIterable<FileInfo> {
    const node = await this.locate(path);
    if (!node || !isTree(node.mode)) return;
    yield* this.walk(node.id, normalizePath(path), options.recursive === true, options.after);
  }

  private async *walk(
    treeId: ObjectId,
    dirPath: string,
    recursive: boolean,
    after: string | undefined,
  ): AsyncGenerator<FileInfo> {
    const dir = await this.directory(treeId);
    for (const entry of dir.entries) {
      const path = dirPath === "/" ? `/${entry.name}` : `${dirPath}/${entry.name}`;
      if (after === undefined || path > after) {
        const info: FileInfo = {
          name: entry.name,
          path,
          kind: isDirectoryLike(entry.mode) ? "directory" : "file",
        };
        if (!isDirectoryLike(entry.mode)) {
          const size = await this.sizeOf(entry.id, false);
          if (size !== undefined) info.size = size;
        }
        if (this.lastModified !== undefined) info.lastModified = this.lastModified;
        yield info;
      }
      if (recursive && isTree(entry.mode)) yield* this.walk(entry.id, path, true, after);
    }
  }

  async listKinds(path: string): Promise<DirectoryEntry[]> {
    const node = await this.locate(path);
    if (!node || !isTree(node.mode)) return [];
    const dir = await this.directory(node.id);
    return dir.entries.map((entry) => ({
      name: entry.name,
      kind: isDirectoryLike(entry.mode) ? "directory" : isSymlink(entry.mode) ? "symlink" : "file",
    }));
  }

  async stats(path: string): Promise<FileStats | undefined> {
    const node = await this.locate(path);
    if (!node) return undefined;
    const stats: FileStats = isDirectoryLike(node.mode) ? { kind: "directory" } : { kind: "file" };
    if (stats.kind === "file") {
      const size = await this.sizeOf(node.id, false);
      if (size !== undefined) stats.size = size;
    }
    if (this.lastModified !== undefined) stats.lastModified = this.lastModified;
    return stats;
  }

  async lstat(path: string): Promise<LinkStats | undefined> {
    const node = await this.locate(path);
    if (!node) return undefined;
    const kind = isDirectoryLike(node.mode)
      ? "directory"
      : isSymlink(node.mode)
        ? "symlink"
        : "file";
    return {
      kind,
      size: kind === "directory" ? 0 : await this.requiredSize(node, path),
      lastModified: this.lastModified ?? 0,
      mode: node.mode,
    };
  }

  async exists(path: string): Promise<boolean> {
    try {
      return (await this.locate(path)) !== undefined;
    } catch (error) {
      if (error instanceof BeyondSymlinkError) return false;
      throw error;
    }
  }

  async readlink(path: string): Promise<Uint8Array | undefined> {
    const node = await this.locate(path);
    if (!node || !isSymlink(node.mode)) return undefined;
    const content = await this.history.blobs.load(node.id);
    if (!content) throw errnoError("EIO", `blob ${node.id} of '${path}' is missing`);
    const chunks: Uint8Array[] = [];
    let length = 0;
    for await (const chunk of content) {
      chunks.push(chunk);
      length += chunk.length;
    }
    const target = new Uint8Array(length);
    let at = 0;
    for (const chunk of chunks) {
      target.set(chunk, at);
      at += chunk.length;
    }
    return target;
  }

  // ---- writes: all refused ----

  async write(path: string): Promise<void> {
    throw new ReadOnlyFilesError("write", path);
  }
  async mkdir(path: string): Promise<void> {
    throw new ReadOnlyFilesError("mkdir", path);
  }
  async remove(path: string): Promise<boolean> {
    throw new ReadOnlyFilesError("remove", path);
  }
  async move(source: string): Promise<boolean> {
    throw new ReadOnlyFilesError("move", source);
  }
  async copy(source: string): Promise<boolean> {
    throw new ReadOnlyFilesError("copy", source);
  }
  async createExclusive(path: string): Promise<boolean> {
    throw new ReadOnlyFilesError("createExclusive", path);
  }
  async append(path: string): Promise<void> {
    throw new ReadOnlyFilesError("append", path);
  }
  async touch(path: string): Promise<boolean> {
    throw new ReadOnlyFilesError("touch", path);
  }
  async chmod(path: string): Promise<void> {
    throw new ReadOnlyFilesError("chmod", path);
  }
  async symlink(_target: Uint8Array, path: string): Promise<void> {
    throw new ReadOnlyFilesError("symlink", path);
  }
  async rmdir(path: string): Promise<boolean> {
    throw new ReadOnlyFilesError("rmdir", path);
  }

  // ---- tree walk ----

  /**
   * The entry at `path` (the root tree for `/`), reading only the trees on the way; undefined
   * when nothing is there (a component missing, or a file or gitlink on the way). A symbolic
   * link on the way throws `BeyondSymlinkError`, as the PosixFilesApi contract asks.
   */
  private async locate(path: string): Promise<TreeNode | undefined> {
    const names = normalizePath(path)
      .split("/")
      .filter((name) => name.length > 0);
    let node: TreeNode = this.root;
    let walked = "";
    for (const name of names) {
      if (isSymlink(node.mode)) throw new BeyondSymlinkError(normalizePath(path), walked);
      if (!isTree(node.mode)) return undefined;
      const entry = (await this.directory(node.id)).byName.get(name);
      if (!entry) return undefined;
      node = entry;
      walked = `${walked}/${name}`;
    }
    return node;
  }

  private directory(treeId: ObjectId): Promise<Directory> {
    const cached = this.directories.touch(treeId);
    if (cached) return cached;
    const loading = this.loadDirectory(treeId);
    loading.catch(() => this.directories.delete(treeId));
    this.directories.set(treeId, loading);
    while (this.directories.size > this.cacheSize) this.directories.deleteOldest();
    return loading;
  }

  private async loadDirectory(treeId: ObjectId): Promise<Directory> {
    const trees = this.history.trees;
    let entries: readonly TreeEntry[] | undefined = await trees.entries?.(treeId);
    if (!entries) {
      const loaded = await trees.load(treeId);
      if (!loaded) throw errnoError("EIO", `tree ${treeId} is missing`);
      const list: TreeEntry[] = [];
      for await (const entry of loaded) list.push(entry);
      entries = list;
    }
    const byName = new Map<string, TreeEntry>();
    for (const entry of entries) byName.set(entry.name, entry);
    return { entries, byName };
  }

  /**
   * A blob's size from its header. With `fetch` false, a blob a partial clone lacks gives
   * undefined rather than being fetched (`has` never fetches).
   */
  private async sizeOf(id: ObjectId, fetch: boolean): Promise<number | undefined> {
    const blobs = this.history.blobs;
    if (!fetch && blobs.mayFetch?.() && !(await blobs.has(id))) return undefined;
    const size = await blobs.size(id);
    return size < 0 ? undefined : size;
  }

  private async requiredSize(node: TreeNode, path: string): Promise<number> {
    const size = await this.sizeOf(node.id, true);
    if (size === undefined) throw errnoError("EIO", `blob ${node.id} of '${path}' is missing`);
    return size;
  }
}

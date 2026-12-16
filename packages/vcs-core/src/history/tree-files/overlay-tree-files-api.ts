/**
 * A read-write `FilesApi` over a git tree: writes and removals stay in an overlay over the tree
 * until `commit()` stores them as a new tree. No index, no worktree.
 */
import {
  BeyondSymlinkError,
  type DirectoryEntry,
  type FileInfo,
  type FileStats,
  isBeyondSymlinkError,
  type LinkStats,
  type ListOptions,
  normalizePath,
  type PosixFilesApi,
  type ReadOptions,
} from "@statewalker/vcs-utils/files";
import type { ObjectId } from "../../common/index.js";
import { compareTreeEntries, editTree, type TreeEdit, type TreeEntry } from "../trees/index.js";
import {
  errnoError,
  readBlobRange,
  resolveTreeSource,
  type TreeFilesHistory,
} from "./tree-source.js";

/** Options of {@link createOverlayTreeFilesApi}. */
export interface OverlayTreeFilesApiOptions {
  /**
   * The base: a tree id, a commit id, an annotated tag id (peeled) or a ref name, resolved
   * once, when the view is created. Default: the empty tree.
   */
  tree?: string;
}

/** A FilesApi over a tree with its writes kept aside (see {@link createOverlayTreeFilesApi}). */
export interface OverlayTreeFilesApi extends PosixFilesApi {
  /** The tree the overlay is over: the source's tree, then the last `commit()`'s */
  readonly baseTreeId: ObjectId;
  append(path: string, content: Iterable<Uint8Array> | AsyncIterable<Uint8Array>): Promise<void>;
  createExclusive(
    path: string,
    content: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
  ): Promise<boolean>;
  /**
   * The overlay stored as a tree over the base (through `editTree`: only the trees on changed
   * paths are stored), which becomes the new base, the overlay emptied. Gives the base back,
   * storing nothing, when nothing changed.
   */
  commit(): Promise<ObjectId>;
  /**
   * The entry itself: `kind` and `size` (of the file, of the link's target, 0 for a
   * directory), `mode` its git mode (100644, 100755, 120000, 040000, 160000), `lastModified` 0
   */
  lstat(path: string): Promise<LinkStats | undefined>;
  /** The target of the symbolic link at `path`; undefined for anything else */
  readlink(path: string): Promise<Uint8Array | undefined>;
  /**
   * A symbolic link (a 120000 entry whose blob is `target`), its parent directories made; an
   * entry already at `path` is refused (EEXIST)
   */
  symlink(target: Uint8Array, path: string): Promise<void>;
  /**
   * A regular file becomes 100755 when `mode` has the owner's execute bit, else 100644 (git's
   * `ce_permissions`); a directory or gitlink is left as it is (git stores no directory mode);
   * a symbolic link is refused (EPERM), a missing path too (ENOENT)
   */
  chmod(path: string, mode: number): Promise<void>;
  /** The entries of a directory with their kinds, in git's tree order */
  listKinds(path: string): Promise<DirectoryEntry[]>;
}

const TYPE_MASK = 0o170000;
const TREE = 0o040000;
const SYMLINK = 0o120000;
const GITLINK = 0o160000;
const REGULAR = 0o100644;
const EXECUTABLE = 0o100755;

/** A directory of the overlay: the base tree it shows (none: it hides any), and its changes. */
interface Dir {
  base: ObjectId | undefined;
  children: Map<string, Node>;
}
/** A changed name: a file (any non-tree entry), a directory, or removed. */
type Node =
  | { kind: "leaf"; mode: number; id: ObjectId }
  | { kind: "dir"; dir: Dir }
  | { kind: "removed" };

/** What a path shows: a non-tree entry, or a directory (its overlay node and its base tree). */
type Found =
  | { kind: "leaf"; mode: number; id: ObjectId }
  | { kind: "dir"; dir: Dir | undefined; tree: ObjectId | undefined };

const isGitlink = (mode: number) => (mode & TYPE_MASK) === GITLINK;
const isSymlink = (mode: number) => (mode & TYPE_MASK) === SYMLINK;

/**
 * A FilesApi over a tree whose writes stay in memory, beside the tree, until `commit()`
 * stores them as a new tree (the writable twin of `createTreeFilesApi`). No index and no
 * worktree are involved: `commit()` gives the tree id `git add -A && git write-tree` gives
 * after the same operations on a checkout.
 *
 * - Reads (`read` with a range, `stats`, `exists`, `list`, recursive too) show the overlay over
 *   the base, reading only the base trees a path reaches.
 * - `write` stores the content as a blob at once; the overlay keeps its id. A file overwritten
 *   keeps its mode (an executable stays one); a new file is 100644.
 * - The last write wins, as in a tree: a file written under a file's path turns that file into
 *   a directory, a file written over a directory replaces it.
 * - `remove`, `move` and `copy` take files and whole directories; a directory moved or copied
 *   is only its tree id, no bytes are read.
 * - `mkdir` makes a directory shown until the commit, which, as git, stores no empty one.
 * - A gitlink of the base reads as an empty directory and a symbolic link as a file with no
 *   content (as `createTreeFilesApi`); both are kept as they are.
 * - The POSIX members follow git's index: `chmod` sets or clears the executable bit of a
 *   regular file (100755 or 100644), `symlink` writes a 120000 entry, `lstat` and `readlink`
 *   read entries without following links. A write over a link replaces it with a regular file
 *   (as a write through a new file renamed into place does). A path beneath a link is refused
 *   with `BeyondSymlinkError` (`exists` answers false), as the `PosixFilesApi` contract asks.
 *
 * @example
 * ```typescript
 * const files = await createOverlayTreeFilesApi(history, { tree: "refs/heads/main" });
 * await files.write("/state/step.json", [bytes]);
 * await files.remove("/tmp");
 * const tree = await files.commit(); // then a commit object of that tree, and a ref update
 * ```
 */
export async function createOverlayTreeFilesApi(
  history: TreeFilesHistory,
  options: OverlayTreeFilesApiOptions = {},
): Promise<OverlayTreeFilesApi> {
  const base =
    options.tree === undefined
      ? history.trees.getEmptyTreeId()
      : (await resolveTreeSource(history, options.tree)).treeId;
  return new OverlayTreeFilesApiImpl(history, base);
}

class OverlayTreeFilesApiImpl implements OverlayTreeFilesApi {
  readonly refusesBeyondLinks = true;
  readonly pathSeparators = "/";
  private root: Dir;
  private readonly baseDirs = new Map<ObjectId, Promise<Map<string, TreeEntry>>>();

  constructor(
    private readonly history: TreeFilesHistory,
    private base: ObjectId,
  ) {
    this.root = { base, children: new Map() };
  }

  get baseTreeId(): ObjectId {
    return this.base;
  }

  // ---- reads ----

  async *read(path: string, options: ReadOptions = {}): AsyncIterable<Uint8Array> {
    const found = await this.find(path);
    if (!found) throw errnoError("ENOENT", `no such file, read '${path}'`);
    if (found.kind === "dir" || isGitlink(found.mode)) {
      throw errnoError("EISDIR", `is a directory, read '${path}'`);
    }
    if (isSymlink(found.mode)) return;
    yield* readBlobRange(this.history.blobs, found.id, path, options);
  }

  async stats(path: string): Promise<FileStats | undefined> {
    const found = await this.find(path);
    if (!found) return undefined;
    if (found.kind === "dir" || isGitlink(found.mode)) return { kind: "directory" };
    return this.fileStats(found.id);
  }

  async exists(path: string): Promise<boolean> {
    try {
      return (await this.find(path)) !== undefined;
    } catch (error) {
      if (isBeyondSymlinkError(error)) return false;
      throw error;
    }
  }

  async lstat(path: string): Promise<LinkStats | undefined> {
    const found = await this.find(path);
    if (!found) return undefined;
    if (found.kind === "dir") return { kind: "directory", size: 0, lastModified: 0, mode: TREE };
    if (isGitlink(found.mode)) {
      return { kind: "directory", size: 0, lastModified: 0, mode: found.mode };
    }
    const size = await this.history.blobs.size(found.id);
    if (size < 0) throw errnoError("EIO", `blob ${found.id} of '${path}' is missing`);
    return {
      kind: isSymlink(found.mode) ? "symlink" : "file",
      size,
      lastModified: 0,
      mode: found.mode,
    };
  }

  async readlink(path: string): Promise<Uint8Array | undefined> {
    const found = await this.find(path);
    if (found?.kind !== "leaf" || !isSymlink(found.mode)) return undefined;
    const chunks: Uint8Array[] = [];
    let length = 0;
    for await (const chunk of readBlobRange(this.history.blobs, found.id, path, {})) {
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

  async listKinds(path: string): Promise<DirectoryEntry[]> {
    const found = await this.find(path);
    if (found?.kind !== "dir") return [];
    return (await this.children(found)).map(([name, child]) => ({
      name,
      kind:
        child.kind === "dir" || isGitlink(child.mode)
          ? "directory"
          : isSymlink(child.mode)
            ? "symlink"
            : "file",
    }));
  }

  async *list(path: string, options: ListOptions = {}): AsyncIterable<FileInfo> {
    const found = await this.find(path);
    if (found?.kind !== "dir") return;
    yield* this.walk(found, normalizePath(path), options.recursive === true, options.after);
  }

  private async *walk(
    at: Extract<Found, { kind: "dir" }>,
    dirPath: string,
    recursive: boolean,
    after: string | undefined,
  ): AsyncGenerator<FileInfo> {
    for (const [name, child] of await this.children(at)) {
      const path = dirPath === "/" ? `/${name}` : `${dirPath}/${name}`;
      const isDir = child.kind === "dir" || isGitlink(child.mode);
      if (after === undefined || path > after) {
        yield isDir
          ? { name, path, kind: "directory" }
          : { name, path, ...(await this.fileStats((child as { id: ObjectId }).id)) };
      }
      if (recursive && child.kind === "dir") yield* this.walk(child, path, true, after);
    }
  }

  /** A directory's entries, the overlay over its base, in git's tree order. */
  private async children(at: Extract<Found, { kind: "dir" }>): Promise<Array<[string, Found]>> {
    const merged = new Map<string, Found>();
    if (at.tree !== undefined) {
      for (const [name, e] of await this.baseDir(at.tree)) merged.set(name, foundOf(e));
    }
    for (const [name, node] of at.dir?.children ?? []) {
      if (node.kind === "removed") merged.delete(name);
      else if (node.kind === "leaf") merged.set(name, node);
      else merged.set(name, { kind: "dir", dir: node.dir, tree: node.dir.base });
    }
    const mode = (f: Found) => (f.kind === "dir" ? TREE : f.mode);
    return [...merged].sort(([a, fa], [b, fb]) =>
      compareTreeEntries({ name: a, mode: mode(fa) }, { name: b, mode: mode(fb) }),
    );
  }

  private async fileStats(id: ObjectId): Promise<FileStats> {
    const size = await this.history.blobs.size(id);
    return size < 0 ? { kind: "file" } : { kind: "file", size };
  }

  // ---- writes ----

  async write(path: string, content: Iterable<Uint8Array> | AsyncIterable<Uint8Array>) {
    const names = namesOf(path, "write");
    const old = await this.find(path);
    const id = await this.history.blobs.store(content);
    // a link is replaced (never written through), a gitlink or directory too
    const mode =
      old?.kind === "leaf" && !isGitlink(old.mode) && !isSymlink(old.mode) ? old.mode : REGULAR;
    const parent = await this.openDir(names.slice(0, -1));
    parent.children.set(names[names.length - 1], { kind: "leaf", mode, id });
  }

  async append(path: string, content: Iterable<Uint8Array> | AsyncIterable<Uint8Array>) {
    const old = await this.find(path);
    const history = this.history;
    async function* joined(): AsyncGenerator<Uint8Array> {
      if (old?.kind === "leaf" && !isGitlink(old.mode) && !isSymlink(old.mode)) {
        yield* readBlobRange(history.blobs, old.id, path, {});
      }
      yield* content;
    }
    await this.write(path, joined());
  }

  async createExclusive(
    path: string,
    content: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
  ): Promise<boolean> {
    if (await this.exists(path)) return false;
    await this.write(path, content);
    return true;
  }

  async symlink(target: Uint8Array, path: string): Promise<void> {
    const names = namesOf(path, "symlink");
    if (await this.find(path)) throw errnoError("EEXIST", `file already exists, symlink '${path}'`);
    await this.guardParent(path, names);
    const id = await this.history.blobs.store([target]);
    const parent = await this.openDir(names.slice(0, -1));
    parent.children.set(names[names.length - 1], { kind: "leaf", mode: SYMLINK, id });
  }

  async chmod(path: string, mode: number): Promise<void> {
    const names = namesOf(path, "chmod", true);
    const found = await this.find(path);
    if (!found) throw errnoError("ENOENT", `no such file or directory, chmod '${path}'`);
    if (found.kind === "dir" || isGitlink(found.mode)) return;
    if (isSymlink(found.mode)) {
      throw errnoError("EPERM", `operation not permitted on a symbolic link, chmod '${path}'`);
    }
    const next = mode & 0o100 ? EXECUTABLE : REGULAR;
    if (next === found.mode) return;
    const parent = await this.openDir(names.slice(0, -1));
    parent.children.set(names[names.length - 1], { kind: "leaf", mode: next, id: found.id });
  }

  /** Refuses a path whose parent is a symbolic link (a link further up makes `find` throw). */
  private async guardParent(path: string, names: string[]): Promise<void> {
    if (names.length < 2) return;
    const parentPath = `/${names.slice(0, -1).join("/")}`;
    const parent = await this.find(parentPath);
    if (parent?.kind === "leaf" && isSymlink(parent.mode)) {
      throw new BeyondSymlinkError(normalizePath(path), parentPath);
    }
  }

  /**
   * A directory at `path`, its parents made; nothing for a directory or a gitlink already
   * there (as `mkdir -p`). A file at the path is refused (EEXIST), one on the way too (ENOTDIR).
   */
  async mkdir(path: string): Promise<void> {
    const names = namesOf(path, "mkdir", true);
    for (let i = 1; i <= names.length; i++) {
      const found = await this.find(`/${names.slice(0, i).join("/")}`);
      if (!found) break;
      if (found.kind === "dir") continue;
      if (i === names.length && isGitlink(found.mode)) return;
      if (i < names.length && isSymlink(found.mode)) {
        throw new BeyondSymlinkError(normalizePath(path), `/${names.slice(0, i).join("/")}`);
      }
      throw i === names.length
        ? errnoError("EEXIST", `file already exists, mkdir '${path}'`)
        : errnoError("ENOTDIR", `not a directory, mkdir '${path}'`);
    }
    await this.openDir(names);
  }

  async remove(path: string): Promise<boolean> {
    const names = namesOf(path, "remove", true);
    if (!(await this.find(path))) return false;
    if (names.length === 0) {
      this.root = { base: undefined, children: new Map() };
      return true;
    }
    const parent = await this.openDir(names.slice(0, -1));
    parent.children.set(names[names.length - 1], { kind: "removed" });
    return true;
  }

  async move(source: string, target: string): Promise<boolean> {
    const node = await this.nodeAt(source, target, "move");
    if (!node) return false;
    await this.remove(source);
    await this.place(target, node);
    return true;
  }

  async copy(source: string, target: string): Promise<boolean> {
    const node = await this.nodeAt(source, target, "copy");
    if (!node) return false;
    await this.place(target, node);
    return true;
  }

  async commit(): Promise<ObjectId> {
    const edits: TreeEdit[] = [];
    await this.collect(this.root, "", edits);
    const tree = await editTree(this.history.trees, this.root.base, edits);
    this.base = tree;
    this.root = { base: tree, children: new Map() };
    return tree;
  }

  // ---- the overlay ----

  /** The overlay's changes under `dir` as edits of the base, in the order they apply. */
  private async collect(dir: Dir, prefix: string, edits: TreeEdit[]): Promise<void> {
    for (const [name, node] of dir.children) {
      const path = prefix + name;
      if (node.kind === "leaf") edits.push({ path, mode: node.mode, id: node.id });
      else if (node.kind === "removed") edits.push({ path, remove: true, recursive: true });
      else {
        const below = dir.base === undefined ? undefined : (await this.baseDir(dir.base)).get(name);
        const same = below?.mode === TREE && below.id === node.dir.base;
        if (!same) {
          // a directory of another origin (new, copied, or over a file): its tree replaces
          edits.push({ path, remove: true, recursive: true });
          if (node.dir.base !== undefined) edits.push({ path, mode: TREE, id: node.dir.base });
        }
        await this.collect(node.dir, `${path}/`, edits);
      }
    }
  }

  /** What `path` shows, reading only the base trees on the way; undefined when nothing. */
  private async find(path: string): Promise<Found | undefined> {
    let at: Found = { kind: "dir", dir: this.root, tree: this.root.base };
    let walked = "";
    for (const name of namesOf(path, "find", true)) {
      if (at.kind !== "dir") {
        if (isSymlink(at.mode)) throw new BeyondSymlinkError(normalizePath(path), walked);
        return undefined;
      }
      walked = `${walked}/${name}`;
      const node: Node | undefined = at.dir?.children.get(name);
      if (node) {
        if (node.kind === "removed") return undefined;
        at = node.kind === "leaf" ? node : { kind: "dir", dir: node.dir, tree: node.dir.base };
        continue;
      }
      const entry = at.tree === undefined ? undefined : (await this.baseDir(at.tree)).get(name);
      if (!entry) return undefined;
      at = foundOf(entry);
    }
    return at;
  }

  /** The overlay directory at `names`, made on the way (a file there replaced). */
  private async openDir(names: string[]): Promise<Dir> {
    let dir = this.root;
    for (const name of names) {
      const node = dir.children.get(name);
      if (node?.kind === "dir") {
        dir = node.dir;
        continue;
      }
      let base: ObjectId | undefined;
      if (!node && dir.base !== undefined) {
        const entry = (await this.baseDir(dir.base)).get(name);
        if (entry?.mode === TREE) base = entry.id;
      }
      const next: Dir = { base, children: new Map() };
      dir.children.set(name, { kind: "dir", dir: next });
      dir = next;
    }
    return dir;
  }

  /** What `source` holds as a node of its own, for a move or a copy to `target`. */
  private async nodeAt(source: string, target: string, op: string): Promise<Node | undefined> {
    const from = normalizePath(source);
    const to = normalizePath(target);
    if (to === from || to.startsWith(`${from === "/" ? "" : from}/`)) {
      throw errnoError("EINVAL", `cannot ${op} '${source}' into itself, '${target}'`);
    }
    const found = await this.find(source);
    if (!found) return undefined;
    // a target beneath a link is refused before a move removes its source
    await this.guardParent(target, namesOf(target, op));
    if (found.kind === "leaf") return { ...found };
    return { kind: "dir", dir: cloneDir(found.dir ?? { base: found.tree, children: new Map() }) };
  }

  private async place(target: string, node: Node): Promise<void> {
    const names = namesOf(target, "place");
    await this.guardParent(target, names);
    const parent = await this.openDir(names.slice(0, -1));
    parent.children.set(names[names.length - 1], node);
  }

  /** A base tree's entries by name, read once (trees never change). */
  private baseDir(id: ObjectId): Promise<Map<string, TreeEntry>> {
    let loading = this.baseDirs.get(id);
    if (!loading) {
      loading = readTree(this.history.trees, id);
      loading.catch(() => this.baseDirs.delete(id));
      this.baseDirs.set(id, loading);
    }
    return loading;
  }
}

async function readTree(
  trees: TreeFilesHistory["trees"],
  id: ObjectId,
): Promise<Map<string, TreeEntry>> {
  let entries: readonly TreeEntry[] | undefined = await trees.entries?.(id);
  if (!entries) {
    const loaded = await trees.load(id);
    if (!loaded) throw errnoError("EIO", `tree ${id} is missing`);
    const list: TreeEntry[] = [];
    for await (const e of loaded) list.push(e);
    entries = list;
  }
  return new Map(entries.map((e) => [e.name, e]));
}

function foundOf(entry: TreeEntry): Found {
  return entry.mode === TREE
    ? { kind: "dir", dir: undefined, tree: entry.id }
    : { kind: "leaf", mode: entry.mode, id: entry.id };
}

function cloneDir(dir: Dir): Dir {
  const children = new Map<string, Node>();
  for (const [name, node] of dir.children) {
    children.set(name, node.kind === "dir" ? { kind: "dir", dir: cloneDir(node.dir) } : node);
  }
  return { base: dir.base, children };
}

/** The names of a path; the root (no names) only where `rootAllowed`. */
function namesOf(path: string, op: string, rootAllowed = false): string[] {
  const names = normalizePath(path)
    .split("/")
    .filter((name) => name.length > 0);
  if (names.length === 0 && !rootAllowed) {
    throw errnoError("EISDIR", `cannot ${op} the root directory`);
  }
  return names;
}

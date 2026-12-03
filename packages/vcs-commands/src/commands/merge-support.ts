/**
 * What `merge`, `cherry-pick`, `revert` and `rebase` share: flat trees, the operation's
 * state files (MERGE_HEAD, MERGE_MSG, sequencer/, rebase-merge/, ...), and writing a merge's
 * result to the worktree and the index as git's merge-ort does (`merge_switch_to_result`: a
 * two-way unpack-trees from HEAD to the result tree, refused before anything is written
 * where it would overwrite local changes or untracked files, then the conflicts staged).
 */

import {
  type Blobs,
  collectTreeBytes,
  FileMode,
  type ObjectId,
  objectFormatOf,
  type RefLogOptions,
  type TreeEntry,
} from "@statewalker/vcs-core";
import {
  bytesToHex,
  createSha1,
  objectFormatByHexLength,
  type ProgressMonitor,
  startProgress,
} from "@statewalker/vcs-utils";
import { compareGitPaths, decodeGitPath, encodeGitPath } from "@statewalker/vcs-utils/encoding";
import type { ObjectFormat } from "@statewalker/vcs-utils/hash";
import {
  attributesIndexOf,
  type CacheTree,
  type Checkout,
  cacheTreeFullyValid,
  entryStatOf,
  type IndexEntryOptions,
  invalidateCacheTreeAgainstIndex,
  invalidateCacheTreeForIntentToAdd,
  invalidateCacheTreePath,
  type Staging,
  updateCacheTree,
  type WorkingCopy,
  type Worktree,
} from "@statewalker/vcs-working-tree";
import type { CommandRefs, CommandTrees } from "../git-command.js";
import { coreBool, worktreeModeTrust } from "./core-config.js";
import { cutLine } from "./message-cleanup.js";
import type { OrtConflict } from "./ort-merge.js";
import { markIndexUpdate } from "./post-index-change.js";
import type { RevisionResolver } from "./revision-resolver.js";
import { pushSparseWarnings, SparseUnpack, withReentering } from "./sparse-checkout-support.js";
import type { SubmoduleUnpack } from "./submodule-unpack.js";
import {
  type CheckoutRef,
  planFlatRestore,
  planTreeRestore,
  restoreCaseOptions,
  type TreeRestorePlan,
  writeTreeRestorePlan,
} from "./tree-restore.js";
import {
  belowRefused,
  type CheckedEntry,
  entryNotUptodate,
  findInTheWay,
  leadingFileOf,
  overwriteMessage,
  pruneEmptyParents,
  removeCaseVariants,
  takeCleanSubdirectory,
} from "./worktree-overwrite-checks.js";
import { firstInvalidPath, worktreePathRules } from "./worktree-path-rules.js";

const sameEntry = (a: CheckedEntry | undefined, b: CheckedEntry | undefined) =>
  a === undefined || b === undefined ? a === b : a.objectId === b.objectId && a.mode === b.mode;

/**
 * The blobs, links and gitlinks of a tree, by path (none for no tree).
 *
 * @param options.asIndex The entries as unpack-trees adds them to an index
 *   (`add_index_entry`'s `OK_TO_REPLACE`): a file the directory of its name follows in the
 *   same tree (a crafted tree holding both, which fsck calls `duplicateEntries`) is dropped
 *   once a file of that directory is read, so the map never holds a file/directory clash
 *   (webrun-vcs#247)
 * @param options.missingTree Called with a tree the repository lacks (git dies `unable to
 *   read tree`); without it a missing tree reads as empty
 */
export async function flatTree(
  trees: CommandTrees,
  treeId: ObjectId | undefined,
  options?: { asIndex?: boolean; missingTree?: (id: ObjectId) => never },
): Promise<Map<string, CheckedEntry>> {
  const out = new Map<string, CheckedEntry>();
  if (!treeId) return out;
  const asIndex = options?.asIndex === true;
  const missingTree = options?.missingTree;
  const walk = async (id: ObjectId, prefix: string): Promise<boolean> => {
    let added = false;
    const listing = missingTree ? ((await trees.load(id)) ?? missingTree(id)) : trees.loadTree(id);
    for await (const entry of listing) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.mode === FileMode.TREE) {
        // an empty directory adds nothing, so a file of its name stays
        if (await walk(entry.id, path)) {
          if (asIndex) out.delete(path);
          added = true;
        }
      } else {
        out.set(path, { objectId: entry.id, mode: entry.mode });
        added = true;
      }
    }
    return added;
  };
  await walk(treeId, "");
  return out;
}

/**
 * The trees `ids` as flat maps for a merge of them, as merge-ort reads them: a directory
 * that every one of the trees holds with the same tree id is not read at all, it stands in
 * each map as one entry of mode TREE carrying that id (merge-ort resolves such a directory
 * at once, `side1_matches_mbase && side2_matches_mbase`). Every other directory is read.
 * `dirs` gives, per tree, the id of each directory read or stood in for.
 */
export async function prunedFlatTrees(
  trees: CommandTrees,
  ids: (ObjectId | undefined)[],
): Promise<{ flats: Map<string, CheckedEntry>[]; dirs: Map<string, ObjectId>[] }> {
  const flats = ids.map(() => new Map<string, CheckedEntry>());
  const dirs = ids.map(() => new Map<string, ObjectId>());
  const read = async (id: ObjectId | undefined) => {
    const out: { name: string; mode: number; id: ObjectId }[] = [];
    if (id) for await (const e of trees.loadTree(id)) out.push(e);
    return out;
  };
  const walk = async (level: (ObjectId | undefined)[], prefix: string): Promise<void> => {
    const listed = await Promise.all(level.map(read));
    const byName = new Map<string, ({ mode: number; id: ObjectId } | undefined)[]>();
    listed.forEach((entries, i) => {
      for (const e of entries) {
        let slot = byName.get(e.name);
        if (!slot) {
          slot = level.map(() => undefined);
          byName.set(e.name, slot);
        }
        slot[i] = e;
      }
    });
    for (const [name, slot] of byName) {
      const path = prefix ? `${prefix}/${name}` : name;
      const first = slot[0];
      if (
        first?.mode === FileMode.TREE &&
        slot.every((e) => e !== undefined && e.mode === FileMode.TREE && e.id === first.id)
      ) {
        for (let i = 0; i < slot.length; i++) {
          flats[i].set(path, { objectId: first.id, mode: FileMode.TREE });
          dirs[i].set(path, first.id);
        }
        continue;
      }
      const sub: (ObjectId | undefined)[] = slot.map(() => undefined);
      let nested = false;
      slot.forEach((e, i) => {
        if (!e) return;
        if (e.mode === FileMode.TREE) {
          sub[i] = e.id;
          dirs[i].set(path, e.id);
          nested = true;
        } else flats[i].set(path, { objectId: e.id, mode: e.mode });
      });
      if (nested) await walk(sub, path);
    }
  };
  await walk(ids, "");
  return { flats, dirs };
}

/**
 * The paths where the trees `from` and `to` differ, with their entries on each side (a
 * path one side lacks is absent from its map): what comparing their flat maps finds, read
 * without descending into a subtree both hold with the same id.
 */
export async function treeDelta(
  trees: CommandTrees,
  from: ObjectId | undefined,
  to: ObjectId | undefined,
): Promise<{ from: Map<string, CheckedEntry>; to: Map<string, CheckedEntry> }> {
  const out = { from: new Map<string, CheckedEntry>(), to: new Map<string, CheckedEntry>() };
  const read = async (id: ObjectId | undefined) => {
    const map = new Map<string, { mode: number; id: ObjectId }>();
    if (id) for await (const e of trees.loadTree(id)) map.set(e.name, { mode: e.mode, id: e.id });
    return map;
  };
  const addAll = async (side: Map<string, CheckedEntry>, id: ObjectId, prefix: string) => {
    for await (const e of trees.loadTree(id)) {
      const path = `${prefix}/${e.name}`;
      if (e.mode === FileMode.TREE) await addAll(side, e.id, path);
      else side.set(path, { objectId: e.id, mode: e.mode });
    }
  };
  const walk = async (a: ObjectId | undefined, b: ObjectId | undefined, prefix: string) => {
    if (a === b) return;
    const [x, y] = await Promise.all([read(a), read(b)]);
    for (const name of new Set([...x.keys(), ...y.keys()])) {
      const ex = x.get(name);
      const ey = y.get(name);
      if (ex && ey && ex.mode === ey.mode && ex.id === ey.id) continue;
      const path = prefix ? `${prefix}/${name}` : name;
      const xTree = ex?.mode === FileMode.TREE;
      const yTree = ey?.mode === FileMode.TREE;
      if (xTree && yTree) {
        await walk(ex.id, ey.id, path);
        continue;
      }
      if (ex) {
        if (xTree) await addAll(out.from, ex.id, path);
        else out.from.set(path, { objectId: ex.id, mode: ex.mode });
      }
      if (ey) {
        if (yTree) await addAll(out.to, ey.id, path);
        else out.to.set(path, { objectId: ey.id, mode: ey.mode });
      }
    }
  };
  await walk(from, to, "");
  return out;
}

/** The index's entries of one directory: its files, its subdirectories, its tree id. */
interface IndexDir {
  files: Map<string, CheckedEntry>;
  dirs: Map<string, IndexDir>;
  id?: ObjectId;
}

/** The index's stage-0 entries as directories, each with the id its tree would have. */
async function indexDirs(index: Map<string, CheckedEntry>): Promise<IndexDir> {
  const root: IndexDir = { files: new Map(), dirs: new Map() };
  const first = index.values().next().value as CheckedEntry | undefined;
  const newHasher =
    objectFormatByHexLength(first?.objectId.length ?? 40)?.createHasher ?? createSha1;
  for (const [path, entry] of index) {
    let dir = root;
    let from = 0;
    for (let k = path.indexOf("/"); k >= 0; k = path.indexOf("/", from)) {
      const name = path.slice(from, k);
      let next = dir.dirs.get(name);
      if (!next) {
        next = { files: new Map(), dirs: new Map() };
        dir.dirs.set(name, next);
      }
      dir = next;
      from = k + 1;
    }
    dir.files.set(path.slice(from), entry);
  }
  const hash = async (dir: IndexDir): Promise<ObjectId> => {
    const entries: TreeEntry[] = [];
    for (const [name, sub] of dir.dirs)
      entries.push({ name, mode: FileMode.TREE, id: await hash(sub) });
    for (const [name, e] of dir.files) entries.push({ name, mode: e.mode, id: e.objectId });
    let id: ObjectId;
    try {
      const bytes = await collectTreeBytes(entries);
      // the index's own format: its ids are SHA-256 ones in a SHA-256 repository
      const hasher = newHasher().update(new TextEncoder().encode(`tree ${bytes.length}\0`));
      id = bytesToHex(hasher.update(bytes).digest());
    } catch {
      // a name no tree can hold: never the id of a stored tree
      id = "";
    }
    dir.id = id;
    return id;
  };
  await hash(root);
  return root;
}

/**
 * The paths where the index's stage-0 entries differ from the tree `treeId`, sorted (as
 * {@link indexChanges} over the tree's flat map). As git's cache-tree, each directory of the
 * index is given the id its tree would have: a subtree of `treeId` with that id holds what
 * the index holds there and is not read.
 */
export async function indexChangesFromTree(
  index: Map<string, CheckedEntry>,
  trees: CommandTrees,
  treeId: ObjectId | undefined,
): Promise<string[]> {
  const out: string[] = [];
  const all = (dir: IndexDir, prefix: string) => {
    for (const name of dir.files.keys()) out.push(join(prefix, name));
    for (const [name, sub] of dir.dirs) all(sub, join(prefix, name));
  };
  const allOfTree = async (id: ObjectId, prefix: string): Promise<void> => {
    for await (const e of trees.loadTree(id)) {
      const path = join(prefix, e.name);
      if (e.mode === FileMode.TREE) await allOfTree(e.id, path);
      else out.push(path);
    }
  };
  const compare = async (
    id: ObjectId | undefined,
    dir: IndexDir | undefined,
    prefix: string,
  ): Promise<void> => {
    if (!id) {
      if (dir) all(dir, prefix);
      return;
    }
    if (!dir) return allOfTree(id, prefix);
    if (dir.id === id) return;
    const files = new Map<string, { mode: number; id: ObjectId }>();
    const subtrees = new Map<string, ObjectId>();
    for await (const e of trees.loadTree(id)) {
      if (e.mode === FileMode.TREE) subtrees.set(e.name, e.id);
      else files.set(e.name, { mode: e.mode, id: e.id });
    }
    for (const name of new Set([...files.keys(), ...dir.files.keys()])) {
      const t = files.get(name);
      const i = dir.files.get(name);
      if (!t || !i || t.id !== i.objectId || t.mode !== i.mode) out.push(join(prefix, name));
    }
    for (const name of new Set([...subtrees.keys(), ...dir.dirs.keys()])) {
      await compare(subtrees.get(name), dir.dirs.get(name), join(prefix, name));
    }
  };
  await compare(treeId, index.size > 0 ? await indexDirs(index) : undefined, "");
  return out.sort();
}

const join = (prefix: string, name: string) => (prefix ? `${prefix}/${name}` : name);

/** Stores a flat path map as a tree. */
export async function storeFlatTree(
  trees: CommandTrees,
  entries: Map<string, CheckedEntry>,
): Promise<ObjectId> {
  type Node = Map<string, Node | CheckedEntry>;
  const root: Node = new Map();
  for (const [path, entry] of entries) {
    const parts = path.split("/");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      let next = node.get(part);
      if (!(next instanceof Map)) {
        next = new Map();
        node.set(part, next);
      }
      node = next;
    }
    node.set(parts[parts.length - 1], entry);
  }
  const store = async (node: Node): Promise<ObjectId> => {
    const list: { name: string; mode: number; id: ObjectId }[] = [];
    for (const [name, value] of node) {
      if (value instanceof Map) list.push({ name, mode: FileMode.TREE, id: await store(value) });
      else list.push({ name, mode: value.mode, id: value.objectId });
    }
    return trees.storeTree(list);
  };
  return store(root);
}

/**
 * Stores `target` as a tree, given that `base` is the flat form of the stored tree
 * `baseTree`: only the directories holding a changed path are stored again, every other
 * subtree is taken from `baseTree` as it is (what a pick changes is a few paths of a large
 * tree). Without a base tree the whole map is stored.
 */
export async function storeFlatTreeOver(
  trees: CommandTrees,
  baseTree: ObjectId | undefined,
  base: Map<string, CheckedEntry>,
  target: Map<string, CheckedEntry>,
): Promise<ObjectId> {
  if (!baseTree) return storeFlatTree(trees, target);
  const changes = new Map<string, CheckedEntry | null>();
  for (const [path, entry] of target) {
    if (!sameEntry(base.get(path), entry)) changes.set(path, entry);
  }
  for (const path of base.keys()) if (!target.has(path)) changes.set(path, null);
  // a directory the target takes whole (one TREE entry): what the base held under it goes
  const whole = [...changes].filter(([, e]) => e?.mode === FileMode.TREE).map(([p]) => `${p}/`);
  if (whole.length > 0) {
    for (const path of [...changes.keys()]) {
      if (whole.some((dir) => path.startsWith(dir))) changes.delete(path);
    }
  }
  if (changes.size === 0) return baseTree;
  const rebuild = async (
    treeId: ObjectId | undefined,
    edits: Map<string, CheckedEntry | null>,
  ): Promise<ObjectId | undefined> => {
    const entries = new Map<string, { mode: number; id: ObjectId }>();
    if (treeId) {
      for await (const e of trees.loadTree(treeId)) entries.set(e.name, { mode: e.mode, id: e.id });
    }
    const direct = new Map<string, CheckedEntry | null>();
    const nested = new Map<string, Map<string, CheckedEntry | null>>();
    for (const [path, entry] of edits) {
      const k = path.indexOf("/");
      if (k < 0) direct.set(path, entry);
      else {
        const name = path.slice(0, k);
        const sub = nested.get(name) ?? new Map<string, CheckedEntry | null>();
        sub.set(path.slice(k + 1), entry);
        nested.set(name, sub);
      }
    }
    // removals first (a file `d` making way for `d/x`), then directories, then files
    for (const [name, entry] of direct) if (!entry) entries.delete(name);
    for (const [name, sub] of nested) {
      const current = entries.get(name);
      const childTree = current?.mode === FileMode.TREE ? current.id : undefined;
      const id = await rebuild(childTree, sub);
      if (id) entries.set(name, { mode: FileMode.TREE, id });
      else if (childTree) entries.delete(name);
    }
    for (const [name, entry] of direct) {
      if (entry) entries.set(name, { mode: entry.mode, id: entry.objectId });
    }
    if (entries.size === 0) return undefined;
    return trees.storeTree([...entries].map(([name, e]) => ({ name, mode: e.mode, id: e.id })));
  };
  return (await rebuild(baseTree, changes)) ?? (await trees.storeTree([]));
}

/**
 * Flat trees by tree id, for an operation that reads the same trees again and again (a
 * rebase: each pick's result is the next pick's HEAD, each commit the next one's parent).
 * Keeps the last few.
 */
export class FlatTreeCache {
  private readonly cache = new Map<ObjectId, Map<string, CheckedEntry>>();

  constructor(
    private readonly trees: CommandTrees,
    private readonly size = 8,
  ) {}

  /** The flat tree (none for no tree); the map is shared, never to be changed. */
  async get(treeId: ObjectId | undefined): Promise<Map<string, CheckedEntry>> {
    if (!treeId) return new Map();
    const hit = this.cache.get(treeId);
    if (hit) {
      this.cache.delete(treeId);
      this.cache.set(treeId, hit);
      return hit;
    }
    const flat = await flatTree(this.trees, treeId);
    this.put(treeId, flat);
    return flat;
  }

  /** Records the flat form of a tree just stored. */
  put(treeId: ObjectId, flat: Map<string, CheckedEntry>): void {
    this.cache.delete(treeId);
    this.cache.set(treeId, flat);
    while (this.cache.size > this.size) {
      const oldest = this.cache.keys().next().value as ObjectId;
      this.cache.delete(oldest);
    }
  }
}

/**
 * The restore plan of the paths in `writing`, taken from the flat `target` (the tree
 * `targetTree`): each path validated and its blob checked as {@link planTreeRestore} does,
 * without walking the whole tree. With `core.ignorecase` on a worktree that folds case (or
 * cannot tell) the whole tree is planned (case collisions are found across it).
 */
export async function planPathsRestore(
  ctx: MergeWriteContext,
  target: Map<string, CheckedEntry>,
  targetTree: ObjectId | undefined,
  writing: Set<string>,
  operation: string,
): Promise<TreeRestorePlan> {
  const worktree = ctx.worktree;
  const options = {
    symlinks: true,
    ...worktreePathRules(ctx.workingCopy, worktree),
    reservedNames: worktree?.capabilities?.reservedNames,
  };
  const caseOptions = await restoreCaseOptions(
    worktree,
    coreBool(ctx.workingCopy, "ignorecase", false),
  );
  if (caseOptions.ignoreCase && caseOptions.foldsCase !== false) {
    const tree = targetTree ?? (await storeFlatTree(ctx.trees, target));
    const plan = await planTreeRestore(ctx.trees, ctx.blobs, tree, operation, {
      ...options,
      ...caseOptions,
      writing,
    });
    return {
      ...plan,
      entries: plan.entries.filter((e) => writing.has(e.path)),
      gitlinks: plan.gitlinks.filter((e) => writing.has(e.path)),
    };
  }
  return planFlatRestore(ctx.blobs, target, writing, operation, options);
}

/** The index: its stage-0 entries by path, and the paths with unmerged entries. */
export async function readIndex(
  staging: Staging,
): Promise<{ index: Map<string, CheckedEntry>; unmerged: string[] }> {
  const index = new Map<string, CheckedEntry>();
  const unmerged = new Set<string>();
  for (const entry of await indexEntryList(staging)) {
    if (entry.stage === 0) index.set(entry.path, entry);
    else unmerged.add(entry.path);
  }
  return { index, unmerged: [...unmerged].sort() };
}

/**
 * The tree of the index, as git's `write_index_as_tree` (`cherry-pick -n`, `revert -n`):
 * unless the index holds a fully valid cache-tree, the index file is written again with
 * one. That write smudges racily clean entries and gives the index a new timestamp, which
 * later overwrite checks compare entries with (an entry as new as it is read again).
 */
export async function writeIndexAsTree(
  staging: Staging,
  trees: CommandTrees,
  /** the repository's object format, the cache-tree's trees are hashed in */
  format: ObjectFormat,
  options: { write?: boolean } = {},
): Promise<ObjectId> {
  if (!staging.getCacheTree || !staging.setCacheTree) return staging.writeTree(trees);
  const previous = staging.getCacheTree();
  const treeId = await staging.writeTree(trees);
  if (!previous || !cacheTreeFullyValid(previous)) {
    // the valid directories kept, the others computed (cache_tree_update)
    const cacheTree = await updateCacheTree(trees, treeId, previous, format);
    for (const entry of await indexEntryList(staging)) {
      if (entry.intentToAdd) {
        invalidateCacheTreeForIntentToAdd(cacheTree, entry.path);
      }
    }
    staging.setCacheTree(cacheTree);
    // unless the caller writes the index itself (into the lock it holds)
    if (options.write !== false) await staging.write();
  }
  return treeId;
}

/**
 * git's `cache_tree_update(WRITE_TREE_SILENT | WRITE_TREE_REPAIR)` before an index write
 * (`checkout` after its unpack-trees): unless the cache-tree is fully valid, the invalid
 * directories are computed from the index (the valid ones kept, a stored tree included), the
 * directories of intent-to-add entries left invalid; nothing where the index has conflicts.
 * Sets the cache-tree the next `write` writes.
 */
export async function updateIndexCacheTree(
  staging: Staging,
  trees: CommandTrees,
  /** the repository's object format, the cache-tree's trees are hashed in */
  format: ObjectFormat,
  /**
   * An index no tree can hold (a file and a directory of one name) leaves the cache-tree as
   * it is and gives verify_cache's lines here, as git's cache_tree_update fails and the
   * command goes on (checkout); without it the update throws
   */
  onClash?: (lines: string[]) => void,
): Promise<void> {
  if (!staging.getCacheTree || !staging.setCacheTree) return;
  if (await staging.hasConflicts()) return;
  const previous = staging.getCacheTree();
  if (previous && cacheTreeFullyValid(previous)) return;
  if (onClash) {
    const lines = verifyCacheLines(await indexEntryList(staging));
    if (lines.length > 0) {
      onClash(lines);
      return;
    }
  }
  const treeId = await staging.writeTree(trees);
  const cacheTree = await updateCacheTree(trees, treeId, previous, format);
  for (const entry of await indexEntryList(staging)) {
    if (entry.intentToAdd) {
      invalidateCacheTreeForIntentToAdd(cacheTree, entry.path);
    }
  }
  staging.setCacheTree(cacheTree);
}

/**
 * What git's `verify_cache` prints for an index of stage-0 entries holding a path and a path
 * below it: one "You have both" line per such neighbouring pair in index order, at most ten,
 * then "...".
 */
export function verifyCacheLines(entries: readonly { path: string }[]): string[] {
  const lines: string[] = [];
  for (let i = 0; i + 1 < entries.length; i++) {
    const name = (entries[i] as { path: string }).path;
    const next = (entries[i + 1] as { path: string }).path;
    if (next.length > name.length && next.startsWith(name) && next[name.length] === "/") {
      if (lines.length === 10) {
        lines.push("...");
        break;
      }
      lines.push(`You have both ${name} and ${next}`);
    }
  }
  return lines;
}

/** Every index entry in the index's order, at once where the staging can give them so. */
async function indexEntryList(staging: Staging): Promise<readonly IndexEntryInput[]> {
  const list = staging.entryList?.();
  if (list) return list;
  const out: IndexEntryInput[] = [];
  for await (const entry of staging.entries()) out.push(entry);
  return out;
}

/** An index entry to write: path, blob, mode, stage and the file's stat. */
export type IndexEntryInput = IndexEntryOptions;

/**
 * Rewrites the index: the entries of each path in `changes` replaced by the ones given
 * (none: the path removed, every stage), every other entry kept as it is.
 */
export async function rewriteIndex(
  staging: Staging,
  changes: Map<string, IndexEntryInput[]>,
  options: {
    updateCacheTreeWith?: { trees: CommandTrees; format: ObjectFormat };
    cacheTree?: CacheTree;
    /**
     * Whether the kept entries count as up to date (default true: the merge family refreshes
     * the whole index first). False for a write without a refresh (`git apply --cached`):
     * the write then smudges the racily clean entries it keeps, as `write_locked_index`
     */
    upToDate?: boolean;
    /** False: the index built in memory, left for the caller to write (through its lock) */
    write?: boolean;
  } = {},
): Promise<void> {
  // the kept entries are in the index's order already: only the changes are sorted, then
  // both merged (git's order: the paths' bytes, then the stage)
  const kept: IndexEntryInput[] = [];
  for (const entry of await indexEntryList(staging)) {
    if (!changes.has(entry.path)) kept.push(entry);
  }
  const keys = new Map<string, Uint8Array>();
  const key = (path: string) => {
    let k = keys.get(path);
    if (!k) {
      k = encodeGitPath(path);
      keys.set(path, k);
    }
    return k;
  };
  const compareBytes = (a: string, b: string) => {
    const x = key(a);
    const y = key(b);
    for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
    return x.length - y.length;
  };
  const compare = (a: IndexEntryInput, b: IndexEntryInput) => {
    if (a.path === b.path) return (a.stage ?? 0) - (b.stage ?? 0);
    // below the surrogates, UTF-16 code units order as the UTF-8 bytes do
    const x = a.path;
    const y = b.path;
    const n = Math.min(x.length, y.length);
    for (let i = 0; i < n; i++) {
      const cx = x.charCodeAt(i);
      const cy = y.charCodeAt(i);
      if (cx === cy) continue;
      return cx < 0xd800 && cy < 0xd800 ? cx - cy : compareBytes(x, y);
    }
    return x.length - y.length;
  };
  const added = [...changes.values()].flat().sort(compare);
  const builder = staging.createBuilder();
  let a = 0;
  for (const entry of kept) {
    while (a < added.length && compare(added[a], entry) < 0) builder.add(added[a++]);
    builder.add(entry);
  }
  while (a < added.length) builder.add(added[a++]);
  // the index is rewritten around the changed paths only: the kept entries count as up to
  // date (as after the whole-index refresh git runs first), so the write checks no untouched
  // racily clean file and the command reads only the paths it writes
  await builder.finish({ upToDate: options.upToDate ?? true });
  // a cache-tree computed for the entries just built
  if (options.cacheTree) staging.setCacheTree?.(options.cacheTree);
  // unpack-trees' cache_tree_update before its index write
  if (options.updateCacheTreeWith) {
    const { trees, format } = options.updateCacheTreeWith;
    await updateIndexCacheTree(staging, trees, format);
  }
  if (options.write !== false) await staging.write();
}

/** Whether the index holds exactly `tree` (no staged change; git's index_differs_from). */
export function indexMatches(
  index: Map<string, CheckedEntry>,
  tree: Map<string, CheckedEntry>,
): boolean {
  return indexChanges(index, tree).length === 0;
}

/** The paths where the index differs from `tree`, sorted. */
export function indexChanges(
  index: Map<string, CheckedEntry>,
  tree: Map<string, CheckedEntry>,
): string[] {
  const out: string[] = [];
  for (const path of new Set([...index.keys(), ...tree.keys()])) {
    if (!sameEntry(index.get(path), tree.get(path))) out.push(path);
  }
  return out.sort();
}

/**
 * The state files of an operation in progress, in git's directory: plain files through the
 * checkout (`MERGE_MSG`, `sequencer/todo`, ...), pseudo refs through the ref store
 * (`MERGE_HEAD`, `ORIG_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `AUTO_MERGE`).
 */
export class OperationState {
  constructor(
    private readonly checkout: Checkout,
    private readonly refs: CommandRefs,
  ) {}

  /** Whether the checkout can keep state files at all. */
  get supported(): boolean {
    return typeof this.checkout.writeStateFile === "function";
  }

  async read(name: string): Promise<string | undefined> {
    const bytes = await this.checkout.readStateFile?.(name);
    // a path in a state file (MERGE_MSG's conflicts) is its bytes, as git writes it
    return bytes ? decodeGitPath(bytes) : undefined;
  }

  async write(name: string, content: string | Uint8Array): Promise<void> {
    const bytes = typeof content === "string" ? encodeGitPath(content) : content;
    await this.checkout.writeStateFile?.(name, bytes);
  }

  /** Appends to a state file (O_APPEND where the checkout can; else a rewrite). */
  async append(name: string, content: string): Promise<void> {
    if (this.checkout.appendStateFile) {
      // the same bytes `write` would store (escaped bytes as themselves)
      await this.checkout.appendStateFile(name, encodeGitPath(content));
      return;
    }
    await this.write(name, `${(await this.read(name)) ?? ""}${content}`);
  }

  async remove(...names: string[]): Promise<void> {
    for (const name of names) await this.checkout.removeStateFile?.(name);
  }

  /** The names in a state directory, sorted (empty: none, or a checkout that cannot list). */
  async listDir(name: string): Promise<string[]> {
    return (await this.checkout.listStateDir?.(name)) ?? [];
  }

  async exists(name: string): Promise<boolean> {
    if ((await this.checkout.readStateFile?.(name)) !== undefined) return true;
    return ((await this.checkout.listStateDir?.(name)) ?? []).length > 0;
  }

  async ref(name: string): Promise<ObjectId | undefined> {
    const ref = await this.refs.get(name).catch(() => undefined);
    return ref && "objectId" in ref && ref.objectId ? ref.objectId : undefined;
  }

  /**
   * Writes a pseudo ref. With `old` (an id, or `null` for none), as git's refs_update_ref
   * given the value it read: a ref store with a transaction hook shows it, and checks it under
   * the lock (a store that cannot batch the ref writes it plainly).
   */
  async setRef(
    name: string,
    id: ObjectId,
    options?: { old: ObjectId | null; log?: RefLogOptions },
  ): Promise<void> {
    if (options) {
      const result = await this.refs.batch([{ name, old: options.old, new: id }], options.log);
      if (result.ok) return;
      if (
        !result.rejected.every((r) => r.reason === "invalid-name" || r.reason === "unsupported")
      ) {
        throw Object.assign(
          new Error(
            `cannot update ${name}: ${result.rejected.map((r) => `${r.name}: ${r.reason}`).join(", ")}`,
          ),
          { rejected: result.rejected },
        );
      }
    }
    await this.refs.set(name, id);
  }

  async removeRef(...names: string[]): Promise<void> {
    for (const name of names) {
      if (await this.refs.has(name).catch(() => false)) await this.refs.delete(name);
    }
  }

  /** Each name on its own, a failure ignored (git's unconditional `refs_delete_ref` calls). */
  private async removeRefsIgnoringFailures(names: string[]): Promise<void> {
    for (const name of names) await this.removeRef(name).catch(() => undefined);
  }

  /**
   * Deletes pseudo refs whether they exist or not, as git's unconditional `refs_delete_ref`
   * calls (AUTO_MERGE after a commit): a ref store with a transaction hook tells it of the
   * deletion either way. Without one nothing can tell, and only the refs there are removed
   * (a check is far cheaper than a deletion's transaction). A failure is ignored, as git
   * ignores it there.
   */
  async deleteRef(...names: string[]): Promise<void> {
    if (!refsWatched(this.refs)) {
      await this.removeRefsIgnoringFailures(names);
      return;
    }
    for (const name of names) await this.refs.delete(name).catch(() => false);
  }

  /**
   * A pseudo ref git's sequencer writes and deletes again before anyone else could read it
   * (CHERRY_PICK_HEAD of a rebase's pick that stops): written and deleted where a
   * transaction hook hears both, else only deleted (a stale one goes either way).
   */
  async writeAndDeleteRef(name: string, id: ObjectId): Promise<void> {
    if (refsWatched(this.refs)) await this.setRef(name, id);
    await this.deleteRef(name);
  }

  /**
   * Runs `body` with pseudo ref `name` at `id`, deleted once `body` succeeds (git's sequencer:
   * CHERRY_PICK_HEAD written before the commit, deleted by do_commit after it). Only hooks
   * can read it meanwhile, and they run only where a transaction hook is installed: without
   * one it is written only when `body` fails, which leaves it, as git does.
   */
  async withRefDuring<T>(name: string, id: ObjectId, body: () => Promise<T>): Promise<T> {
    const watched = refsWatched(this.refs);
    if (watched) await this.setRef(name, id);
    let result: T;
    try {
      result = await body();
    } catch (error) {
      if (!watched) await this.setRef(name, id).catch(() => undefined);
      throw error;
    }
    await this.deleteRef(name);
    return result;
  }
}

/**
 * Whether a reference-transaction hook is installed on `refs` (the files store while a
 * command with a hook runner runs, or a receive-pack): writes it alone would see can be
 * skipped without one.
 */
export function refsWatched(refs: unknown): boolean {
  return (refs as { getTransactionHook?(): unknown }).getTransactionHook?.() !== undefined;
}

/** The parts of a command a merge's write needs. */
export interface MergeWriteContext {
  workingCopy: WorkingCopy;
  worktree?: Worktree;
  staging: Staging;
  blobs: Blobs;
  trees: CommandTrees;
  /**
   * Collects what the sparse checkout prints on stderr while the write applies its patterns
   * (git's `warning:` lines for files left despite the patterns), one entry per line.
   */
  sparseWarnings?: string[];
}

/** Why a merge's write was refused: git's message, and the paths it lists. */
export interface MergeRefusal {
  message: string;
  paths: string[];
}

/** Whether an untracked, not ignored file or link stands at `path`. */
async function untrackedFileAt(worktree: Worktree, path: string): Promise<boolean> {
  const entry = await worktree.getEntry(path);
  if (!entry || entry.isDirectory) return false;
  return !(await worktree.isIgnored(path));
}

/**
 * git's two-way unpack-trees (`twoway_merge`, with update) from `head` to `target` on the
 * current index and worktree, as merge-ort's checkout of its result and a fast-forward
 * run it: a path the two trees agree on keeps its index entry and worktree file (local
 * edits survive); a path they differ on is switched when the index and the worktree still
 * hold `head`'s version, else everything is refused with git's messages. Then the
 * conflicts are staged at stages 1-3 (`record_conflicted_index_entries`).
 *
 * @returns the refusal (nothing written), or undefined once written
 */
export async function switchTrees(
  ctx: MergeWriteContext,
  head: Map<string, CheckedEntry>,
  target: Map<string, CheckedEntry>,
  options: SwitchTreesOptions,
): Promise<MergeRefusal | undefined> {
  // unpack-trees with a destination index: the index written next follows a worktree update
  // (post-index-change's first flag)
  markIndexUpdate(ctx.staging, { workdir: true });
  // in a sparse checkout: unpack-trees with its patterns (a conflict's file is written
  // whatever they say where its entry was outside the checkout, as
  // record_conflicted_index_entries does; one leaving the checkout is unlinked)
  const conflicts = [...(options.conflicts ?? [])];
  // without update nothing in the worktree is touched (unpack-trees skips the sparse
  // checkout: `skip_sparse_checkout` when `!o->update`)
  const sparse =
    options.update === false || options.skipSparseCheckout
      ? undefined
      : await SparseUnpack.start(ctx);
  sparse?.conflict(conflicts.map((c) => c.stagePath));
  const switched = await switchTreesWith(ctx, head, target, { ...options, conflicts }, sparse);
  if (switched.refused) return switched.refused;
  if (sparse && !options.checkOnly) {
    // check_updates hands the unpack's metadata to the files coming back as well
    const outcome = await sparse.finish(ctx, {
      written: switched.written,
      ...(options.metadata ? { metadata: options.metadata } : {}),
    });
    // without porcelain messages (read-tree, merge-resolve's read-tree) the sparse
    // warnings are unpack-trees' default per-path `error:` lines too
    pushSparseWarnings(ctx.sparseWarnings, sparse, outcome, !options.plainErrors);
  }
  return undefined;
}

/** Options of {@link switchTrees}. */
export interface SwitchTreesOptions {
  /** Names the operation in git's refusal messages */
  action: "merge" | "checkout";
  /**
   * git's checkout metadata of the switch (unpack-trees' `o->meta`: the ref and commit
   * checked out), handed with each file's blob to a long-running filter process
   */
  metadata?: CheckoutRef;
  /** Names the operation in restore failures */
  operation: string;
  /** The conflicts to stage */
  conflicts?: Iterable<OrtConflict>;
  /**
   * The index read as `repo_read_index_unmerged` leaves it (`index_state_unmerged_to_stage0`):
   * each unmerged path a stage-0 `CE_CONFLICTED` marker, which twoway_merge replaces by the
   * target's entry (its file written without an up-to-date check) or removes where the two
   * trees agree on the path, and refuses (a staged change: reject_merge) where they differ.
   * reset.c's `reset_working_tree` (`git history drop`).
   */
  unmergedToStage0?: boolean;
  /**
   * The stored tree the switch leaves in the index (`target` whole, or the tree `target`
   * changes HEAD to): planned from (saves storing it again), and written as the index's
   * cache-tree, as unpack-trees does
   */
  targetTree?: ObjectId;
  /**
   * Whether the worktree is updated (default true: `-u`). False (`read-tree -m H M`
   * without `-u`): the entries are still checked against their files (`verify_uptodate`),
   * but nothing is written or removed and untracked files are not looked for.
   */
  update?: boolean;
  /** `--no-sparse-checkout`: the sparse-checkout patterns are not applied */
  skipSparseCheckout?: boolean;
  /**
   * unpack-trees without porcelain messages (`read-tree`): the refusal is the first path's
   * one `error:` line ("Entry 'x' would be overwritten by merge. Cannot merge.", ...)
   */
  plainErrors?: boolean;
  /**
   * unpack-trees' `initial_checkout` (`read-tree -m H M` into an unborn index,
   * `isIndexUnborn`): a path of `target` missing from the index is taken as new
   * (written, untracked files in the way refused), never as a staged deletion
   */
  initialCheckout?: boolean;
  /** `--recurse-submodules`: the active submodules checked and moved with the worktree */
  submodules?: SubmoduleUnpack;
  /** False (`read-tree -n`): the index is not written */
  writeIndex?: boolean;
  /**
   * `read-tree -n` with `-u`: the checks an update makes (untracked files in the way, the
   * submodules' dry runs) run, then nothing is written, neither worktree nor index
   */
  checkOnly?: boolean;
  /**
   * check_updates' "Updating files" (unpack-trees' `verbose_update`): one unit per file
   * removed or written, files leaving a sparse checkout included
   */
  progress?: ProgressMonitor;
}

/** git's default unpack-trees messages (`unpack_plumbing_errors`) for one refused path. */
export function plainUnpackError(
  kind: "wouldOverwrite" | "notUptodate" | "lostDir" | "untracked" | "untrackedRemoved",
  path: string,
): string {
  switch (kind) {
    case "wouldOverwrite":
      return `error: Entry '${path}' would be overwritten by merge. Cannot merge.`;
    case "notUptodate":
      return `error: Entry '${path}' not uptodate. Cannot merge.`;
    case "lostDir":
      return `error: Updating '${path}' would lose untracked files in it`;
    case "untracked":
      return `error: Untracked working tree file '${path}' would be overwritten by merge.`;
    case "untrackedRemoved":
      return `error: Untracked working tree file '${path}' would be removed by merge.`;
  }
}

async function switchTreesWith(
  ctx: MergeWriteContext,
  head: Map<string, CheckedEntry>,
  target: Map<string, CheckedEntry>,
  options: SwitchTreesOptions,
  sparse: SparseUnpack | undefined,
): Promise<{ refused?: MergeRefusal; written: Set<string> }> {
  const { index, unmerged } = await readIndex(ctx.staging);
  // add_index_entry's verify_path: a path git refuses stops the switch before any write
  const invalid = firstInvalidPath(
    target,
    index,
    worktreePathRules(ctx.workingCopy, options.update === false ? undefined : ctx.worktree),
  );
  if (invalid !== undefined) {
    return {
      refused: { message: `error: invalid path '${invalid}'`, paths: [invalid] },
      written: new Set(),
    };
  }
  // a path staying outside the sparse checkout: neither checked nor touched in the worktree
  const quiet = (path: string) => sparse?.leavesAlone(path) === true;
  const update = options.update !== false;
  const checked = ctx.worktree;
  const worktree = update ? checked : undefined;
  const trust = checked ? worktreeModeTrust(ctx.workingCopy, checked) : undefined;
  const indexTime = ctx.staging.getUpdateTime();
  const ignoreCase = coreBool(ctx.workingCopy, "ignorecase", false);
  const staged: string[] = [];
  const local: string[] = [];
  const untrackedRemoved: string[] = [];
  const updates: string[] = [];
  const removes: string[] = [];
  const subs = options.submodules;
  /** Paths whose submodule checks replace the untracked-file checks (verify_absent_1) */
  const submodulePaths = new Set<string>();
  /**
   * Index entries git's verify_clean_subdirectory took out of the switch: the entries below a
   * directory that a new file replaces or a deletion removes (no index entry at the
   * directory's own path). Each is removed, and its own path merged as if the index lacked it.
   */
  const consumed = new Set<string>();
  /** Directories deleted_entry's verify_absent checks for untracked files */
  const absentDirs: string[] = [];
  /** Paths whose merge failed: traverse_trees enters no subtree of theirs */
  const refused = new Set<string>();
  /** The paths each refusal list holds (a path is listed once) */
  const listed = new Map<string[], Set<string>>();
  const refuse = (list: string[], path: string, at = path) => {
    let seen = listed.get(list);
    if (!seen) {
      seen = new Set(list);
      listed.set(list, seen);
    }
    if (!seen.has(at)) {
      seen.add(at);
      list.push(at);
    }
    refused.add(path);
  };
  /**
   * verify_absent of `path` (no index entry there) finding a directory: the clean index
   * entries below it are taken out, a local change refuses `path`. Whether it passed.
   */
  const cleanSubdirectory = async (path: string) => {
    const result = await takeCleanSubdirectory(
      checked as Worktree,
      path,
      index,
      consumed,
      trust,
      indexTime,
    );
    removes.push(...result.taken);
    if (result.notUptodate === undefined) return true;
    refuse(local, path, result.notUptodate);
    return false;
  };
  const conflicted = new Set<string>(options.unmergedToStage0 ? unmerged : []);
  /** Conflicted paths taking the target's entry: their files need no verify_absent */
  const markers = new Set<string>();
  const paths = [...new Set([...head.keys(), ...target.keys(), ...conflicted])].sort();
  for (const path of paths) {
    if (belowRefused(path, refused)) continue;
    const h = head.get(path);
    const t = target.get(path);
    if (conflicted.has(path) && !index.has(path)) {
      // twoway_merge of a CE_CONFLICTED entry: merged_entry of the target's (or
      // deleted_entry) when the trees agree, without verify_uptodate; else reject_merge
      if (!sameEntry(h, t)) {
        refuse(staged, path);
        continue;
      }
      // verify_absent_if_directory: a directory there loses the index entries below it, and
      // verify_clean_subdirectory's read_directory refuses untracked files in it (checked
      // with the absent directories); a file there is the conflict's own, written unchecked
      let directory = false;
      if (worktree && !quiet(path)) {
        const there = await worktree.getEntry(path);
        directory = there?.isDirectory === true;
        if (directory && !(await cleanSubdirectory(path))) continue;
        // (a path the target writes is checked with the writes)
        if (directory && !t) absentDirs.push(path);
      }
      if (t && !directory) markers.add(path);
      (t ? updates : removes).push(path);
      continue;
    }
    const i = consumed.has(path) ? undefined : index.get(path);
    if (sameEntry(h, t) && !(options.initialCheckout && t && !i)) continue;
    if (i) {
      if (t && sameEntry(i, t)) continue;
      if (!sameEntry(i, h)) {
        // a staged change the switch would lose (reject_merge)
        refuse(staged, path);
        continue;
      }
      if (subs && checked && !quiet(path) && i.mode === FileMode.GITLINK) {
        // deleted_entry's verify_absent_if_directory of the submodule going away
        if (!t && update && (await subs.isSubmodule(path, i)) && (await subs.exists(path))) {
          await subs.refuses(path, (h ?? i).objectId, null);
        }
        const notUptodate = await subs.notUptodate(path, i);
        if (notUptodate) {
          refuse(local, path);
          continue;
        }
        if (notUptodate === false) {
          if (t && t.mode !== FileMode.GITLINK) await subs.fileReplacesRefuses(path, i);
          if (t) await subs.mergedRefuses(path, i, t);
          (t ? updates : removes).push(path);
          continue;
        }
      }
      if (checked && !quiet(path) && (await entryNotUptodate(checked, path, i, trust, indexTime))) {
        refuse(local, path);
        continue;
      }
      if (subs && t && !quiet(path)) await subs.mergedRefuses(path, i, t);
      (t ? updates : removes).push(path);
      continue;
    }
    if (t) {
      // a staged deletion of a path the target changes (none in an initial checkout)
      if (h && !options.initialCheckout) {
        refuse(staged, path);
        continue;
      }
      if (subs && !quiet(path)) {
        // merged_entry of a new submodule: verify_absent_1's submodule check, then its own
        const absent = update ? await subs.absentRefuses(path, t) : undefined;
        if (absent !== undefined) submodulePaths.add(path);
        if (!absent) await subs.mergedRefuses(path, undefined, t);
      }
      // merged_entry's verify_absent: a directory here loses the index entries below it
      if (worktree && !quiet(path) && t.mode !== FileMode.GITLINK) {
        const there = await worktree.getEntry(path);
        if (there?.isDirectory && !(await cleanSubdirectory(path))) continue;
      }
      updates.push(path);
      continue;
    }
    if (!worktree || quiet(path)) continue;
    // a deletion already staged (deleted_entry's verify_absent)
    const there = await worktree.getEntry(path);
    if (there?.isDirectory) {
      if (h?.mode !== FileMode.GITLINK && (await cleanSubdirectory(path))) absentDirs.push(path);
      continue;
    }
    if (there) {
      // an untracked file there would be removed (check_ok_to_remove: not a file the result
      // removes, as one verify_clean_subdirectory took out)
      if (!consumed.has(path) && (await untrackedFileAt(worktree, path))) {
        refuse(untrackedRemoved, path);
      }
      continue;
    }
    // a file among its leading directories is removed too (check_leading_path, then
    // check_ok_to_remove): only an ignored one, or one the switch deletes, may go
    const leading = await leadingFileOf(worktree, path);
    if (
      leading !== undefined &&
      !(index.has(leading) && (consumed.has(leading) || removes.includes(leading))) &&
      !(await worktree.isIgnored(leading))
    ) {
      refuse(untrackedRemoved, path, leading);
    }
  }
  // a dirty file the target deletes is reported as a local change only (git's
  // verify_clean_subdirectory counts tracked files under a replaced directory as such)
  const deleting = [...removes, ...local.filter((p) => !target.has(p))];
  // the files written: in a sparse checkout, those of the paths in its patterns only
  const writing = new Set(updates.filter((p) => !sparse || sparse.writes(p)));
  const found = worktree
    ? await findInTheWay(worktree, {
        // deleted_entry's directories are checked as a file written there would check them
        writes: [
          ...[...writing].filter((p) => !submodulePaths.has(p) && !markers.has(p)),
          ...absentDirs,
        ],
        removes: new Set(deleting),
        index,
        ...(await restoreCaseOptions(worktree, ignoreCase)),
        // verify_clean_subdirectory's read_directory folds case: removed before the writes
        caseVariantsExpendable: true,
      })
    : { untracked: [], lostDirs: [], caseVariants: [] };
  const submoduleRejected = subs?.rejected ?? [];
  const plainMessage = () => {
    // unpack-trees without show_all_errors stops at the first refusal; the submodule lines
    // come with it, printed as the checks ran
    if (subs && submoduleRejected.length > 0) {
      const first = submoduleRejected[0] as string;
      return subs.plainRefusal(first, local.includes(first));
    }
    return firstPlainError({
      wouldOverwrite: staged,
      notUptodate: local,
      lostDir: found.lostDirs,
      untracked: found.untracked,
      untrackedRemoved,
    });
  };
  const porcelain = overwriteMessage(options.action, {
    staged,
    local,
    lostDirs: found.lostDirs,
    untracked: found.untracked,
    untrackedRemoved,
    submodules: submoduleRejected,
  });
  const message = options.plainErrors
    ? plainMessage()
    : porcelain && subs
      ? `${subs.printed()}${porcelain}`
      : porcelain;
  if (message) {
    return {
      refused: {
        message,
        paths:
          subs && submoduleRejected.length > 0 && options.plainErrors
            ? []
            : [...staged, ...local, ...found.lostDirs, ...found.untracked, ...untrackedRemoved],
      },
      written: new Set(),
    };
  }
  // `read-tree -n -u`: every check made (o->update stays on), nothing written
  if (options.checkOnly) return { written: new Set() };

  // record_conflicted_index_entries checks out a conflict's stage-0 entry left skip-worktree
  // (the switch kept it: the trees agree on it, or the index holds the target's already):
  // its file is written whatever the patterns say, as checkout_entry with force writes it
  let planTarget = target;
  if (worktree && sparse) {
    for (const conflict of options.conflicts ?? []) {
      const path = conflict.stagePath;
      const i = index.get(path) as IndexEntryInput | undefined;
      if (!i?.skipWorktree || writing.has(path) || removes.includes(path)) continue;
      const t = target.get(path);
      if (t ? !sameEntry(i, t) : head.has(path)) continue;
      if (planTarget === target) planTarget = new Map(target);
      planTarget.set(path, i);
      writing.add(path);
    }
  }
  if (worktree && sparse) {
    // apply_sparse_checkout: the entries coming back into the checkout get CE_UPDATE, so
    // check_updates writes them with the switch's own files, in index order
    const removing = new Set(removes);
    const updating = new Set(updates);
    const back = await sparse.reentering(worktree, (p) =>
      removing.has(p) ? undefined : updating.has(p) ? target.get(p) : index.get(p),
    );
    planTarget = withReentering(planTarget, writing, back);
  }

  // the worktree: deletions first (a deleted file `d` makes way for `d/x`), then the files
  if (worktree) {
    let unlink: readonly string[] = [];
    if (sparse) {
      // apply_sparse_checkout before check_updates: the files leaving the checkout
      const removing = new Set(removes);
      const updating = new Set(updates);
      unlink = await sparse.leaving(
        worktree,
        (p) => (removing.has(p) ? undefined : updating.has(p) ? target.get(p) : index.get(p)),
        { trust },
      );
    }
    // check_updates: every CE_WT_REMOVE and CE_UPDATE entry is one unit of "Updating files"
    const removed = removes.filter((path) => !quiet(path));
    const progress = startProgress(
      options.progress,
      "Updating files",
      unlink.length + removed.length + writing.size,
    );
    if (unlink.length > 0) {
      await sparse?.unlink(worktree, unlink);
      progress.update(unlink.length);
    }
    for (const path of removed) {
      const old = index.get(path);
      if (subs && old?.mode === FileMode.GITLINK) await subs.unlink(worktree, path, old);
      else await worktree.remove(path);
      await pruneEmptyParents(worktree, path);
      progress.tick();
    }
    // core.ignorecase: what verify_clean_subdirectory took as tracked in a directory a file
    // replaces goes with the directory (checkout_entry removes the subtree)
    await removeCaseVariants(worktree, found.caseVariants ?? []);
    if (subs) {
      for (const path of writing) {
        const old = index.get(path);
        if (old?.mode === FileMode.GITLINK && target.get(path)?.mode !== FileMode.GITLINK) {
          await subs.removeForFile(worktree, path, old);
        }
      }
    }
    if (writing.size > 0) {
      // only the written paths are planned (each validated, its blob checked)
      const plan = await planPathsRestore(
        ctx,
        planTarget,
        planTarget === target ? options.targetTree : undefined,
        writing,
        options.operation,
      );
      // the attributes of the index the switch leaves (git's o->result): only its
      // attributes files are looked up
      const result = new Map<string, ObjectId>();
      for (const [path, entry] of index) {
        if (path.endsWith(".gitattributes")) result.set(path, entry.objectId);
      }
      for (const path of removes) result.delete(path);
      for (const path of updates) result.set(path, (target.get(path) as CheckedEntry).objectId);
      await writeTreeRestorePlan(
        worktree,
        ctx.blobs,
        {
          ...plan,
          entries: plan.entries.filter((e) => writing.has(e.path)),
          gitlinks: plan.gitlinks.filter((e) => writing.has(e.path)),
        },
        options.operation,
        {
          symlinks: trust?.symlinks ?? true,
          gitlinks: true,
          replaceInTheWay: true,
          attributes: { direction: "checkout", index: attributesIndexOf(result) },
          progress,
          ...(options.metadata ? { metadata: options.metadata } : {}),
        },
      );
    }
    progress.stop();
    if (subs) {
      // check_updates: `.gitmodules` read again, then the submodules checked out
      subs.reload();
      for (const path of [...writing].sort()) {
        const t = planTarget.get(path);
        if (t?.mode === FileMode.GITLINK) await subs.checkout(worktree, path, t);
      }
    }
  }

  // the index: the switched paths take the target's entries (with the stat of the files
  // just written), the conflicts their stages
  const changes = new Map<string, IndexEntryOptions[]>();
  for (const path of removes) changes.set(path, []);
  for (const path of updates) {
    const t = target.get(path) as CheckedEntry;
    // the stat of a file written (an entry left outside the checkout has none)
    const stats = worktree && writing.has(path) ? await worktree.getEntry(path) : undefined;
    // the skip-worktree bit of the entry replaced is kept (merged_entry: "Migrate old flags
    // over"); assume-unchanged is not
    const old = index.get(path) as IndexEntryInput | undefined;
    changes.set(path, [
      {
        path,
        objectId: t.objectId,
        mode: t.mode,
        ...entryStatOf(stats && !stats.isDirectory ? stats : {}),
        ...(old?.skipWorktree ? { skipWorktree: true } : {}),
      },
    ]);
  }
  const conflicts = [...(options.conflicts ?? [])];
  for (const conflict of conflicts) {
    const stages: [CheckedEntry | undefined, 1 | 2 | 3][] = [
      [conflict.base, 1],
      [conflict.ours, 2],
      [conflict.theirs, 3],
    ];
    const list: IndexEntryOptions[] = [];
    for (const [entry, stage] of stages) {
      if (!entry) continue;
      list.push({
        path: conflict.stagePath,
        objectId: entry.objectId,
        mode: entry.mode,
        stage,
        size: 0,
        mtime: 0,
      });
    }
    // a stage-0 entry the switch wrote here gives way to the conflict's stages
    changes.set(conflict.stagePath, [
      ...(changes.get(conflict.stagePath) ?? []).filter((e) => (e.stage ?? 0) > 0),
      ...list,
    ]);
  }
  // unpack-trees writes a new index: the resolve-undo records are gone (git keeps them only
  // through commands that edit the index in place)
  ctx.staging.clearResolveUndo?.();
  let switchedCacheTree: CacheTree | undefined;
  if (options.targetTree && ctx.staging.setCacheTree) {
    // the cache-tree of the target (unpack_trees: the index's cache-tree, each path changed
    // invalidated, then cache_tree_update: only invalid directories are read), the
    // directories of the intent-to-add entries kept and of the conflicts invalid
    // (record_conflicted_index_entries)
    const previous = ctx.staging.getCacheTree?.();
    if (previous) {
      for (const path of [...updates, ...removes]) invalidateCacheTreePath(previous, path);
    }
    const cacheTree = await updateCacheTree(
      ctx.trees,
      options.targetTree,
      previous,
      objectFormatOf(ctx.workingCopy.history),
    );
    // the index the switch leaves is the target only where it switched: an entry it kept
    // (a staged change the two trees agree on, carried over) differs from the target, and
    // its directories are invalid, as cache_tree_update computes them from the index
    const result = new Map<string, CheckedEntry>();
    for (const [path, entry] of index) {
      const e = entry as IndexEntryInput;
      if (changes.has(path) || e.intentToAdd) continue;
      result.set(path, { objectId: entry.objectId, mode: entry.mode });
    }
    for (const path of updates) {
      if (changes.get(path)?.some((e) => (e.stage ?? 0) === 0)) {
        result.set(path, target.get(path) as CheckedEntry);
      }
    }
    await invalidateCacheTreeAgainstIndex(
      ctx.trees,
      cacheTree,
      options.targetTree,
      result,
      previous,
    );
    for (const path of unmerged) invalidateCacheTreePath(cacheTree, path);
    for (const [path, entry] of index) {
      const e = entry as IndexEntryInput;
      if (e.intentToAdd && !changes.has(path)) {
        invalidateCacheTreeForIntentToAdd(cacheTree, path);
      }
    }
    for (const conflict of conflicts) {
      invalidateCacheTreePath(cacheTree, conflict.stagePath);
    }
    switchedCacheTree = cacheTree;
  }
  // set once the changes are in: it describes the index they leave
  await rewriteIndex(ctx.staging, changes, {
    cacheTree: switchedCacheTree,
    ...(options.writeIndex === false ? { write: false } : {}),
  });
  return { written: worktree ? writing : new Set() };
}

/**
 * The refusal unpack-trees prints without porcelain messages: it stops at the first path
 * refused (in path order), with that path's one `error:` line.
 */
export function firstPlainError(
  found: Partial<Record<Parameters<typeof plainUnpackError>[0], string[]>>,
): string | undefined {
  let best: { kind: Parameters<typeof plainUnpackError>[0]; path: string } | undefined;
  for (const [kind, paths] of Object.entries(found) as [
    Parameters<typeof plainUnpackError>[0],
    string[] | undefined,
  ][]) {
    for (const path of paths ?? []) {
      if (!best || compareGitPaths(path, best.path) < 0) best = { kind, path };
    }
  }
  return best ? plainUnpackError(best.kind, best.path) : undefined;
}

/**
 * git's `# Conflicts:` block appended to MERGE_MSG, commented with `comment`
 * (`core.commentChar`/`core.commentString`: strbuf_commented_addf puts no space before a tab);
 * under the `scissors` cleanup the cut line comes first, so the list is cut off with it
 * (sequencer.c's `append_conflicts_hint`).
 *
 * @example
 * ```typescript
 * conflictsComment(["f"], true, "#"); // "\n# Conflicts:\n#\tf\n"
 * conflictsComment(["f"], true, "#", true); // "\n# ---- >8 ----...\n#\n# Conflicts:\n#\tf\n"
 * ```
 */
export function conflictsComment(
  paths: string[],
  unclean = paths.length > 0,
  comment = "#",
  /** the caller's cleanup mode is `scissors`: the list goes below the cut line */
  scissors = false,
): string {
  if (!unclean) return "";
  const cut = scissors ? `\n${cutLine(comment)}${comment}` : "";
  return `${cut}\n${comment} Conflicts:\n${paths.map((p) => `${comment}\t${p}\n`).join("")}`;
}

/** The commit's first line (git's subject, as in `<abbrev> (<subject>)`). */
export function subjectOf(message: string): string {
  // git's format_subject after skip_blank_lines: the first paragraph's lines, each without
  // its trailing blanks (git's isspace: ASCII space, tab, LF, CR; never a no-break space),
  // joined with a space
  const lines = message.split("\n").map((l) => l.replace(/[ \t\r]+$/, ""));
  let i = 0;
  while (i < lines.length && lines[i] === "") i++;
  const subject: string[] = [];
  for (; i < lines.length && lines[i] !== ""; i++) subject.push(lines[i] as string);
  return subject.join(" ");
}

/**
 * MERGE_HEAD's entries as commits (git's `read_merge_heads` → `lookup_commit_reference`): a
 * merged annotated tag is written by its own id (`write_merge_heads`) and peeled when read;
 * an entry that peels to no commit is kept as written.
 */
export async function peelMergeHeads(
  resolver: Pick<RevisionResolver, "peelTags">,
  ids: ObjectId[],
): Promise<ObjectId[]> {
  const out: ObjectId[] = [];
  for (const id of ids) {
    const peeled = await resolver.peelTags(id).catch(() => undefined);
    out.push(peeled?.type === "commit" ? peeled.id : id);
  }
  return out;
}

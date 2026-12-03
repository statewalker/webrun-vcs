/**
 * `git read-tree --debug-unpack`: unpack-trees' traversal dump with read-tree's `debug_merge`
 * as the merge function, which merges nothing (statewalker/webrun-vcs#815).
 *
 * ```text
 * * unpack mask 3, dirmask 0, cnt 2 d/e
 * ent#0 100644 g
 * ent#1 100644 g
 * * 2-way merge
 * index 100644 #0 d/e/g 01058d84
 * ent#1 100644 #2 d/e/g 01058d84
 * ent#2 100644 #3 d/e/g 604cb451
 * ```
 *
 * The walk is tree-walk.c's `traverse_trees` (the earliest name of all trees, a subtree
 * hiding behind `t-1` found by look-ahead, entries returned early skipped later) calling
 * unpack-trees.c's `unpack_callback` (`debug_unpack_callback`, the index entry of the name as
 * `src[0]` when merging, `unpack_single_entry`'s stages: a directory or a file under a
 * directory/file name is the `(conflict)` entry, trees before `head_idx` are stage 1, it
 * stage 2, after it stage 3), then the left-over index entries in index order. read-tree
 * frees the cache-tree before it unpacks, so `traverse_by_cache_tree` never runs.
 */

import type { ObjectId } from "@statewalker/vcs-core";
import { encodeGitPath } from "@statewalker/vcs-utils/encoding";

/** A tree entry as `traverse_trees` hands it on (`struct name_entry`). */
export interface DebugTreeEntry {
  name: string;
  mode: number;
  id: ObjectId;
}

/** An index entry as `debug_stage` prints it (`struct cache_entry`). */
export interface DebugIndexEntry {
  path: string;
  mode: number;
  stage: number;
  objectId: ObjectId;
}

export interface DebugUnpackInput {
  /** The trees' entries, read as stored (canonical modes) */
  loadTree: (id: ObjectId) => Promise<readonly DebugTreeEntry[]>;
  /** The trees given, in order */
  trees: readonly ObjectId[];
  /** `-m`, `--reset` (or `--prefix`): the index takes part and `debug_merge` runs */
  merge: boolean;
  /** The index as read, in index order (path bytes, then stage) */
  index: readonly DebugIndexEntry[];
}

const DIR_MODE = 0o040000;
const CONFLICT = Symbol("df_conflict_entry");
type Stage = DebugIndexEntry | typeof CONFLICT | undefined;

/** tree.c's `name_compare`: bytes, then the shorter first. */
function nameCompare(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return (a[i] as number) - (b[i] as number);
  return a.length - b.length;
}

/** tree-walk.c's `check_entry_match`: 0 found, 1 keep looking, -1 `a` cannot follow. */
function checkEntryMatch(a: Uint8Array, b: Uint8Array): number {
  const cmp = nameCompare(a, b);
  if (cmp === 0) return 0;
  if (cmp > 0) return 1;
  if (a.length < b.length && startsWith(b, a) && (b[a.length] as number) < 0x2f) return 1;
  return -1;
}

function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
  if (prefix.length > bytes.length) return false;
  for (let i = 0; i < prefix.length; i++) if (bytes[i] !== prefix[i]) return false;
  return true;
}

interface Entry extends DebugTreeEntry {
  bytes: Uint8Array;
}

/** tree-walk.c's `struct tree_desc_x`: a tree's entries, its position and the skip list. */
class TreeCursor {
  private pos = 0;
  private readonly skipped = new Set<number>();
  constructor(readonly entries: readonly Entry[]) {}

  /** `extended_entry_extract`: the entry to look at (its index), given `first` or not. */
  extract(first?: Uint8Array): number | undefined {
    while (this.pos < this.entries.length && this.skipped.has(this.pos)) this.pos++;
    if (this.pos >= this.entries.length) return undefined;
    if (!first) return this.pos;
    const match = checkEntryMatch(first, (this.entries[this.pos] as Entry).bytes);
    if (match === 0) return this.pos;
    if (match < 0) return undefined;
    // look-ahead: a subtree named `first` may hide behind the current entry
    for (let probe = this.pos; probe < this.entries.length; probe++) {
      const m = checkEntryMatch(first, (this.entries[probe] as Entry).bytes);
      if (m === 0) return probe;
      if (m < 0) return undefined;
    }
    return undefined;
  }

  /** `update_extended_entry`: past the current entry, or remember one returned early. */
  update(at: number): void {
    if (at === this.pos) this.pos++;
    else this.skipped.add(at);
  }
}

const octal6 = (mode: number) => mode.toString(8).padStart(6, "0");

/** The dump read-tree prints on stdout for these trees, as lines. */
export async function debugUnpack(input: DebugUnpackInput): Promise<string[]> {
  const out: string[] = [];
  const n = input.trees.length;
  const mergeSize = n;
  // builtin/read-tree.c's head_idx: `stage - 2` once `stage - 1` (the trees) reaches 3
  const headIdx = n >= 3 ? n - 1 : 1;
  const used = new Set<number>();
  const byPath = new Map<string, number>();
  input.index.forEach((e, i) => {
    if (!byPath.has(e.path)) byPath.set(e.path, i);
  });

  const load = async (id: ObjectId | undefined): Promise<Entry[]> =>
    id ? (await input.loadTree(id)).map((e) => ({ ...e, bytes: encodeGitPath(e.name) })) : [];

  const stageText = (label: string, ce: Stage) => {
    if (!ce) return `${label} (missing)`;
    if (ce === CONFLICT) return `${label} (conflict)`;
    return `${label} ${octal6(ce.mode)} #${ce.stage} ${ce.path} ${ce.objectId.slice(0, 8)}`;
  };
  const debugMerge = (stages: Stage[]) => {
    out.push(`* ${mergeSize}-way merge`);
    out.push(stageText("index", stages[0]));
    for (let i = 1; i <= mergeSize; i++) out.push(stageText(`ent#${i}`, stages[i]));
  };
  /** mark_ce_used / mark_ce_used_same_name */
  const markUsed = (at: number) => {
    const path = (input.index[at] as DebugIndexEntry).path;
    for (let i = at; i < input.index.length && input.index[i]?.path === path; i++) used.add(i);
  };

  const traverse = async (
    cursors: TreeCursor[],
    path: string,
    prefix: string,
    dfConflicts: number,
  ): Promise<void> => {
    for (;;) {
      const picked: (number | undefined)[] = cursors.map((c) => c.extract());
      let first: Uint8Array | undefined;
      for (let i = 0; i < n; i++) {
        const at = picked[i];
        if (at === undefined) continue;
        const bytes = (cursors[i] as TreeCursor).entries[at]?.bytes as Uint8Array;
        if (!first || nameCompare(bytes, first) < 0) first = bytes;
      }
      if (first) {
        for (let i = 0; i < n; i++) {
          const at = (cursors[i] as TreeCursor).extract(first);
          picked[i] =
            at !== undefined &&
            nameCompare((cursors[i] as TreeCursor).entries[at]?.bytes as Uint8Array, first) === 0
              ? at
              : undefined;
        }
      }
      const names: (Entry | undefined)[] = picked.map((at, i) =>
        at === undefined ? undefined : (cursors[i] as TreeCursor).entries[at],
      );
      let mask = 0;
      let dirmask = 0;
      names.forEach((e, i) => {
        if (!e) return;
        mask |= 1 << i;
        if (e.mode === DIR_MODE) dirmask |= 1 << i;
      });
      if (!mask) break;
      await unpackCallback(names, mask, dirmask, path, prefix, dfConflicts);
      for (let i = 0; i < n; i++) {
        const at = picked[i];
        if (mask & (1 << i) && at !== undefined) (cursors[i] as TreeCursor).update(at);
      }
    }
  };

  const unpackCallback = async (
    names: (Entry | undefined)[],
    mask: number,
    dirmask: number,
    path: string,
    prefix: string,
    dfConflicts: number,
  ) => {
    // debug_unpack_callback
    out.push(`* unpack mask ${mask}, dirmask ${dirmask}, cnt ${n} ${path}`);
    names.forEach((e, i) => {
      out.push(`ent#${i} ${octal6(e ? e.mode : 0)} ${e ? e.name : "(missing)"}`);
    });
    const name = (names.find((e) => e) as Entry).name;
    const full = `${prefix}${name}`;
    // find_cache_entry: the index entry of this very name (a directory's never)
    let src0: number | undefined;
    if (input.merge) {
      const at = byPath.get(full);
      if (at !== undefined && !used.has(at)) src0 = at;
    }
    // unpack_single_entry
    if (!(mask === dirmask && src0 === undefined)) {
      const conflicts = dfConflicts | dirmask;
      const stages: Stage[] = [src0 === undefined ? undefined : input.index[src0]];
      for (let i = 0; i < n; i++) {
        const bit = 1 << i;
        const e = names[i];
        let ce: Stage;
        if (conflicts & bit) ce = CONFLICT;
        else if (e && mask & bit) {
          const stage = !input.merge ? 0 : i + 1 < headIdx ? 1 : i + 1 > headIdx ? 3 : 2;
          ce = { path: full, mode: e.mode, stage, objectId: e.id };
        }
        stages[i + 1] = ce;
      }
      if (input.merge) debugMerge(stages);
    }
    if (src0 !== undefined) markUsed(src0);
    if (dirmask) {
      // traverse_trees_recursive: each tree's subtree of this name, the others empty
      const cursors: TreeCursor[] = [];
      for (let i = 0; i < n; i++) {
        const e = names[i];
        cursors.push(new TreeCursor(dirmask & (1 << i) && e ? await load(e.id) : []));
      }
      await traverse(
        cursors,
        path ? `${path}/${name}` : name,
        `${full}/`,
        dfConflicts | (mask & ~dirmask),
      );
    }
  };

  const roots: TreeCursor[] = [];
  for (const id of input.trees) roots.push(new TreeCursor(await load(id)));
  await traverse(roots, "", "", 0);
  // unpack_trees: the left-over index entries, each through unpack_index_entry
  if (input.merge) {
    for (let i = 0; i < input.index.length; i++) {
      if (used.has(i)) continue;
      debugMerge([input.index[i]]);
      markUsed(i);
    }
  }
  return out;
}

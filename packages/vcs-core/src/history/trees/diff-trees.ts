import type { ObjectId } from "../../common/id/object-id.js";
import type { TreeEntry } from "./tree-entry.js";
import { compareTreeEntries } from "./tree-format.js";
import type { Trees } from "./trees.js";

const TREE = 0o040000;

/** One side of a `TreeChange`: the entry's mode and id. */
export interface TreeChangeSide {
  mode: number;
  id: ObjectId;
}

/**
 * One pair of `diffTrees`: a path (never a tree) with its entry before (`old`, absent when
 * the path was added) and after (`new`, absent when it was removed).
 */
export interface TreeChange {
  path: string;
  old?: TreeChangeSide;
  new?: TreeChangeSide;
}

/**
 * The pairs that differ between trees `a` and `b` (none: the empty tree), as native
 * `git diff-tree -r a b` gives them, in its order, each path under `prefix` when one is given.
 *
 * ```typescript
 * for await (const change of diffTrees(history.trees, parent.tree, commit.tree)) {
 *   if (!change.new) console.log("removed", change.path);
 * }
 * ```
 *
 * The walk is lazy and reads a subtree only when its two ids differ: equal subtrees are
 * skipped by id, and stopping the iteration stops the reads. A file and a directory of one
 * name are two paths (the file removed, the directory's files added); a change of mode or of
 * kind between non-trees (a file to a symlink, a gitlink) is one pair. Gitlinks are leaves.
 * No rename detection.
 */
export async function* diffTrees(
  trees: Trees,
  a: ObjectId | undefined,
  b: ObjectId | undefined,
  prefix = "",
): AsyncGenerator<TreeChange> {
  if (a === b) return;
  const base = prefix === "" || prefix.endsWith("/") ? prefix : `${prefix}/`;
  yield* walk(trees, await read(trees, a), await read(trees, b), base);
}

async function read(trees: Trees, id: ObjectId | undefined): Promise<readonly TreeEntry[]> {
  if (id === undefined) return [];
  const cached = await trees.entries?.(id);
  if (cached) return cached;
  const loaded = await trees.load(id);
  if (!loaded) throw new Error(`diffTrees: tree ${id} not found`);
  const out: TreeEntry[] = [];
  for await (const e of loaded) out.push(e);
  return out;
}

async function* walk(
  trees: Trees,
  left: readonly TreeEntry[],
  right: readonly TreeEntry[],
  base: string,
): AsyncGenerator<TreeChange> {
  let i = 0;
  let j = 0;
  while (i < left.length || j < right.length) {
    const l = left[i];
    const r = right[j];
    const order = !l ? 1 : !r ? -1 : compareTreeEntries(l, r);
    if (order < 0) {
      yield* oneSide(trees, l, base, "old");
      i++;
    } else if (order > 0) {
      yield* oneSide(trees, r, base, "new");
      j++;
    } else {
      i++;
      j++;
      if (l.id === r.id && l.mode === r.mode) continue;
      const path = base + l.name;
      if (l.mode === TREE) {
        yield* walk(trees, await read(trees, l.id), await read(trees, r.id), `${path}/`);
      } else {
        yield { path, old: side(l), new: side(r) };
      }
    }
  }
}

/** An entry only one tree has: itself, or every file below it for a tree. */
async function* oneSide(
  trees: Trees,
  entry: TreeEntry,
  base: string,
  which: "old" | "new",
): AsyncGenerator<TreeChange> {
  const path = base + entry.name;
  if (entry.mode !== TREE) {
    yield { path, [which]: side(entry) };
    return;
  }
  for (const e of await read(trees, entry.id)) yield* oneSide(trees, e, `${path}/`, which);
}

const side = (e: TreeEntry): TreeChangeSide => ({ mode: e.mode, id: e.id });

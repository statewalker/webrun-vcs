import type { ObjectId } from "../../common/id/object-id.js";
import { canonTreeMode } from "./tree-format.js";
import type { Trees } from "./trees.js";

const TREE = 0o040000;

/**
 * One edit of `editTree`: an entry set at a path (a file, a symlink, a gitlink, or a whole
 * tree by its id), or the entry at a path removed: a non-tree entry only, as an index removes
 * one, or, `recursive`, whatever is there, a whole directory included (`git rm -r --cached`).
 */
export type TreeEdit =
  | { path: string; mode: number; id: ObjectId; remove?: undefined }
  | { path: string; remove: true; recursive?: boolean };

/** A directory being edited: its stored id until something in it changes. */
interface Dir {
  id: ObjectId | undefined;
  /** The entries, read on the first walk into the directory. */
  entries: Map<string, Entry> | undefined;
  changed: boolean;
}
type Entry = { mode: number; id: ObjectId | undefined; dir?: Dir };

/**
 * The tree `base` (none: the empty tree) with the edits applied in order, stored, only the
 * trees on the edited paths read and stored again (O(depth) per edit, not O(files)).
 *
 * ```typescript
 * const tree = await editTree(history.trees, commit.tree, [
 *   { path: "src/a.ts", mode: FileMode.REGULAR_FILE, id: blobId },
 *   { path: "docs/old.md", remove: true },
 * ]);
 * ```
 *
 * The result is native git's for an index: `read-tree base`, the edits through
 * `update-index --replace --index-info`, then `write-tree`. So an edit replaces whatever is
 * on its path (a file under a file's name makes it a directory, a file in place of a
 * directory drops the directory), a later edit wins over an earlier one, a removal takes
 * only a non-tree entry (an index holds no entry for a directory) unless it is `recursive`
 * (`git rm -r --cached`), a directory left empty goes, and modes are canonical (100664 is stored as 100644). Edits that change nothing give
 * `base` back, storing nothing.
 */
export async function editTree(
  trees: Trees,
  base: ObjectId | undefined,
  edits: Iterable<TreeEdit>,
): Promise<ObjectId> {
  const root: Dir = { id: base, entries: undefined, changed: false };
  for (const edit of edits) {
    const names = splitPath(edit.path);
    if (edit.remove) await removeAt(trees, root, names, edit.recursive === true);
    else await setAt(trees, root, names, { mode: canonTreeMode(edit.mode), id: edit.id });
  }
  if (!root.changed) return base ?? trees.store([]);
  return (await storeDir(trees, root)) ?? trees.store([]);
}

function splitPath(path: string): string[] {
  const names = path.split("/");
  if (names.some((name) => name === "")) {
    throw new Error(`editTree: empty component in path '${path}'`);
  }
  return names;
}

/** A directory's entries, read from its stored tree the first time. */
async function entriesOf(trees: Trees, dir: Dir): Promise<Map<string, Entry>> {
  if (dir.entries) return dir.entries;
  const entries = new Map<string, Entry>();
  if (dir.id !== undefined) {
    const stored = await trees.load(dir.id);
    if (!stored) throw new Error(`editTree: tree ${dir.id} not found`);
    for await (const e of stored) entries.set(e.name, { mode: e.mode, id: e.id });
  }
  dir.entries = entries;
  return entries;
}

const newDir = (id: ObjectId | undefined, changed = false): Dir => ({
  id,
  entries: undefined,
  changed,
});

async function setAt(
  trees: Trees,
  root: Dir,
  names: string[],
  value: { mode: number; id: ObjectId },
): Promise<void> {
  const path: Dir[] = [];
  let dir = root;
  for (let i = 0; i < names.length - 1; i++) {
    const entries = await entriesOf(trees, dir);
    path.push(dir);
    let entry = entries.get(names[i]);
    if (!entry || entry.mode !== TREE) {
      entry = { mode: TREE, id: undefined, dir: newDir(undefined, true) };
      entries.set(names[i], entry);
    }
    entry.dir ??= newDir(entry.id);
    dir = entry.dir;
  }
  const entries = await entriesOf(trees, dir);
  path.push(dir);
  const name = names[names.length - 1];
  const old = entries.get(name);
  if (old && !old.dir && old.mode === value.mode && old.id === value.id) return;
  entries.set(name, { mode: value.mode, id: value.id });
  for (const d of path) d.changed = true;
}

async function removeAt(
  trees: Trees,
  root: Dir,
  names: string[],
  recursive: boolean,
): Promise<void> {
  const path: Dir[] = [];
  let dir = root;
  for (let i = 0; i < names.length - 1; i++) {
    const entries = await entriesOf(trees, dir);
    path.push(dir);
    const entry = entries.get(names[i]);
    if (!entry || entry.mode !== TREE) return;
    entry.dir ??= newDir(entry.id);
    dir = entry.dir;
  }
  const entries = await entriesOf(trees, dir);
  path.push(dir);
  const name = names[names.length - 1];
  const old = entries.get(name);
  if (!old || (old.mode === TREE && !recursive)) return;
  entries.delete(name);
  for (const d of path) d.changed = true;
}

/** The directory stored, its changed subdirectories first; undefined when it is empty. */
async function storeDir(trees: Trees, dir: Dir): Promise<ObjectId | undefined> {
  if (!dir.changed) return dir.id;
  const out = [];
  for (const [name, entry] of dir.entries ?? []) {
    const id = entry.dir ? await storeDir(trees, entry.dir) : entry.id;
    if (id !== undefined) out.push({ name, mode: entry.mode, id });
  }
  if (out.length === 0) return undefined;
  return trees.store(out);
}

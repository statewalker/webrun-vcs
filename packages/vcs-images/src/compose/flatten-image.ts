/**
 * An image flattened into one tree: its layers applied bottom-up with OCI's whiteout rules,
 * the markers dropped, as `git add -A && git write-tree` gives over a worktree where each
 * layer was checked out in turn and each whiteout applied with `rm -rf`.
 */
import type { ObjectId, TreeEntry } from "@statewalker/vcs-core";
import { OPAQUE_WHITEOUT, WHITEOUT_PREFIX } from "@statewalker/webrun-files-composite";
import { readImage } from "../images/index.js";
import type { ImageHistory } from "../layers/index.js";

const TREE = 0o040000;

/**
 * The tree of image `id` (checked by `readImage`) with all its layers applied bottom-up:
 * `.wh.<name>` removes `<name>` from the layers below, `.wh..wh..opq` everything below in its
 * directory, an upper non-directory replaces a lower directory and the reverse, and every
 * marker is dropped. Directories left empty vanish, as git stores none. Gives the empty tree
 * when nothing is left.
 *
 * @example
 * ```typescript
 * const tree = await flattenImage(history, imageCommit); // one tree, no layers
 * ```
 */
export async function flattenImage(history: ImageHistory, id: string): Promise<ObjectId> {
  const image = await readImage(history, id);
  return flattenLayerTrees(
    history,
    image.manifest.layers.map((layer) => layer.tree),
  );
}

/** The trees `layers` (bottom-up) applied over each other, as {@link flattenImage} does. */
export async function flattenLayerTrees(
  history: Pick<ImageHistory, "trees">,
  layers: ObjectId[],
): Promise<ObjectId> {
  let result: ObjectId | undefined;
  for (const layer of layers) result = await applyLayer(history, result, layer);
  return result ?? history.trees.getEmptyTreeId();
}

async function applyLayer(
  history: Pick<ImageHistory, "trees">,
  lower: ObjectId | undefined,
  upper: ObjectId,
): Promise<ObjectId | undefined> {
  const upperEntries = await entriesOf(history, upper);
  const opaque = upperEntries.some((e) => e.name === OPAQUE_WHITEOUT);
  const hidden = new Set<string>();
  for (const { name } of upperEntries) {
    if (name.startsWith(WHITEOUT_PREFIX) && name !== OPAQUE_WHITEOUT) {
      hidden.add(name.slice(WHITEOUT_PREFIX.length));
    }
  }
  const result = new Map<string, TreeEntry>();
  if (lower !== undefined && !opaque) {
    for (const entry of await entriesOf(history, lower)) {
      if (!hidden.has(entry.name)) result.set(entry.name, entry);
    }
  }
  for (const entry of upperEntries) {
    if (entry.name.startsWith(WHITEOUT_PREFIX)) continue;
    if (entry.mode !== TREE) {
      result.set(entry.name, entry);
      continue;
    }
    const below = result.get(entry.name);
    const merged = await applyLayer(history, below?.mode === TREE ? below.id : undefined, entry.id);
    if (merged === undefined) result.delete(entry.name);
    else result.set(entry.name, { name: entry.name, mode: TREE, id: merged });
  }
  if (result.size === 0) return undefined;
  return history.trees.store([...result.values()]);
}

async function entriesOf(history: Pick<ImageHistory, "trees">, id: ObjectId): Promise<TreeEntry[]> {
  const loaded = await history.trees.load(id);
  if (!loaded) throw new Error(`EIO: tree ${id} is missing`);
  const entries: TreeEntry[] = [];
  for await (const entry of loaded) entries.push(entry);
  return entries;
}

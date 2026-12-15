import { diffTrees, type History, type ObjectId, type TreeChange } from "@statewalker/vcs-core";

import type { WorkingCopy } from "../working-copy.js";
import type { Worktree } from "../worktree/index.js";
import { observeRefWrites, type RefValueChange } from "./observe-ref-writes.js";
import type { RefChange, RepositoryEvent, RepositoryListeners } from "./repository-listeners.js";

/** Longest tag chain followed (a cycle is impossible by hash) */
const MAX_PEEL = 64;

/** The tree `id` peels to (through tags and commits), or undefined when none. */
async function treeOf(
  history: Pick<History, "trees" | "commits" | "tags">,
  id: ObjectId | undefined,
): Promise<ObjectId | undefined> {
  for (let depth = 0; id !== undefined && depth < MAX_PEEL; depth++) {
    if (await history.commits.has(id)) return history.commits.getTree(id);
    if (await history.trees.has(id)) return id;
    if (await history.tags.has(id)) {
      id = await history.tags.getTarget(id);
      continue;
    }
    return undefined;
  }
  return undefined;
}

/** A change of a ref with the lazy diff of the trees its values peel to. */
function refChangeOf(
  history: Pick<History, "trees" | "commits" | "tags"> | undefined,
  change: RefValueChange,
): RefChange {
  return {
    ...change,
    async *diff(): AsyncGenerator<TreeChange> {
      if (!history || change.oldId === change.newId) return;
      const [a, b] = await Promise.all([
        treeOf(history, change.oldId),
        treeOf(history, change.newId),
      ]);
      yield* diffTrees(history.trees, a, b);
    },
  };
}

/**
 * Connects a working copy's listeners to its stores' writes: the ref store's (every write
 * that changed a ref, with the refs it changed), the index file's
 * (`Staging.addWriteListener`, with the paths it changed), the configuration's (a config
 * with `addChangeListener`: GitWorkingCopyConfig's saves and the `git config` writes it is
 * told about) and the worktree's files (`Worktree.addModifiedListener`). The staging is the
 * checkout's when the working copy is made: a staging a command builds for itself (a
 * temporary index) is not observed. Pending worktree changes are told before an index or
 * refs event, so events follow the order of the writes.
 *
 * The stores are observed only while `listeners` has a listener (see `RepositoryListeners`).
 * Returns what disconnects them for good (the working copy's `close()`).
 */
export function connectRepositoryListeners(
  workingCopy: Pick<WorkingCopy, "history" | "checkout" | "config" | "worktree">,
  listeners: RepositoryListeners,
): () => void {
  return listeners.setConnector(() => connectStores(workingCopy, listeners));
}

function connectStores(
  workingCopy: Pick<WorkingCopy, "history" | "checkout" | "config" | "worktree">,
  listeners: RepositoryListeners,
): () => void {
  const removers: Array<() => unknown> = [];
  // a part may be missing (no worktree in a bare repository, a test's partial stores)
  const worktree = workingCopy.worktree as Worktree | undefined;
  // the worktree's writes of an operation come before its index and ref writes: told first
  const dispatchAfterWorktree = (event: RepositoryEvent) => {
    worktree?.flushModified?.();
    listeners.dispatch(event);
  };
  const history = workingCopy.history as History | undefined;
  const refs = history?.refs;
  if (refs) {
    const objects = history.trees && history.commits && history.tags ? history : undefined;
    removers.push(
      observeRefWrites(
        refs,
        (changes) =>
          dispatchAfterWorktree({
            type: "refs-changed",
            updates: changes.map((change) => refChangeOf(objects, change)),
          }),
        { values: true },
      ),
    );
  }
  const staging = workingCopy.checkout?.staging;
  const stopIndex = staging?.addWriteListener?.((write) =>
    dispatchAfterWorktree({ type: "index-changed", paths: write.paths }),
  );
  if (stopIndex) removers.push(stopIndex);
  const config = workingCopy.config as
    | { addChangeListener?: (listener: () => void) => () => void }
    | undefined;
  if (typeof config?.addChangeListener === "function") {
    removers.push(config.addChangeListener(() => listeners.dispatch({ type: "config-changed" })));
  }
  const stopWorktree = worktree?.addModifiedListener?.((modified, deleted) =>
    listeners.dispatch({ type: "working-tree-modified", modified, deleted }),
  );
  if (stopWorktree) removers.push(stopWorktree);
  return () => {
    for (const remove of removers.splice(0)) remove();
  };
}

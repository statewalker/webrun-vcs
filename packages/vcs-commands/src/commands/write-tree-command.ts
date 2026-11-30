/**
 * `git write-tree [--missing-ok]` (builtin/write-tree.c, cache-tree.c's
 * `write_index_as_tree`): the index stored as trees, the root tree's id printed.
 *
 * @example
 * ```typescript
 * // git write-tree
 * const r = await git.writeTree().call(); // { exitCode: 0, stdout: "<tree id>\n", stderr: "" }
 * ```
 */

import { FileMode } from "@statewalker/vcs-core";
import type { CacheTree } from "@statewalker/vcs-working-tree";
import { GitCommand } from "../git-command.js";
import { RemoteConfigStore } from "../remote-config/index.js";
import type { PlumbingTextOutput } from "./check-ref-format-command.js";
import { writeIndexAsTree } from "./merge-support.js";
import { hasPromisorRemote } from "./promisor-remote.js";

/**
 * Writes the index as trees as `git write-tree` does: an index with conflict stages prints
 * `<path>: unmerged (<id>)` for each stage (`verify_cache`) and dies `git-write-tree: error
 * building trees`, as does an entry whose object is missing (`error: invalid object <mode>
 * <id> for '<path>'`, unless {@link setMissingOk}), checked as cache-tree.c's `update_one`
 * checks them: not below a valid cache-tree node whose tree exists, nor a skip-worktree
 * entry when the repository has a promisor remote (`must_check_existence`), never fetching. The index is written again only when its
 * cache-tree was not fully valid (the trees computed are kept there, as git keeps them).
 * It needs no worktree: in a bare repository it uses the index `$GIT_INDEX_FILE` names.
 */
export class WriteTreeCommand extends GitCommand<PlumbingTextOutput> {
  private missingOk = false;

  /** `--missing-ok`: entries naming objects the repository lacks are written as they are. */
  setMissingOk(missingOk = true): this {
    this.checkCallable();
    this.missingOk = missingOk;
    return this;
  }

  async call(): Promise<PlumbingTextOutput> {
    this.checkCallable();
    this.setCallable(false);
    await this.readCurrentIndex(false);
    const entries = [];
    for await (const e of this.staging.entries()) entries.push(e);
    const die = (lines: string[]): PlumbingTextOutput => ({
      exitCode: 128,
      stdout: "",
      stderr: [...lines, "fatal: git-write-tree: error building trees"]
        .map((l) => `${l}\n`)
        .join(""),
    });
    // verify_cache: the first ten conflict stages named, then `...`
    const unmerged = entries
      .filter((e) => e.stage !== 0)
      .map((e) => `${e.path}: unmerged (${e.objectId})`);
    if (unmerged.length > 10) unmerged.splice(10, unmerged.length - 10, "...");
    if (unmerged.length > 0) return die(unmerged);
    // update_one: a null id is invalid even under --missing-ok
    const stored = this.workingCopy.history.objects;
    const objects = this.missingOk ? undefined : stored;
    const nullId = this.objectFormat.nullId;
    // the directories update_one reuses without looking at their entries
    const reused = await reusedDirectories(this.staging.getCacheTree?.(), (id) =>
      stored ? stored.has(id) : Promise.resolve(false),
    );
    // must_check_existence: a sparse partial clone leaves skip-worktree blobs out
    const promisor = hasPromisorRemote(RemoteConfigStore.from(this.workingCopy));
    for (const e of entries) {
      if (e.intentToAdd || e.mode === FileMode.GITLINK) continue;
      if (reused.some((dir) => dir === "" || e.path.startsWith(dir))) continue;
      const checked = objects && !(promisor && e.skipWorktree);
      if (e.objectId === nullId || (checked && !(await objects.has(e.objectId)))) {
        const mode = e.mode.toString(8).padStart(6, "0");
        return die([`error: invalid object ${mode} ${e.objectId} for '${e.path}'`]);
      }
    }
    const treeId = await writeIndexAsTree(this.staging, this.trees, this.objectFormat);
    return { exitCode: 0, stdout: `${treeId}\n`, stderr: "" };
  }
}

/**
 * The directories (`""` for the root, else `<dir>/`) whose cache-tree node update_one
 * reuses: valid, its tree stored. The nodes below such a node are not looked at.
 */
async function reusedDirectories(
  tree: CacheTree | undefined,
  has: (id: string) => Promise<boolean>,
): Promise<string[]> {
  const out: string[] = [];
  const visit = async (node: CacheTree, dir: string): Promise<void> => {
    if (node.entryCount >= 0 && node.id !== undefined && (await has(node.id))) {
      out.push(dir);
      return;
    }
    for (const sub of node.subtrees) await visit(sub.tree, `${dir}${sub.name}/`);
  };
  if (tree) await visit(tree, "");
  return out;
}

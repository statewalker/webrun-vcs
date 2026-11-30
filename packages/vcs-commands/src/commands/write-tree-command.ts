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
import { IndexUnreadableError } from "../errors/index.js";
import { GitCommand } from "../git-command.js";
import type { PlumbingTextOutput } from "./check-ref-format-command.js";
import { writeIndexAsTree } from "./merge-support.js";

/**
 * Writes the index as trees as `git write-tree` does: an index with conflict stages prints
 * `<path>: unmerged (<id>)` for each stage (`verify_cache`) and dies `git-write-tree: error
 * building trees`, as does an entry whose object is missing (`error: invalid object <mode>
 * <id> for '<path>'`, unless {@link setMissingOk}). The index is written again only when its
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
    try {
      await this.readCurrentIndex(false);
    } catch (error) {
      // an index file git cannot read: its death (do_read_index)
      if (!(error instanceof IndexUnreadableError)) throw error;
      return { exitCode: 128, stdout: "", stderr: `${error.message}\n` };
    }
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
    const objects = this.missingOk ? undefined : this.workingCopy.history.objects;
    const nullId = this.objectFormat.nullId;
    for (const e of entries) {
      if (e.intentToAdd || e.mode === FileMode.GITLINK) continue;
      if (e.objectId === nullId || (objects && !(await objects.has(e.objectId)))) {
        const mode = e.mode.toString(8).padStart(6, "0");
        return die([`error: invalid object ${mode} ${e.objectId} for '${e.path}'`]);
      }
    }
    const treeId = await writeIndexAsTree(this.staging, this.trees, this.objectFormat);
    return { exitCode: 0, stdout: `${treeId}\n`, stderr: "" };
  }
}

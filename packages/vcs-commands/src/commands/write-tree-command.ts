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

import { FileMode, PromisorFetchError } from "@statewalker/vcs-core";
import type { CacheTree, StagingEntry } from "@statewalker/vcs-working-tree";
import { IndexUnreadableError } from "../errors/index.js";
import { GitCommand } from "../git-command.js";
import { RemoteConfigStore } from "../remote-config/index.js";
import type { PlumbingTextOutput } from "./check-ref-format-command.js";
import { verifyCacheLines, writeIndexAsTree } from "./merge-support.js";
import { hasPromisorRemote, promisorOf } from "./promisor-remote.js";

/**
 * Writes the index as trees as `git write-tree` does: an index with conflict stages prints
 * `<path>: unmerged (<id>)` for each stage (`verify_cache`) and dies `git-write-tree: error
 * building trees`, as does an entry whose object is missing (`error: invalid object <mode>
 * <id> for '<path>'`, unless {@link setMissingOk}), checked as cache-tree.c's `update_one`
 * checks them: not below a valid cache-tree node whose tree exists, nor a skip-worktree
 * entry when the repository has a promisor remote (`must_check_existence`). In a partial
 * clone the entries it checks are fetched first in one batch (`cache_tree_update`'s
 * `prefetch_cache_entries`, not under `--missing-ok`), and every check fetches what is still
 * absent (`has_object_file`). The index is written again only when its cache-tree was not
 * fully valid (the trees computed are kept there, as git keeps them).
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
    // verify_cache: the first ten conflict stages named, then `...`
    const unmerged = entries
      .filter((e) => e.stage !== 0)
      .map((e) => `${e.path}: unmerged (${e.objectId})`);
    if (unmerged.length > 10) unmerged.splice(10, unmerged.length - 10, "...");
    if (unmerged.length > 0) return die(unmerged);
    // verify_cache's second check: a file and a directory of one name (an index git's
    // update-index of 2.43 lets through), before update_one looks at any object
    const clashes = verifyCacheLines(entries);
    if (clashes.length > 0) return die(clashes);
    // update_one: a null id is invalid even under --missing-ok
    const stored = this.workingCopy.history.objects;
    const objects = this.missingOk ? undefined : stored;
    const nullId = this.objectFormat.nullId;
    // must_check_existence: a sparse partial clone leaves skip-worktree blobs out
    const promisor = hasPromisorRemote(RemoteConfigStore.from(this.workingCopy));
    const lazy = promisorOf(this.workingCopy);
    const fetching = lazy?.hasPromisorRemote() ? lazy : undefined;
    // what the fetches of this call print (`warning: lazy fetching disabled; ...` when
    // GIT_NO_LAZY_FETCH refuses a batch without dying: fetch_objects's warning), before
    // whatever this call prints next, as git's stderr has them; never an earlier command's,
    // nor those of a command running alongside (its own run, statewalker/webrun-vcs#824)
    const run = this.promisorRun() ?? lazy?.currentRun();
    const warningsBefore = run?.lines.length ?? 0;
    const withWarnings = (out: PlumbingTextOutput, more: readonly string[] = []) => {
      const warnings = run?.lines.slice(warningsBefore) ?? [];
      warnings.push(...more.filter((w) => !warnings.includes(w)));
      if (warnings.length === 0) return out;
      return { ...out, stderr: `${warnings.map((l) => `${l}\n`).join("")}${out.stderr}` };
    };
    // has_object_file: an absent object is fetched from the promisor remotes first
    const has = async (id: string): Promise<boolean> => {
      if (!stored) return false;
      if (await stored.has(id)) return true;
      if (!fetching?.lazyFetchEnabled) return false;
      await fetching.fetchObjects([id], run);
      return stored.has(id);
    };
    const cacheTree = this.staging.getCacheTree?.();
    try {
      // write_index_as_tree updates the cache-tree (and prefetches) only when not fully valid
      if (fetching && objects && !(cacheTree && (await fullyValid(cacheTree, has)))) {
        // cache_tree_update's prefetch_cache_entries, before update_one looks at anything
        await fetching.prefetch(
          entries
            .filter((e) => e.mode !== FileMode.GITLINK && !(promisor && e.skipWorktree))
            .map((e) => e.objectId)
            .filter((id) => id !== nullId),
          run,
        );
      }
      return withWarnings(
        await this.checkAndWrite(entries, cacheTree, has, objects !== undefined, promisor),
      );
    } catch (error) {
      // promisor_remote_get_direct dies for a promisor object no remote sent; its warnings
      // are among this call's, each printed once
      if (!(error instanceof PromisorFetchError)) throw error;
      return withWarnings(dies([`fatal: ${error.message}`]), error.warnings);
    }
  }

  private async checkAndWrite(
    entries: readonly StagingEntry[],
    cacheTree: CacheTree | undefined,
    has: (id: string) => Promise<boolean>,
    checkObjects: boolean,
    promisor: boolean,
  ): Promise<PlumbingTextOutput> {
    const nullId = this.objectFormat.nullId;
    // the directories update_one reuses without looking at their entries
    const reused = await reusedDirectories(cacheTree, has);
    for (const e of entries) {
      if (e.intentToAdd || e.mode === FileMode.GITLINK) continue;
      if (reused.some((dir) => dir === "" || e.path.startsWith(dir))) continue;
      const checked = checkObjects && !(promisor && e.skipWorktree);
      if (e.objectId === nullId || (checked && !(await has(e.objectId)))) {
        const mode = e.mode.toString(8).padStart(6, "0");
        return die([`error: invalid object ${mode} ${e.objectId} for '${e.path}'`]);
      }
    }
    const treeId = await writeIndexAsTree(this.staging, this.trees, this.objectFormat);
    return { exitCode: 0, stdout: `${treeId}\n`, stderr: "" };
  }
}

/** A death: git's lines on stderr, exit 128. */
const dies = (lines: string[]): PlumbingTextOutput => ({
  exitCode: 128,
  stdout: "",
  stderr: lines.map((l) => `${l}\n`).join(""),
});

/** write-tree's own death (`git-write-tree: error building trees`) after git's lines. */
const die = (lines: string[]): PlumbingTextOutput =>
  dies([...lines, "fatal: git-write-tree: error building trees"]);

/** cache_tree_fully_valid: every node valid, its tree stored (fetched when promised). */
async function fullyValid(
  node: CacheTree,
  has: (id: string) => Promise<boolean>,
): Promise<boolean> {
  if (node.entryCount < 0 || node.id === undefined || !(await has(node.id))) return false;
  for (const sub of node.subtrees) if (!(await fullyValid(sub.tree, has))) return false;
  return true;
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

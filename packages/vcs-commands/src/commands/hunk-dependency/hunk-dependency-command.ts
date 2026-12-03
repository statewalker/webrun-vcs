/**
 * `git.hunkDependencies()`: the hunk dependency map of the uncommitted changes (the
 * worktree's, the index's, or a tree's against the tip) over `base..tip`. See
 * {@link computeHunkDependencies}.
 *
 * @example
 * ```typescript
 * const map = await git.hunkDependencies().setBase("main").call();
 * for (const hunk of map.hunks) {
 *   // hunk.commits: the commits of main..HEAD it depends on (empty: free)
 * }
 * ```
 */

import type { ObjectId } from "@statewalker/vcs-core";
import { RevisionError } from "../../errors/index.js";
import { GitCommand } from "../../git-command.js";
import { readIndex } from "../merge-support.js";
import { WorkingCopyStashProvider } from "../stash-working-tree.js";
import type { AbsorbSource } from "./absorb-command.js";
import { computeHunkDependencies, type HunkDependencyMap } from "./hunk-dependency.js";

export class HunkDependencyCommand extends GitCommand<HunkDependencyMap> {
  private base?: string;
  private tip?: string;
  private source: AbsorbSource = "worktree";
  private tree?: string;

  /** The range's base (a commit-ish; required). */
  setBase(base: string): this {
    this.checkCallable();
    this.base = base;
    return this;
  }

  /** The branch tip (a commit-ish, default HEAD). */
  setTip(tip: string): this {
    this.checkCallable();
    this.tip = tip;
    return this;
  }

  /** The uncommitted changes: the worktree's tracked files (default) or the index. */
  setSource(source: AbsorbSource): this {
    this.checkCallable();
    this.source = source;
    return this;
  }

  /** The changes from the tip to this tree (a tree-ish) instead. */
  setTree(tree: string): this {
    this.checkCallable();
    this.tree = tree;
    return this;
  }

  async call(): Promise<HunkDependencyMap> {
    this.checkCallable();
    this.setCallable(false);
    if (this.base === undefined) throw new RevisionError("", "hunk dependencies need a base");
    const base = await this.commitOf(this.base);
    const tip = await this.commitOf(this.tip ?? "HEAD");
    return computeHunkDependencies(
      {
        workingCopy: this.workingCopy,
        trees: this.trees,
        blobs: this.blobs,
        commits: this.commits,
      },
      base,
      tip,
      await this.targetTree(tip),
    );
  }

  private async commitOf(name: string): Promise<ObjectId> {
    const resolver = this.revisionResolver();
    const id = await resolver.resolve(name);
    const commit = id !== undefined ? await resolver.commitReference(id) : undefined;
    if (!commit) throw new RevisionError(name, `not a commit: ${name}`);
    return commit;
  }

  private async targetTree(tip: ObjectId): Promise<ObjectId> {
    if (this.tree !== undefined) {
      const id = await this.revisionResolver().resolve(`${this.tree}^{tree}`);
      if (!id) throw new RevisionError(this.tree, `not a tree object: ${this.tree}`);
      return id;
    }
    const headTree = await this.commits.getTree(tip);
    if (this.source === "index") {
      const { unmerged } = await readIndex(this.staging);
      if (unmerged.length > 0) throw new RevisionError("", "the index has unmerged entries");
      return this.staging.writeTree(this.trees);
    }
    const worktree = this.worktreeAccess;
    if (!worktree) throw new RevisionError("", "no worktree");
    return new WorkingCopyStashProvider({
      workingCopy: this.workingCopy,
      trees: this.trees,
      blobs: this.blobs,
      staging: this.staging,
      worktree,
      headTree: async () => headTree,
    }).getWorkingTree();
  }
}

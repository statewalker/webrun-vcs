/**
 * `absorb` (no git counterpart; GitButler's absorb, `git absorb`): each uncommitted hunk that
 * depends on exactly one commit of `base..tip` ({@link computeHunkDependencies}) is folded
 * into that commit, as `git commit --fixup=<commit>` of each commit's hunks followed by
 * `git rebase -i --autosquash <base>` would fold them, but in memory: the range is replayed
 * with merge-ort picks (the `git history` machinery), each fixed-up commit keeping its
 * author and message, and the branches on the range move in one ref transaction.
 *
 * @example
 * ```typescript
 * const result = await git.absorb().setBase("main").call();
 * // result.absorbed: each hunk and the commit it went into
 * // result.left: hunks left uncommitted, why, and the commits they depend on
 * ```
 *
 * Hunks with no dependency, several, a binary file's, or one whose commit has a merge
 * after it in the range stay uncommitted and are reported (or, with
 * {@link AbsorbCommand.setFallbackCommit}, go to that commit when it can take them). A
 * group whose replay conflicts is left too (`conflict`) and the rest absorbed. The worktree
 * is never written: its bytes stay as they are, and the absorbed hunks disappear from the
 * diff because the branch now holds them. With the worktree as the source, the index
 * entries of the absorbed paths still at the tip's version are reset to the new HEAD
 * (`git reset -- <paths>`; staged changes are kept); with the
 * index as the source neither changes. With {@link AbsorbCommand.setTree} a branch that is
 * not checked out can absorb a tree's changes, and nothing but refs is written.
 */

import type { Commit, ObjectId } from "@statewalker/vcs-core";
import { copyPersonIdentVerbatim, FileMode } from "@statewalker/vcs-core";
import {
  HistoryCommandBase,
  type HistoryRefUpdate,
  type HistoryResult,
} from "../history-command.js";
import { flatTree, readIndex, storeFlatTree } from "../merge-support.js";
import { readBlob } from "../ort-merge.js";
import { ResetCommand } from "../reset-command.js";
import { WorkingCopyStashProvider } from "../stash-working-tree.js";
import type { CheckedEntry } from "../worktree-overwrite-checks.js";
import {
  applyHunks,
  computeHunkDependencies,
  type HunkDependency,
  type HunkDependencyFile,
  type HunkDependencyMap,
} from "./hunk-dependency.js";

/** Where the uncommitted changes come from. */
export type AbsorbSource = "worktree" | "index";

/** Why a hunk was not absorbed. */
export type AbsorbLeftReason =
  /** it depends on no commit of the range */
  | "no-dependency"
  /** it depends on several commits */
  | "ambiguous"
  /** its commit is a merge, or a merge follows it in the range (merges are not replayed) */
  | "merge"
  /** a binary file's change */
  | "binary"
  /** folding it, or replaying the commits after it, conflicted */
  | "conflict";

/** A hunk folded into a commit. */
export interface AbsorbedHunk {
  hunk: HunkDependency;
  /** The commit it was folded into (its id before the rewrite) */
  commit: ObjectId;
}

/** A hunk left uncommitted. */
export interface LeftHunk {
  hunk: HunkDependency;
  reason: AbsorbLeftReason;
  /** The commits it depends on */
  commits: ObjectId[];
}

/** What {@link AbsorbCommand} did. */
export interface AbsorbResult extends HistoryResult {
  /** The hunk dependency map it worked from (undefined when it stopped before) */
  map?: HunkDependencyMap;
  absorbed: AbsorbedHunk[];
  left: LeftHunk[];
  /** Each rewritten commit's new id, by its old id */
  rewritten: Map<ObjectId, ObjectId>;
}

/** The hunks folded into one commit. */
interface Group {
  target: ObjectId;
  index: number;
  hunks: Set<HunkDependency>;
}

/** A commit of the range. */
interface RangeCommit {
  id: ObjectId;
  commit: Commit;
}

export class AbsorbCommand extends HistoryCommandBase {
  private base?: string;
  private tip?: string;
  private source: AbsorbSource = "worktree";
  private tree?: string;
  private fallback?: string;
  private absorbed: AbsorbedHunk[] = [];
  private left: LeftHunk[] = [];
  private map?: HunkDependencyMap;
  private readonly rewrittenIds = new Map<ObjectId, ObjectId>();

  /** The range's base (a commit-ish; required): commits it reaches are never rewritten. */
  setBase(base: string): this {
    this.checkCallable();
    this.base = base;
    return this;
  }

  /** The branch tip (a commit-ish, default HEAD); the refs at the rewritten commits move. */
  setTip(tip: string): this {
    this.checkCallable();
    this.tip = tip;
    return this;
  }

  /** Absorb the worktree's changes to tracked files (default) or the index's. */
  setSource(source: AbsorbSource): this {
    this.checkCallable();
    this.source = source;
    return this;
  }

  /**
   * Absorb the changes from the tip to this tree (a tree-ish) instead of the worktree or
   * the index: neither is read or written, so the tip can be a branch not checked out.
   */
  setTree(tree: string): this {
    this.checkCallable();
    this.tree = tree;
    return this;
  }

  /**
   * Where hunks with no dependency go, and hunks with several when this commit comes at or
   * after all of them (a commit of the range with no merge after it); the others stay.
   */
  setFallbackCommit(commit: string): this {
    this.checkCallable();
    this.fallback = commit;
    return this;
  }

  override async call(): Promise<AbsorbResult> {
    const result = await super.call();
    return {
      ...result,
      ...(this.map ? { map: this.map } : {}),
      absorbed: this.absorbed,
      left: this.left,
      rewritten: this.rewrittenIds,
    };
  }

  protected async run(): Promise<HistoryRefUpdate[]> {
    if (this.base === undefined) this.refuse("error: absorb needs a base");
    const baseName = this.base as string;
    const tipName = this.tip ?? "HEAD";
    const base = await this.commitNamed(baseName);
    if (!base) this.refuse(`error: commit cannot be found: ${baseName}`);
    const tip = await this.commitNamed(tipName);
    if (!tip) this.refuse(`error: commit cannot be found: ${tipName}`);
    const targetTree = await this.targetTree(tip as ObjectId);
    const map = await computeHunkDependencies(
      {
        workingCopy: this.workingCopy,
        trees: this.trees,
        blobs: this.blobs,
        commits: this.commits,
      },
      base as ObjectId,
      tip as ObjectId,
      targetTree,
    );
    this.map = map;
    const range: RangeCommit[] = [];
    for (const id of map.commits) range.push({ id, commit: await this.loadCommit(id) });
    const indexOf = new Map(range.map((c, i) => [c.id, i]));
    const lastMerge = range.reduce((last, c, i) => (c.commit.parents.length > 1 ? i : last), -1);
    let fallbackIndex: number | undefined;
    if (this.fallback !== undefined) {
      const id = await this.commitNamed(this.fallback);
      const at = id !== undefined ? indexOf.get(id) : undefined;
      if (at === undefined || at <= lastMerge) {
        this.refuse(
          `error: fallback commit ${this.fallback} is not on the range after its last merge`,
        );
      }
      fallbackIndex = at;
    }

    // the assignment
    const groups = new Map<number, Group>();
    const assign = (hunk: HunkDependency, index: number) => {
      const target = range[index] as RangeCommit;
      let group = groups.get(index);
      if (!group) {
        group = { target: target.id, index, hunks: new Set() };
        groups.set(index, group);
      }
      group.hunks.add(hunk);
    };
    for (const hunk of map.hunks) {
      const at = hunk.commits.map((c) => indexOf.get(c) as number);
      const latest = at.length > 0 ? Math.max(...at) : -1;
      let reason: AbsorbLeftReason | undefined;
      if (hunk.kind === "binary") reason = "binary";
      else if (at.some((i) => i <= lastMerge)) reason = "merge";
      else if (at.length === 1) assign(hunk, latest);
      else if (fallbackIndex !== undefined && latest <= fallbackIndex) assign(hunk, fallbackIndex);
      else reason = at.length === 0 ? "no-dependency" : "ambiguous";
      if (reason) this.left.push({ hunk, reason, commits: hunk.commits });
    }

    // replay; a group whose fold or later picks conflict is left, and the rest tried again
    let updates: HistoryRefUpdate[] = [];
    let outcome: { tip: ObjectId; mapped: Map<ObjectId, ObjectId> } | undefined;
    while (groups.size > 0) {
      const replay = await this.replayRange(range, groups, map, tip as ObjectId);
      if ("tip" in replay) {
        outcome = replay;
        break;
      }
      const group = groups.get(replay.conflicted) as Group;
      groups.delete(replay.conflicted);
      for (const hunk of group.hunks) {
        this.left.push({ hunk, reason: "conflict", commits: hunk.commits });
      }
    }
    this.left.sort((a, b) => map.hunks.indexOf(a.hunk) - map.hunks.indexOf(b.hunk));
    if (!outcome) return [];
    for (const group of [...groups.values()].sort((a, b) => a.index - b.index)) {
      for (const hunk of group.hunks) this.absorbed.push({ hunk, commit: group.target });
    }
    this.absorbed.sort((a, b) => map.hunks.indexOf(a.hunk) - map.hunks.indexOf(b.hunk));
    for (const [from, to] of outcome.mapped) if (from !== to) this.rewrittenIds.set(from, to);
    updates = await this.refUpdates(range, outcome.mapped);
    const applied = await this.applyPendingUpdates(
      updates,
      "absorb",
      "error: failed updating the branch",
    );
    if (!this.isDryRun && this.tree === undefined && this.source === "worktree") {
      await this.resetAbsorbedPaths(tip as ObjectId);
    }
    return applied;
  }

  /** The tree the uncommitted changes lead to. */
  private async targetTree(tip: ObjectId): Promise<ObjectId> {
    if (this.tree !== undefined) {
      const resolver = this.revisionResolver();
      let id: ObjectId | undefined;
      try {
        id = await resolver.resolve(`${this.tree}^{tree}`);
      } catch {
        id = undefined;
      }
      if (!id) this.refuse(`error: not a tree object: ${this.tree}`);
      return id as ObjectId;
    }
    const head = await this.commitNamed("HEAD");
    if (head !== tip) {
      this.refuse("error: the worktree and the index belong to HEAD; give a tree to absorb");
    }
    const headTree = await this.commits.getTree(tip);
    if (this.source === "index") {
      const { unmerged } = await readIndex(this.staging);
      if (unmerged.length > 0) this.refuse("error: the index has unmerged entries");
      return this.staging.writeTree(this.trees);
    }
    const worktree = this.worktreeOrNone();
    if (!worktree) this.refuse("error: cannot absorb the worktree in a bare repository");
    const provider = new WorkingCopyStashProvider({
      workingCopy: this.workingCopy,
      trees: this.trees,
      blobs: this.blobs,
      staging: this.staging,
      worktree: worktree as NonNullable<typeof worktree>,
      headTree: async () => headTree,
    });
    return provider.getWorkingTree();
  }

  /**
   * The fixup trees, as `git commit --fixup` makes them one after the other on the tip
   * (the groups oldest target first): each the previous one with its group's hunks applied.
   */
  private async fixupTrees(
    groups: Group[],
    map: HunkDependencyMap,
    tip: ObjectId,
  ): Promise<{ parentTree: ObjectId; tree: ObjectId }[]> {
    const tipTree = await this.commits.getTree(tip);
    const entries = await flatTree(this.trees, tipTree);
    const out: { parentTree: ObjectId; tree: ObjectId }[] = [];
    let parentTree = tipTree as ObjectId;
    const done = new Set<HunkDependency>();
    for (const group of groups) {
      for (const h of group.hunks) done.add(h);
      for (const file of map.files) {
        if (!file.hunks.some((h) => group.hunks.has(h))) continue;
        await this.applyFile(entries, file, (h) => done.has(h));
      }
      const tree = await storeFlatTree(this.trees, entries);
      out.push({ parentTree, tree });
      parentTree = tree;
    }
    return out;
  }

  /** A file at its tip path with the selected hunks applied. */
  private async applyFile(
    entries: Map<string, CheckedEntry>,
    file: HunkDependencyFile,
    selected: (hunk: HunkDependency) => boolean,
  ): Promise<void> {
    if (file.hunks.some((h) => h.deletesFile && selected(h))) {
      entries.delete(file.oldPath);
      return;
    }
    const oldBytes = file.oldId ? await readBlob(this.blobs, file.oldId) : new Uint8Array(0);
    const newBytes = file.newId ? await readBlob(this.blobs, file.newId) : new Uint8Array(0);
    const content = applyHunks(oldBytes, newBytes, file.hunks, selected);
    const objectId = await this.blobs.store([content]);
    const mode = (file.oldMode ?? file.newMode ?? FileMode.REGULAR_FILE) as CheckedEntry["mode"];
    entries.set(file.oldPath, { mode, objectId } as CheckedEntry);
  }

  /**
   * The range replayed from the oldest target on (picks as replay.c's, the fixups folded
   * as autosquash's `fixup` picks); the index of a group that conflicted otherwise.
   */
  private async replayRange(
    range: RangeCommit[],
    groupMap: Map<number, Group>,
    map: HunkDependencyMap,
    tip: ObjectId,
  ): Promise<{ tip: ObjectId; mapped: Map<ObjectId, ObjectId> } | { conflicted: number }> {
    const groups = [...groupMap.values()].sort((a, b) => a.index - b.index);
    const fixups = await this.fixupTrees(groups, map, tip);
    const first = (groups[0] as Group).index;
    const mapped = new Map<ObjectId, ObjectId>();
    let previous: ObjectId | undefined;
    for (let i = first; i < range.length; i++) {
      const { id, commit } = range[i] as RangeCommit;
      let current: ObjectId;
      if (previous === undefined) current = id;
      else {
        const picked = await this.pickCommit({ ...commit, id }, previous, "keep");
        if (picked === undefined) {
          const before = groups.filter((g) => g.index < i);
          return { conflicted: (before[before.length - 1] as Group).index };
        }
        current = picked;
      }
      const at = groups.findIndex((g) => g.index === i);
      if (at >= 0) {
        const fixup = fixups[at] as { parentTree: ObjectId; tree: ObjectId };
        const picked = (await this.commits.load(current)) as Commit;
        const name = await this.abbreviateObjectId(id);
        const merged = await this.mergeTrees(fixup.parentTree, picked.tree, fixup.tree, {
          base: `parent of fixup! ${name}`,
          ours: "HEAD",
          theirs: `fixup! ${name}`,
        });
        if (!merged.clean) return { conflicted: i };
        const written = await this.writeCommit({
          tree: merged.tree,
          parents: picked.parents,
          author: copyPersonIdentVerbatim(commit.author),
          committer: this.resolveCommitter(),
          message: commit.message,
          ...(commit.encoding ? { encoding: commit.encoding } : {}),
        });
        if (!written) this.refuse("error: failed to write commit object");
        current = written as ObjectId;
      }
      mapped.set(id, current);
      previous = current;
    }
    const last = fixups[fixups.length - 1] as { tree: ObjectId };
    const newTip = previous as ObjectId;
    if ((await this.commits.getTree(newTip)) !== last.tree) {
      this.refuse(
        "error: the replayed branch does not hold the absorbed hunks; nothing was changed",
      );
    }
    return { tip: newTip, mapped };
  }

  /**
   * The refs at the replayed commits (branches, a detached HEAD; with `--update-refs=head`
   * HEAD's branch alone), as `git history` moves them.
   */
  private async refUpdates(
    range: RangeCommit[],
    mapped: Map<ObjectId, ObjectId>,
  ): Promise<HistoryRefUpdate[]> {
    const headRef = await this.refsStore.get("HEAD");
    const detached = !headRef || !("target" in headRef);
    const headBranch = detached ? "HEAD" : (headRef as { target: string }).target;
    const decorations = await this.decorations();
    const updates: HistoryRefUpdate[] = [];
    for (const { id } of range) {
      const newId = mapped.get(id);
      if (newId === undefined || newId === id) continue;
      for (const d of decorations.get(id) ?? []) {
        if (d.head && !detached) continue;
        const wanted =
          this.refsMode === "head"
            ? d.name === headBranch
            : d.name.startsWith("refs/heads/") || d.name === headBranch;
        if (wanted) updates.push({ ref: d.name, oldId: id, newId });
      }
    }
    return updates;
  }

  /**
   * `git reset -q -- <paths>` of the absorbed files whose index entry is still the old
   * tip's: their entries follow HEAD. An entry with staged changes (or a path the index no
   * longer has, the old path of a rename) is left as it is, so nothing staged is lost.
   */
  private async resetAbsorbedPaths(oldTip: ObjectId): Promise<void> {
    const tipEntries = await flatTree(this.trees, await this.commits.getTree(oldTip));
    const { index } = await readIndex(this.staging);
    const paths = new Set<string>();
    for (const { hunk } of this.absorbed) {
      const atTip = tipEntries.get(hunk.oldPath);
      const staged = index.get(hunk.oldPath);
      if (!atTip || !staged) continue;
      if (atTip.objectId !== staged.objectId || atTip.mode !== staged.mode) continue;
      paths.add(hunk.oldPath);
    }
    if (paths.size === 0) return;
    const reset = new ResetCommand(this.workingCopy).setQuiet(true);
    for (const path of paths) reset.addPath(`:(literal)${path}`);
    await reset.call();
  }
}

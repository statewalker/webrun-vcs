import type { PersonIdent } from "@statewalker/vcs-core";

import { parseGitBool } from "@statewalker/vcs-utils";

import { GitApiError } from "../errors/git-api-error.js";
import { GitCommand } from "../git-command.js";
import { RemoteConfigStore } from "../remote-config/index.js";
import { type ContentMergeStrategy, MergeStrategy } from "../results/merge-result.js";
import { type RevertResult, RevertStatus } from "../results/revert-result.js";
import { CommitCommand, type CommitEditor } from "./commit-command.js";
import { favorOf } from "./merge-command.js";
import { headTreeOf, runGitMergeResolve } from "./merge-resolve.js";
import { OperationState } from "./merge-support.js";
import { CleanupMode } from "./message-cleanup.js";
import {
  type PickCommitMode,
  type PickOutcome,
  PickSequencer,
  pickOptionsConflict,
  SequencerOperation,
} from "./sequencer-pick.js";

/**
 * Revert commits on current branch.
 *
 * Equivalent to `git revert`: each commit's change undone by git's merge-ort (the commit as
 * base, its parent as theirs), written to the index and the working tree, and committed as
 * `Revert "<subject>"`. Refused, with git's messages, on staged changes, unmerged entries,
 * or where it would overwrite local changes or untracked files. A conflict stops with
 * git's markers (`>>>>>>> parent of <abbrev> (<subject>)`), stages 1-3 and git's state
 * (`REVERT_HEAD`, `MERGE_MSG`, `AUTO_MERGE`, `sequencer/` for several commits), so native
 * git can continue or abort it and the other way round ({@link setOperation}).
 *
 * @example
 * ```typescript
 * // Revert a single commit
 * const result = await git.revert().include(commitId).call();
 *
 * // Revert without committing
 * await git.revert().include(commitId).setNoCommit(true).call();
 *
 * // Revert a merge commit
 * await git.revert().include(mergeCommitId).setMainlineParentNumber(1).call();
 * ```
 */
export class RevertCommand extends GitCommand<RevertResult> {
  private includes: string[] = [];
  private noCommit = false;
  private mainlineParent?: number;
  private strategy: MergeStrategy = MergeStrategy.RECURSIVE;
  private contentStrategy?: ContentMergeStrategy;
  private strategyGiven = false;
  private strategyOptions: string[] = [];
  /** Whose behaviour to follow where git 2.43 and 2.5x differ (default: the hooks') */
  private compatibility?: "2.43" | "2.56";
  private ourCommitName?: string;
  private reflogPrefix = "revert:";
  private operation = SequencerOperation.START;
  private committer?: PersonIdent;
  private edit?: boolean;
  private cleanupMode?: CleanupMode;
  /** `-S[<keyid>]` / `--no-gpg-sign` (undefined: `commit.gpgSign`) */
  private sign?: boolean | string;
  private editor?: CommitEditor;
  private signoff = false;
  private reference?: boolean;

  /**
   * Add a commit to revert.
   *
   * @param refOrId Commit ID or reference to revert
   */
  include(refOrId: string): this {
    this.checkCallable();
    this.includes.push(refOrId);
    return this;
  }

  /**
   * Set whether to commit after revert (`--no-commit` when true).
   *
   * @param noCommit Whether to skip committing (default: false)
   */
  setNoCommit(noCommit: boolean): this {
    this.checkCallable();
    this.noCommit = noCommit;
    return this;
  }

  /**
   * Set mainline parent number for reverting merge commits.
   *
   * @param parent Parent number (1 = first parent, 2 = second parent)
   */
  setMainlineParentNumber(parent: number): this {
    this.checkCallable();
    this.mainlineParent = parent;
    return this;
  }

  /**
   * Set the merge strategy (`-s`): a revert always runs merge-ort, but a strategy given is
   * saved in `sequencer/opts` for a run of several commits.
   *
   * @param strategy Merge strategy to use
   */
  setStrategy(strategy: MergeStrategy): this {
    this.checkCallable();
    this.strategy = strategy;
    this.strategyGiven = true;
    return this;
  }

  /**
   * The `-X <option>`s (merge-ort's parse_merge_opt: `ours`, `theirs`, `subtree[=<path>]`,
   * `patience`, `diff-algorithm=<name>`, `ignore-space-change`, `ignore-all-space`,
   * `ignore-space-at-eol`, `ignore-cr-at-eol`, `renormalize`, `no-renames`,
   * `find-renames[=<n>]`, `rename-threshold=<n>`); unknown ones are ignored, as the
   * sequencer ignores them.
   */
  setStrategyOptions(options: readonly string[]): this {
    this.checkCallable();
    this.strategyOptions = [...options];
    return this;
  }

  /**
   * Whose behaviour to follow where git 2.43 and 2.5x differ (a strategy that gives up dies
   * in 2.5x only; 2.43's merge-subtree records no AUTO_MERGE). Default: the hook runner's,
   * else 2.56.
   */
  setCompatibility(version: "2.43" | "2.56"): this {
    this.checkCallable();
    this.compatibility = version;
    return this;
  }

  /** Adds one `-X <option>` (see {@link setStrategyOptions}). */
  addStrategyOption(option: string): this {
    this.checkCallable();
    this.strategyOptions.push(option);
    return this;
  }

  /**
   * Get the merge strategy.
   */
  getStrategy(): MergeStrategy {
    return this.strategy;
  }

  /**
   * Set the content merge strategy for handling conflicts (`-X ours`, `-X theirs`).
   *
   * @param contentStrategy Content merge strategy
   */
  setContentMergeStrategy(contentStrategy: ContentMergeStrategy): this {
    this.checkCallable();
    this.contentStrategy = contentStrategy;
    return this;
  }

  /**
   * Get the content merge strategy.
   */
  getContentMergeStrategy(): ContentMergeStrategy | undefined {
    return this.contentStrategy;
  }

  /**
   * Set the name to be used for "ours" in conflict markers.
   *
   * @param name Name for ours side (default: HEAD)
   */
  setOurCommitName(name: string): this {
    this.checkCallable();
    this.ourCommitName = name;
    return this;
  }

  /**
   * Get the name used for "ours" in conflict markers.
   */
  getOurCommitName(): string | undefined {
    return this.ourCommitName;
  }

  /**
   * Set the reflog prefix.
   *
   * @param prefix Reflog message prefix (default: "revert:")
   */
  setReflogPrefix(prefix: string): this {
    this.checkCallable();
    this.reflogPrefix = prefix;
    return this;
  }

  /**
   * Get the reflog prefix.
   */
  getReflogPrefix(): string {
    return this.reflogPrefix;
  }

  /**
   * Revert the included commits (default), or `--continue`, `--skip`, `--abort`, `--quit`
   * the revert in progress.
   */
  setOperation(operation: SequencerOperation): this {
    this.checkCallable();
    this.operation = operation;
    return this;
  }

  /**
   * The committer of the commits made, and their author when nobody is configured (default:
   * both resolved as git resolves them).
   */
  setCommitter(committer: PersonIdent): this {
    this.checkCallable();
    this.committer = committer;
    return this;
  }

  /**
   * `--cleanup=<mode>`: how the commit messages are cleaned up (git's
   * `get_cleanup_mode(cleanup_arg, 1)`, so `default` is `strip`), winning over
   * `commit.cleanup` and saved in `sequencer/opts` for `--continue`; under `scissors` a
   * conflict's `# Conflicts:` list goes below the cut line in MERGE_MSG.
   */
  setCleanupMode(mode: CleanupMode): this {
    this.checkCallable();
    this.cleanupMode = mode;
    return this;
  }

  /**
   * `--edit` (`-e`): each revert that applies cleanly is committed as git commits it then,
   * by `git commit -n -e`: the message goes through the editor ({@link setEditor}) in git
   * commit's template (with its help and status, as `commit.status` says), with git
   * commit's prepare-commit-msg (told `merge`) and post-commit hooks, and without pre-commit
   * or commit-msg. `false` (`--no-edit`) commits the message as it is, as does leaving it unset
   * (the default). Given either way, it is saved in `sequencer/opts` (`options.edit`) for a
   * run of several commits: `--continue` then commits a resolved conflict under `--edit` by
   * plain `git commit` (its editor, every hook), and edits the picks after it.
   */
  setEdit(edit: boolean): this {
    this.checkCallable();
    this.edit = edit;
    return this;
  }

  /**
   * `-S` (true) / `--no-gpg-sign` (false): whether to sign the commits made; undefined (the
   * default) leaves it to `commit.gpgSign`. Each commit is signed through the host's signer
   * (`GitHostEnvironment.signer`) as git's sequencer signs it (try_to_commit's commit_tree, or
   * the `git commit -S<key>` it runs after an edit or a resolved conflict). When it cannot be
   * signed the pick fails as git's does (`error: gpg failed to sign the data:`, `error: failed
   * to write commit object`; 2.43 adds `fatal: revert failed`, exit 128, 2.5x exits 1:
   * {@link SigningFailedError}), left in progress and nothing committed.
   */
  setSign(sign: boolean | undefined): this {
    this.checkCallable();
    this.sign = sign;
    return this;
  }

  /** `-S<keyid>`: sign with this key (see {@link setSign}). */
  setSigningKey(keyId: string): this {
    this.checkCallable();
    this.sign = keyId;
    return this;
  }

  /**
   * `-s` / `--signoff`: the committer's `Signed-off-by:` added to each message as git's
   * append_signoff adds it (after a blank line unless the message ends with a trailer block,
   * nothing when that block's last line is it already; `trailer.*` configuration applies).
   * The message is then cleaned up as `whitespace` unless `commit.cleanup` says otherwise.
   */
  setSignoff(signoff: boolean): this {
    this.checkCallable();
    this.signoff = signoff;
    return this;
  }

  /**
   * `--reference` (`--no-reference`: false): the reverted commit is named as
   * `<abbrev> (<subject>, <date>)` and the title is left to the editor as a
   * `# *** SAY WHY WE ARE REVERTING ON THE TITLE LINE ***` comment (committed as it stands
   * without `--edit`). Unset: `revert.reference`.
   */
  setReference(reference: boolean): this {
    this.checkCallable();
    this.reference = reference;
    return this;
  }

  /**
   * The editor of {@link setEdit} (git's `core.editor` / `GIT_EDITOR`): see
   * `CommitCommand.setEditor`. Without one the template is kept as it is (comments stripped).
   */
  setEditor(editor: CommitEditor): this {
    this.checkCallable();
    this.editor = editor;
    return this;
  }

  /**
   * The sequencer's `git commit`: run_git_commit's `git commit -n -e` for an edited revert
   * (GIT_REFLOG_ACTION set), or continue_single_pick's `git commit` for a resolved conflict
   * (`--no-edit --cleanup=strip` unless edited; every hook, its own reflog message).
   */
  private async gitCommit(mode: PickCommitMode) {
    const commit = new CommitCommand(this.workingCopy);
    if (mode.kind === "pick") {
      commit
        .shareHooksOf(this, { GIT_REFLOG_ACTION: mode.reflogAction })
        .setNoVerify(true)
        .setEdit(true)
        .setReflogAction(mode.reflogAction);
      if (mode.allowEmpty) commit.setAllowEmpty(true);
    } else {
      commit.shareHooksOf(this).setEdit(mode.edit);
      if (!mode.edit) commit.setCleanupMode(CleanupMode.STRIP);
    }
    if (this.editor) commit.setEditor(this.editor);
    // run_git_commit passes -S<key> (the run's gpg_sign) to git commit
    if (typeof this.sign === "string") commit.setSigningKey(this.sign);
    else if (this.sign !== undefined) commit.setSign(this.sign);
    if (this.committer) commit.setCommitterIdent(this.committer);
    const status = RemoteConfigStore.from(this.workingCopy).value("commit.status");
    commit.setIncludeStatus(status === undefined ? true : (parseGitBool(status) ?? true));
    const made = await commit.call();
    this.rerereLines.push(...(made.rerereOutput ?? []));
    return made.id;
  }

  /** git sets `warn_on_auto_comment_char`: 2.5x warns of `core.commentChar=auto` here. */
  protected override autoCommentCharWarningEntryPoints(): readonly string[] {
    return ["call"];
  }

  protected override gitCompatibility(): "2.43" | "2.56" {
    return this.compatibility ?? this.hooks.compatibility;
  }

  async call(): Promise<RevertResult> {
    this.checkCallable();
    this.setCallable(false);
    this.checkOptions();
    // the index as it is now, before the worktree or a ref is touched: one another writer
    // replaced is read again (git reads the index at its start), unless this instance holds
    // unwritten edits (refused)
    await this.readCurrentIndex();
    const worktree = this.worktreeAccess;
    const run = () => this.run();
    let result = toResult(await (worktree?.batch ? worktree.batch(run) : run()));
    if (this.rerereLines.length > 0) result = { ...result, rerereOutput: [...this.rerereLines] };
    return this.sparseWarnings.length > 0 ? { ...result, warnings: this.sparseWarnings } : result;
  }

  /** parse_options and verify_opt_compatible: git's refusals before anything is read. */
  private checkOptions(): void {
    if (this.mainlineParent !== undefined && !(this.mainlineParent > 0)) {
      throw new GitApiError("error: option `mainline' expects a number greater than zero", {
        exitCode: 129,
      });
    }
    const conflict = pickOptionsConflict(
      "revert",
      this.operation,
      {
        action: "revert",
        noCommit: this.noCommit,
        mainline: this.mainlineParent,
        signoff: this.signoff,
        edit: this.edit,
        ...(this.rerereAutoUpdate === undefined ? {} : { rerereAutoUpdate: this.rerereAutoUpdate }),
      },
      this.hooks.compatibility,
    );
    if (conflict) throw new GitApiError(conflict, { exitCode: 128 });
  }

  /** What the sparse checkout printed while the result was written. */
  private readonly sparseWarnings: string[] = [];
  /** What rerere printed on stderr (a stopped pick, a `--continue`'s commit) */
  private readonly rerereLines: string[] = [];
  /** `--[no-]rerere-autoupdate` */
  private rerereAutoUpdate?: boolean;

  /**
   * `--rerere-autoupdate` (true) / `--no-rerere-autoupdate` (false): whether resolutions
   * rerere replays at a conflict are staged (default `rerere.autoUpdate`); kept for the
   * picks `--continue` makes, refused with `--continue`, `--skip`, `--abort`, `--quit`.
   */
  setRerereAutoUpdate(autoUpdate: boolean): this {
    this.checkCallable();
    this.rerereAutoUpdate = autoUpdate;
    return this;
  }

  private async run(): Promise<PickOutcome> {
    const sequencer = new PickSequencer(
      {
        workingCopy: this.workingCopy,
        worktree: this.worktreeAccess,
        staging: this.staging,
        blobs: this.blobs,
        trees: this.trees,
        commits: this.commits,
        refs: this.refsStore,
        sparseWarnings: this.sparseWarnings,
        state: new OperationState(this.workingCopy.checkout, this.refsStore),
        resolve: (name) => this.resolveRef(name),
        hooks: this.hooks,
        gitCommit: (mode) => this.gitCommit(mode),
        rerereOutput: this.rerereLines,
        mergeResolve: async (argv) =>
          runGitMergeResolve(
            {
              owner: this,
              workingCopy: this.workingCopy,
              staging: this.staging,
              trees: this.trees,
              headTree: await headTreeOf(this.refsStore, this.commits),
              compatibility: this.compatibility ?? this.gitCompatibility(),
            },
            argv,
          ),
      },
      {
        action: "revert",
        noCommit: this.noCommit,
        mainline: this.mainlineParent,
        favor: favorOf(this.contentStrategy),
        ...(this.strategyGiven ? { strategy: this.strategy } : {}),
        strategyOptions: this.strategyOptions,
        ...(this.compatibility ? { compatibility: this.compatibility } : {}),
        oursLabel: this.ourCommitName,
        committer: this.committer,
        edit: this.edit,
        ...(this.cleanupMode
          ? { cleanup: this.cleanupMode === CleanupMode.DEFAULT ? "strip" : this.cleanupMode }
          : {}),
        sign: this.sign,
        signoff: this.signoff,
        reference: this.reference,
        reflogAction: this.reflogAction(this.reflogPrefix.replace(/:$/, "")),
        ...(this.rerereAutoUpdate === undefined ? {} : { rerereAutoUpdate: this.rerereAutoUpdate }),
      },
    );
    switch (this.operation) {
      case SequencerOperation.CONTINUE:
        return sequencer.continue();
      case SequencerOperation.SKIP:
        return sequencer.skip();
      case SequencerOperation.ABORT:
        return sequencer.abort();
      case SequencerOperation.QUIT:
        return sequencer.quit();
      default:
        return sequencer.start(this.includes);
    }
  }
}

function toResult(outcome: PickOutcome): RevertResult {
  const status =
    outcome.status === "ok"
      ? RevertStatus.OK
      : outcome.status === "conflicting"
        ? RevertStatus.CONFLICTING
        : RevertStatus.FAILED;
  return {
    status,
    newHead: outcome.newHead,
    revertedRefs: outcome.picked,
    ...(outcome.conflicts ? { conflicts: outcome.conflicts } : {}),
    ...(outcome.message ? { message: outcome.message } : {}),
    output: outcome.output,
  };
}

import type { Commit, ObjectId, PersonIdent } from "@statewalker/vcs-core";
import {
  DEFAULT_BIG_FILE_THRESHOLD,
  FileMode,
  InvalidTreeEntryNameError,
} from "@statewalker/vcs-core";
import { parseGitBool } from "@statewalker/vcs-utils";
import { compareGitPaths } from "@statewalker/vcs-utils/encoding";
import {
  attributesIndexOf,
  type ContentAttributesContext,
  cacheTreeOfTree,
  entryStatOf,
  getWorktreeEntries,
  type IndexEntryOptions,
  invalidateCacheTreePath,
  type Worktree,
} from "@statewalker/vcs-working-tree";
import { InvalidPathError } from "../errors/checkout-errors.js";
import { InvalidArgumentError } from "../errors/command-errors.js";
import { GitApiError } from "../errors/git-api-error.js";
import {
  InvalidMergeHeadsError,
  MergeFailureReason,
  NoMergeBaseError,
  NotFastForwardError,
} from "../errors/merge-errors.js";
import { NoHeadError, NotACommitError, RefNotFoundError } from "../errors/ref-errors.js";
import { GitCommand } from "../git-command.js";
import { RemoteConfigStore } from "../remote-config/index.js";
import {
  ContentMergeStrategy,
  FastForwardMode,
  type MergeResult,
  MergeStatus,
  MergeStrategy,
} from "../results/merge-result.js";
import { CommitCommand, type CommitEditor, type CommitResult } from "./commit-command.js";
import { coreBool, worktreeModeTrust } from "./core-config.js";
import {
  DEFAULT_MERGE_LOG_LENGTH,
  FmtMergeMsgCommand,
  fmtMergeMsgConfigOf,
} from "./fmt-merge-msg-command.js";
import { configBool, conflictStyleOf, mergeVerbosityOf } from "./merge-config.js";
import { MergeDriverFailedError, ortConfigOptions } from "./merge-drivers.js";
import { MergeIndexCommand } from "./merge-index-command.js";
import { parseStrategyOptions, strategyOrtOptions } from "./merge-strategy-options.js";
import {
  conflictsComment,
  flatTree,
  indexChanges,
  indexChangesFromTree,
  OperationState,
  peelMergeHeads,
  readIndex,
  rewriteIndex,
  storeFlatTree,
  storeFlatTreeOver,
  switchTrees,
  treeDelta,
  writeIndexAsTree,
} from "./merge-support.js";
import {
  type CleanupMode,
  cleanupWith,
  commitCleanupMode,
  commitMessageFromOption,
  cutLine,
  preparedMessageCleanup,
} from "./message-cleanup.js";
import { octopusMerge, threeway } from "./octopus-merge.js";
import { ortResultEntries } from "./ort-merge.js";
import { mergeBaseTree, mergeStoredTrees } from "./ort-recursive.js";
import { parseReadTreeArgv } from "./read-tree-argv.js";
import { ReadTreeCommand } from "./read-tree-command.js";
import { reflogMessages, updateHead, updateHeadExpecting } from "./reflog-messages.js";
import {
  applyAutostash,
  cleanupMessage,
  createAutostash,
  removeMergeBranchState,
  resetMerge,
  saveAutostash,
  squashMessage,
} from "./sequencer-support.js";
import { readStoredObjectBytes, verifyMergeSignature } from "./signature-check.js";
import { SigningFailedError, signRequestOf } from "./signing.js";
import { readSparseCheckoutPatterns, sparseCheckoutConfig } from "./sparse-checkout-support.js";
import { WorkingCopyStashProvider } from "./stash-working-tree.js";
import { readDiffSubmoduleConfig } from "./submodule-summary.js";
import { appendSignoff, ignoredLogMessageBytes, signoffLine, trailerConfigOf } from "./trailers.js";
import {
  type CheckedEntry,
  pruneEmptyParents,
  worktreeModified,
} from "./worktree-overwrite-checks.js";
import { treePathRefusal, worktreePathRules } from "./worktree-path-rules.js";
import { WriteTreeCommand } from "./write-tree-command.js";

/** What `git merge` is asked to do. */
export enum MergeOperation {
  /** Merge the included commit (`git merge <commit>`) */
  MERGE = "merge",
  /** Give up the merge in progress (`git merge --abort`) */
  ABORT = "abort",
  /** Commit the resolved merge in progress (`git merge --continue`) */
  CONTINUE = "continue",
  /**
   * Forget the merge in progress, leaving the index and the worktree as they are
   * (`git merge --quit`); its autostash is kept on `refs/stash`.
   */
  QUIT = "quit",
}

/** git's refusal of a merge of histories with no common commit. */
export const UNRELATED_HISTORIES_MESSAGE = "fatal: refusing to merge unrelated histories";

/** git's refusal while the index has unmerged entries. */
export const UNMERGED_FILES_MESSAGE = (action: "Merging" | "Committing") =>
  [
    `error: ${action} is not possible because you have unmerged files.`,
    "hint: Fix them up in the work tree, and then use 'git add/rm <file>'",
    "hint: as appropriate to mark resolution and make a commit.",
    "fatal: Exiting because of an unresolved conflict.",
  ].join("\n");

/**
 * Merge branches.
 *
 * Equivalent to `git merge`: a fast-forward, or git's merge-ort, written to the index and
 * the working tree as git writes them. Before anything is written the merge is refused, with
 * git's messages, where it would overwrite local changes or untracked files (or the index
 * holds staged changes, or unmerged entries, or a merge is already in progress). A merge
 * with conflicts leaves the files with git's conflict markers (`merge.conflictStyle`), the
 * conflicts staged at stages 1-3, and git's state (`MERGE_HEAD`, `MERGE_MSG`, `MERGE_MODE`,
 * `ORIG_HEAD`, `AUTO_MERGE`), so native git can `--continue` or `--abort` it and the other
 * way round (`setOperation`).
 *
 * The result's `output` holds what git prints (`Auto-merging f`, `CONFLICT (...)`, ...)
 * without the diffstat; a refused merge has status FAILED and git's error in `message`.
 *
 * @example
 * ```typescript
 * const result = await git.merge().include("feature-branch").call();
 * if (result.status === MergeStatus.CONFLICTING) {
 *   // resolve, `git add`, then
 *   await git.merge().setOperation(MergeOperation.CONTINUE).call();
 * }
 *
 * // Force merge commit (no fast-forward)
 * await git.merge().include("feature").setFastForwardMode(FastForwardMode.NO_FF).call();
 * ```
 */
export class MergeCommand extends GitCommand<MergeResult> {
  private includes: string[] = [];
  /** The names of the heads left after git's reduce_heads, when several were included */
  private reflogNames?: string[];
  /**
   * The object each merged commit was named by (git's `merge_remote_desc.obj`, the first
   * name's): an annotated tag's own id, which `write_merge_heads` puts in MERGE_HEAD.
   */
  private readonly mergeObjects = new Map<ObjectId, ObjectId>();
  private fastForwardMode = FastForwardMode.FF;
  private strategy = MergeStrategy.RECURSIVE;
  /** Whether `-s` was given (`-s recursive` names itself in git's messages) */
  private strategyGiven = false;
  private contentStrategy?: ContentMergeStrategy;
  /** `-X <option>`s, in order */
  private strategyOptions: string[] = [];
  private squash = false;
  /** `--[no-]rerere-autoupdate` (undefined: `rerere.autoUpdate`) */
  private rerereAutoUpdate?: boolean;
  private commit = true;
  private message?: string;
  private compatibility?: "2.43" | "2.56";
  private cleanupMode?: CleanupMode;
  private inProcess = false;
  private noVerify = false;
  /** `-S[<keyid>]` / `--no-gpg-sign` (undefined: `commit.gpgSign`) */
  private sign?: boolean | string;
  /** `--[no-]verify-signatures` (undefined: `merge.verifySignatures`) */
  private verifySignatures?: boolean;
  /** git's stdout lines of the signatures checked (`Commit <id> has a good GPG signature`) */
  private readonly signatureLines: string[] = [];

  /**
   * `--verify-signatures` (true) / `--no-verify-signatures` (false): every commit merged
   * must carry a good signature of at least marginal trust (with `gpg.minTrustLevel` set,
   * that level instead), checked through the host's verifier before anything is written
   * (commit.c's `verify_merge_signature`); undefined (the default) leaves it to
   * `merge.verifySignatures`. A refusal throws {@link SignatureVerificationError} with git's
   * death; a good signature adds `Commit <id> has a good GPG signature by <signer>` to the
   * output.
   */
  setVerifySignatures(verify: boolean | undefined): this {
    this.checkCallable();
    this.verifySignatures = verify;
    return this;
  }

  /** Whether the commits merged are checked (the option, else `merge.verifySignatures`). */
  private verifiesSignatures(): boolean {
    if (this.verifySignatures !== undefined) return this.verifySignatures;
    if (this.inProcess) return false;
    return configBool(this.workingCopy, "merge.verifySignatures", false);
  }

  /** verify_merge_signature of one commit merged, its good line kept for the output */
  private async verifyMergedCommit(id: ObjectId): Promise<void> {
    // git_merge_config: any gpg.minTrustLevel turns the marginal-trust check off
    const checkTrust =
      !this.workingCopy.config ||
      RemoteConfigStore.from(this.workingCopy).value("gpg.minTrustLevel") === undefined;
    const cwd = await this.hostWorkingDir();
    this.signatureLines.push(
      await verifyMergeSignature(
        this.workingCopy,
        await readStoredObjectBytes(this.workingCopy, id),
        {
          commitId: id,
          abbreviated: await this.abbreviateObjectId(id),
          objectFormat: this.objectFormat,
          checkTrust,
          ...(cwd !== undefined ? { cwd } : {}),
        },
      ),
    );
  }

  /**
   * `--no-verify`: the `pre-merge-commit` and `commit-msg` hooks do not run
   * (`prepare-commit-msg` and `post-merge` still do).
   */
  setNoVerify(noVerify: boolean): this {
    this.checkCallable();
    this.noVerify = noVerify;
    return this;
  }

  /**
   * `-S` (true) / `--no-gpg-sign` (false): whether to sign the merge commit; undefined (the
   * default) leaves it to `commit.gpgSign`. The merge commit is signed through the host's
   * signer (`GitHostEnvironment.signer`) as git's commit_tree signs it; when it cannot be
   * signed (no signer, a failing one) the merge fails as git's does (`error: gpg failed to
   * sign the data:`, `fatal: failed to write commit object`, exit 128:
   * {@link SigningFailedError}), left in progress as git leaves it (MERGE_HEAD, the merged
   * index and files) and no commit made. A fast-forward or a merge stopped before its commit
   * signs nothing. `merge --continue` commits as git runs a plain `git commit`: signed only
   * under `commit.gpgSign`.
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
   * A merge another command makes in process (a rebase's `merge`), which reads no `git
   * merge` configuration of its own (`git_merge_config`).
   *
   * @internal
   */
  setInProcess(inProcess: boolean): this {
    this.inProcess = inProcess;
    return this;
  }
  private bigFileThreshold = DEFAULT_BIG_FILE_THRESHOLD;
  private operation = MergeOperation.MERGE;
  private author?: PersonIdent;
  private committer?: PersonIdent;
  private autoStash?: boolean;
  private renormalize?: boolean;
  private allowUnrelated = false;
  /** `--log[=<n>]` / `--no-log` (undefined: `merge.log`) */
  private log?: number;
  private signoff = false;
  /** `--edit` / `--no-edit` (undefined: no editor, as git without a terminal) */
  private edit?: boolean;
  private editor?: CommitEditor;
  private intoName?: string;
  /** FETCH_HEAD-style lines naming the heads (a pull's), instead of merge_name's */
  private mergeNames?: string;

  /**
   * Add a commit/branch to merge.
   *
   * @param refOrId Commit ID, branch name, or tag name to merge
   */
  include(refOrId: string): this {
    this.checkCallable();
    this.includes.push(refOrId);
    return this;
  }

  /**
   * Set fast-forward mode.
   *
   * - FF (default): Fast-forward when possible
   * - NO_FF: Always create merge commit
   * - FF_ONLY: Abort if fast-forward not possible
   *
   * @param mode Fast-forward mode
   */
  setFastForwardMode(mode: FastForwardMode): this {
    this.checkCallable();
    this.fastForwardMode = mode;
    return this;
  }

  /**
   * Set merge strategy.
   *
   * - RECURSIVE (default): git's merge-ort
   * - OURS: Keep our tree, ignore their changes (creates merge commit)
   * - THEIRS: Replace our tree with theirs (creates merge commit)
   * - RESOLVE: git-merge-resolve (a trivial in-index merge, else `read-tree -m --aggressive`
   *   and git-merge-one-file)
   * - SUBTREE: merge-ort with the other side shifted to ours' shape (never a fast-forward)
   *
   * @param strategy Merge strategy
   */
  setStrategy(strategy: MergeStrategy): this {
    this.checkCallable();
    this.strategy = strategy;
    this.strategyGiven = true;
    return this;
  }

  /**
   * git's `-X <option>`s, in order (merge-ort's parse_merge_opt): `ours`, `theirs`,
   * `subtree[=<path>]`, `patience`, `histogram`, `diff-algorithm=<name>`,
   * `ignore-space-change`, `ignore-all-space`, `ignore-space-at-eol`, `ignore-cr-at-eol`,
   * `renormalize`, `no-renormalize`, `no-renames`, `find-renames[=<n>]`,
   * `rename-threshold=<n>`. An unknown one fails the merge when merge-ort runs
   * ({@link UnknownStrategyOptionError}, git's `unknown strategy option`). Under `-s resolve`
   * each becomes `--<option>` of git-merge-resolve's read-tree, which parses it as its own
   * option (`--theirs`: `error: unknown option`, the merge given up with exit 2; `--trivial`,
   * `--dry-run`, ...: applied). The octopus and ours strategies ignore them, as git's do.
   */
  setStrategyOptions(options: readonly string[]): this {
    this.checkCallable();
    this.strategyOptions = [...options];
    return this;
  }

  /** Adds one `-X <option>` (see {@link setStrategyOptions}). */
  addStrategyOption(option: string): this {
    this.checkCallable();
    this.strategyOptions.push(option);
    return this;
  }

  /**
   * Set content merge strategy for handling file-level conflicts (git's `-X ours`,
   * `-X theirs`, `merge=union`): conflicting hunks are resolved to that side instead of
   * producing conflict markers.
   *
   * @param contentStrategy Content merge strategy
   */
  setContentMergeStrategy(contentStrategy: ContentMergeStrategy): this {
    this.checkCallable();
    this.contentStrategy = contentStrategy;
    return this;
  }

  /**
   * Set the size above which files are binary to the content merge (git's
   * `core.bigFileThreshold`, default 50 MiB).
   *
   * A binary file (over the threshold, or a NUL byte in its first 8000 bytes) is
   * never content-merged: as git does, OURS and THEIRS take that side's file whole, and
   * otherwise ours stays with a conflict.
   *
   * @param threshold Size in bytes
   */
  setBigFileThreshold(threshold: number): this {
    this.checkCallable();
    this.bigFileThreshold = threshold;
    return this;
  }

  /**
   * Set squash mode (`git merge --squash`): the merge's result is written to the index and
   * the worktree with `SQUASH_MSG`, and HEAD is not updated.
   *
   * @param squash Whether to squash
   */
  setSquash(squash: boolean): this {
    this.checkCallable();
    this.squash = squash;
    return this;
  }

  /**
   * `--rerere-autoupdate` (true) / `--no-rerere-autoupdate` (false): whether resolutions
   * rerere replays on a conflict are staged (default `rerere.autoUpdate`).
   */
  setRerereAutoUpdate(autoUpdate: boolean): this {
    this.checkCallable();
    this.rerereAutoUpdate = autoUpdate;
    return this;
  }

  /**
   * Set whether to commit after merge (`--no-commit` when false: the merge stops before
   * committing, with `MERGE_HEAD` and `MERGE_MSG` written for a later commit).
   *
   * @param commit Whether to commit (default: true)
   */
  setCommit(commit: boolean): this {
    this.checkCallable();
    this.commit = commit;
    return this;
  }

  /**
   * Set the merge commit message (default git's: `Merge branch 'feature'`), as git's
   * `merge -m` takes it: cleaned up as a commit message (`whitespace`, which ends the last
   * line, unless {@link setCleanupMode} or `commit.cleanup` says otherwise; `verbatim`
   * stores it as given, without a newline added, unlike `commit -m`).
   *
   * @param message Commit message
   */
  setMessage(message: string): this {
    this.checkCallable();
    this.message = message;
    return this;
  }

  /**
   * Add a paragraph to the message, as each further `-m` of `git merge` does: joined to
   * the message so far by a blank line (`-m a -m b` is `"a\n\nb"` before its cleanup).
   * The first call is {@link setMessage}.
   *
   * @param message One paragraph of the merge commit message
   */
  addMessage(message: string): this {
    this.checkCallable();
    // git's option_parse_message: "\n\n" before the next -m only after a non-empty one
    this.message = !this.message ? message : `${this.message}\n\n${message}`;
    return this;
  }

  /**
   * How the merge commit's message is cleaned up (git's `merge --cleanup=<mode>`; default
   * `commit.cleanup`, else `whitespace`, as without an editor).
   */
  setCleanupMode(mode: CleanupMode): this {
    this.checkCallable();
    this.cleanupMode = mode;
    return this;
  }

  /**
   * Merge (default), or `--abort` / `--continue` the merge in progress.
   *
   * @param operation What to do
   */
  setOperation(operation: MergeOperation): this {
    this.checkCallable();
    this.operation = operation;
    return this;
  }

  /**
   * Merge content as if checked out and checked in afresh (`-X renormalize`,
   * `-X no-renormalize`; default `merge.renormalize`, false): a side whose change is only a
   * change of line endings or filters does not conflict.
   */
  setRenormalize(renormalize: boolean): this {
    this.checkCallable();
    this.renormalize = renormalize;
    return this;
  }

  /**
   * Stash local changes away before the merge and apply them after it (`--autostash`;
   * default `merge.autoStash`, false). A merge that stops (conflicts, `--no-commit`) keeps
   * them in MERGE_AUTOSTASH until it is continued or aborted.
   */
  setAutoStash(autoStash: boolean): this {
    this.checkCallable();
    this.autoStash = autoStash;
    return this;
  }

  /**
   * Merge histories that share no commit (`--allow-unrelated-histories`): refused by
   * default with git's "refusing to merge unrelated histories". A two-head merge then
   * merges against the empty tree.
   */
  setAllowUnrelatedHistories(allow: boolean): this {
    this.checkCallable();
    this.allowUnrelated = allow;
    return this;
  }

  /**
   * `--log[=<n>]`: the merge message lists the commits each head brings, at most `n` of them
   * (true: 20), as git's fmt-merge-msg shortlog (`* <name>:` and their subjects; see
   * {@link FmtMergeMsgCommand}); `--no-log` (false or 0) lists none. Undefined (the default)
   * takes `merge.log` (or its old name `merge.summary`). With {@link setMessage} the list
   * follows the message given.
   */
  setLog(log: boolean | number | undefined): this {
    this.checkCallable();
    this.log = log === true ? DEFAULT_MERGE_LOG_LENGTH : log === false ? 0 : log;
    return this;
  }

  /**
   * `--signoff`: the merge commit's message gets the committer's `Signed-off-by:` trailer
   * (git's append_signoff, before the hooks see MERGE_MSG); `--no-signoff` (false, the
   * default) none. A merge stopped before its commit (conflicts, `--no-commit`) adds none.
   */
  setSignoff(signoff: boolean): this {
    this.checkCallable();
    this.signoff = signoff;
    return this;
  }

  /**
   * `--edit` (true) / `--no-edit` (false): with `--edit` the merge commit's message goes
   * through the editor ({@link setEditor}) as git's prepare_to_commit runs it: MERGE_MSG
   * written with git's help comment below the message (and the sign-off), the
   * `prepare-commit-msg` hook, the editor, `commit-msg`, then the text cleaned up as an
   * edited message (`commit.cleanup`, else comments stripped). Without an editor set the
   * message is taken as the editor would leave it. Default: no edit (git's without a
   * terminal); a merge that stops before its commit runs no editor.
   */
  setEdit(edit: boolean): this {
    this.checkCallable();
    this.edit = edit;
    return this;
  }

  /**
   * The editor `--edit` runs over MERGE_MSG: called with `"MERGE_MSG"` and the text, it
   * returns the edited text (anything else keeps the text as it is), as
   * `CommitCommand.setEditor`.
   */
  setEditor(editor: CommitEditor): this {
    this.checkCallable();
    this.editor = editor;
    return this;
  }

  /**
   * `--into-name <branch>`: the default message names this branch as the one merged into
   * (`into <branch>` left out as for HEAD's under `merge.suppressDest`).
   */
  setIntoName(name: string | undefined): this {
    this.checkCallable();
    this.intoName = name;
    return this;
  }

  /**
   * The heads described as FETCH_HEAD describes them (`<id>\t\tbranch 'x' of <url>`), as
   * `git pull` hands them to the merge, instead of describing the names included.
   *
   * @internal
   */
  setMergeNames(lines: string): this {
    this.checkCallable();
    this.mergeNames = lines;
    return this;
  }

  /**
   * The author of the merge commit (default: resolved as git resolves it, from
   * `GIT_AUTHOR_*`, `author.*`, `user.*`).
   */
  setAuthor(author: PersonIdent): this {
    this.checkCallable();
    this.author = author;
    return this;
  }

  /**
   * The committer of the merge commit (default: resolved as git resolves it, from
   * `GIT_COMMITTER_*`, `committer.*`, `user.*`).
   */
  setCommitter(committer: PersonIdent): this {
    this.checkCallable();
    this.committer = committer;
    return this;
  }

  /** git sets `warn_on_auto_comment_char`: 2.5x warns of `core.commentChar=auto` here. */
  protected override autoCommentCharWarningEntryPoints(): readonly string[] {
    return ["call"];
  }

  /**
   * Which git's behaviour to follow where 2.43 and 2.5x differ (the `core.commentChar=auto`
   * warning, merge-ort's messages under `merge.verbosity`). Default: the hook runner's
   * compatibility, else 2.56. `git pull` passes its own.
   */
  setCompatibility(version: "2.43" | "2.56"): this {
    this.checkCallable();
    this.compatibility = version;
    return this;
  }

  protected override gitCompatibility(): "2.43" | "2.56" {
    return this.compatibility ?? this.hooks.compatibility;
  }

  /**
   * Execute the merge.
   *
   * @returns MergeResult with status and details
   */
  async call(): Promise<MergeResult> {
    this.checkCallable();
    this.setCallable(false);
    // git_merge_config ends in git_diff_ui_config: a diff.submodule without a value dies
    // (not for the merges a rebase makes in process)
    if (!this.inProcess) readDiffSubmoduleConfig(this.workingCopy);
    // ... and its fmt_merge_msg_config: a merge.* value git refuses dies before anything is
    // read or written (the message is built only after the tree merge)
    if (!this.inProcess) fmtMergeMsgConfigOf(RemoteConfigStore.from(this.workingCopy));
    // the index as it is now, before the worktree or a ref is touched: one another writer
    // replaced is read again (git reads the index at its start), unless this instance holds
    // unwritten edits (refused)
    await this.readCurrentIndex();
    const worktree = this.worktreeAccess;
    const run = () => this.run(worktree);
    let result = await (worktree?.batch ? worktree.batch(run) : run());
    // suggest_conflicts: rerere records the conflicts or replays recorded resolutions
    if (
      result.status === MergeStatus.CONFLICTING &&
      this.operation === MergeOperation.MERGE &&
      !this.inProcess
    ) {
      const lines = await this.rerere(
        this.rerereAutoUpdate === undefined ? {} : { autoUpdate: this.rerereAutoUpdate },
      );
      if (lines.length > 0) result = { ...result, rerereOutput: lines };
    }
    // finish's post-merge hook, told whether the merge was squashed: after a fast-forward, a
    // merge commit or a squash (not when already up to date, nor when stopped)
    if (
      this.operation === MergeOperation.MERGE &&
      !this.inProcess &&
      this.hooks.enabled &&
      [
        MergeStatus.FAST_FORWARD,
        MergeStatus.FAST_FORWARD_SQUASHED,
        MergeStatus.MERGED,
        MergeStatus.MERGED_SQUASHED,
      ].includes(result.status)
    ) {
      await this.hooks.run("post-merge", {
        args: [this.squash ? "1" : "0"],
        env: { GIT_REFLOG_ACTION: this.reflogActionValue() },
      });
    }
    return this.withSignatureLines(
      this.sparseWarnings.length > 0 ? { ...result, warnings: this.sparseWarnings } : result,
    );
  }

  /**
   * git pull's `pull_into_void` on an unborn branch: `checkout_fast_forward` from the empty
   * tree to `mergeHead` (a two-way switch, so a staged change the commit does not touch is
   * kept, one it would overwrite refuses the pull), then HEAD's branch created at it with the
   * reflog line `initial pull`. Used by {@link PullCommand}; a one-shot call like
   * {@link call}.
   */
  async callIntoVoid(mergeHead: ObjectId): Promise<MergeResult> {
    this.checkCallable();
    this.setCallable(false);
    await this.readCurrentIndex();
    const worktree = this.worktreeAccess;
    // pull_into_void: any --[no-]verify-signatures given to pull checks the commit
    if (this.verifySignatures !== undefined) await this.verifyMergedCommit(mergeHead);
    const run = () => this.intoVoid(mergeHead, worktree);
    const result = await (worktree?.batch ? worktree.batch(run) : run());
    return this.withSignatureLines(
      this.sparseWarnings.length > 0 ? { ...result, warnings: this.sparseWarnings } : result,
    );
  }

  /** The good-signature lines first in the output, as git prints them before the merge's */
  private withSignatureLines(result: MergeResult): MergeResult {
    if (this.signatureLines.length === 0) return result;
    return { ...result, output: [...this.signatureLines, ...(result.output ?? [])] };
  }

  /** A two-way switch from the empty tree to `mergeHead`, HEAD's branch created there. */
  private async intoVoid(
    mergeHead: ObjectId,
    worktree: Worktree | undefined,
  ): Promise<MergeResult> {
    {
      const targetTree = await this.commits.getTree(mergeHead);
      const target = await flatTree(this.trees, targetTree);
      // pull_into_void's checkout_fast_forward: the commit merged, no ref
      const refused = await switchTrees(this.context(worktree), new Map(), target, {
        metadata: { treeish: mergeHead },
        action: "merge",
        operation: "merge",
        targetTree,
      });
      if (refused) {
        return {
          status: MergeStatus.FAILED,
          mergedCommits: [mergeHead],
          message: refused.message,
          failingPaths: failing(refused.paths),
          output: [],
        };
      }
      // refs_update_ref("HEAD", merge_head, curr_head): the message as it is, no action
      const head = await this.refsStore.get("HEAD");
      const name =
        head && "target" in head && typeof head.target === "string" ? head.target : "HEAD";
      await this.refsStore.set(name, mergeHead, this.reflogLine("initial pull", this.committer));
      return {
        status: MergeStatus.FAST_FORWARD,
        newHead: mergeHead,
        mergedCommits: [mergeHead],
        output: [],
      };
    }
  }

  /**
   * merge.c's `checkout_fast_forward(head, remote)`: a two-way switch of the index and worktree
   * from `from`'s tree to `to`'s, refusing (unpack-trees' porcelain "merge" messages) where
   * local changes are in the way; no ref moves. `git pull` runs it when the fetch moved the
   * checked-out branch itself.
   *
   * @returns git's refusal, or undefined once the index and worktree are at `to`
   */
  async callCheckoutFastForward(
    from: ObjectId,
    to: ObjectId,
  ): Promise<{ message: string; paths: string[] } | undefined> {
    this.checkCallable();
    this.setCallable(false);
    await this.readCurrentIndex();
    const worktree = this.worktreeAccess;
    const run = async () => {
      const head = await flatTree(this.trees, await this.commits.getTree(from));
      const targetTree = await this.commits.getTree(to);
      const target = await flatTree(this.trees, targetTree);
      const refused = await switchTrees(this.context(worktree), head, target, {
        metadata: { treeish: to },
        action: "merge",
        operation: "merge",
        targetTree,
      });
      return refused ? { message: refused.message, paths: [...refused.paths] } : undefined;
    };
    return worktree?.batch ? worktree.batch(run) : run();
  }

  /** What the sparse checkout printed while the result was written (see MergeResult.warnings). */
  private readonly sparseWarnings: string[] = [];

  private async run(worktree: Worktree | undefined): Promise<MergeResult> {
    const state = new OperationState(this.workingCopy.checkout, this.refsStore);
    if (this.operation === MergeOperation.ABORT) return this.abort(state, worktree);
    if (this.operation === MergeOperation.CONTINUE) return this.continueMerge(state);
    if (this.operation === MergeOperation.QUIT) {
      // git's `merge --quit`: remove_merge_branch_state, nothing else touched
      return {
        status: MergeStatus.ABORTED,
        mergedCommits: [],
        output: await removeMergeBranchState(this.context(worktree), state),
      };
    }

    // Validate parameters
    if (this.includes.length === 0) {
      throw new InvalidMergeHeadsError("No merge head specified");
    }

    // git refuses on an index with unmerged entries, and while a merge is in progress
    const { unmerged } = await readIndex(this.staging);
    if (unmerged.length > 0) return failed(UNMERGED_FILES_MESSAGE("Merging"), unmerged);
    if ((await this.mergeHeads(state)).length > 0) {
      return failed(
        "fatal: You have not concluded your merge (MERGE_HEAD exists).\nPlease, commit your changes before you merge.",
      );
    }
    if (await state.ref("CHERRY_PICK_HEAD")) {
      return failed(
        "fatal: You have not concluded your cherry-pick (CHERRY_PICK_HEAD exists).\nPlease, commit your changes before you merge.",
      );
    }

    // Get HEAD
    const head = await this.refsStore.get("HEAD");
    if (!head) {
      throw new NoHeadError("Cannot merge without HEAD");
    }
    const headResolved = await this.refsStore.resolve("HEAD");
    if (!headResolved?.objectId) {
      if (!this.verifiesSignatures()) throw new NoHeadError("HEAD does not point to a commit");
      // cmd_merge on an unborn branch: one head only, then verify_merge_signature, then
      // read_empty and HEAD's branch created (the merge into the void)
      if (this.squash)
        throw new GitApiError("fatal: Squash commit into empty head not supported yet");
      if (this.fastForwardMode === FastForwardMode.NO_FF) {
        throw new GitApiError(
          "fatal: Non-fast-forward commit does not make sense into an empty head",
        );
      }
      if (this.includes.length > 1) {
        throw new GitApiError("fatal: Can merge only exactly one commit into empty head");
      }
      const target = await this.mergeHeadOf(this.includes[0] as string);
      await this.verifyMergedCommit(target);
      return this.intoVoid(target, worktree);
    }
    const headId = headResolved.objectId;

    // git refuses --squash with --no-ff before it looks at the heads
    if (this.squash && this.fastForwardMode === FastForwardMode.NO_FF) {
      throw new InvalidArgumentError(
        "squash",
        true,
        "fatal: options '--squash' and '--no-ff.' cannot be used together",
      );
    }

    // Resolve merge source
    let srcRef = this.includes[0];
    let srcId = await this.mergeHeadOf(srcRef);
    if (this.includes.length > 1) {
      // several heads: the independent ones besides HEAD (git's reduce_heads); two or more
      // are an octopus, one a merge of that head
      const named: { id: ObjectId; name: string }[] = [];
      for (const name of this.includes) named.push({ id: await this.mergeHeadOf(name), name });
      const candidates = [{ id: headId, name: "HEAD" }, ...named].filter(
        (c, k, all) => all.findIndex((x) => x.id === c.id) === k,
      );
      const independent: { id: ObjectId; name: string }[] = [];
      for (const c of candidates) {
        let reachable = false;
        for (const other of candidates) {
          if (other.id !== c.id && (await this.isAncestor(c.id, other.id))) reachable = true;
        }
        if (!reachable) independent.push(c);
      }
      const headSubsumed = !independent.some((c) => c.id === headId);
      const remotes = independent.filter((c) => c.id !== headId);
      // git sets GIT_REFLOG_ACTION from the heads collect_parents left (`merge <names>`)
      if (remotes.length > 0) this.reflogNames = remotes.map((r) => r.name);
      if (this.verifiesSignatures()) {
        for (const remote of remotes) await this.verifyMergedCommit(remote.id);
      }
      if (remotes.length === 0) {
        await state.setRef("ORIG_HEAD", headId);
        return {
          status: MergeStatus.ALREADY_UP_TO_DATE,
          newHead: headId,
          mergedCommits: named.map((n) => n.id),
          output: [
            this.squash ? "Already up to date. (nothing to squash)" : "Already up to date.",
            ...(await removeMergeBranchState(this.context(worktree), state)),
          ],
        };
      }
      if (remotes.length > 1) {
        // git has no strategy `theirs`: refused before anything is written
        if (this.strategy === MergeStrategy.THEIRS) {
          return failed(
            "Could not find merge strategy 'theirs'.\nAvailable strategies are: octopus ours recursive resolve subtree.",
          );
        }
        // the message names the heads left (fmt-merge-msg of the reduced heads)
        const message = await this.mergeMessage(headId, remotes);
        await state.setRef("ORIG_HEAD", headId);
        const ids = remotes.map((r) => r.id);
        if (!this.allowUnrelated && (await this.octopusBases(headId, ids)).length === 0) {
          throw new NoMergeBaseError([headId, ...ids], UNRELATED_HISTORIES_MESSAGE);
        }
        if (this.ffMode() === FastForwardMode.FF_ONLY) {
          throw this.fastForwardImpossible();
        }
        return this.withAutostash(state, worktree, headId, () =>
          this.doOctopus(headId, head, remotes, headSubsumed, message, state, worktree),
        );
      }
      srcRef = remotes[0].name;
      srcId = remotes[0].id;
    }

    // reduce_parents: a head HEAD already contains is no merged commit, so nothing to check
    if (
      this.includes.length === 1 &&
      this.verifiesSignatures() &&
      srcId !== headId &&
      !(await this.isAncestor(srcId, headId))
    ) {
      await this.verifyMergedCommit(srcId);
    }

    // git records where HEAD was before every merge
    await state.setRef("ORIG_HEAD", headId);

    // git's cmd_merge: the merge bases answer all three questions in one walk. src is an
    // ancestor of HEAD exactly when it is their only merge base (already up to date), HEAD is
    // one of src exactly when HEAD is (fast-forward); otherwise they are the merge's bases.
    const bases = srcId === headId ? [headId] : await this.commits.findMergeBase(headId, srcId);
    const onlyBase = bases.length === 1 ? bases[0] : undefined;

    // Check if already up to date (src is ancestor of HEAD)
    if (onlyBase === srcId) {
      // finish_up_to_date: remove_merge_branch_state (an AUTO_MERGE left behind goes)
      return {
        status: MergeStatus.ALREADY_UP_TO_DATE,
        newHead: headId,
        mergedCommits: [srcId],
        output: [
          this.squash ? "Already up to date. (nothing to squash)" : "Already up to date.",
          // and a MERGE_AUTOSTASH left by a stopped merge is kept on refs/stash
          ...(await removeMergeBranchState(this.context(worktree), state)),
        ],
      };
    }

    // Check if fast-forward is possible (HEAD is ancestor of src)
    const canFastForward = onlyBase === headId;
    const fastForward = canFastForward && this.ffMode() !== FastForwardMode.NO_FF;

    // git refuses unrelated histories before anything is stashed or written
    const mergeBases = fastForward ? [] : bases;
    if (!fastForward && mergeBases.length === 0 && !this.allowUnrelated) {
      throw new NoMergeBaseError([headId, srcId], UNRELATED_HISTORIES_MESSAGE);
    }
    if (!fastForward && this.ffMode() === FastForwardMode.FF_ONLY) {
      throw this.fastForwardImpossible();
    }

    return this.withAutostash(state, worktree, headId, () =>
      this.refusingTreePaths(headId, srcId, fastForward, worktree, () =>
        fastForward
          ? this.doFastForward(headId, srcId, head, state, worktree)
          : this.doMerge(headId, srcId, srcRef, head, state, worktree, mergeBases),
      ),
    );
  }

  /**
   * Runs a merge's write; when a tree holds a name the decoder refuses (`..`, `/` in a name,
   * an empty name), answers as git: `error: invalid path '<path>'` (with merge-ort's
   * `Merge with strategy ort failed.` when not a fast-forward), or the empty name's death.
   */
  private async refusingTreePaths(
    headId: ObjectId,
    srcId: ObjectId,
    fastForward: boolean,
    worktree: Worktree | undefined,
    body: () => Promise<MergeResult>,
  ): Promise<MergeResult> {
    try {
      return await body();
    } catch (error) {
      if (!(error instanceof InvalidTreeEntryNameError)) throw error;
      const rules = worktreePathRules(this.workingCopy, worktree);
      for (const id of [srcId, headId]) {
        const tree = await this.commits.getTree(id);
        const refusal = tree ? await treePathRefusal(this.trees, tree, rules) : undefined;
        if (!refusal) continue;
        if (!(refusal instanceof InvalidPathError)) throw refusal;
        return {
          status: MergeStatus.FAILED,
          newHead: headId,
          mergedCommits: [headId, srcId],
          message: fastForward
            ? refusal.message
            : `${refusal.message}\nMerge with strategy ort failed.`,
          failingPaths: failing([refusal.path]),
        };
      }
      throw error;
    }
  }

  /**
   * git's fast-forward setting as the strategy leaves it: `ours` (NO_FAST_FORWARD) always
   * makes a merge commit, whatever was asked.
   */
  private ffMode(): FastForwardMode {
    return this.strategy === MergeStrategy.OURS || this.strategy === MergeStrategy.SUBTREE
      ? FastForwardMode.NO_FF
      : this.fastForwardMode;
  }

  /** git's get_octopus_merge_bases: the merge bases of HEAD and every head, folded. */
  private async octopusBases(headId: ObjectId, heads: ObjectId[]): Promise<ObjectId[]> {
    let bases = [headId];
    for (const head of heads) {
      const next = new Set<ObjectId>();
      for (const base of bases) {
        for (const id of await this.commits.findMergeBase(base, head)) next.add(id);
      }
      bases = [...next];
      if (bases.length === 0) break;
    }
    return bases;
  }

  /**
   * The merge between git's `create_autostash_ref` and `apply_autostash_ref`
   * (`merge.autoStash`): local changes stashed away first, applied again once the merge is
   * done, kept in MERGE_AUTOSTASH while it stops for the user.
   */
  private async withAutostash(
    state: OperationState,
    worktree: Worktree | undefined,
    headId: ObjectId,
    merge: () => Promise<MergeResult>,
  ): Promise<MergeResult> {
    const created: string[] = [];
    if (worktree && (this.autoStash ?? configBool(this.workingCopy, "merge.autoStash", false))) {
      if (!state.supported) {
        // the stash could be kept nowhere: refused rather than stranded
        throw new InvalidArgumentError(
          "autoStash",
          true,
          "merge --autostash needs a checkout that keeps state files (MERGE_AUTOSTASH)",
        );
      }
      const autostash = await createAutostash(this.context(worktree), headId);
      if (autostash) {
        await state.write("MERGE_AUTOSTASH", `${autostash}\n`);
        created.push(`Created autostash: ${await this.abbreviateObjectId(autostash)}`);
      }
    }
    let result: MergeResult;
    try {
      result = await merge();
    } catch (error) {
      // nothing is stranded in the autostash: applied back as git's apply_autostash
      await this.popAutostash(state, worktree).catch(() => undefined);
      throw error;
    }
    const output = [...created, ...(result.output ?? [])];
    // a merge stopped for the user (conflicts, --no-commit) keeps the autostash for later
    if (
      result.status !== MergeStatus.CONFLICTING &&
      result.status !== MergeStatus.MERGED_NOT_COMMITTED
    ) {
      const applied = await this.popAutostash(state, worktree);
      output.push(...applied);
      // a merge that moved HEAD ends with git's remove_merge_branch_state, after the
      // autostash was applied (whose own merge recorded AUTO_MERGE)
      if (
        applied.length > 0 &&
        (result.status === MergeStatus.MERGED || result.status === MergeStatus.FAST_FORWARD)
      ) {
        await state.removeRef("AUTO_MERGE");
      }
    } else if (created.length > 0) {
      output.push("When finished, apply stashed changes with `git stash pop`");
    }
    return { ...result, output };
  }

  /** Applies MERGE_AUTOSTASH back, if there is one. */
  private async popAutostash(
    state: OperationState,
    worktree: Worktree | undefined,
  ): Promise<string[]> {
    const id = (await state.read("MERGE_AUTOSTASH"))?.trim();
    if (!id) return [];
    await state.remove("MERGE_AUTOSTASH");
    return applyAutostash(this.context(worktree), id);
  }

  /**
   * Perform a fast-forward merge (git's checkout_fast_forward: a two-way switch).
   */
  private async doFastForward(
    headId: ObjectId,
    srcId: ObjectId,
    head: Awaited<ReturnType<typeof this.refsStore.get>>,
    state: OperationState,
    worktree: Worktree | undefined,
  ): Promise<MergeResult> {
    const output = [
      `Updating ${await this.abbreviateObjectId(headId)}..${await this.abbreviateObjectId(srcId)}`,
    ];
    const headTree = await flatTree(this.trees, await this.commits.getTree(headId));
    const srcTreeId = await this.commits.getTree(srcId);
    const srcTree = await flatTree(this.trees, srcTreeId);
    // checkout_fast_forward's init_checkout_metadata: the commit merged, no ref
    const refused = await switchTrees(this.context(worktree), headTree, srcTree, {
      metadata: { treeish: srcId },
      action: "merge",
      operation: "merge",
      targetTree: srcTreeId,
    });
    if (refused) {
      return {
        status: MergeStatus.FAILED,
        newHead: headId,
        mergedCommits: [headId, srcId],
        message: refused.message,
        failingPaths: failing(refused.paths),
        output,
      };
    }
    output.push("Fast-forward");
    if (this.squash) {
      await state.write(
        "SQUASH_MSG",
        await squashMessage(this.commits, headId, srcId, (id) => this.abbreviateObjectId(id)),
      );
      output.push("Squash commit -- not updating HEAD");
      return {
        status: MergeStatus.FAST_FORWARD_SQUASHED,
        newHead: headId,
        mergedCommits: [headId, srcId],
        message: "Squashed commit of merged changes",
        output,
      };
    }
    await this.updateHead(head, srcId, "Fast-forward");
    return {
      status: MergeStatus.FAST_FORWARD,
      newHead: srcId,
      mergedCommits: [headId, srcId],
      output,
    };
  }

  /**
   * Perform a three-way merge (git's merge-ort).
   */
  private async doMerge(
    headId: ObjectId,
    srcId: ObjectId,
    srcName: string,
    head: Awaited<ReturnType<typeof this.refsStore.get>>,
    state: OperationState,
    worktree: Worktree | undefined,
    mergeBases: ObjectId[],
  ): Promise<MergeResult> {
    if (this.strategy === MergeStrategy.RESOLVE) {
      return this.doResolve(headId, srcId, srcName, head, state, worktree, mergeBases);
    }
    // no merge base (unrelated histories allowed): merge-ort merges against the empty tree
    const baseId = mergeBases[0] as ObjectId | undefined;
    const headCommit = await this.commits.load(headId);
    const srcCommit = await this.commits.load(srcId);
    if (!headCommit || !srcCommit) {
      throw new RefNotFoundError(headId, "Failed to load commits for merge");
    }
    const { index } = await readIndex(this.staging);

    const output: string[] = [];
    let target: Map<string, { objectId: ObjectId; mode: number }>;
    let merge: Awaited<ReturnType<typeof mergeStoredTrees>> | undefined;
    if (this.strategy === MergeStrategy.OURS) {
      target = await flatTree(this.trees, headCommit.tree);
    } else if (this.strategy === MergeStrategy.THEIRS) {
      target = await flatTree(this.trees, srcCommit.tree);
    } else {
      // try_merge_strategy: `-X` read (and refused) before anything is merged
      const xopts = parseStrategyOptions(this.strategyOptions);
      const subtreeShift =
        xopts.subtreeShift ?? (this.strategy === MergeStrategy.SUBTREE ? "" : undefined);
      const common = {
        style: conflictStyleOf(this.workingCopy),
        ignoreCase: coreBool(this.workingCopy, "ignorecase", false),
        bigFileThreshold: this.bigFileThreshold,
        ...ortConfigOptions(this.workingCopy, worktree, {
          renormalize: xopts.renormalize ?? this.renormalize,
        }),
        ...strategyOrtOptions(this.inProcess ? undefined : this.workingCopy, xopts),
        // the inner merges of a virtual merge base are shifted too
        ...(subtreeShift !== undefined ? { subtreeShift } : {}),
      };

      try {
        // several merge bases: merge-ort's virtual merge base, built in memory
        const base = await mergeBaseTree(
          {
            commits: this.commits,
            trees: this.trees,
            blobs: this.blobs,
            abbreviate: (id) => this.abbreviateObjectId(id),
          },
          headId,
          srcId,
          mergeBases,
          common,
        );
        merge = await mergeStoredTrees(
          { trees: this.trees, blobs: this.blobs },
          base,
          headCommit.tree,
          srcCommit.tree,
          {
            ...common,
            oursLabel: "HEAD",
            theirsLabel: srcName,
            baseLabel: base.label,
            favor: favorOf(this.contentStrategy) ?? xopts.favor,
          },
        );
        target = await ortResultEntries(this.blobs, merge);
      } catch (error) {
        // merge-ort's result `clean < 0` (a merge driver failed to run): try_merge_strategy
        // returns 2 and the state saved is restored
        if (!(error instanceof MergeDriverFailedError)) throw error;
        const restored = await this.restoreStateQuirk(state, headCommit.tree, worktree);
        return {
          status: MergeStatus.FAILED,
          newHead: headId,
          ...(baseId ? { mergeBase: baseId } : {}),
          mergedCommits: [headId, srcId],
          message: [...error.lines, `${restored}Merge with strategy ort failed.`].join("\n"),
        };
      }
    }
    // only the directories the merge changes are stored again
    const treeId = merge
      ? await storeFlatTreeOver(this.trees, headCommit.tree, merge.ours, target)
      : await storeFlatTree(this.trees, target);
    // merge-ort records its result tree (AUTO_MERGE) whether or not it can be written
    if (merge) await state.setRef("AUTO_MERGE", treeId);

    // merge-ort's sanity check: the index must match HEAD (merge-ort-wrappers' unclean())
    const staged = await indexChangesFromTree(index, this.trees, headCommit.tree);
    if (staged.length > 0) {
      const restored = await this.restoreStateQuirk(state, headCommit.tree, worktree);
      return {
        status: MergeStatus.FAILED,
        newHead: headId,
        mergeBase: baseId,
        mergedCommits: [headId, srcId],
        message: `error: Your local changes to the following files would be overwritten by merge:\n  ${staged.join(" ")}\n${restored}Merge with strategy ort failed.`,
        failingPaths: new Map(staged.map((p) => [p, MergeFailureReason.DIRTY_INDEX])),
      };
    }

    const conflicts = merge ? [...merge.conflicts.values()] : [];
    // only the paths HEAD and the result differ on are switched
    const delta = await treeDelta(this.trees, headCommit.tree, treeId);
    const refused = await switchTrees(this.context(worktree), delta.from, delta.to, {
      action: "merge",
      operation: "merge",
      conflicts,
      targetTree: treeId,
    });
    if (refused) {
      const restored = await this.restoreStateQuirk(state, headCommit.tree, worktree);
      return {
        status: MergeStatus.FAILED,
        newHead: headId,
        mergeBase: baseId,
        mergedCommits: [headId, srcId],
        message: `${refused.message}\n${restored}Merge with strategy ort failed.`,
        failingPaths: failing(refused.paths),
      };
    }
    // merge_ort_recursive's show_msgs (git 2.50+): no messages at verbosity 0
    if (this.gitCompatibility() === "2.43" || mergeVerbosityOf(this.workingCopy) !== 0) {
      output.push(...(merge?.messages ?? []));
    }
    // git's merge_msg: the message given, or fmt-merge-msg's, without its last newline
    const message = await this.mergeMessage(headId, [{ id: srcId, name: srcName }]);

    if (conflicts.length > 0 || merge?.clean === false) {
      const paths = [...new Set(conflicts.map((c) => c.stagePath))].sort(compareGitPaths);
      if (this.squash) {
        await state.write(
          "SQUASH_MSG",
          await squashMessage(this.commits, headId, srcId, (id) => this.abbreviateObjectId(id)),
        );
        await state.write(
          "MERGE_MSG",
          conflictsComment(paths, true, this.commentString(), this.scissorsCleanup()),
        );
        output.push("Squash commit -- not updating HEAD");
      } else {
        await this.writeMergeState(
          state,
          srcId,
          `${this.stateMessage(message)}${conflictsComment(paths, true, this.commentString(), this.scissorsCleanup())}`,
        );
      }
      output.push("Automatic merge failed; fix conflicts and then commit the result.");
      return {
        status: MergeStatus.CONFLICTING,
        mergeBase: baseId,
        mergedCommits: [headId, srcId],
        conflicts: paths,
        output,
      };
    }
    if (this.squash) {
      await state.write(
        "SQUASH_MSG",
        await squashMessage(this.commits, headId, srcId, (id) => this.abbreviateObjectId(id)),
      );
      output.push(
        "Squash commit -- not updating HEAD",
        "Automatic merge went well; stopped before committing as requested",
      );
      return {
        status: MergeStatus.MERGED_SQUASHED,
        newHead: headId,
        mergeBase: baseId,
        mergedCommits: [headId, srcId],
        output,
      };
    }
    if (!this.commit) {
      await this.writeMergeState(state, srcId, this.stateMessage(message));
      output.push("Automatic merge went well; stopped before committing as requested");
      return {
        status: MergeStatus.MERGED_NOT_COMMITTED,
        newHead: headId,
        mergeBase: baseId,
        mergedCommits: [headId, srcId],
        output,
      };
    }

    const hooked = await this.mergeCommitHooks(state, message, (text) =>
      this.writeMergeState(state, srcId, text),
    );
    if (hooked.refused !== undefined) {
      return {
        status: MergeStatus.FAILED,
        newHead: headId,
        mergeBase: baseId,
        mergedCommits: [headId, srcId],
        message: hooked.refused,
        output,
      };
    }
    const cleaned = hooked.message;
    if (cleaned.length === 0) {
      // git's prepare_to_commit: abort_commit, the merge left for `git commit`
      await this.writeMergeState(state, srcId, this.stateMessage(message));
      return {
        status: MergeStatus.FAILED,
        newHead: headId,
        mergeBase: baseId,
        mergedCommits: [headId, srcId],
        message: EMPTY_MERGE_MESSAGE,
        output,
      };
    }
    const newCommitId = await this.storeCommit(treeId, [headId, srcId], cleaned, () =>
      this.writeMergeState(state, srcId, hooked.stateText ?? message),
    );
    await this.updateHead(head, newCommitId, reflogMessages.mergeMade(this.strategyName()));
    // the commit ends the merge: git's remove_merge_branch_state
    await state.removeRef("AUTO_MERGE");
    output.push(`Merge made by the '${this.strategyName()}' strategy.`);
    return {
      status: MergeStatus.MERGED,
      newHead: newCommitId,
      mergeBase: baseId,
      mergedCommits: [headId, srcId],
      output,
    };
  }

  /**
   * `-s resolve` of one head (builtin/merge.c with git-merge-resolve): with one merge base and
   * a commit to make, first git's "really trivial in-index merge" (`read-tree` with
   * trivial_merges_only: every path taken whole from a side, committed as `In-index merge`);
   * otherwise, or when that is not trivial ("Nope."), git-merge-resolve's
   * `read-tree -m --aggressive` and git-merge-one-file for the paths left.
   */
  private async doResolve(
    headId: ObjectId,
    srcId: ObjectId,
    srcName: string,
    head: Awaited<ReturnType<typeof this.refsStore.get>>,
    state: OperationState,
    worktree: Worktree | undefined,
    mergeBases: ObjectId[],
  ): Promise<MergeResult> {
    const output: string[] = [];
    const message = await this.mergeMessage(headId, [{ id: srcId, name: srcName }]);
    const mergedCommits = [headId, srcId];
    let refusedTrivial = "";
    if (mergeBases.length === 1 && this.commit && !this.squash) {
      const headTreeId = await this.commits.getTree(headId);
      const headTree = await flatTree(this.trees, headTreeId);
      const { index } = await readIndex(this.staging);
      const staged = indexChanges(index, headTree);
      if (staged.length > 0) {
        return {
          status: MergeStatus.FAILED,
          newHead: headId,
          mergedCommits,
          message: `error: Your local changes to the following files would be overwritten by merge:\n  ${staged.join(" ")}`,
          failingPaths: new Map(staged.map((p) => [p, MergeFailureReason.DIRTY_INDEX])),
        };
      }
      output.push("Trying really trivial in-index merge...");
      const base = await flatTree(this.trees, await this.commits.getTree(mergeBases[0]));
      const remote = await flatTree(this.trees, await this.commits.getTree(srcId));
      const trivial = trivialMerge(base, headTree, remote);
      const target = trivial.merged;
      if (target) {
        // read_tree_trivial's unpack-trees has no porcelain messages
        const refused = await switchTrees(this.context(worktree), headTree, target, {
          action: "merge",
          operation: "merge",
          plainErrors: true,
        });
        if (!refused) {
          output.push("Wonderful.");
          const treeId = await storeFlatTree(this.trees, target);
          const writeState = async (text: string) => this.writeMergeState(state, srcId, text);
          const hooked = await this.mergeCommitHooks(state, message, writeState);
          if (hooked.refused !== undefined) {
            return {
              status: MergeStatus.FAILED,
              newHead: headId,
              mergedCommits,
              message: hooked.refused,
              output,
            };
          }
          const newCommitId = await this.storeCommit(treeId, mergedCommits, hooked.message, () =>
            writeState(hooked.stateText ?? message),
          );
          await this.updateHead(head, newCommitId, "In-index merge");
          await state.removeRef("AUTO_MERGE");
          output.push("In-index merge");
          return { status: MergeStatus.MERGED, newHead: newCommitId, mergedCommits, output };
        }
        refusedTrivial = `${refused.message}\n`;
      } else {
        // unpack-trees' trivial_merges_only refusal, unless a path it checked on the way
        // refused first
        const refused = await switchTrees(this.context(worktree), headTree, trivial.probe, {
          action: "merge",
          operation: "merge",
          plainErrors: true,
          checkOnly: true,
        });
        refusedTrivial = refused
          ? `${refused.message}\n`
          : "error: Merge requires file-level merging\n";
      }
      output.push("Nope.");
    }
    // builtin/merge.c's try_merge_command hands git-merge-resolve `--<option>` for each `-X`
    const xopts = [
      ...(this.contentStrategy === ContentMergeStrategy.OURS
        ? ["ours"]
        : this.contentStrategy === ContentMergeStrategy.THEIRS
          ? ["theirs"]
          : []),
      ...this.strategyOptions,
    ];
    const result = await this.runMergeResolve(
      headId,
      head,
      { id: srcId, name: srcName },
      message,
      state,
      worktree,
      [...xopts.map((x) => `--${x}`), ...mergeBases],
      refusedTrivial,
    );
    return {
      ...result,
      output: [...output, ...(result.output ?? [])],
      ...(refusedTrivial && result.message !== undefined
        ? { message: `${refusedTrivial}${result.message}` }
        : {}),
    };
  }

  /**
   * git-merge-resolve run as the script runs (`git merge-resolve <bases>... -- HEAD <remote>`,
   * the bases preceded by merge's `--<option>` of each `-X`): the index checked against HEAD,
   * the arguments split at `--` by its `case` loop, then `read-tree -u -m --aggressive
   * <bases> HEAD <remote>` (read-tree's own parsing: {@link parseReadTreeArgv}, so an `-X`
   * read-tree does not know dies there with its `error:` line, one it knows is applied),
   * `write-tree`, and when that fails `merge-index -o git-merge-one-file -a`. Exit 2 gives
   * the merge up (restored), 1 leaves its conflicts, 0 is the index's tree merged.
   */
  private async runMergeResolve(
    headId: ObjectId,
    head: Awaited<ReturnType<typeof this.refsStore.get>>,
    remote: { id: ObjectId; name: string },
    message: string,
    state: OperationState,
    worktree: Worktree | undefined,
    basesArgs: string[],
    /** what git printed on stderr before the strategy ran (the trivial merge's refusal) */
    stderrBefore = "",
  ): Promise<MergeResult> {
    const compatibility = this.gitCompatibility();
    const remoteIds = [remote.id];
    const mergedCommits = [headId, remote.id];
    const output: string[] = [];
    const giveUp = async (lines: string[]): Promise<MergeResult> => {
      const tree = (await this.commits.getTree(headId)) as ObjectId;
      const restored = await this.restoreStateQuirk(state, tree, worktree);
      return {
        status: MergeStatus.FAILED,
        newHead: headId,
        mergedCommits,
        message: [...lines, `${restored}Merge with strategy resolve failed.`].join("\n"),
        output,
      };
    };
    // Abort if index does not match HEAD
    const headTree = await flatTree(this.trees, await this.commits.getTree(headId));
    const staged = indexChanges((await readIndex(this.staging)).index, headTree);
    if (staged.length > 0) {
      output.push(
        "Error: Your local changes to the following files would be overwritten by merge",
        ...staged.map((p) => `    ${p}`),
      );
      return giveUp([]);
    }
    // the script's `case ",$sep_seen,$head,$arg," in` loop over its arguments
    let bases = "";
    let headArg = "";
    let remotes = "";
    let sepSeen = "";
    for (const arg of [...basesArgs, "--", "HEAD", remote.id]) {
      const key = `,${sepSeen},${headArg},${arg},`;
      if (key.endsWith(",--,")) sepSeen = "yes";
      else if (key.startsWith(",yes,,")) headArg = arg;
      else if (sepSeen === "yes" && key.startsWith(",yes,")) remotes += `${arg} `;
      else bases += `${arg} `;
    }
    // Give up if we are given two or more remotes, or if this is a baseless merge
    if (/^.+ .+$/s.test(remotes) || bases === "") return giveUp([]);
    // the unquoted `$bases $head $remotes`: split into words
    const words = (text: string) => text.split(/[ \t\n]+/).filter((w) => w !== "");
    const parsed = parseReadTreeArgv(
      ["-u", "-m", "--aggressive", ...words(bases), ...words(headArg), ...words(remotes)],
      compatibility,
    );
    if (parsed.death) return giveUp(parsed.death.stderr);
    const o = parsed.options;
    const errors: string[] = [];
    if (o.indexOutput !== undefined || o.debugUnpack) {
      return giveUp([
        `fatal: read-tree ${o.debugUnpack ? "--debug-unpack" : "--index-output"} is not supported by webrun-vcs`,
      ]);
    }
    const readTree = new ReadTreeCommand(this.workingCopy)
      .shareHooksOf(this)
      .setCompatibility(compatibility)
      .setMerge(o.merge)
      .setUpdate(o.update)
      .setIndexOnly(o.indexOnly)
      .setAggressive(o.aggressive)
      .setTrivial(o.trivial)
      .setReset(o.reset)
      .setPrefix(o.prefix)
      .setEmpty(o.empty)
      .setDryRun(o.dryRun)
      .setSkipSparseCheckout(o.skipSparseCheckout);
    if (o.recurseSubmodules !== undefined) readTree.setRecurseSubmodules(o.recurseSubmodules);
    if (o.superPrefix) readTree.setSuperPrefix(o.superPrefix);
    for (const tree of parsed.trees) readTree.addTree(tree);
    try {
      // `--help` under 2.56: read-tree printed its usage and exits 0, having read nothing
      if (!parsed.help) errors.push(...(await readTree.call()).warnings);
    } catch (error) {
      if (!(error instanceof GitApiError)) throw error;
      // `--quiet`: unpack-trees reports no refusal (its deaths still print)
      const quiet = o.quiet > 0 && !error.message.startsWith("fatal: ");
      return giveUp([...errors, ...(quiet ? [] : [error.message])]);
    }
    output.push("Trying simple merge.");
    const writeTree = async () => new WriteTreeCommand(this.workingCopy).call();
    const lines = (text: string) => text.split("\n").filter((l, i, all) => l || i < all.length - 1);
    let written = await writeTree();
    let status: 0 | 1 = 0;
    if (written.exitCode !== 0) {
      output.push("Simple merge failed, trying Automatic merge.");
      const merged = await new MergeIndexCommand(this.workingCopy)
        .shareHooksOf(this)
        .setCompatibility(compatibility)
        .setArguments(["-o", "git-merge-one-file", "-a"])
        .call();
      output.push(...lines(merged.stdout));
      errors.push(...lines(merged.stderr));
      status = merged.exitCode === 0 ? 0 : 1;
    }
    const conflicts: string[] = [];
    for await (const e of this.staging.entries()) {
      if (e.stage !== 0 && conflicts[conflicts.length - 1] !== e.path) conflicts.push(e.path);
    }
    return this.finishStrategyMerge({
      headId,
      head,
      remoteIds,
      headSubsumed: false,
      message,
      state,
      strategy: "resolve",
      output,
      status,
      errors,
      conflicts,
      treeId: async () => {
        if (written.exitCode !== 0) written = await writeTree();
        // the script merged, but merge's own write_tree fails on the index it left (a file
        // and a directory of one name): verify_cache's lines, then merge dies, the index as
        // it is and nothing of the merge's state written
        if (written.exitCode !== 0) {
          const verified = lines(written.stderr).filter((l) => !l.startsWith("fatal: "));
          throw new GitApiError(
            `${stderrBefore}${[...verified, "fatal: git write-tree failed to write a tree"].join("\n")}`,
            { exitCode: 128 },
          );
        }
        return written.stdout.trim() as ObjectId;
      },
    });
  }

  /**
   * A merge of several heads: git-merge-octopus (the heads merged one after the other) or,
   * with strategy `ours`, git-merge-ours (HEAD's tree); written when it merged or left
   * conflicts with the last head, nothing written when it gave up. As git's merge for any
   * strategy: committed, or stopped before the commit (`--no-commit`), or squashed
   * (`SQUASH_MSG`, HEAD left alone).
   */
  private async doOctopus(
    headId: ObjectId,
    head: Awaited<ReturnType<typeof this.refsStore.get>>,
    remotes: { id: ObjectId; name: string }[],
    headSubsumed: boolean,
    message: string,
    state: OperationState,
    worktree: Worktree | undefined,
  ): Promise<MergeResult> {
    const mergedCommits = [headId, ...remotes.map((r) => r.id)];
    const remoteIds = remotes.map((r) => r.id);
    const headTree = await flatTree(this.trees, await this.commits.getTree(headId));
    const { index } = await readIndex(this.staging);
    const staged = indexChanges(index, headTree);
    const strategy =
      this.strategy === MergeStrategy.OURS
        ? "ours"
        : this.strategy === MergeStrategy.RESOLVE
          ? "resolve"
          : "octopus";
    // git restores the state it saved (reset --hard, stash apply): AUTO_MERGE as for ort
    const giveUp = async (lines: string[], output: string[] = []): Promise<MergeResult> => {
      const tree = (await this.commits.getTree(headId)) as ObjectId;
      const restored = await this.restoreStateQuirk(state, tree, worktree);
      return {
        status: MergeStatus.FAILED,
        newHead: headId,
        mergedCommits,
        message: [...lines, `${restored}Merge with strategy ${strategy} failed.`].join("\n"),
        output,
      };
    };
    // git-merge-resolve and merge-ort handle two heads only
    if (this.strategy === MergeStrategy.RESOLVE && remotes.length > 1) {
      const tree = (await this.commits.getTree(headId)) as ObjectId;
      const restored = await this.restoreStateQuirk(state, tree, worktree);
      return failed(`${restored}Merge with strategy resolve failed.`);
    }
    if (this.strategy === MergeStrategy.SUBTREE) {
      const tree = (await this.commits.getTree(headId)) as ObjectId;
      const restored = await this.restoreStateQuirk(state, tree, worktree);
      return failed(
        `error: Not handling anything other than two heads merge.\n${restored}Merge with strategy subtree failed.`,
      );
    }
    let outcome: Awaited<ReturnType<typeof octopusMerge>>;
    if (this.strategy === MergeStrategy.OURS) {
      // git-merge-ours: refuses an index that differs from HEAD, else HEAD's tree
      if (staged.length > 0) return giveUp([]);
      outcome = {
        status: 0,
        output: [],
        errors: [],
        index: headTree,
        worktree: new Map(),
        conflicts: [],
        steps: [],
      };
    } else {
      outcome = await octopusMerge(
        {
          commits: this.commits,
          trees: this.trees,
          blobs: this.blobs,
          style: conflictStyleOf(this.workingCopy),
        },
        headId,
        remotes,
        staged,
        { resolve: this.strategy === MergeStrategy.RESOLVE },
      );
    }
    const output = [...outcome.output];
    if (outcome.status === 2) return giveUp(outcome.errors, output);
    const target = new Map(outcome.index);
    for (const [path, entry] of outcome.worktree) target.set(path, entry);
    // git-merge-resolve's and git-merge-octopus's `read-tree -u -m`: plumbing messages
    const refused = await switchTrees(this.context(worktree), headTree, target, {
      action: "merge",
      operation: "merge",
      conflicts: outcome.conflicts,
      plainErrors: true,
    });
    if (refused) {
      // the script stopped at the first head whose read-tree met the local change
      const stop = outcome.steps.find((s) => refused.paths.some((p) => s.paths.has(p)));
      return giveUp([refused.message], stop ? output.slice(0, stop.output) : output);
    }
    const paths = [...new Set(outcome.conflicts.map((c) => c.stagePath))].sort(compareGitPaths);
    return this.finishStrategyMerge({
      headId,
      head,
      remoteIds,
      headSubsumed,
      message,
      state,
      strategy,
      output,
      status: outcome.status,
      errors: outcome.errors,
      conflicts: paths,
      treeId: () => storeFlatTree(this.trees, outcome.index),
    });
  }

  /**
   * What builtin/merge.c does once a strategy other than ort ran: its conflicts written
   * (MERGE_* or SQUASH_MSG, exit 1), or its result squashed, stopped before the commit, or
   * committed (`finish_automerge`).
   */
  private async finishStrategyMerge(p: {
    headId: ObjectId;
    head: Parameters<MergeCommand["updateHead"]>[0];
    remoteIds: ObjectId[];
    headSubsumed: boolean;
    message: string;
    state: OperationState;
    strategy: string;
    output: string[];
    status: 0 | 1;
    errors: string[];
    conflicts: string[];
    treeId: () => Promise<ObjectId>;
  }): Promise<MergeResult> {
    const { headId, head, remoteIds, headSubsumed, message, state, strategy, output } = p;
    const mergedCommits = [headId, ...remoteIds];
    const writeState = async (text: string) => {
      await state.write(
        "MERGE_HEAD",
        remoteIds.map((id) => `${this.mergeObjectOf(id)}\n`).join(""),
      );
      await state.write("MERGE_MSG", text);
      await state.write("MERGE_MODE", this.ffMode() === FastForwardMode.NO_FF ? "no-ff" : "");
    };
    if (p.status === 1) {
      const paths = p.conflicts;
      if (this.squash) {
        await state.write(
          "SQUASH_MSG",
          await squashMessage(this.commits, headId, remoteIds, (id) => this.abbreviateObjectId(id)),
        );
        await state.write(
          "MERGE_MSG",
          conflictsComment(paths, true, this.commentString(), this.scissorsCleanup()),
        );
        output.push("Squash commit -- not updating HEAD");
      } else {
        await writeState(
          `${this.stateMessage(message)}${conflictsComment(paths, true, this.commentString(), this.scissorsCleanup())}`,
        );
      }
      output.push("Automatic merge failed; fix conflicts and then commit the result.");
      return {
        status: MergeStatus.CONFLICTING,
        mergedCommits,
        conflicts: paths,
        // what git-merge-one-file printed on stderr (`ERROR: content conflict in f`, ...)
        ...(p.errors.length > 0 ? { message: p.errors.join("\n") } : {}),
        output,
      };
    }
    if (this.squash) {
      await state.write(
        "SQUASH_MSG",
        await squashMessage(this.commits, headId, remoteIds, (id) => this.abbreviateObjectId(id)),
      );
      output.push(
        "Squash commit -- not updating HEAD",
        "Automatic merge went well; stopped before committing as requested",
      );
      return { status: MergeStatus.MERGED_SQUASHED, newHead: headId, mergedCommits, output };
    }
    if (!this.commit) {
      await writeState(this.stateMessage(message));
      output.push("Automatic merge went well; stopped before committing as requested");
      return { status: MergeStatus.MERGED_NOT_COMMITTED, newHead: headId, mergedCommits, output };
    }
    const treeId = await p.treeId();
    // finish_automerge: HEAD a parent unless the heads contain it, or with --no-ff
    const keepHead = !headSubsumed || this.ffMode() === FastForwardMode.NO_FF;
    const parents = [...(keepHead ? [headId] : []), ...remoteIds];
    const hooked = await this.mergeCommitHooks(state, message, writeState);
    if (hooked.refused !== undefined) {
      return {
        status: MergeStatus.FAILED,
        newHead: headId,
        mergedCommits,
        message: hooked.refused,
        output,
      };
    }
    const cleaned = hooked.message;
    if (cleaned.length === 0) {
      // git's prepare_to_commit: abort_commit, the merge left for `git commit`
      await writeState(this.stateMessage(message));
      return {
        status: MergeStatus.FAILED,
        newHead: headId,
        mergedCommits,
        message: EMPTY_MERGE_MESSAGE,
        output,
      };
    }
    const newCommitId = await this.storeCommit(treeId, parents, cleaned, () =>
      writeState(hooked.stateText ?? message),
    );
    await this.updateHead(head, newCommitId, reflogMessages.mergeMade(strategy));
    output.push(`Merge made by the '${strategy}' strategy.`);
    return { status: MergeStatus.MERGED, newHead: newCommitId, mergedCommits, output };
  }

  /**
   * The commits MERGE_HEAD names (one per line: several for an octopus), each peeled as
   * git's `read_merge_heads` → `lookup_commit_reference` (a merged tag is named by its own id).
   */
  private async mergeHeads(state: OperationState): Promise<ObjectId[]> {
    const text = await state.read("MERGE_HEAD");
    let lines = (text ?? "").split("\n").filter((l) => /^[0-9a-f]{40,64}$/.test(l));
    if (lines.length === 0) {
      const single = await state.ref("MERGE_HEAD");
      lines = single ? [single] : [];
    }
    return peelMergeHeads(this.revisionResolver(), lines);
  }

  /** The object a merged commit was named by (the commit itself unless a tag named it). */
  private mergeObjectOf(commitId: ObjectId): ObjectId {
    return this.mergeObjects.get(commitId) ?? commitId;
  }

  /** `git merge --continue`: commits the resolved merge with MERGE_MSG. */
  private async continueMerge(state: OperationState): Promise<MergeResult> {
    const heads = await this.mergeHeads(state);
    const mergeHead = heads[0];
    if (!mergeHead) {
      return failed("fatal: There is no merge in progress (MERGE_HEAD missing).");
    }
    const { unmerged } = await readIndex(this.staging);
    if (unmerged.length > 0) {
      return failed(UNMERGED_FILES_MESSAGE("Committing"), unmerged);
    }
    if (this.message === undefined) {
      // `git merge --continue` runs `git commit`: its editor gets the whole template
      // (MERGE_MSG, the help and the status, written to COMMIT_EDITMSG), taken as the editor
      // leaves it
      const commit = new CommitCommand(this.workingCopy).shareHooksOf(this);
      if (this.author) commit.setAuthorIdent(this.author);
      if (this.committer) commit.setCommitterIdent(this.committer);
      if (this.cleanupMode) commit.setCleanupMode(this.cleanupMode);
      // the status in the template as `commit.status` says (git's editor gets it)
      const status = RemoteConfigStore.from(this.workingCopy).value("commit.status");
      commit.setIncludeStatus(status === undefined ? true : (parseGitBool(status) ?? true));
      // the autostash applied here, with its output (the commit would apply it silently)
      const autostash = await state.read("MERGE_AUTOSTASH");
      if (autostash !== undefined) await state.remove("MERGE_AUTOSTASH");
      let made: CommitResult;
      try {
        made = await commit.call();
      } catch (error) {
        if (autostash !== undefined) await state.write("MERGE_AUTOSTASH", autostash);
        if (error instanceof GitApiError) return failed(error.message);
        throw error;
      }
      if (autostash !== undefined) await state.write("MERGE_AUTOSTASH", autostash);
      return {
        status: MergeStatus.MERGED,
        newHead: made.id,
        mergedCommits: made.parents,
        output: await this.popAutostash(state, this.worktreeAccess),
        ...(made.rerereOutput ? { rerereOutput: made.rerereOutput } : {}),
      };
    }
    const headId = await this.resolveHead();
    const head = await this.refsStore.get("HEAD");
    const treeId = await this.staging.writeTree(this.trees);
    // a message given is `git commit -m`'s; MERGE_MSG is taken as an editor leaves it
    const message =
      this.message !== undefined
        ? commitMessageFromOption(this.message, this.cleanupMode, this.workingCopy)
        : cleanupMessage((await state.read("MERGE_MSG")) ?? `Merge commit '${mergeHead}'\n`);
    // `git merge --continue` runs a plain `git commit`: commit.gpgSign alone decides
    const newCommitId = await this.storeCommit(treeId, [headId, ...heads], message, undefined, {
      continuing: true,
    });
    // `git merge --continue` is `git commit`: "commit (merge): <subject>"
    await this.updateHead(head, newCommitId, undefined, reflogMessages.commit("merge", message));
    await state.removeRef("MERGE_HEAD", "AUTO_MERGE");
    await state.remove("MERGE_MSG", "MERGE_MODE", "SQUASH_MSG");
    // git commit's repo_rerere: the resolutions recorded
    const rerereOutput = await this.rerere();
    return {
      status: MergeStatus.MERGED,
      newHead: newCommitId,
      mergedCommits: [headId, ...heads],
      output: await this.popAutostash(state, this.worktreeAccess),
      ...(rerereOutput.length > 0 ? { rerereOutput } : {}),
    };
  }

  /** `git merge --abort`: `git reset --merge`, the merge's state removed. */
  private async abort(state: OperationState, worktree: Worktree | undefined): Promise<MergeResult> {
    const mergeHead = (await this.mergeHeads(state))[0];
    if (!mergeHead) {
      return failed("fatal: There is no merge to abort (MERGE_HEAD missing).");
    }
    const headId = await this.resolveHead();
    const refused = await resetMerge(this.context(worktree), headId, "HEAD");
    if (refused) {
      // git has taken MERGE_AUTOSTASH away by now (and dies in the reset): ours is kept on
      // refs/stash rather than lost
      const autostash = (await state.read("MERGE_AUTOSTASH"))?.trim();
      if (autostash) {
        await state.remove("MERGE_AUTOSTASH");
        await saveAutostash(this.context(worktree), autostash);
      }
      return failed(refused.message, refused.paths);
    }
    await state.setRef("ORIG_HEAD", headId);
    // `git reset --merge` moves HEAD where it is: "reset: moving to HEAD" (git's merge sets
    // GIT_REFLOG_ACTION only after the abort, so a caller's action reads "<action>: updating HEAD")
    const message = this.hasReflogAction()
      ? `${this.reflogAction("merge")}: updating HEAD`
      : reflogMessages.reset("HEAD");
    await updateHead(this.refsStore, headId, this.reflogLine(message));
    await state.removeRef("MERGE_HEAD", "AUTO_MERGE");
    // reset --merge's remove_branch_state: MERGE_RR too (a stale one would make the next
    // commit record HEAD's file as the conflict's resolution)
    await state.remove("MERGE_MSG", "MERGE_MODE", "SQUASH_MSG", "MERGE_RR");
    return {
      status: MergeStatus.ABORTED,
      newHead: headId,
      mergedCommits: [mergeHead],
      output: await this.popAutostash(state, worktree),
    };
  }

  /**
   * A failed strategy leaves AUTO_MERGE as git leaves it: git's merge restores the local
   * changes it saved (`restore_state`, a stash of them applied by merge-ort), so AUTO_MERGE
   * ends up the tree of the index and the tracked files' worktree content, and is absent
   * when there was nothing to save. Returns the warning lines the reset printed (each ending
   * with a newline).
   */
  private async restoreStateQuirk(
    state: OperationState,
    headTree: ObjectId,
    worktree: Worktree | undefined,
  ): Promise<string> {
    await state.removeRef("AUTO_MERGE");
    if (!worktree) return "";
    const provider = new WorkingCopyStashProvider({
      workingCopy: this.workingCopy,
      trees: this.trees,
      blobs: this.blobs,
      staging: this.staging,
      worktree,
      headTree: async () => headTree,
    });
    // save_state's `stash create`, then the reset. The stash writes the index's tree first
    // (write_index_as_tree, the index file written with its cache-tree), and fails before
    // the reset where it cannot save the worktree (an intent-to-add entry)
    let savedTree: ObjectId | undefined;
    let indexTree: ObjectId | undefined;
    if (await provider.hasLocalChanges()) {
      indexTree = await writeIndexAsTree(this.staging, this.trees, this.objectFormat);
      savedTree = await provider.getWorkingTree();
    }
    // nothing saved: the reset alone, which leaves the index exactly HEAD (read-tree's
    // prime_cache_tree: a fully valid cache-tree)
    await this.resetAssumeUnchanged(worktree, savedTree ? undefined : headTree);
    if (!savedTree) return "";
    let warnings = "";
    // a sparse checkout: the reset leaves what is outside its patterns to unpack-trees, which
    // unlinks a file leaving it (its skip-worktree bit cleared on reading, the path present)
    const sparseConfig = sparseCheckoutConfig(this.workingCopy);
    const patterns = sparseConfig.expectFilesOutside
      ? undefined
      : await readSparseCheckoutPatterns(this.workingCopy);
    // stash apply's merge_ort_nonrecursive: a stash whose worktree tree is HEAD's ("Already
    // up to date", e.g. a tracked file replaced by a directory, which stash create passes
    // over) merges nothing and records no AUTO_MERGE
    if (savedTree !== headTree) await state.setRef("AUTO_MERGE", savedTree);
    // restore_state's `reset --hard` and `stash apply --index`: every changed file is
    // written again from what was saved, through the checkout filters (eol, smudge)
    const saved = await flatTree(this.trees, savedTree);
    const head = await flatTree(this.trees, headTree);
    const { index } = await readIndex(this.staging);
    const attributes: ContentAttributesContext = {
      direction: "checkout",
      index: attributesIndexOf([...index].map(([p, e]) => [p, e.objectId] as const)),
    };
    const symlinks = worktreeModeTrust(this.workingCopy, worktree).symlinks;
    const restaged = new Map<string, IndexEntryOptions[]>();
    // the reset --hard (read-tree --reset -u, untracked files overwritten): checkout_entry
    // finds a directory (never a symlink to one) at each of HEAD's files and removes it with
    // everything in it, a nested repository too (remove_subtree), before the file is written;
    // stash create passed such a path over, or saved the index's content for it. HEAD's
    // files are stat'ed in one batch. Outside the sparse patterns the reset unlinks instead,
    // which fails on the directory with git's warning, and the path is left alone.
    const headFiles = [...head]
      .filter(([, entry]) => entry.mode !== FileMode.GITLINK)
      .map(([path]) => path);
    const headStats = await getWorktreeEntries(worktree, headFiles);
    const replaced = new Set<string>();
    const blocked = new Set<string>();
    for (let i = 0; i < headFiles.length; i++) {
      const path = headFiles[i] as string;
      const current = headStats[i];
      if (!current?.isDirectory || current.mode === FileMode.SYMLINK) continue;
      if (patterns && !patterns.includes(path)) {
        warnings += `warning: unable to unlink '${path}': Is a directory\n`;
        blocked.add(path);
        continue;
      }
      await worktree.remove(path, { recursive: true });
      replaced.add(path);
    }
    for (const [path, entry] of saved) {
      if (entry.mode === FileMode.GITLINK || blocked.has(path)) continue;
      // `stash apply` writes what changed; the reset wrote HEAD's content where it replaced
      // a directory
      const before = head.get(path);
      if (
        before?.objectId === entry.objectId &&
        before.mode === entry.mode &&
        !replaced.has(path)
      ) {
        continue;
      }
      const content = await this.blobs.load(entry.objectId);
      if (!content) continue;
      const mode =
        entry.mode === FileMode.SYMLINK && !symlinks ? FileMode.REGULAR_FILE : entry.mode;
      try {
        await worktree.writeContent(path, content, {
          mode,
          ...(mode !== entry.mode ? { raw: true } : {}),
          createParents: true,
          replaceInTheWay: true,
          attributes,
        });
      } catch (error) {
        // checkout_entry's error: the file is not written, the rest goes on
        warnings += `error: unable to create file ${path}: ${(error as Error).message}\n`;
        continue;
      }
      // `stash apply --index` stages again what was staged: the index entry takes the stat
      // of the file just written where the file holds its blob
      const staged = index.get(path);
      const stats = await worktree.getEntry(path);
      if (staged && stats && !stats.isDirectory) {
        if ((await worktree.computeHash(path)) === staged.objectId) {
          restaged.set(path, [
            { path, objectId: staged.objectId, mode: staged.mode, ...entryStatOf(stats) },
          ]);
        }
      }
    }
    // the reset --hard wrote a new index: no resolve-undo left
    this.staging.clearResolveUndo?.();
    if (this.staging.setCacheTree && indexTree) {
      // `stash apply --index` of staged changes ends reading the index's tree (fully valid);
      // with none, HEAD's cache-tree (the reset) has the paths the apply wrote invalid
      const staged = indexTree !== headTree;
      const cacheTree = await cacheTreeOfTree(this.trees, staged ? indexTree : headTree);
      if (!staged) {
        const differs = (a: CheckedEntry | undefined, b: CheckedEntry | undefined) =>
          a?.objectId !== b?.objectId || a?.mode !== b?.mode;
        for (const path of new Set([...saved.keys(), ...head.keys()])) {
          if (differs(saved.get(path), head.get(path))) invalidateCacheTreePath(cacheTree, path);
        }
      }
      this.staging.setCacheTree(cacheTree);
    }
    await rewriteIndex(this.staging, restaged);
    // a file deleted in what was saved: `reset --hard` wrote it, `stash apply` removed it
    // again with the directories it leaves empty
    for (const path of head.keys()) {
      if (saved.has(path) || (await worktree.getEntry(path))) continue;
      await pruneEmptyParents(worktree, path);
    }
    return warnings;
  }

  /**
   * restore_state's `reset --hard` over a file the index marks assume-unchanged: `stash
   * create` did not save its change (the flag hides it), and the reset writes it again from
   * the index when it no longer matches (oneway_merge compares with CE_MATCH_IGNORE_VALID),
   * so the local change is lost, as in git. The entry keeps its flag and takes the new stat.
   * With `cacheTree` (the index is that tree's), the index is written with its cache-tree.
   */
  private async resetAssumeUnchanged(worktree: Worktree, cacheTree?: ObjectId): Promise<void> {
    const marked: IndexEntryOptions[] = [];
    for await (const entry of this.staging.entries()) {
      if (entry.stage === 0 && entry.assumeValid && entry.mode !== FileMode.GITLINK) {
        marked.push(entry);
      }
    }
    if (marked.length === 0 && !cacheTree) return;
    const trust = worktreeModeTrust(this.workingCopy, worktree);
    const indexTime = this.staging.getUpdateTime();
    const { index } = await readIndex(this.staging);
    const attributes: ContentAttributesContext = {
      direction: "checkout",
      index: attributesIndexOf([...index].map(([p, e]) => [p, e.objectId] as const)),
    };
    const rewritten = new Map<string, IndexEntryOptions[]>();
    for (const entry of marked) {
      if (!(await worktreeModified(worktree, entry.path, entry, trust, indexTime))) continue;
      const content = await this.blobs.load(entry.objectId);
      if (!content) continue;
      const mode =
        entry.mode === FileMode.SYMLINK && !trust.symlinks ? FileMode.REGULAR_FILE : entry.mode;
      await worktree.writeContent(entry.path, content, {
        mode,
        ...(mode !== entry.mode ? { raw: true } : {}),
        createParents: true,
        replaceInTheWay: true,
        attributes,
      });
      const stats = await worktree.getEntry(entry.path);
      rewritten.set(entry.path, [
        {
          ...entry,
          ...(stats && !stats.isDirectory ? entryStatOf(stats) : {}),
        },
      ]);
    }
    if (cacheTree && this.staging.setCacheTree) {
      this.staging.setCacheTree(await cacheTreeOfTree(this.trees, cacheTree));
    } else if (rewritten.size === 0) {
      return;
    }
    await rewriteIndex(this.staging, rewritten);
  }

  private context(worktree: Worktree | undefined) {
    return {
      workingCopy: this.workingCopy,
      worktree,
      staging: this.staging,
      blobs: this.blobs,
      trees: this.trees,
      commits: this.commits,
      refs: this.refsStore,
      sparseWarnings: this.sparseWarnings,
    };
  }

  /**
   * MERGE_MSG's text before any conflicts hint (git's `write_merge_state`): merge_msg with
   * a newline added, always (`-m "x\n"` gives `x` and a blank line).
   */
  private stateMessage(message: string): string {
    return `${message}\n`;
  }

  /**
   * git's merge_msg (collect_parents): the message given (`-m`), followed by fmt-merge-msg's
   * shortlog and tag messages under `--log`, or fmt-merge-msg's whole message without one;
   * its last newline dropped (prepare_merge_message).
   */
  private async mergeMessage(
    headId: ObjectId,
    heads: { id: ObjectId; name: string }[],
  ): Promise<string> {
    const log =
      this.log ??
      (this.inProcess
        ? 0
        : Math.max(0, fmtMergeMsgConfigOf(RemoteConfigStore.from(this.workingCopy)).log));
    if (this.message !== undefined && log === 0) return this.message;
    const fmt = new FmtMergeMsgCommand(this.workingCopy)
      .setHead(headId)
      .setLog(log)
      .setCreditPeople(false)
      .setMessage(this.message)
      .setIntoName(this.intoName);
    if (this.mergeNames !== undefined) fmt.setInput(this.mergeNames);
    else for (const { name } of heads) fmt.addHead(name);
    const text = await fmt.call();
    return text.endsWith("\n") ? text.slice(0, -1) : text;
  }

  /**
   * prepare_to_commit's `--signoff`: the committer's sign-off added to merge_msg
   * (append_signoff with ignored_log_message_bytes).
   */
  private signedOff(message: string): string {
    if (!this.signoff) return message;
    const author = this.author ?? this.resolveAuthor(this.committer);
    const committer = this.committer ?? this.resolveCommitter(author);
    const config = trailerConfigOf(this.workingCopy);
    return appendSignoff(
      message,
      signoffLine(committer),
      config,
      false,
      ignoredLogMessageBytes(message, config.commentString),
    );
  }

  /**
   * builtin/merge.c's die_ff_impossible: the `advice.diverging` hint (2.43: `hint: ` before an
   * empty line, `git config advice.diverging false`), then the fatal line.
   */
  private fastForwardImpossible(): NotFastForwardError {
    const fatal = "fatal: Not possible to fast-forward, aborting.";
    if (!configBool(this.workingCopy, "advice.diverging", true)) {
      return new NotFastForwardError(fatal);
    }
    const v243 = this.gitCompatibility() === "2.43";
    const blank = v243 ? "hint: " : "hint:";
    return new NotFastForwardError(
      [
        "hint: Diverging branches can't be fast-forwarded, you need to either:",
        blank,
        "hint: \tgit merge --no-ff",
        blank,
        "hint: or:",
        blank,
        "hint: \tgit rebase",
        blank,
        `hint: Disable this message with "git config${v243 ? "" : " set"} advice.diverging false"`,
        fatal,
      ].join("\n"),
    );
  }

  /** `core.commentChar`/`core.commentString` as git's suggest_conflicts comments with them */
  private commentString(): string {
    return trailerConfigOf(this.workingCopy).commentString || "#";
  }

  /** git's merge exports GIT_REFLOG_ACTION before it writes a ref (see reflogActionValue). */
  protected override refTransactionHookEnv(): Record<string, string> | undefined {
    return { GIT_REFLOG_ACTION: this.reflogActionValue() };
  }

  /** `GIT_REFLOG_ACTION` as git's merge exports it (`merge <names>`, `pull` for a pull). */
  private reflogActionValue(): string {
    return this.reflogAction(reflogMessages.mergeAction(this.reflogNames ?? this.includes));
  }

  /**
   * prepare_to_commit of git's merge, around the hooks: `pre-merge-commit` (not with
   * --no-verify; the index read again after it), then MERGE_HEAD and MERGE_MSG written,
   * `prepare-commit-msg` (`merge`) and `commit-msg` (not with --no-verify) over MERGE_MSG,
   * whose text, cleaned up, is the commit's. A refusing hook stops the merge before its
   * commit, its state written (abort_commit); `refused` is git's message then. Without
   * hooks: the message cleaned up.
   */
  private async mergeCommitHooks(
    state: OperationState,
    message: string,
    writeState: (text: string) => Promise<void>,
  ): Promise<{ message: string; refused?: string; stateText?: string }> {
    // (a merge a rebase makes in process runs no hooks of its own)
    const edit = this.edit === true && !this.inProcess;
    const signed = this.signedOff(edit ? `${message}\n${this.editorComment()}` : message);
    const hooksRun = this.hooks.enabled && !this.inProcess;
    if (!hooksRun && !edit) {
      return { message: this.cleanup(signed), stateText: signed };
    }
    const env = {
      GIT_INDEX_FILE: await this.hooks.gitPath("index"),
      GIT_EDITOR: ":",
      GIT_REFLOG_ACTION: this.reflogActionValue(),
    };
    const abort = async () => {
      await writeState(this.stateMessage(message));
      return {
        message: "",
        refused: "Not committing merge; use 'git commit' to complete the merge.",
      };
    };
    if (hooksRun && !this.noVerify) {
      const pre = await this.hooks.run("pre-merge-commit", { env });
      if (pre && pre.exitCode !== 0) return abort();
      if (pre) await this.staging.read();
    }
    // prepare_to_commit writes merge_msg as it is (no newline added), signed off
    await writeState(signed);
    if (hooksRun) {
      const file = await this.hooks.gitPath("MERGE_MSG");
      const prepare = await this.hooks.run("prepare-commit-msg", { args: [file, "merge"], env });
      if (prepare && prepare.exitCode !== 0) return abort();
    }
    if (edit && this.editor) {
      // launch_editor over MERGE_MSG
      const current = (await state.read("MERGE_MSG")) ?? "";
      const edited = await this.editor("MERGE_MSG", current);
      if (typeof edited === "string") await state.write("MERGE_MSG", edited);
    }
    if (hooksRun && !this.noVerify) {
      const file = await this.hooks.gitPath("MERGE_MSG");
      const check = await this.hooks.run("commit-msg", { args: [file], env });
      if (check && check.exitCode !== 0) return abort();
    }
    const text = (await state.read("MERGE_MSG")) ?? "";
    // the commit ends the merge (remove_merge_branch_state)
    await state.removeRef("MERGE_HEAD");
    await state.remove("MERGE_HEAD", "MERGE_MSG", "MERGE_MODE");
    const cleaned = edit
      ? preparedMessageCleanup(this.workingCopy, text, this.cleanupMode)
      : this.cleanup(text);
    return { message: cleaned, stateText: text };
  }

  /** MERGE_HEAD, MERGE_MSG and MERGE_MODE of a merge stopped before its commit. */
  private async writeMergeState(
    state: OperationState,
    srcId: ObjectId,
    message: string,
  ): Promise<void> {
    await state.setRef("MERGE_HEAD", this.mergeObjectOf(srcId));
    await state.write("MERGE_MSG", message);
    await state.write("MERGE_MODE", this.ffMode() === FastForwardMode.NO_FF ? "no-ff" : "");
  }

  private strategyName(): string {
    switch (this.strategy) {
      case MergeStrategy.OURS:
        return "ours";
      case MergeStrategy.THEIRS:
        return "theirs";
      case MergeStrategy.RESOLVE:
        return "resolve";
      case MergeStrategy.SUBTREE:
        return "subtree";
      case MergeStrategy.RECURSIVE:
        return this.strategyGiven ? "recursive" : "ort";
      default:
        return "ort";
    }
  }

  /**
   * prepare_to_commit's help below the message for the editor (merge_editor_comment and
   * its scissors or no-scissors line), each line commented.
   */
  private editorComment(): string {
    const comment = trailerConfigOf(this.workingCopy).commentString ?? "#";
    const commented = (text: string) =>
      text
        .split("\n")
        .slice(0, -1)
        .map((line) => (line === "" ? `${comment}\n` : `${comment} ${line}\n`))
        .join("");
    const scissors = this.scissorsCleanup();
    let out = "";
    if (scissors) {
      out += `${cutLine(comment)}${comment}\n`;
    }
    out += commented(
      "Please enter a commit message to explain why this merge is necessary,\n" +
        "especially if it merges an updated upstream into a topic branch.\n\n",
    );
    out += scissors
      ? commented("An empty message aborts the commit.\n")
      : commented(
          `Lines starting with '${comment}' will be ignored, and an empty message aborts\nthe commit.\n`,
        );
    return out;
  }

  /**
   * Whether the cleanup an editor would apply is `scissors` (git's `get_cleanup_mode(cleanup_arg,
   * 1)`: `--cleanup=<mode>`, else `commit.cleanup`), as `suggest_conflicts` and the template
   * ask it.
   */
  private scissorsCleanup(): boolean {
    return (
      (this.cleanupMode ?? RemoteConfigStore.from(this.workingCopy).value("commit.cleanup")) ===
      "scissors"
    );
  }

  /** git's `cleanup_message` of a merge commit's message (prepare_to_commit, no editor). */
  private cleanup(message: string): string {
    const mode = commitCleanupMode(this.workingCopy, this.cleanupMode);
    return cleanupWith(this.workingCopy, message, mode);
  }

  /**
   * The merge commit written, signed as `-S[<keyid>]` / `--no-gpg-sign` / `commit.gpgSign`
   * ask (builtin/merge.c's `commit_tree` with `sign_commit`). When it cannot be signed git
   * dies after prepare_to_commit has written the merge state (MERGE_MSG as the hooks left
   * it): `writeState` writes it (not for an in-process merge), so the merge stays in progress
   * for `git commit`, and the error is thrown.
   */
  private async storeCommit(
    tree: ObjectId,
    parents: ObjectId[],
    message: string,
    writeState?: () => Promise<void>,
    options: { continuing?: boolean } = {},
  ) {
    // git's merge commit: the author and the committer as git resolves them (GIT_AUTHOR_* /
    // GIT_COMMITTER_*, author.* / committer.*, user.*), unless given
    const author = this.author ?? this.resolveAuthor(this.committer);
    const committer = this.committer ?? this.resolveCommitter(author);
    const sign = signRequestOf(this.workingCopy, options.continuing ? undefined : this.sign);
    let commit: Commit = { tree, parents, author, committer, message };
    try {
      commit = await this.signedCommit(sign, commit);
    } catch (error) {
      if (error instanceof SigningFailedError && writeState && !this.inProcess) await writeState();
      throw error;
    }
    return this.commits.store(commit);
  }

  /**
   * HEAD (its branch, when attached) moved to `id`, logged as git's merge logs it:
   * `<action>: <outcome>`, the action being `merge <names as given>` (`pull` for a pull);
   * or with `message` as it is.
   */
  private async updateHead(
    head: Awaited<ReturnType<typeof this.refsStore.get>>,
    id: ObjectId,
    outcome: string | undefined,
    message?: string,
  ): Promise<void> {
    const action = this.reflogActionValue();
    const log = this.reflogLine(
      message ?? reflogMessages.merge(action, outcome ?? ""),
      this.committer,
    );
    // finish()'s update_ref("HEAD", new_head, head): one transaction on HEAD expecting the
    // commit it left, as the reference-transaction hook sees it
    const old = (await this.refsStore.resolve("HEAD").catch(() => undefined))?.objectId;
    if (head === undefined && old === undefined) {
      await this.refsStore.set("HEAD", id, log);
      return;
    }
    await updateHeadExpecting(this.refsStore, id, old, log);
  }

  /**
   * Check if commitA is an ancestor of commitB.
   */
  private async isAncestor(commitA: ObjectId, commitB: ObjectId): Promise<boolean> {
    // the store's walk (git's repo_in_merge_bases): commit-graph generations cut it short
    return this.commits.isAncestor(commitA, commitB);
  }

  /**
   * The commit a head to merge names (git's `get_merge_parent`, `peel_to_type` commit): a
   * tree or a blob is `error: <name>: expected commit type, but the object dereferences to
   * tree type` and `merge: <name> - not something we can merge`.
   */
  private async mergeHeadOf(name: string): Promise<ObjectId> {
    try {
      const commitId = await this.resolveRef(name);
      if (!this.mergeObjects.has(commitId)) {
        const objectId = await this.resolveRevision(name, { hint: "committish" });
        this.mergeObjects.set(commitId, objectId);
      }
      return commitId;
    } catch (error) {
      if (!(error instanceof NotACommitError)) throw error;
      const lines = error.objectType
        ? [
            `error: ${name}: expected commit type, but the object dereferences to ${error.objectType} type`,
          ]
        : [];
      lines.push(`merge: ${name} - not something we can merge`);
      throw new NotACommitError(name, error.objectId, error.objectType, lines.join("\n"));
    }
  }
}

/** git's abort_commit after a message that cleans up to nothing (MERGE_HEAD etc. kept). */
const EMPTY_MERGE_MESSAGE =
  "error: Empty commit message.\nNot committing merge; use 'git commit' to complete the merge.";

/** A refused merge: git's message, nothing changed. */
function failed(message: string, paths: string[] = []): MergeResult {
  return {
    status: MergeStatus.FAILED,
    mergedCommits: [],
    message,
    ...(paths.length > 0 ? { failingPaths: failing(paths) } : {}),
  };
}

function failing(paths: string[]): Map<string, MergeFailureReason> {
  return new Map(paths.map((p) => [p, MergeFailureReason.DIRTY_WORKTREE]));
}

/** The content strategy as merge-ort's favor (`-X ours`, `-X theirs`, union). */
export function favorOf(
  strategy: ContentMergeStrategy | undefined,
): "ours" | "theirs" | "union" | undefined {
  switch (strategy) {
    case ContentMergeStrategy.OURS:
      return "ours";
    case ContentMergeStrategy.THEIRS:
      return "theirs";
    case ContentMergeStrategy.UNION:
      return "union";
    default:
      return undefined;
  }
}

/**
 * builtin/merge.c's read_tree_trivial: the merge of `head` and `remote` against `base` when
 * every path is trivial (taken whole from a side: unpack-trees' threeway_merge without
 * `--aggressive`), else no `merged`. A path that is a file on one side and a directory on
 * another is never trivial. `probe` is what unpack-trees checks the worktree against on the
 * way: the trivial paths' results, and for each other path HEAD has the remote's side (or
 * none), since threeway_merge's "no merge" cases verify_uptodate the index entry before
 * giving up ("Entry 'x' not uptodate. Cannot merge." wins over "Merge requires file-level
 * merging").
 */
function trivialMerge(
  base: Map<string, CheckedEntry>,
  head: Map<string, CheckedEntry>,
  remote: Map<string, CheckedEntry>,
): { merged?: Map<string, CheckedEntry>; probe: Map<string, CheckedEntry> } {
  const paths = new Set([...base.keys(), ...head.keys(), ...remote.keys()]);
  const dirs = new Set<string>();
  for (const p of paths) {
    for (let i = p.indexOf("/"); i >= 0; i = p.indexOf("/", i + 1)) dirs.add(p.slice(0, i));
  }
  const out = new Map<string, CheckedEntry>();
  const probe = new Map<string, CheckedEntry>();
  let trivial = true;
  // a path that is a file in one tree and a directory in another, and the paths below it
  const fileAndDirectory = [...paths].filter((p) => dirs.has(p));
  const inConflict = (path: string) =>
    fileAndDirectory.some((d) => path === d || path.startsWith(`${d}/`));
  for (const path of [...paths].sort(compareGitPaths)) {
    const h = head.get(path);
    const theirs = remote.get(path);
    if (inConflict(path)) {
      // a directory/file conflict: left as HEAD has it, unchecked
      trivial = false;
      if (h) probe.set(path, h);
      continue;
    }
    const r = threeway([base.get(path)], h, theirs, false);
    if (r.kind === "merged") {
      out.set(path, r.entry);
      probe.set(path, r.entry);
    } else if (r.kind !== "removed") {
      trivial = false;
      // (no index entry: nothing to verify)
      if (h && theirs) probe.set(path, theirs);
    }
  }
  return trivial ? { merged: out, probe } : { probe };
}

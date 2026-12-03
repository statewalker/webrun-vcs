import {
  type Commit,
  copyPersonIdentVerbatim,
  isSymbolicRef,
  listObjectsWithPrefix,
  type ObjectId,
  type PersonIdent,
  type RefLogOptions,
  type TreeEntry,
} from "@statewalker/vcs-core";
import { parseGitBool } from "@statewalker/vcs-utils";
import { compareGitPaths } from "@statewalker/vcs-utils/encoding";
import { isIndexUnborn, type Worktree } from "@statewalker/vcs-working-tree";

import {
  CommitNotFoundError,
  GitApiError,
  InvalidArgumentError,
  NoHeadError,
  NoRebaseInProgressError,
  RebaseTodoMissingError,
  RefNotFoundError,
} from "../errors/index.js";
import { GitCommand } from "../git-command.js";
import { RemoteConfigStore } from "../remote-config/index.js";
import {
  ContentMergeStrategy,
  FastForwardMode,
  type MergeResult,
  MergeStatus,
  MergeStrategy,
} from "../results/merge-result.js";
import type { RebaseResult, RebaseTodoLine } from "../results/rebase-result.js";
import { RebaseAction, RebaseStatus } from "../results/rebase-result.js";
import { AmCommand } from "./am/index.js";
import { coreBool, createIdAbbreviator, worktreeModeTrust } from "./core-config.js";
import { findForkPoint } from "./fork-point.js";
import { createDescriber, type DescribeOptions } from "./git-describe.js";
import {
  type GitCommitHookRun,
  gitCommitAfterHooks,
  gitCommitMessageHooks,
  runPostCheckoutHook,
  sequencerPostCommit,
  sequencerPrepareMessage,
} from "./git-hooks.js";
import {
  hostEnvironmentOf,
  localTimezoneOffset,
  parseGitDate,
  resolveIdentDate,
} from "./git-ident.js";
import { commitsBaseSource, MergeBaseGraph } from "./merge-bases.js";
import { favorOf, MergeCommand } from "./merge-command.js";
import { configBool, configValue, conflictStyleOf } from "./merge-config.js";
import { ortConfigOptions } from "./merge-drivers.js";
import { headTreeOf, runGitMergeResolve } from "./merge-resolve.js";
import { quoteStrategyOptions, splitStrategyOptions } from "./merge-strategy-options.js";
import {
  conflictsComment,
  FlatTreeCache,
  flatTree,
  indexChanges,
  indexChangesFromTree,
  OperationState,
  readIndex,
  refsWatched,
  storeFlatTreeOver,
  subjectOf,
  switchTrees,
  treeDelta,
} from "./merge-support.js";
import { CleanupMode, commentPrefixOf, stripspace } from "./message-cleanup.js";
import { copyNotesForAmend, copyNotesForRebase } from "./notes-support.js";
import { ortResultEntries } from "./ort-merge.js";
import { mergeBaseTree, mergeStoredTrees } from "./ort-recursive.js";
import { PatchIds, type PatchIdTrees } from "./patch-id.js";
import { formatCommitPretty, loadRefDecorations, type RefDecorations } from "./pretty-format.js";
import {
  addExecCommands,
  combinedMessage,
  commentLines,
  countTodoCommands,
  formatTodo,
  isFinalFixup,
  isFixup,
  isNoop,
  isPickLike,
  messageBody,
  parseTodo,
  peekCommand,
  rearrangeSquash,
  squashMessageForFixup,
  squashTexts,
  subjectLength,
  type TodoItem,
  takesCommit,
  todoHelp,
} from "./rebase-todo.js";
import { reflogMessages, updateHeadExpecting } from "./reflog-messages.js";
import { revisionMergeBases } from "./rev-parse-command.js";
import { expandCommitId, mergePickChange } from "./sequencer-pick.js";
import {
  AUTOSTASH_SAVED_LINES,
  applyAutostash,
  cleanupMessage,
  createAutostash,
  gitCommitAuthorOf,
  MalformedAuthorLineError,
  moveHeadAsReset,
  removeBranchState,
  resetMerge,
  saveAutostash,
  tryToCommitAuthor,
} from "./sequencer-support.js";
import { showCommit } from "./show-commit.js";
import {
  readStoredObjectBytes,
  type SignatureCheck,
  verifyCommitBytes,
} from "./signature-check.js";
import { SigningFailedError, type SignRequest, signRequestOf } from "./signing.js";
import {
  amendWithTrailers,
  appendSignoff,
  type TrailerCommandRunner,
  type TrailerConfig,
  trailerConfigOf,
  validateTrailerArgs,
} from "./trailers.js";
import { worktreeModified } from "./worktree-overwrite-checks.js";
import { refuseIfCheckedOut, usesBranch } from "./worktree-support.js";

/**
 * Rebase operation types.
 */
export enum RebaseOperation {
  /** Start a new rebase */
  BEGIN = "begin",
  /** Continue after resolving conflicts */
  CONTINUE = "continue",
  /** Skip the current commit */
  SKIP = "skip",
  /** Abort and restore original state */
  ABORT = "abort",
  /** Process steps (for interactive rebase) */
  PROCESS_STEPS = "process-steps",
  /** `--edit-todo`: the rest of the todo list edited (the interactive handler's editTodo) */
  EDIT_TODO = "edit-todo",
  /**
   * `--quit`: the rebase forgotten (its state directory removed, its autostash kept on
   * `refs/stash`), HEAD, the index and the worktree left as they are
   */
  QUIT = "quit",
  /**
   * `--show-current-patch`: `git show REBASE_HEAD` (merge backend) or `git am
   * --show-current-patch` (apply backend), in {@link RebaseResult.currentPatch}
   */
  SHOW_CURRENT_PATCH = "show-current-patch",
}

/**
 * Handler for interactive rebase (`git rebase -i`): it plays the editors git runs.
 */
export interface InteractiveHandler {
  /**
   * The sequence editor: the todo list as git shows it in the editor (abbreviated ids, the
   * help after it), returned edited. Run before {@link prepareSteps}.
   */
  editTodo?(todo: string): string | Promise<string>;

  /**
   * Modify the steps before execution (the todo list's commands, comments left out).
   * @param steps List of rebase steps to modify
   */
  prepareSteps?(steps: RebaseTodoLine[]): void;

  /**
   * The commit message editor (`reword`, the end of a `squash` chain, `fixup -c`, `merge
   * -c`): the text git puts in the editor (the message, or the chain's `# This is a
   * combination of N commits.` text), returned edited; git then strips the comments.
   * Without it the text is kept (as with an editor that changes nothing).
   */
  modifyCommitMessage?(message: string): string;
}

/** What an `exec` command did (git runs it in a shell). */
export interface RebaseExecResult {
  /** The exit status (0: success; 127, command not found, counts as 1) */
  exitCode: number;
  /** What the command printed, put in the result's output */
  output?: string[];
}

/**
 * Runs the command of an `exec` todo line (`exec <command>`, `--exec <command>`): git runs it
 * with the shell in the worktree; a portable rebase leaves that to its host. The index and
 * the worktree are read again after it, as git reads them.
 */
export type RebaseExecHandler = (command: string) => RebaseExecResult | Promise<RebaseExecResult>;

/** `--empty`: what becomes of a commit that becomes empty when picked. */
export type RebaseEmptyMode = "drop" | "keep" | "stop";

/** One entry of `rebase-merge/update-refs`: the ref, its value at the start, the new one. */
interface UpdateRefRecord {
  ref: string;
  before: ObjectId;
  after: ObjectId;
}

/** What a pick (do_pick_commit) did. */
type PickOutcome =
  | {
      kind: "ok";
      /** The message picked (do_pick_commit's ctx->message), when the pick was not fast-forwarded */
      message?: string;
    }
  | { kind: "dropped" }
  | {
      kind: "conflicts";
      /** do_pick_commit's lines (`error: could not apply ...` and hints, git commit's refusal) */
      lines: string[];
      conflicts: string[];
      /** What error_with_patch writes to `rebase-merge/message` */
      message?: string;
      /** error_failed_squash's to_amend (default true): 2.43 stops a failed squash unamended */
      toAmend?: boolean;
    }
  | { kind: "reschedule"; result: RebaseResult & { reschedule?: boolean } };

/**
 * What a todo command came to: nothing (go on), `checkTodo` (go on, the list read again if
 * it changed), or a result that stops the rebase (`reschedule`: the command goes back).
 */
type StepOutcome =
  | (Partial<RebaseResult> & { reschedule?: boolean; checkTodo?: boolean })
  | undefined;

/** sequencer.c's staged_changes_advice, with the run's quoted `-S<key>` (gpg_sign_opt_quoted). */
function stagedChangesAdvice(gpgSignOpt: string): string {
  return `error: you have staged changes in your working tree
If these changes are meant to be squashed into the previous commit, run:

  git commit --amend ${gpgSignOpt}

If they are meant to go into a new commit, run:

  git commit ${gpgSignOpt}

In both cases, once you're done, continue with:

  git rebase --continue`;
}

/**
 * commit_staged_changes' git commit dying on its signature (not signed yet): gpg's lines,
 * git commit's death, then the sequencer's error; nothing committed, the stop kept.
 */
function commitStagedSigningFailure(error: SigningFailedError): RebaseResult {
  return {
    status: RebaseStatus.FAILED,
    message: [
      error.message,
      "fatal: failed to write commit object",
      "error: could not commit staged changes.",
    ].join("\n"),
  };
}

/**
 * A reword's `git commit --amend -e` dying on its signature: gpg's lines and git commit's
 * death, the rebase stopped with HEAD to amend; undefined for any other failure.
 */
function signingFailure(error: unknown): Extract<PickOutcome, { kind: "conflicts" }> | undefined {
  if (!(error instanceof SigningFailedError)) return undefined;
  return {
    kind: "conflicts",
    conflicts: [],
    lines: [error.message, "fatal: failed to write commit object"],
  };
}

/** git commit --amend dying on HEAD's author line (a reword): the rebase stops there. */
function authorLineFailure(
  error: unknown,
): Extract<PickOutcome, { kind: "conflicts" }> | undefined {
  if (!(error instanceof MalformedAuthorLineError)) return undefined;
  return { kind: "conflicts", conflicts: [], lines: [error.message] };
}

/** rebase-interactive.c's edit_todo_list_advice. */
const EDIT_TODO_ADVICE = [
  "You can fix this with 'git rebase --edit-todo' and then run 'git rebase --continue'.",
  "Or you can abort the rebase with 'git rebase --abort'.",
];

/** Tracked files checked at once against the worktree (stats and hashes in flight). */
const WORKTREE_CHECK_BATCH = 32;

/** The state directory of git's merge backend. */
const DIR = "rebase-merge";

/** The state directory of git's apply backend (`git am --rebasing`'s). */
const APPLY_DIR = "rebase-apply";

/** sequencer.c's rebase_resolvemsg: the advice `git am --rebasing` gives where it stops. */
const REBASE_RESOLVEMSG = [
  "Resolve all conflicts manually, mark them as resolved with",
  '"git add/rm <conflicted_files>", then run "git rebase --continue".',
  'You can instead skip this commit: run "git rebase --skip".',
  'To abort and get back to the state before "git rebase", run "git rebase --abort".',
].join("\n");

/** sequencer.c's GIT_MAX_LABEL_LENGTH (NAME_MAX - ".lock" - 16) */
const MAX_LABEL_LENGTH = 255 - 5 - 16;

/** git's quoting of a value in `author-script` (`'...'`, a quote as `'\''`). */
const sq = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * Rebase the current branch onto another commit.
 *
 * Equivalent to `git rebase <upstream>` with git's merge backend: the commits HEAD has that
 * upstream has not (merges dropped) are picked one by one onto upstream by git's merge-ort,
 * the working tree and the index written as git writes them. A conflict stops the rebase
 * with git's markers (`<<<<<<< HEAD` / `>>>>>>> <abbrev> (<subject>)`), stages 1-3 and
 * git's state (`.git/rebase-merge/`, `REBASE_HEAD`, `MERGE_MSG`, `AUTO_MERGE`), so native
 * `git rebase --continue / --skip / --abort` resumes what we started, and we resume what
 * native git started. A rebase is refused on unstaged or staged changes, as git refuses it.
 * {@link RebaseCommand.setBackend}`("apply")` (`--apply`, also chosen by `--whitespace`/`-C`
 * or `rebase.backend=apply`) runs git's am-based backend instead (`rebase-apply/`).
 * With {@link RebaseCommand.setRebaseMerges} (`--rebase-merges`) the merges are kept: git's
 * todo list of `label`, `reset` and `merge -C` commands, run as git's sequencer runs them.
 *
 * @example
 * ```typescript
 * const result = await git.rebase().setUpstream(mainId).call();
 * if (result.status === RebaseStatus.STOPPED) {
 *   // resolve, `git add`, then
 *   await git.rebase().setOperation(RebaseOperation.CONTINUE).call();
 * }
 * ```
 */
export class RebaseCommand extends GitCommand<RebaseResult> {
  private operation = RebaseOperation.BEGIN;
  private upstreamCommit?: ObjectId;
  private upstreamCommitName?: string;
  private strategy = MergeStrategy.RECURSIVE;
  private strategyGiven = false;
  private contentStrategy?: ContentMergeStrategy;
  /** `-X <option>`s */
  private strategyOptions: string[] = [];
  /** The run's `-s` and `-X` (rebase-merge/strategy, strategy_opts), once read */
  private runStrategyState?: { strategy?: string; xopts: string[] };
  private preserveMerges = false;
  private interactiveHandler?: InteractiveHandler;
  /** Whose messages to give where git 2.43 and 2.5x differ (default: the hooks') */
  private compatibility?: "2.43" | "2.56";
  private committer?: PersonIdent;
  /** `--committer-date-is-author-date` (kept in `rebase-merge/cdate_is_adate`) */
  private committerDateIsAuthorDate = false;
  /**
   * A pick left its change staged without committing it (try_to_commit's `--ignore-date`
   * refusal): the next pick checks the index against HEAD (error_dirty_index).
   */
  private indexMayDifferFromHead = false;
  /** `--ignore-date` / `--reset-author-date` (kept in `rebase-merge/ignore_date`) */
  private ignoreDate = false;
  /** `--signoff` (kept in `rebase-merge/signoff`) */
  private signoff = false;
  /** `--[no-]rerere-autoupdate` (undefined: `rerere.autoUpdate`) */
  private rerereAutoUpdate?: boolean;
  /** What rerere printed on stderr during this run */
  private readonly rerereLines: string[] = [];
  /** `--force-rebase` (REBASE_FORCE) */
  private forceRebase = false;
  /** `-S[<keyid>]` / `--no-gpg-sign` (undefined: `commit.gpgSign`; kept in `gpg_sign_opt`) */
  private sign?: boolean | string;
  /** What this run signs with (git's opts->gpg_sign), once known */
  private runSign?: { key: SignRequest };
  private autoStash?: boolean;
  private reapplyCherryPicks?: boolean;
  /** `--onto <newbase>` as given (`A...B` included) */
  private ontoName?: string;
  /** The `<branch>` argument: switched to before the rebase */
  private branchArg?: string;
  /** `--keep-base` */
  private keepBase = false;
  /** `--[no-]fork-point`; undefined: git's default (on for an implicit upstream) */
  private forkPoint?: boolean;
  /** The onto name of the rebase running (git's `onto_name`), for the reflog */
  private runOntoName?: string;
  /** `--rebase-merges` (undefined: `rebase.rebaseMerges`) */
  private rebaseMerges?: boolean;
  /** `--rebase-merges=rebase-cousins` */
  private rebaseCousins = false;
  /** The commits read by the walks that make the todo list */
  private loadedCommits = new Map<ObjectId, Commit>();
  /** The flat trees the picks read (each pick's result is the next one's HEAD) */
  private flatTrees?: FlatTreeCache;
  /** Commit subjects, for the todo and done lines */
  private readonly subjects = new Map<ObjectId, string>();
  /** The refs' decorations, for `%d` in rebase.instructionFormat (loaded once) */
  private decorations?: RefDecorations;
  /**
   * What writing the todo list printed: loading the decorations (`warning: invalid replace
   * ref <name>`), the `%G` checks (check_signature's `error:` lines)
   */
  private decorationWarnings: string[] = [];
  /** `--exec <command>` (each run after every pick) */
  private execCommands: string[] = [];
  /** Runs the `exec` commands */
  private execHandler?: RebaseExecHandler;
  /** `--[no-]reschedule-failed-exec` (undefined: rebase.rescheduleFailedExec) */
  private rescheduleFailedExec?: boolean;
  /** `--empty=drop|keep|stop` (undefined: git's default for the kind of rebase) */
  private emptyMode?: RebaseEmptyMode;
  /** `--[no-]keep-empty`: commits empty from the start are picked (default) */
  private keepEmpty = true;
  /** `--[no-]update-refs` (undefined: rebase.updateRefs) */
  private updateRefs?: boolean;
  /** `--[no-]autosquash` (undefined: rebase.autoSquash with an interactive rebase) */
  private autosquash?: boolean;
  /** `--root`: every commit of the branch rebased (onto the upstream given, else a new root) */
  private root = false;
  private noVerify = false;
  /** `--trailer` arguments (kept in `rebase-merge/trailer`, one per line) */
  private trailerArgs: string[] = [];
  /** `--apply` / `--merge` as given (undefined: implied by the options, else `rebase.backend`) */
  private backend?: "apply" | "merge";
  /** The death of `--apply` and `--merge` given together (in git's order of parsing) */
  private backendConflict?: string;
  /** `--whitespace=<action>`, passed to `git am` (apply backend) */
  private whitespace?: string;
  /** `-C<n>`, passed to `git am` (apply backend) */
  private contextLines?: string;
  /** `--ignore-whitespace`: am's `--ignore-whitespace`, or `-Xignore-space-change` */
  private ignoreWhitespace = false;

  /**
   * `--apply` / `--merge` (`-m`): the backend. `apply` is git's am-based one (`git
   * format-patch | git am --rebasing`, its state in `rebase-apply/`): each commit's diff
   * is applied as a patch, with the three-way fallback, so `--whitespace`, `-C` and
   * `--ignore-whitespace` act as on `git am`; commits empty from the start and commits
   * upstream already has are dropped, merges are flattened away. Options only the merge
   * backend has (`-i`, `--exec`, `--empty`, `-s`/`-X`, `--rebase-merges`, `--update-refs`,
   * `--autosquash`, `--root` without `--onto`, `--trailer`, `--[no-]reapply-cherry-picks`
   * without `--keep-base`) are refused with it (`<option> requires the merge backend`).
   * Without either, `--whitespace`/`-C` choose `apply`, the merge-only options `merge`,
   * else `rebase.backend` (default `merge`).
   */
  setBackend(backend: "apply" | "merge"): this {
    this.checkCallable();
    if (this.backend !== undefined && this.backend !== backend && !this.backendConflict) {
      this.backendConflict = "fatal: apply options and merge options cannot be used together";
    }
    this.backend = backend;
    return this;
  }

  /**
   * `--whitespace=<action>` (`nowarn`, `warn`, `fix`, `strip`, `error`, `error-all`): passed
   * to `git am` and so `git apply`; it implies the apply backend. `fix` and `strip` rewrite
   * every commit (no fast-forward when already up to date).
   */
  setWhitespace(action: string): this {
    this.checkCallable();
    this.whitespace = action;
    return this;
  }

  /** `-C<n>`: the context lines that must match, passed to `git am`; implies the apply backend. */
  setContext(lines: number | string): this {
    this.checkCallable();
    this.contextLines = String(lines);
    return this;
  }

  /**
   * `--ignore-whitespace`: with `--apply`, `git am --ignore-whitespace` (context lines
   * compared ignoring whitespace); otherwise the merge backend's `-X ignore-space-change`.
   */
  setIgnoreWhitespace(value: boolean): this {
    this.checkCallable();
    this.ignoreWhitespace = value;
    return this;
  }

  /**
   * `--trailer <token>[(=|:)<value>]` (git 2.46+): each rebased commit's message gets the
   * trailer as `git interpret-trailers --no-divider --trailer` adds it (`trailer.*`
   * configuration applies; a fixup or squash none, a `fixup -C` the message it takes). Like
   * git, it implies `--force-rebase` and is kept in `rebase-merge/trailer` for `--continue`;
   * an empty argument or one without a key is refused before anything is done, and under
   * 2.43 compatibility the option itself (`error: unknown option \`trailer'`, exit 129).
   * The apply backend refuses it (`--trailer requires the merge backend`).
   */
  addTrailer(trailer: string): this {
    this.checkCallable();
    this.trailerArgs.push(trailer);
    return this;
  }

  /** `--no-verify`: the pre-rebase hook does not run. */
  setNoVerify(noVerify: boolean): this {
    this.checkCallable();
    this.noVerify = noVerify;
    return this;
  }
  /** The command after the one running (git's peek_command), for record_in_rewritten */
  private nextCommand?: RebaseAction;

  /**
   * Set the upstream to rebase onto: a commit id or any revision (`main`, `HEAD~2`,
   * `v1.0`), resolved to a commit when the rebase starts (git's `lookup_commit_reference`
   * of `<upstream>`; "fatal: invalid upstream '<name>'" when it names none). The name given
   * is kept for the reflog and the messages (`checkout main`).
   *
   * @param upstream Upstream commit ID or revision
   */
  setUpstream(upstream: ObjectId | string): this {
    this.checkCallable();
    this.upstreamCommit = upstream;
    this.upstreamCommitName = upstream;
    return this;
  }

  /**
   * Set the upstream by branch name.
   *
   * @param upstream Branch name to rebase onto
   */
  async setUpstreamBranch(upstream: string): Promise<this> {
    this.checkCallable();
    this.upstreamCommit = await this.resolveUpstream(upstream);
    this.upstreamCommitName = upstream;
    return this;
  }

  /**
   * builtin/rebase.c's `lookup_commit_reference_by_name(options.upstream_name)`: the commit
   * an upstream names, or git's "fatal: invalid upstream '<name>'" (exit 128).
   */
  private async resolveUpstream(name: string, shown = name): Promise<ObjectId> {
    const fatal = () => `fatal: invalid upstream '${shown}'`;
    try {
      return await this.resolveRef(name, fatal);
    } catch (error) {
      if (error instanceof RefNotFoundError) {
        throw new RefNotFoundError(name, fatal()).withExitCode(128);
      }
      throw error;
    }
  }

  /**
   * `--onto <newbase>`: the commits of `<upstream>..HEAD` go onto `newbase` instead of onto
   * the upstream. Any revision, or `A...B` for the one merge base of A and B (either side
   * empty is HEAD): git's `fatal: '<A...B>': need exactly one merge base` when there are
   * none or several, `fatal: Does not point to a valid commit '<newbase>'` when it names no
   * commit. With {@link setRoot} it is `--root --onto <newbase>`.
   */
  setOnto(newbase: string): this {
    this.checkCallable();
    this.ontoName = newbase;
    return this;
  }

  /**
   * The `<branch>` argument: `git rebase <upstream> <branch>` switches to it first (a local
   * branch, which then moves; or any commit, rebased on a detached HEAD), as
   * `git switch <branch>` would; a branch another worktree has checked out is refused.
   */
  setBranch(branch: string): this {
    this.checkCallable();
    this.branchArg = branch;
    return this;
  }

  /**
   * `--keep-base`: onto the merge base of the upstream and the branch (`<upstream>...<branch>`),
   * so the commits stay where they are while the upstream's are left out. Implies
   * `--no-fork-point` and `--reapply-cherry-picks` unless set; refused with `--onto` and
   * `--root`.
   */
  setKeepBase(keepBase: boolean): this {
    this.checkCallable();
    this.keepBase = keepBase;
    return this;
  }

  /**
   * `--fork-point` / `--no-fork-point`: leave out the commits the upstream's reflog shows
   * were once on it (git's get_fork_point: the one merge base of the branch and the values
   * the upstream's reflog records, when it is one of them). Default: on when no upstream is
   * given (the branch's `@{upstream}`), unless `rebase.forkPoint` is false; off otherwise.
   */
  setForkPoint(forkPoint: boolean): this {
    this.checkCallable();
    this.forkPoint = forkPoint;
    return this;
  }

  /**
   * Set the upstream name for messages.
   *
   * @param name Display name for upstream
   */
  setUpstreamName(name: string): this {
    this.checkCallable();
    if (this.upstreamCommit === undefined) {
      throw new InvalidArgumentError(
        "upstreamName",
        name,
        "setUpstreamName must be called after setUpstream",
      );
    }
    this.upstreamCommitName = name;
    return this;
  }

  /** The upstream's name (the branch given, else its id). */
  getUpstreamName(): string | undefined {
    return this.upstreamCommitName;
  }

  /**
   * Set the operation to perform.
   *
   * @param operation Rebase operation
   */
  /**
   * Whose messages to give where git 2.43 and 2.5x differ (`fatal: No rebase in progress?`
   * in 2.43, `fatal: no rebase in progress` in 2.5x). Default: the hook runner's
   * compatibility, else 2.56.
   */
  setCompatibility(version: "2.43" | "2.56"): this {
    this.checkCallable();
    this.compatibility = version;
    return this;
  }

  setOperation(operation: RebaseOperation): this {
    this.checkCallable();
    this.operation = operation;
    return this;
  }

  /**
   * Get the current operation.
   */
  getOperation(): RebaseOperation {
    return this.operation;
  }

  /**
   * Set the merge strategy (`-s`): merge-ort (RECURSIVE, ORT), RESOLVE (git-merge-resolve)
   * or SUBTREE (git merge-subtree) for each pick; kept in `rebase-merge/strategy`.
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
   * The `-X <option>`s of each pick (see `MergeCommand.setStrategyOptions`), kept in
   * `rebase-merge/strategy_opts`; with no `-s`, the strategy is `ort` (builtin/rebase.c).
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

  /** The `-X` options as given: `-X ours`/`-X theirs` of the content strategy first. */
  private givenStrategyOptions(): string[] {
    const favor =
      this.contentStrategy === ContentMergeStrategy.OURS
        ? ["ours"]
        : this.contentStrategy === ContentMergeStrategy.THEIRS
          ? ["theirs"]
          : [];
    const space = this.ignoreWhitespace && this.backend !== "apply" ? ["ignore-space-change"] : [];
    return [...favor, ...this.strategyOptions, ...space];
  }

  /** The run's `-s` (`ort` when only `-X` was given) as builtin/rebase.c settles it. */
  private givenStrategyName(): string | undefined {
    if (this.strategyGiven) return this.strategy;
    return this.givenStrategyOptions().length > 0 ? "ort" : undefined;
  }

  /** The run's `-s` and `-X`: read back from `rebase-merge/` (read_strategy_opts), else given. */
  private async runStrategy(
    state: OperationState,
  ): Promise<{ strategy: string | undefined; xopts: string[] }> {
    if (!this.runStrategyState) {
      const strategy = (await state.read(`${DIR}/strategy`))?.trim();
      const opts = await state.read(`${DIR}/strategy_opts`);
      this.runStrategyState =
        strategy !== undefined || opts !== undefined
          ? {
              ...(strategy ? { strategy } : {}),
              xopts: opts !== undefined ? splitStrategyOptions(opts.trim()) : [],
            }
          : { strategy: this.givenStrategyName(), xopts: this.givenStrategyOptions() };
    }
    return { strategy: this.runStrategyState.strategy, xopts: this.runStrategyState.xopts };
  }

  /**
   * Get the merge strategy.
   */
  getStrategy(): MergeStrategy {
    return this.strategy;
  }

  /**
   * Set content merge strategy for conflicts (`-X ours`, `-X theirs`).
   *
   * @param strategy Content merge strategy
   */
  setContentMergeStrategy(strategy: ContentMergeStrategy): this {
    this.checkCallable();
    this.contentStrategy = strategy;
    return this;
  }

  /**
   * Get the content merge strategy.
   */
  getContentMergeStrategy(): ContentMergeStrategy | undefined {
    return this.contentStrategy;
  }

  /**
   * Set whether to preserve merge commits (not supported: merges are dropped, as git's
   * default rebase drops them).
   *
   * @param preserve Whether to preserve merges
   */
  setPreserveMerges(preserve: boolean): this {
    this.checkCallable();
    this.preserveMerges = preserve;
    return this;
  }

  /**
   * Get whether merges are preserved.
   */
  getPreserveMerges(): boolean {
    return this.preserveMerges;
  }

  /**
   * Enable interactive mode with handler.
   *
   * @param handler Interactive handler
   */
  runInteractively(handler: InteractiveHandler): this {
    this.checkCallable();
    this.interactiveHandler = handler;
    return this;
  }

  /**
   * Pick commits whose change upstream already has (`--reapply-cherry-picks`); by default
   * (`--no-reapply-cherry-picks`) they are left out, with git's "skipped previously applied
   * commit" warnings, as their patch-id is found upstream.
   */
  setReapplyCherryPicks(reapply: boolean): this {
    this.checkCallable();
    this.reapplyCherryPicks = reapply;
    return this;
  }

  /**
   * `--rebase-merges[=rebase-cousins|no-rebase-cousins]`: the branch's merges are kept. The
   * todo list (git's make_script_with_merges) labels each side branch's tip (`label`),
   * starts each branch from where it forked (`reset`), and recreates each merge with its
   * original message (`merge -C <merge> <label> # <oneline>`); a side branch that forked
   * off below the merge base stays on its fork point unless `rebase-cousins`. `false`
   * (`--no-rebase-merges`) drops the merges; default `rebase.rebaseMerges`.
   */
  setRebaseMerges(mode: boolean | "rebase-cousins" | "no-rebase-cousins"): this {
    this.checkCallable();
    this.rebaseMerges = mode !== false;
    this.rebaseCousins = mode === "rebase-cousins";
    return this;
  }

  /**
   * Stash local changes away for the rebase and apply them after it (`--autostash`;
   * default `rebase.autoStash`, false).
   */
  setAutoStash(autoStash: boolean): this {
    this.checkCallable();
    this.autoStash = autoStash;
    return this;
  }

  /**
   * The committer of the rebased commits (default: resolved as git resolves it,
   * `GIT_COMMITTER_*`, `committer.*`, `user.*`). The picks keep their authors.
   */
  setCommitter(committer: PersonIdent): this {
    this.checkCallable();
    this.committer = committer;
    return this;
  }

  /**
   * `--committer-date-is-author-date`: each rebased commit's committer date is its author
   * date. Like git, it implies `--force-rebase`: a branch already on its upstream is
   * rebased all the same.
   */
  setCommitterDateIsAuthorDate(value: boolean): this {
    this.checkCallable();
    this.committerDateIsAuthorDate = value;
    return this;
  }

  /**
   * `--ignore-date` (`--reset-author-date`): each rebased commit's author date is the
   * current time (git's `ignore_author_date`: the clock, not `GIT_AUTHOR_DATE`). Implies
   * `--force-rebase`, as in git.
   */
  setIgnoreDate(value: boolean): this {
    this.checkCallable();
    this.ignoreDate = value;
    return this;
  }

  /**
   * `--signoff`: each rebased commit gets git's `Signed-off-by: <committer>` trailer
   * (append_signoff: added unless the message's trailer block already ends with it), its
   * message cleaned up as git's `--signoff` commits clean it (whitespace). Like git, it
   * implies `--force-rebase`; the recreated merges are not signed off (git commits them
   * without `--signoff`).
   */
  setSignoff(value: boolean): this {
    this.checkCallable();
    this.signoff = value;
    return this;
  }

  /**
   * `--rerere-autoupdate` (true) / `--no-rerere-autoupdate` (false): whether resolutions
   * rerere replays at a stopped pick are staged (default `rerere.autoUpdate`); kept in
   * `rebase-merge/allow_rerere_autoupdate` for `--continue`.
   */
  setRerereAutoUpdate(value: boolean): this {
    this.checkCallable();
    this.rerereAutoUpdate = value;
    return this;
  }

  /**
   * `-S` (true) / `--no-gpg-sign` (false): whether to sign the commits the rebase makes;
   * undefined (the default) leaves it to `commit.gpgSign`. Kept in
   * `rebase-merge/gpg_sign_opt` for `--continue`. Every commit the rebase writes is signed
   * through the host's signer (`GitHostEnvironment.signer`) as git's sequencer signs it; when
   * it cannot be signed the step fails as git's does (`error: gpg failed to sign the data:`,
   * `error: failed to write commit object`) and the rebase stops there (2.5x: `Could not
   * apply ...`, the pick to commit; 2.43: the pick rescheduled), the branch untouched.
   * Picks kept as they are (fast-forwarded) sign nothing, as in git.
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
   * The key this run's commits are signed with: the one it started with, else (a
   * `--continue`) `rebase-merge/gpg_sign_opt` over `commit.gpgSign` (read_populate_opts).
   */
  private async signRequest(state: OperationState): Promise<SignRequest> {
    if (this.runSign) return this.runSign.key;
    const saved = (await state.read(`${DIR}/gpg_sign_opt`))?.replace(/\n$/, "");
    const key =
      saved?.startsWith("-S") === true
        ? saved.slice(2)
        : signRequestOf(this.workingCopy, undefined);
    this.runSign = { key };
    return key;
  }

  /**
   * commit_tree's signing of a commit the rebase makes, with this run's key (git's
   * opts->gpg_sign), the signing program in the worktree top. When it cannot be signed:
   * {@link SigningFailedError} with gpg's lines alone; the step says what follows.
   */
  private async signedRebaseCommit(state: OperationState, commit: Commit): Promise<Commit> {
    return this.signedCommit(await this.signRequest(state), commit, []);
  }

  /** sequencer.c's gpg_sign_opt_quoted: `'-S<key>'` (shell-quoted) when the run signs, else "". */
  private async gpgSignOptQuoted(state: OperationState): Promise<string> {
    const sign = await this.signRequest(state);
    return sign === undefined
      ? ""
      : `'-S${sign.replaceAll("'", "'\\''").replaceAll("!", "'\\!'")}'`;
  }

  /**
   * try_to_commit failing to sign a pick or a fixup: 2.43 reschedules the command (its
   * `error:` lines, the rescheduled advice), 2.5x stops as after a conflict.
   */
  private signingStop(
    item: TodoItem,
    lines: string[],
    options: { message?: string } = {},
  ): PickOutcome {
    if (this.gitCompatibility() === "2.43") {
      return {
        kind: "reschedule",
        result: {
          status: RebaseStatus.FAILED,
          currentCommit: item.id,
          message: lines.join("\n"),
          reschedule: true,
        },
      };
    }
    return { kind: "conflicts", conflicts: [], lines, ...options };
  }

  /**
   * `--exec <command>` (`-x`): an `exec <command>` line after each pick (after its fixup and
   * squash chain) and each merge; implies an interactive list (no fast-forward shortcut) and
   * `--empty=keep` unless given. The commands run through {@link setExecHandler}.
   */
  setExec(commands: string[]): this {
    this.checkCallable();
    this.execCommands = [...commands];
    return this;
  }

  /**
   * Runs the `exec` commands (git runs them with the shell). Without one an `exec` fails as a
   * command not found does.
   */
  setExecHandler(handler: RebaseExecHandler): this {
    this.checkCallable();
    this.execHandler = handler;
    return this;
  }

  /**
   * `--reschedule-failed-exec`: an `exec` that fails goes back to the todo list's head, so
   * `--continue` runs it again (kept in `rebase-merge/reschedule-failed-exec`); default
   * `rebase.rescheduleFailedExec`, false.
   */
  setRescheduleFailedExec(value: boolean): this {
    this.checkCallable();
    this.rescheduleFailedExec = value;
    return this;
  }

  /**
   * `--empty=drop|keep|stop`: a pick that becomes empty (its change already in HEAD) is
   * dropped (`drop_redundant_commits`), kept as an empty commit (`keep_redundant_commits`) or
   * stops the rebase (git commit's "The previous cherry-pick is now empty"). git 2.5x's
   * default: `stop` for an interactive rebase, `keep` with `--exec`, else `drop`.
   */
  setEmpty(mode: RebaseEmptyMode): this {
    this.checkCallable();
    this.emptyMode = mode;
    return this;
  }

  /**
   * `--keep-empty` (default) / `--no-keep-empty`: commits that are empty from the start are
   * picked (` # empty` in the todo list) or left out.
   */
  setKeepEmpty(value: boolean): this {
    this.checkCallable();
    this.keepEmpty = value;
    return this;
  }

  /**
   * `--update-refs`: the other branches that point at rebased commits move with them
   * (`update-ref <ref>` lines, `rebase-merge/update-refs`, written at the end); branches
   * checked out in other worktrees are left alone. Default `rebase.updateRefs`.
   */
  setUpdateRefs(value: boolean): this {
    this.checkCallable();
    this.updateRefs = value;
    return this;
  }

  /**
   * `--autosquash`: `fixup! `, `amend! ` and `squash! ` commits moved after the commit they
   * name, as `fixup`, `fixup -C` and `squash`. Default: `rebase.autoSquash` for an
   * interactive rebase.
   */
  setAutosquash(value: boolean): this {
    this.checkCallable();
    this.autosquash = value;
    return this;
  }

  /**
   * `--force-rebase` (`-f`, `--no-ff`): every commit is picked again, even one whose parent is
   * already where the rebase puts it (git's REBASE_FORCE: no allow_ff, no up-to-date
   * shortcut, `Current branch <name> is up to date, rebase forced.`). Like git, a `--continue`
   * does not remember it.
   */
  setForceRebase(value: boolean): this {
    this.checkCallable();
    this.forceRebase = value;
    return this;
  }

  /**
   * `--root`: all the commits of the branch are rebased, its root commit too. With an
   * upstream set ({@link setUpstream}) that is `--root --onto <upstream>`; without one the
   * commits go onto a new root (git's squash_onto, a commit of the empty tree kept in
   * `rebase-merge/squash-onto`), so an unchanged list keeps the history as it is.
   */
  setRoot(value: boolean): this {
    this.checkCallable();
    this.root = value;
    return this;
  }

  /** git sets `warn_on_auto_comment_char`: 2.5x warns of `core.commentChar=auto` here. */
  protected override autoCommentCharWarningEntryPoints(): readonly string[] {
    return ["call"];
  }

  protected override gitCompatibility(): "2.43" | "2.56" {
    return this.compatibility ?? this.hooks.compatibility;
  }

  async call(): Promise<RebaseResult> {
    this.checkCallable();
    this.setCallable(false);
    // the index as it is now, before the worktree or a ref is touched: one another writer
    // replaced is read again (git reads the index at its start), unless this instance holds
    // unwritten edits (refused)
    await this.readCurrentIndex();
    const worktree = this.worktreeAccess;
    const run = () => this.run(worktree);
    const result = await (worktree?.batch ? worktree.batch(run) : run());
    return this.rerereLines.length > 0
      ? { ...result, rerereOutput: [...this.rerereLines] }
      : result;
  }

  private async run(worktree: Worktree | undefined): Promise<RebaseResult> {
    const state = new OperationState(this.workingCopy.checkout, this.refsStore);
    // git's rebase_config, read before anything else (any operation): a rebase.rebaseMerges
    // that is neither a boolean nor a cousins mode dies
    for (const value of RemoteConfigStore.from(this.workingCopy).values("rebase.rebaseMerges")) {
      if (
        parseGitBool(value) === undefined &&
        value !== "rebase-cousins" &&
        value !== "no-rebase-cousins"
      ) {
        return {
          status: RebaseStatus.FAILED,
          message: `fatal: Unknown rebase-merges mode: ${value}`,
        };
      }
    }
    // parse_options: --trailer is unknown to 2.43; validate_trailer_args, then die(NULL)
    if (this.trailerArgs.length > 0) {
      if ((this.compatibility ?? this.hooks.compatibility) === "2.43") {
        throw new GitApiError("error: unknown option `trailer'", { exitCode: 129 });
      }
      const refused = validateTrailerArgs(this.trailerArgs, this.trailerConfig());
      if (refused !== undefined) throw new GitApiError(refused, { exitCode: 128 });
    }
    switch (this.operation) {
      case RebaseOperation.QUIT:
      case RebaseOperation.SHOW_CURRENT_PATCH:
        return this.quitOrShow(state, worktree, this.operation);
      case RebaseOperation.ABORT:
        return this.abort(state, worktree);
      case RebaseOperation.CONTINUE:
        return this.continueRebase(state, worktree);
      case RebaseOperation.SKIP:
        return this.skip(state, worktree);
      case RebaseOperation.EDIT_TODO:
        return this.editTodo(state);
      default:
        return this.begin(state, worktree);
    }
  }

  /**
   * The sequencer's `repo_rerere(r, opts->allow_rerere_auto)` at a stopped pick or merge:
   * `rebase-merge/allow_rerere_autoupdate` (`--[no-]rerere-autoupdate`), else
   * `rerere.autoUpdate`. Returns rerere's lines (kept for the result's `rerereOutput` too).
   */
  private async pickRerere(state: OperationState): Promise<string[]> {
    const saved = (await state.read(`${DIR}/allow_rerere_autoupdate`))?.trim();
    const autoUpdate =
      saved === "--rerere-autoupdate"
        ? true
        : saved === "--no-rerere-autoupdate"
          ? false
          : undefined;
    const lines = await this.rerere(autoUpdate === undefined ? {} : { autoUpdate });
    this.rerereLines.push(...lines);
    return lines;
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
    };
  }

  private async inProgress(state: OperationState): Promise<boolean> {
    return (
      (await state.read(`${DIR}/head-name`)) !== undefined ||
      (await state.read(`${DIR}/onto`)) !== undefined ||
      (await state.listDir(DIR)).length > 0
    );
  }

  /**
   * cmd_rebase's checks of the options among themselves; the fork-point setting as git
   * settles it then (1 on, 0 off, -1 the default: on for an implicit upstream).
   */
  private checkBeginOptions(): number {
    // rebase_config: rebase.forkPoint=false turns the default off, true leaves it
    const configured = configValue(this.workingCopy, "rebase.forkPoint");
    let forkPoint = configured !== undefined && parseGitBool(configured) === false ? 0 : -1;
    if (this.forkPoint !== undefined) forkPoint = this.forkPoint ? 1 : 0;
    const together = (a: string, b: string) =>
      new GitApiError(`fatal: options '${a}' and '${b}' cannot be used together`);
    if (this.keepBase) {
      if (this.ontoName !== undefined) throw together("--keep-base", "--onto");
      if (this.root) throw together("--keep-base", "--root");
      // --keep-base defaults to --no-fork-point to keep the base the same
      if (forkPoint < 0) forkPoint = 0;
    }
    if (this.root && forkPoint > 0) throw together("--root", "--fork-point");
    return forkPoint;
  }

  /**
   * cmd_rebase's names and commits: the upstream (given, else the branch's `@{upstream}`),
   * the branch rebased (the `<branch>` argument, else HEAD's), onto (`--onto`, `A...B`,
   * `--keep-base`, `--root`'s squash-onto), the fork point and the branch base (the one
   * merge base of onto and the branch, which can_fast_forward reads).
   */
  private async settleBegin(
    forkPoint: number,
    /** What git prints reading the names (`warning: refname 'x' is ambiguous.`) */
    warnings: string[],
  ): Promise<
    | RebaseResult
    | {
        currentHead: ObjectId;
        origHead: ObjectId;
        headName: string;
        branchName: string;
        onto: ObjectId;
        ontoName: string;
        upstream?: ObjectId;
        upstreamName?: string;
        restrict?: ObjectId;
        branchBase?: ObjectId;
        squashOnto?: ObjectId;
      }
  > {
    const fatal = (message: string) => new GitApiError(`fatal: ${message}`);
    let upstreamName: string | undefined;
    let upstream: ObjectId | undefined;
    let ontoName = this.ontoName;
    let onto: ObjectId | undefined;
    let squashOnto: ObjectId | undefined;
    if (!this.root) {
      if (this.upstreamCommit === undefined) {
        const missing = await this.defaultUpstream();
        if (typeof missing !== "string") return missing;
        upstreamName = missing;
        if (forkPoint < 0) forkPoint = 1;
      } else {
        upstreamName = this.upstreamCommitName === "-" ? "@{-1}" : this.upstreamCommitName;
      }
      // the upstream as given (setUpstream takes a name too) peeled to the commit it names
      // before anything is written, so HEAD is never set to a name ("main\n" in .git/HEAD);
      // an empty name too: "fatal: invalid upstream ''"
      const given =
        this.upstreamCommit === undefined || this.upstreamCommit === "-"
          ? (upstreamName as string)
          : this.upstreamCommit;
      upstream = await this.resolveUpstream(given, upstreamName as string);
      warnings.push(...(await this.nameWarnings(given)));
    } else if (ontoName === undefined) {
      if (this.upstreamCommit !== undefined) {
        // setRoot with setUpstream: `--root --onto <upstream>`
        onto = await this.resolveUpstream(this.upstreamCommit);
        ontoName = this.upstreamCommitName ?? onto;
      } else {
        // --root without --onto: the commits go onto git's squash_onto, a commit of the
        // empty tree with no parent (their root is then a root again)
        squashOnto = await this.createSquashOnto();
        onto = squashOnto;
        ontoName = squashOnto;
      }
    }

    const headResolved = await this.refsStore.resolve("HEAD");
    if (!headResolved?.objectId) throw new NoHeadError("HEAD cannot be resolved");
    const currentHead = headResolved.objectId;
    let headName: string;
    let branchName: string;
    let origHead: ObjectId;
    if (this.branchArg !== undefined) {
      // "rebase other branchname" or "rebase other commit"
      branchName = this.branchArg;
      const ref = `refs/heads/${branchName}`;
      const local = (await this.refsStore.resolve(ref).catch(() => undefined))?.objectId;
      if (local) {
        const worktrees = this.workingCopy.worktrees;
        if (worktrees) await refuseIfCheckedOut(worktrees, ref, true);
        if (!(await this.loadCommit(local))) {
          throw fatal(`no such branch/commit '${branchName}'`);
        }
        headName = ref;
        origHead = local;
      } else {
        const id = await this.revisionResolver()
          .resolve(branchName, { hint: "committish" })
          .catch(() => undefined);
        const commit = id && (await this.revisionResolver().commitReference(id));
        if (!commit) throw fatal(`no such branch/commit '${branchName}'`);
        headName = "detached HEAD";
        origHead = commit;
      }
    } else {
      const headRef = await this.refsStore.get("HEAD");
      if (headRef && isSymbolicRef(headRef)) {
        headName = headRef.target;
        branchName = headName.startsWith("refs/heads/")
          ? headName.slice("refs/heads/".length)
          : headName;
      } else {
        headName = "detached HEAD";
        branchName = "HEAD";
      }
      origHead = currentHead;
    }

    // make sure the branch to rebase onto is valid
    let branchBase: ObjectId | undefined;
    if (this.keepBase) ontoName = `${upstreamName}...${branchName}`;
    else if (ontoName === undefined) ontoName = upstreamName as string;
    if (onto === undefined && !ontoName.includes("...")) {
      warnings.push(...(await this.nameWarnings(ontoName)));
    }
    if (onto === undefined && ontoName.includes("...")) {
      onto = await this.mergeBaseOfDots(ontoName);
      if (onto === undefined) {
        throw this.keepBase
          ? fatal(`'${upstreamName}': need exactly one merge base with branch`)
          : fatal(`'${ontoName}': need exactly one merge base`);
      }
      branchBase = onto;
    } else {
      if (onto === undefined) {
        const id =
          ontoName === upstreamName && upstream !== undefined
            ? upstream
            : await this.resolveRef(
                ontoName,
                (n) => `fatal: Does not point to a valid commit '${n}'`,
              ).catch((error: unknown) => {
                if (error instanceof RefNotFoundError) {
                  throw fatal(`Does not point to a valid commit '${ontoName}'`);
                }
                throw error;
              });
        onto = id;
      }
      // fill_branch_base: the one merge base of onto and the branch, else none
      const bases = await revisionMergeBases(this.commits, onto, origHead);
      branchBase = bases.length === 1 ? bases[0] : undefined;
    }
    // --keep-base keeps cherry-picks (unless --no-reapply-cherry-picks): the upstream is
    // onto, so none can be detected
    if (this.keepBase && (this.reapplyCherryPicks ?? true)) upstream = onto;
    let restrict: ObjectId | undefined;
    if (forkPoint > 0 && upstreamName !== undefined) {
      const graph = new MergeBaseGraph(commitsBaseSource(this.commits, async () => new Map()));
      restrict = await findForkPoint(this.forkPointSource(graph), upstreamName, origHead);
    }
    return {
      currentHead,
      origHead,
      headName,
      branchName,
      onto,
      ontoName,
      upstream,
      upstreamName,
      restrict,
      branchBase,
      squashOnto,
    };
  }

  /**
   * branch_get_upstream for `git rebase` without an upstream: the current branch's
   * `@{upstream}`, else error_on_missing_default_upstream's advice (stdout, exit 1).
   */
  private async defaultUpstream(): Promise<string | RebaseResult> {
    const headRef = await this.refsStore.get("HEAD").catch(() => undefined);
    const branch =
      headRef && isSymbolicRef(headRef) && headRef.target.startsWith("refs/heads/")
        ? headRef.target.slice("refs/heads/".length)
        : undefined;
    if (branch !== undefined) {
      try {
        return await this.revisionResolver().upstreamOf(branch);
      } catch {
        // no upstream: the advice below
      }
    }
    const output = [
      branch !== undefined
        ? "There is no tracking information for the current branch."
        : "You are not currently on a branch.",
      "Please specify which branch you want to rebase against.",
      "See git-rebase(1) for details.",
      "",
      "    git rebase '<branch>'",
      "",
    ];
    if (branch !== undefined) {
      const remote =
        RemoteConfigStore.from(this.workingCopy).value(`branch.${branch}.remote`) ?? "<remote>";
      output.push(
        "If you wish to set tracking information for this branch you can do so with:",
        "",
        `    git branch --set-upstream-to=${remote}/<branch> ${branch}`,
        "",
      );
    }
    return { status: RebaseStatus.FAILED, output };
  }

  /** What git prints while it reads `name` (an ambiguous refname's warning). */
  private async nameWarnings(name: string): Promise<string[]> {
    const resolver = this.revisionResolver();
    await resolver.resolve(name, { hint: "committish" }).catch(() => undefined);
    return resolver.warnings;
  }

  /** repo_get_oid_mb: the one merge base of `A...B` (either side empty is HEAD). */
  private async mergeBaseOfDots(name: string): Promise<ObjectId | undefined> {
    const dots = name.indexOf("...");
    const resolver = this.revisionResolver();
    const commitOf = async (rev: string) => {
      const id = await resolver.resolve(rev, { hint: "committish" }).catch(() => undefined);
      return id === undefined ? undefined : resolver.commitReference(id);
    };
    const one = await commitOf(dots === 0 ? "HEAD" : name.slice(0, dots));
    if (one === undefined) return undefined;
    const rest = name.slice(dots + 3);
    const two = await commitOf(rest === "" ? "HEAD" : rest);
    if (two === undefined) return undefined;
    const bases = await revisionMergeBases(this.commits, one, two);
    return bases.length === 1 ? bases[0] : undefined;
  }

  private async begin(
    state: OperationState,
    worktree: Worktree | undefined,
  ): Promise<RebaseResult> {
    const forkPoint = this.checkBeginOptions();
    if (this.backendConflict) throw new GitApiError(this.backendConflict);
    const applyRunning = await this.applyInProgress(state);
    if (applyRunning === "am") {
      return {
        status: RebaseStatus.FAILED,
        message: "fatal: It looks like 'git am' is in progress. Cannot rebase.",
      };
    }
    if (applyRunning || (await this.inProgress(state))) {
      const dir = applyRunning ? APPLY_DIR : DIR;
      return {
        status: RebaseStatus.FAILED,
        message: `fatal: It seems that there is already a ${dir} directory, and\nI wonder if you are in the middle of another rebase.  If that is the\ncase, please try\n\tgit rebase (--continue | --abort | --skip)\nIf that is not the case, please\n\trm -fr ".git/${dir}"\nand run me again.  I am stopping in case you still have something\nvaluable there.`,
      };
    }
    const backend = this.settleBackend();
    // check_exec_cmd
    for (const command of this.execCommands) {
      if (command.includes("\n")) {
        return {
          status: RebaseStatus.FAILED,
          message: "error: exec commands cannot contain newlines",
        };
      }
      if (command === "")
        return { status: RebaseStatus.FAILED, message: "error: empty exec command" };
    }
    const nameWarnings: string[] = [];
    let settled: Awaited<ReturnType<RebaseCommand["settleBegin"]>>;
    try {
      settled = await this.settleBegin(forkPoint, nameWarnings);
    } catch (error) {
      if (error instanceof GitApiError && nameWarnings.length > 0) {
        error.message = [...nameWarnings, error.message].join("\n");
      }
      throw error;
    }
    if ("status" in settled) return settled;
    const {
      currentHead: headId,
      origHead,
      headName,
      branchName,
      onto,
      ontoName,
      upstream,
      upstreamName,
      restrict,
      branchBase,
      squashOnto,
    } = settled;
    this.runOntoName = ontoName;

    // git's require_clean_work_tree: no unstaged, no staged changes, unless they are
    // stashed away for the rebase (rebase.autoStash) and applied again after it
    const output: string[] = [...nameWarnings];
    let autostash: ObjectId | undefined;
    const refusal = await this.uncleanWorktree(headId, worktree);
    if (refusal) {
      if (!(this.autoStash ?? configBool(this.workingCopy, "rebase.autoStash", false))) {
        return refusal;
      }
      if (!state.supported) {
        // the stash could be kept nowhere: refused rather than stranded
        throw new InvalidArgumentError(
          "autoStash",
          true,
          "rebase --autostash needs a checkout that keeps state files (rebase-merge/autostash)",
        );
      }
      autostash = await createAutostash(this.context(worktree), headId);
      if (autostash) {
        output.push(`Created autostash: ${await this.abbreviateObjectId(autostash)}`);
      }
    }
    const unstash = async () => {
      if (autostash) output.push(...(await applyAutostash(this.context(worktree), autostash)));
    };

    // builtin/rebase.c's options as cmd_rebase settles them
    const config = this.workingCopy;
    const interactive = this.interactiveHandler !== undefined;
    const execs = this.execCommands;
    const autosquash =
      this.autosquash ?? (interactive && configBool(config, "rebase.autoSquash", false));
    const updateRefs = this.updateRefs ?? configBool(config, "rebase.updateRefs", false);
    const emptyMode: RebaseEmptyMode =
      this.emptyMode ?? (interactive ? "stop" : execs.length > 0 ? "keep" : "drop");
    const reschedule =
      this.rescheduleFailedExec ?? configBool(config, "rebase.rescheduleFailedExec", false);
    const abbreviate = configBool(config, "rebase.abbreviateCommands", false);
    const comment = commentPrefixOf(config);

    // git's can_fast_forward: HEAD already on upstream with a linear history since, nothing
    // to do (unless forced, as the date options and --signoff do); an interactive rebase,
    // --exec and --autosquash never take the shortcut (allow_preemptive_ff)
    const forced =
      this.forceRebase ||
      this.committerDateIsAuthorDate ||
      this.ignoreDate ||
      this.signoff ||
      this.trailerArgs.length > 0;
    const preemptive =
      !interactive &&
      execs.length === 0 &&
      this.autosquash !== true &&
      this.whitespace !== "fix" &&
      this.whitespace !== "strip";
    if (preemptive && (await this.canFastForward(onto, upstream, restrict, origHead, branchBase))) {
      const upToDate =
        branchName === "HEAD" ? "HEAD is up to date" : `Current branch ${branchName} is up to date`;
      if (!forced) {
        // lazily switch to the target branch if needed (checkout_up_to_date)
        if (this.branchArg !== undefined) {
          const refused = await this.checkoutUpToDate(worktree, headId, origHead, headName);
          if (refused) {
            await unstash();
            return { ...refused, output: [...output, ...(refused.output ?? [])] };
          }
        }
        output.push(`${upToDate}.`);
        // finish_rebase: what an earlier rebase left removed
        await state.removeRef("REBASE_HEAD", "AUTO_MERGE");
        await unstash();
        return { status: RebaseStatus.UP_TO_DATE, newHead: origHead, output };
      }
      output.push(`${upToDate}, rebase forced.`);
    }

    // the pre-rebase hook, told the upstream as given (`--root` with --root), may refuse
    if (!this.noVerify) {
      const upstreamArg = this.root ? "--root" : (upstreamName as string);
      const args = this.branchArg !== undefined ? [upstreamArg, this.branchArg] : [upstreamArg];
      const pre = await this.hooks.run("pre-rebase", { args });
      if (pre && pre.exitCode !== 0) {
        await unstash();
        return {
          status: RebaseStatus.FAILED,
          // 2.43 dies (exit 128), 2.5x returns an error (exit 1)
          message: `${this.hooks.compatibility === "2.43" ? "fatal" : "error"}: The pre-rebase hook refused to rebase.`,
          output,
        };
      }
    }

    if (backend === "apply") {
      return this.beginApply(state, worktree, {
        headId,
        origHead,
        headName,
        branchName,
        onto,
        ontoName,
        base: upstream ?? onto,
        restrict,
        branchBase,
        autostash,
        output,
      });
    }

    const headTree = await flatTree(this.trees, await this.commits.getTree(headId));
    const ontoTreeId = await this.commits.getTree(onto);
    const ontoTree = await flatTree(this.trees, ontoTreeId);
    // HEAD moved to upstream with nothing replayed: HEAD detached at upstream ("(start)"),
    // then the branch moved, as git's rebase does for an empty (noop) todo
    const moveToOnto = async (status: RebaseStatus): Promise<RebaseResult> => {
      const refused = await switchTrees(this.context(worktree), headTree, ontoTree, {
        action: "checkout",
        operation: "rebase",
        targetTree: ontoTreeId,
        // reset_head of onto, detached (no ref): the commit for the filter process
        metadata: { treeish: onto },
      });
      if (refused) {
        await unstash();
        // the merge backend's checkout_onto, a fast-forward included
        return {
          status: RebaseStatus.FAILED,
          message: `${refused.message}\nerror: could not detach HEAD`,
          output,
        };
      }
      await state.setRef("ORIG_HEAD", origHead);
      await this.refsStore.set("HEAD", onto, this.startLog());
      await runPostCheckoutHook(this.hooks, headId, onto, true);
      await this.finishBranch(headName, onto, onto);
      await unstash();
      return { status, newHead: onto, output };
    };
    // nothing of HEAD's to replay: HEAD moves to upstream (an interactive rebase still
    // shows its `noop` list to the editor, which may add commands)
    // get_revision_ranges' base: the upstream, else (--root) onto
    const base = upstream ?? onto;
    if (!interactive && base === onto && !restrict && (await this.isAncestor(origHead, onto))) {
      return moveToOnto(RebaseStatus.FAST_FORWARD);
    }

    // `--rebase-merges` (else `rebase.rebaseMerges`, a boolean or a cousins mode)
    let rebaseMerges = this.rebaseMerges;
    let rebaseCousins = this.rebaseCousins;
    if (rebaseMerges === undefined) {
      const value = configValue(this.workingCopy, "rebase.rebaseMerges");
      if (value !== undefined) {
        const bool = parseGitBool(value);
        rebaseMerges = bool ?? true;
        rebaseCousins = bool === undefined && value === "rebase-cousins";
      }
    }
    // the commits to pick: HEAD's, not upstream's, merges dropped (kept with
    // --rebase-merges), oldest first
    // (git's `<upstream>...<branch>` right side, `^<fork point>` excluded; with --root
    // everything below the branch)
    const excluded = [base, restrict].filter((id): id is ObjectId => id !== undefined);
    const range = await this.commitsToRebase(origHead, excluded, !!rebaseMerges);
    // only merges since upstream (dropped without --rebase-merges): git's todo is a `noop`,
    // and the branch still moves to upstream (an interactive rebase shows that `noop`)
    if (range.length === 0 && !interactive) return moveToOnto(RebaseStatus.OK);
    // commits whose change upstream has already (`--cherry-mark`): left out, with git's
    // warnings (`make_script`), unless --reapply-cherry-picks
    const skipped =
      (this.reapplyCherryPicks ?? this.keepBase)
        ? new Set<ObjectId>()
        : await this.appliedUpstream(origHead, base, range, restrict);
    const ids = range.filter((id) => !skipped.has(id));
    if (skipped.size > 0) {
      for (const id of range) {
        if (skipped.has(id))
          output.push(
            `warning: skipped previously applied commit ${await this.abbreviateObjectId(id)}`,
          );
      }
      if (configBool(this.workingCopy, "advice.skippedCherryPicks", true)) {
        output.push(
          "hint: use --reapply-cherry-picks to include skipped commits",
          // 2.43's advice: `git config <key> false`
          `hint: Disable this message with "git config${(this.compatibility ?? this.hooks.compatibility) === "2.43" ? "" : " set"} advice.skippedCherryPicks false"`,
        );
      }
    }
    // sequencer_make_script: a commit empty from the start says so (` # empty`), or is left
    // out with --no-keep-empty
    let script = "";
    if (rebaseMerges) {
      script = await this.makeScriptWithMerges(
        origHead,
        base,
        range,
        skipped,
        rebaseCousins,
        this.keepEmpty,
      );
    } else {
      for (const id of ids) {
        const empty = await this.originallyEmpty(id);
        if (empty && !this.keepEmpty) continue;
        script += `pick ${id} ${await this.pickText(id)}${empty ? ` ${comment} empty` : ""}\n`;
      }
    }
    let items = parseTodo(script, comment).items;
    // complete_action: a list with nothing is a `noop`, then --update-refs, --autosquash
    // and --exec rework it before it is edited
    if (items.length === 0) items = [{ action: RebaseAction.NOOP, id: "", rest: "" }];
    // load_ref_decorations' warnings, printed while the todo list is made
    output.push(...this.decorationWarnings.splice(0));

    // init_basic_state / write_basic_state
    await state.write(`${DIR}/head-name`, `${headName}\n`);
    await state.write(`${DIR}/onto`, `${onto}\n`);
    await state.write(`${DIR}/orig-head`, `${origHead}\n`);
    // write_basic_state: strategy, strategy_opts
    const strategyName = this.givenStrategyName();
    if (strategyName) await state.write(`${DIR}/strategy`, `${strategyName}\n`);
    const xopts = this.givenStrategyOptions();
    if (xopts.length > 0) {
      await state.write(`${DIR}/strategy_opts`, `${quoteStrategyOptions(xopts)}\n`);
    }
    // write_basic_state: gpg_sign_opt (`-S<key>`) when the run signs
    const sign = signRequestOf(this.workingCopy, this.sign);
    this.runSign = { key: sign };
    if (sign !== undefined) await state.write(`${DIR}/gpg_sign_opt`, `-S${sign}\n`);
    if (this.signoff) await state.write(`${DIR}/signoff`, "--signoff\n");
    if (this.rerereAutoUpdate !== undefined) {
      await state.write(
        `${DIR}/allow_rerere_autoupdate`,
        `--${this.rerereAutoUpdate ? "" : "no-"}rerere-autoupdate\n`,
      );
    }
    if (emptyMode === "drop") await state.write(`${DIR}/drop_redundant_commits`, "");
    if (emptyMode === "keep") await state.write(`${DIR}/keep_redundant_commits`, "");
    if (this.committerDateIsAuthorDate) await state.write(`${DIR}/cdate_is_adate`, "");
    if (this.ignoreDate) await state.write(`${DIR}/ignore_date`, "");
    if (this.trailerArgs.length > 0) {
      await state.write(`${DIR}/trailer`, this.trailerArgs.map((t) => `${t}\n`).join(""));
    }
    await state.write(
      `${DIR}/${reschedule ? "reschedule-failed-exec" : "no-reschedule-failed-exec"}`,
      "",
    );
    await state.write(`${DIR}/interactive`, "");
    if (autostash) await state.write(`${DIR}/autostash`, `${autostash}\n`);
    if (squashOnto) await state.write(`${DIR}/squash-onto`, `${squashOnto}\n`);

    if (updateRefs) items = await this.addUpdateRefCommands(state, items, comment);
    // the list's commits abbreviated once (the rearrangements below keep the same commits):
    // for the editor, and to read the names back without a look at the store
    const shorts = await this.shortIds(items);
    if (autosquash) {
      const rearranged = await rearrangeSquash(
        items,
        async (id) => subjectOf((await this.loadCommit(id))?.message ?? ""),
        (name) => this.autosquashTarget(name, shorts),
      );
      if (!rearranged) {
        await state.remove(DIR);
        await unstash();
        return {
          status: RebaseStatus.FAILED,
          message: "error: the script was already rearranged.",
          output,
        };
      }
      items = rearranged;
    }
    if (execs.length > 0) items = addExecCommands(items, execs);

    // edit_todo_list: the list (abbreviated ids, git's help) in the editor, the backup with
    // the full ids
    const missingCheck = this.missingCommitsCheckLevel(output);
    const commandTotal = countTodoCommands(items);
    const shortOnto = await this.abbreviateObjectId(onto);
    const help = todoHelp(
      commandTotal,
      comment,
      {
        shortRevisions: this.root
          ? await this.abbreviateObjectId(origHead)
          : `${await this.abbreviateObjectId(base)}..${await this.abbreviateObjectId(origHead)}`,
        shortOnto,
      },
      missingCheck === "error",
    );
    const editorText = `${formatTodo(items, { abbreviate, idOf: (id) => shorts.get(id) ?? id })}${help}`;
    await state.write(`${DIR}/git-rebase-todo`, editorText);
    await state.write(
      `${DIR}/git-rebase-todo.backup`,
      `${formatTodo(items, { abbreviate })}${help}`,
    );
    let edited: string;
    try {
      edited = await this.runSequenceEditor(editorText, shorts);
    } catch (error) {
      // complete_action's -2 (launch_sequence_editor failed): the autostash applied, the
      // state removed, HEAD where it was
      await state.remove(DIR);
      await unstash();
      return { status: RebaseStatus.FAILED, message: sequenceEditorFailure(error), output };
    }
    await state.write(`${DIR}/git-rebase-todo`, edited);
    const strippedTodo = stripspace(edited, comment);
    if (strippedTodo === "") {
      // an empty list aborts the rebase (complete_action's "nothing to do")
      await state.remove(DIR);
      await unstash();
      return { status: RebaseStatus.FAILED, message: "error: nothing to do", output };
    }
    // HEAD detached at upstream, the rebase left for `--edit-todo` (complete_action's -4)
    const fixTodo = async (lines: string[]): Promise<RebaseResult> => {
      const refused = await switchTrees(this.context(worktree), headTree, ontoTree, {
        action: "checkout",
        operation: "rebase",
        targetTree: ontoTreeId,
        // reset_head of onto, detached (no ref): the commit for the filter process
        metadata: { treeish: onto },
      });
      if (!refused) {
        await state.setRef("ORIG_HEAD", origHead);
        await this.refsStore.set("HEAD", onto, this.startLog());
      }
      return { status: RebaseStatus.FAILED, message: lines.join("\n"), output };
    };
    const parsed = await this.resolveTodo(parseTodo(strippedTodo, comment).items, {
      known: shorts,
    });
    output.push(...parsed.warnings);
    if (parsed.errors.length > 0) return fixTodo([...parsed.errors, ...EDIT_TODO_ADVICE]);
    const missing = await this.missingCommits(items, parsed.items, missingCheck);
    if (missing.length > 0) {
      if (missingCheck === "error") {
        await state.write(`${DIR}/dropped`, "");
        return fixTodo(missing);
      }
      output.push(...missing);
    }
    await this.filterUpdateRefs(state, parsed.items);
    // the ids expanded, the list written again as git writes it
    let todo = parsed.items.map(({ line: _, ...item }) => item as TodoItem);

    // git's skip_unnecessary_picks (allow_ff): the first picks whose parent is where the
    // rebase starts are done already, HEAD starts at the last of them; the noops and drops
    // among and before them go to `done` with them
    let start = onto;
    let skippedPicks = 0;
    if (!forced) {
      for (; skippedPicks < todo.length; skippedPicks++) {
        const item = todo[skippedPicks] as TodoItem;
        if (isNoop(item)) continue;
        if (item.action !== RebaseAction.PICK) break;
        const parents = (await this.loadCommit(item.id))?.parents ?? [];
        if (parents.length !== 1 || parents[0] !== start) break;
        start = item.id;
      }
    }
    await state.write(`${DIR}/done`, formatTodo(todo.slice(0, skippedPicks)));
    todo = todo.slice(skippedPicks);
    // a fixup after the picks skipped: the base waits in rewritten-pending
    if (skippedPicks > 0 && isFixup(peekCommand(todo, 0))) {
      await state.append(`${DIR}/rewritten-pending`, `${start}\n`);
    }
    await state.write(`${DIR}/git-rebase-todo`, formatTodo(todo, { abbreviate }));
    const startTreeId = start === onto ? ontoTreeId : await this.commits.getTree(start);
    const startTree = start === onto ? ontoTree : await flatTree(this.trees, startTreeId);
    // detach HEAD at upstream, the worktree switched to it (as git's checkout of onto)
    const refused = await switchTrees(this.context(worktree), headTree, startTree, {
      action: "checkout",
      operation: "rebase",
      targetTree: startTreeId,
      // checkout_onto: the commit for a long-running filter process
      metadata: { treeish: start },
    });
    if (refused) {
      await state.remove(DIR);
      await unstash();
      return {
        status: RebaseStatus.FAILED,
        message: `${refused.message}\nerror: could not detach HEAD`,
        output,
      };
    }
    const commands = countTodoCommands(parsed.items);
    await state.write(`${DIR}/end`, `${commands}\n`);
    await state.write(`${DIR}/msgnum`, "0\n");
    // checkout_onto's reset_head: ORIG_HEAD expecting its old value, then HEAD detached
    // expecting the commit it left (as the reference-transaction hook sees both); an
    // ORIG_HEAD it cannot write is reported (as reset reports it) and HEAD moves all the same
    output.push(
      ...(await moveHeadAsReset(
        this.refsStore,
        state,
        headId,
        start,
        this.startLog(),
        "rebase: updating ORIG_HEAD",
        { detach: true, origHead },
      )),
    );
    // checkout_onto's post-checkout hook: the HEAD left, the commit the picks start from
    await runPostCheckoutHook(this.hooks, headId, start, true);
    // pick_commits runs the list as expanded (full command names), not as written
    return this.processTodo(state, worktree, output, todo);
  }

  /** Picks what is left in `git-rebase-todo`, then finishes the rebase (git's pick_commits). */
  private async processTodo(
    state: OperationState,
    worktree: Worktree | undefined,
    output: string[] = [],
    /** The list in memory (complete_action's), else read from `git-rebase-todo` */
    items?: TodoItem[],
  ): Promise<RebaseResult> {
    // git's read_populate_todo: a todo that cannot be read is an error, not an empty list
    if (state.supported && (await state.read(`${DIR}/git-rebase-todo`)) === undefined) {
      throw new RebaseTodoMissingError(`${DIR}/git-rebase-todo`);
    }
    const loaded = items ? { items, errors: [] } : await this.loadTodo(state);
    if (loaded.errors.length > 0) {
      return {
        status: RebaseStatus.FAILED,
        message: [...loaded.errors, "error: please fix this using 'git rebase --edit-todo'."].join(
          "\n",
        ),
        output,
      };
    }
    let todo = loaded.items;
    // pick_commits: opts->reflog_message is the bare action again
    this.legacyReflogMessage.pointsToBuffer = false;
    // pick_commits: what a stop left
    await state.remove(`${DIR}/message`, `${DIR}/stopped-sha`, `${DIR}/amend`, `${DIR}/patch`);
    // the commands done so far (`end`, the total, was written as the list was read)
    let doneCount = countCommands((await state.read(`${DIR}/done`)) ?? "");
    while (todo.length > 0) {
      const item = todo[0] as TodoItem;
      const rest = todo.slice(1);
      const line = formatTodo([item], { verbatim: true });
      // git's save_todo: the rest written to `git-rebase-todo` first (a lock file renamed
      // into place), then the command appended to `done` (O_APPEND); a crash between the
      // two loses the `done` line, never the todo
      const restText = formatTodo(rest, { verbatim: true });
      await state.write(`${DIR}/git-rebase-todo`, restText);
      await state.append(`${DIR}/done`, line);
      if (item.action !== RebaseAction.COMMENT || item.invalid) {
        doneCount++;
        await state.write(`${DIR}/msgnum`, `${doneCount}\n`);
      }
      // what the previous command left (pick_commits unlinks it before each one)
      await state.remove(`${DIR}/message`, `${DIR}/stopped-sha`);
      await state.remove(`${DIR}/author-script`, "MERGE_HEAD");
      // deleted whether they exist or not (git 2.5x's reference-transaction hook hears both)
      await state.deleteRef("AUTO_MERGE", "REBASE_HEAD");
      if (item.action === RebaseAction.BREAK) {
        // stopped_at_head
        return { status: RebaseStatus.STOPPED, message: await this.stoppedAtHead(), output };
      }
      this.nextCommand = peekCommand(rest, 0);
      const outcome = await this.runTodoCommand(state, worktree, todo, output);
      if (outcome?.reschedule) {
        // git's "It has been rescheduled": the command goes back to the todo's head (it
        // stays in `done`), so `--continue` runs it again
        await state.write(`${DIR}/git-rebase-todo`, formatTodo(todo, { verbatim: true }));
        if (item.id && takesCommit(item)) await state.setRef("REBASE_HEAD", item.id);
        const { reschedule: _, checkTodo: __, ...result } = outcome;
        return {
          ...result,
          status: result.status ?? RebaseStatus.FAILED,
          message: `${result.message ?? ""}\n${rescheduledAdvice(line.replace(/\n$/, ""))}`,
          output,
        };
      }
      if (outcome && outcome.status !== undefined) {
        const { reschedule: _, checkTodo: __, ...result } = outcome;
        return { ...result, status: outcome.status, output };
      }
      todo = rest;
      // reread_todo_if_changed: an exec (or an edited message) may have rewritten the list
      if (outcome?.checkTodo) {
        const now = (await state.read(`${DIR}/git-rebase-todo`)) ?? "";
        if (now !== restText) {
          const reread = await this.loadTodo(state);
          if (reread.errors.length > 0) {
            return {
              status: RebaseStatus.FAILED,
              message: [
                ...reread.errors,
                "error: please fix this using 'git rebase --edit-todo'.",
              ].join("\n"),
              output,
            };
          }
          todo = reread.items;
          await this.writeTotal(state, todo);
        }
      }
    }
    // done: the branch takes the new commits, HEAD attached to it again
    const headName = (await state.read(`${DIR}/head-name`))?.trim() ?? "detached HEAD";
    const newHead = await this.resolveHead();
    const onto = (await state.read(`${DIR}/onto`))?.trim() ?? newHead;
    const origHead = (await state.read(`${DIR}/orig-head`))?.trim();
    await this.finishBranch(headName, newHead, onto, false, origHead || undefined);
    await this.flushRewrittenPending(state);
    // `git notes copy --for-rewrite=rebase` fed rewritten-list
    const rewritten = await state.read(`${DIR}/rewritten-list`);
    if (rewritten) {
      await copyNotesForRebase(this.notesContext(), rewritten);
      // the post-rewrite hook told "rebase", rewritten-list on its stdin
      await this.hooks.run("post-rewrite", { args: ["rebase"], stdin: rewritten });
    }
    const autostash = (await state.read(`${DIR}/autostash`))?.trim();
    if (autostash) output.push(...(await applyAutostash(this.context(worktree), autostash)));
    await this.doUpdateRefs(state, output);
    await this.deleteRewrittenRefs(state);
    await state.remove(DIR);
    return { status: RebaseStatus.OK, newHead, output };
  }

  /** git's commit_tree of the empty tree with no parent and no message (squash_onto). */
  private async createSquashOnto(): Promise<ObjectId> {
    this.resetClock();
    const tree = await this.trees.storeTree([]);
    return this.commits.store({
      tree,
      parents: [],
      author: this.resolveAuthor(),
      committer: this.committer ?? this.resolveCommitter(),
      message: "",
    });
  }

  /** stopped_at_head: `Stopped at <abbrev> (<subject>)` (a `break`; get_message's label). */
  private async stoppedAtHead(): Promise<string> {
    const head = await this.resolveHead().catch(() => undefined);
    const commit = head ? await this.commits.load(head).catch(() => undefined) : undefined;
    if (!head || !commit) return "Stopped at HEAD";
    return `Stopped at ${await this.abbreviateObjectId(head)} (${subjectOf(commit.message)})`;
  }

  /**
   * git's record_in_rewritten: the commit waits in `rewritten-pending` while a fixup or
   * squash follows; otherwise the pending commits map to HEAD (`rewritten-list`).
   */
  private async recordInRewritten(
    state: OperationState,
    id: ObjectId,
    next: RebaseAction | undefined,
  ): Promise<void> {
    await state.append(`${DIR}/rewritten-pending`, `${id}\n`);
    if (!isFixup(next)) await this.flushRewrittenPending(state);
  }

  /** git's flush_rewritten_pending: each pending commit mapped to HEAD. */
  private async flushRewrittenPending(state: OperationState): Promise<void> {
    const pending = await state.read(`${DIR}/rewritten-pending`);
    if (!pending) return;
    const head = await this.resolveHead();
    let out = "";
    for (const line of pending.split("\n")) {
      if (line !== "") out += `${line} ${head}\n`;
    }
    await state.append(`${DIR}/rewritten-list`, out);
    await state.remove(`${DIR}/rewritten-pending`);
  }

  /**
   * pick_one_commit: a pick-like command run (do_pick_commit) and what follows from its
   * outcome: `edit` stops, the commit recorded as rewritten, a conflict stops.
   */
  private async pickOne(
    state: OperationState,
    worktree: Worktree | undefined,
    todo: TodoItem[],
    output: string[],
  ): Promise<StepOutcome> {
    const item = todo[0] as TodoItem;
    const finalFixup = isFinalFixup(todo);
    const outcome = await this.pick(state, worktree, item, output, finalFixup);
    if (outcome.kind === "reschedule") return outcome.result;
    const rest = item.rest ?? (await this.pickText(item.id));
    if (item.action === RebaseAction.EDIT) {
      const conflicts = outcome.kind === "conflicts";
      const lines: string[] = conflicts ? [...outcome.lines] : [];
      if (!conflicts) {
        lines.push(`Stopped at ${await this.abbreviateObjectId(item.id)}...  ${rest}`);
      }
      // error_with_patch: 2.5x writes the picked message as it is (have_message), 2.43 and a
      // fast-forwarded pick leave it to make_patch (the commit's, a line end added)
      const picked =
        outcome.kind === "ok" && (this.compatibility ?? this.hooks.compatibility) !== "2.43"
          ? outcome.message
          : undefined;
      lines.push(
        ...(await this.errorWithPatch(state, item.id, rest, {
          exitCode: conflicts ? 1 : 0,
          toAmend: outcome.kind === "ok",
          ...(conflicts
            ? { message: outcome.message }
            : picked !== undefined
              ? { message: picked }
              : {}),
          // the picked message (do_pick_commit's, --signoff's and --trailer's trailers
          // added); a fast-forwarded pick (possible with --trailer after --continue) has
          // none, and make_patch writes the commit's own
          picked:
            !conflicts &&
            ((await state.exists(`${DIR}/signoff`)) ||
              (outcome.kind === "ok" &&
                outcome.message !== undefined &&
                (await state.exists(`${DIR}/trailer`)))),
        })),
      );
      return {
        status: conflicts ? RebaseStatus.STOPPED : RebaseStatus.EDIT,
        newHead: await this.resolveHead(),
        currentCommit: item.id,
        ...(conflicts ? { conflicts: outcome.conflicts } : {}),
        message: lines.join("\n"),
      };
    }
    if (outcome.kind === "ok") {
      await this.recordInRewritten(state, item.id, this.nextCommand);
      return undefined;
    }
    if (outcome.kind === "dropped") {
      if (finalFixup) await this.flushRewrittenPending(state);
      return undefined;
    }
    if (isFixup(item.action)) {
      // error_failed_squash: the chain's message for --continue, the commit to amend
      const squash = (await state.read(`${DIR}/message-squash`)) ?? "";
      await state.write(`${DIR}/message`, squash);
      await state.write("MERGE_MSG", squash);
      return {
        status: RebaseStatus.STOPPED,
        currentCommit: item.id,
        conflicts: outcome.conflicts,
        message: [
          ...outcome.lines,
          ...(await this.errorWithPatch(state, item.id, rest, {
            exitCode: 1,
            toAmend: outcome.toAmend ?? true,
          })),
        ].join("\n"),
      };
    }
    // a reword already fast-forwarded, or about to make a root commit (HEAD on git's
    // squash_onto), amends
    const head = await this.resolveHead();
    const squashOnto = (await state.read(`${DIR}/squash-onto`))?.trim();
    const toAmend =
      item.action === RebaseAction.REWORD &&
      (head === item.id || (squashOnto !== undefined && head === squashOnto));
    return {
      status: RebaseStatus.STOPPED,
      currentCommit: item.id,
      conflicts: outcome.conflicts,
      message: [
        ...outcome.lines,
        ...(await this.errorWithPatch(state, item.id, rest, {
          exitCode: 1,
          toAmend,
          ...(outcome.message !== undefined ? { message: outcome.message } : {}),
        })),
      ].join("\n"),
    };
  }

  /**
   * git's error_with_patch: the message for `--continue`, make_patch's `stopped-sha`,
   * `REBASE_HEAD` and `patch`, and either the commit to amend (`amend`, "You can amend the
   * commit now") or `Could not apply <abbrev>... <rest>`; the lines printed.
   */
  private async errorWithPatch(
    state: OperationState,
    id: ObjectId,
    rest: string,
    options: { exitCode: number; toAmend: boolean; message?: string; picked?: boolean },
  ): Promise<string[]> {
    if (options.message !== undefined && !(await state.exists(`${DIR}/message`))) {
      await state.write(`${DIR}/message`, options.message);
    }
    // make_patch
    await state.write(`${DIR}/stopped-sha`, `${id}\n`);
    await state.setRef("REBASE_HEAD", id);
    await state.write(`${DIR}/patch`, "");
    if (!(await state.exists(`${DIR}/message`))) {
      const commit = await this.commits.load(id);
      const body = messageBody(commit?.message ?? "");
      await state.write(
        `${DIR}/message`,
        options.picked ? await this.pickedMessageOf(state, body) : `${body}\n`,
      );
    }
    if (options.toAmend) {
      await state.write(`${DIR}/amend`, `${await this.resolveHead()}\n`);
      return [
        "You can amend the commit now, with",
        "",
        `  git commit --amend ${await this.gpgSignOptQuoted(state)}`,
        "",
        "Once you are satisfied with your changes, run",
        "",
        "  git rebase --continue",
      ];
    }
    if (options.exitCode)
      return [`Could not apply ${await this.abbreviateObjectId(id)}... ${rest}`];
    return [];
  }

  /**
   * do_pick_commit: one commit picked onto HEAD (fast-forwarded where its parent is HEAD),
   * a fixup or squash melded into HEAD, a reword amended; what came of it.
   */
  private async pick(
    state: OperationState,
    worktree: Worktree | undefined,
    item: TodoItem,
    output: string[],
    finalFixup: boolean,
  ): Promise<PickOutcome> {
    const commit = await this.commits.load(item.id);
    if (!commit) throw new CommitNotFoundError(item.id);
    const headId = await this.resolveHead();
    // do_pick_commit's error_dirty_index: a pick never commits on top of staged changes. The
    // rebase starts clean and every step leaves the index at HEAD, except try_to_commit's
    // `--ignore-date` refusal, which returns success with the pick staged: only then is the
    // index compared (statewalker/webrun-vcs#697)
    if (this.indexMayDifferFromHead) {
      this.indexMayDifferFromHead = false;
      const { index } = await readIndex(this.staging);
      const headTree = await this.commits.getTree(headId);
      if ((await indexChangesFromTree(index, this.trees, headTree)).length > 0) {
        return {
          kind: "reschedule",
          result: {
            status: RebaseStatus.FAILED,
            currentCommit: item.id,
            message:
              "error: your local changes would be overwritten by rebase.\nhint: commit your changes or stash them to proceed.",
            reschedule: true,
          },
        };
      }
    }
    const signoff = await state.exists(`${DIR}/signoff`);
    const fixup = isFixup(item.action);
    // on git's squash_onto (--root, `reset [new root]`) the pick makes a root commit
    const squashOnto = (await state.read(`${DIR}/squash-onto`))?.trim();
    const unborn = squashOnto !== undefined && headId === squashOnto;
    if (unborn && fixup) {
      return {
        kind: "reschedule",
        result: {
          status: RebaseStatus.FAILED,
          message: "error: cannot fixup root commit",
          reschedule: true,
        },
      };
    }
    // git's allow_ff (no --force-rebase): a commit whose parent is HEAD is kept as it is
    if (
      !fixup &&
      (commit.parents.length === 0 ? unborn : commit.parents[0] === headId) &&
      !signoff &&
      (await this.allowFastForward(state))
    ) {
      await this.writeAuthorScript(state, commit.author);
      const refused = await this.fastForward(state, worktree, headId, item.id);
      if (refused) return { kind: "reschedule", result: refused };
      if (item.action === RebaseAction.REWORD) {
        try {
          await this.rewordHead(state);
        } catch (error) {
          // fast_forward_edit's git commit failed: a stop with HEAD to amend
          return signingFailure(error) ?? authorLineFailure(error) ?? editorFailure(error);
        }
      }
      return { kind: "ok" };
    }
    // the trees read once: a pick's result is the next one's HEAD, a commit the next one's
    // parent; what is written and staged is only what the pick changes
    this.flatTrees ??= new FlatTreeCache(this.trees);
    const flats = this.flatTrees;
    const headTreeId = await this.commits.getTree(headId);
    const parentId = commit.parents[0];
    const parentTreeId = parentId ? await this.commits.getTree(parentId) : undefined;
    const subject = subjectOf(commit.message);
    // do_pick_commit: the message from its subject on; --signoff appends the committer's
    // sign-off and --trailer its trailers (not for a fixup or squash), before the merge
    // (MERGE_MSG has them)
    const body = messageBody(commit.message);
    const pickedMessage = fixup ? body : await this.pickedMessageOf(state, body);
    let messageFile: "squash" | "fixup" | "edit" | undefined;
    if (fixup) {
      await this.updateSquashMessages(state, item, commit.message);
      if (!finalFixup) messageFile = "squash";
      else if (await state.exists(`${DIR}/message-fixup`)) messageFile = "fixup";
      else {
        await state.write("SQUASH_MSG", (await state.read(`${DIR}/message-squash`)) ?? "");
        await state.remove("MERGE_MSG");
        messageFile = "edit";
      }
    }
    await this.writeAuthorScript(state, commit.author);
    // short_commit_name: repo_find_unique_abbrev with DEFAULT_ABBREV
    const short = await this.abbreviateObjectId(item.id);
    const label = `${short} (${subject})`;
    const baseLabel = parentId ? `parent of ${label}` : "(empty tree)";
    // the trees as merge-ort reads them: what all three hold alike is never read; `-s`
    // and `-X` as the sequencer gives them to the pick
    const { strategy, xopts } = await this.runStrategy(state);
    const merge = await mergePickChange(
      {
        ...this.context(worktree),
        commandRunner: this.mergeDriverCommands,
        commits: this.commits,
        flats,
        abbreviate: (id) => this.abbreviateObjectId(id),
        mergeResolve: async (argv) =>
          runGitMergeResolve(
            {
              owner: this,
              workingCopy: this.workingCopy,
              staging: this.staging,
              trees: this.trees,
              headTree: await headTreeOf(this.refsStore, this.commits),
              compatibility: this.compatibility ?? this.hooks.compatibility ?? "2.56",
            },
            argv,
          ),
      },
      {
        action: "pick",
        headId,
        headTreeId,
        base: parentTreeId,
        theirs: commit.tree,
        baseLabel,
        theirsLabel: label,
        pickId: item.id,
        parentId,
        strategy,
        xopts,
        oursLabel: "HEAD",
        favor: this.contentStrategy === ContentMergeStrategy.UNION ? "union" : undefined,
        compatibility: this.compatibility ?? this.hooks.compatibility ?? "2.56",
      },
    );
    if ("failed" in merge) {
      output.push(...(merge.output ?? []));
      if (!merge.strategyFailed) {
        return {
          kind: "reschedule",
          result: { status: RebaseStatus.FAILED, currentCommit: item.id, message: merge.failed },
        };
      }
      // the strategy gave up (git-merge-resolve's exit 2): do_pick_commit's "could not
      // apply" with the conflict advice and rerere; 2.43 then stops as at a conflict
      // (error_with_patch), 2.5x reschedules the pick. MERGE_MSG was written before the
      // strategy ran.
      await state.write(
        "MERGE_MSG",
        pickedMessage.endsWith("\n") ? pickedMessage : `${pickedMessage}\n`,
      );
      const lines = [
        ...(merge.failed ? [merge.failed] : []),
        `error: could not apply ${short}... ${subject}`,
        ...this.mergeConflictAdvice(),
        ...(await this.pickRerere(state)),
      ];
      if ((this.compatibility ?? this.hooks.compatibility) === "2.43") {
        return { kind: "conflicts", conflicts: [], lines };
      }
      return {
        kind: "reschedule",
        result: {
          status: RebaseStatus.FAILED,
          currentCommit: item.id,
          message: lines.join("\n"),
          reschedule: true,
        },
      };
    }
    const { treeId, conflicts } = merge;
    // only the paths HEAD and the result differ on are switched; a strategy that wrote the
    // index and worktree itself (git-merge-resolve) needs no switch
    const delta = merge.applied
      ? undefined
      : (merge.delta ?? (await treeDelta(this.trees, headTreeId, treeId)));
    const refused =
      delta &&
      (await switchTrees(this.context(worktree), delta.from, delta.to, {
        action: "merge",
        operation: "rebase",
        conflicts,
        ...(merge.delta ? {} : { targetTree: treeId }),
      }));
    if (refused) {
      // nothing written: the pick is rescheduled (git keeps the author and REBASE_HEAD)
      await state.setRef("REBASE_HEAD", item.id);
      return {
        kind: "reschedule",
        result: {
          status: RebaseStatus.FAILED,
          currentCommit: item.id,
          message: refused.message,
          reschedule: true,
        },
      };
    }
    // the sequencer shows merge-ort's messages of a rebase only when the pick conflicts (an
    // external strategy prints its own)
    if (merge.external || conflicts.length > 0 || !merge.clean) output.push(...merge.messages);
    if (merge.autoMerge) await state.setRef("AUTO_MERGE", treeId);
    const merged = pickedMessage.endsWith("\n") ? pickedMessage : `${pickedMessage}\n`;
    if (conflicts.length > 0 || !merge.clean) {
      const paths = [...new Set(conflicts.map((c) => c.stagePath))].sort(compareGitPaths);
      // do_recursive_merge adds the conflicts hint (append_conflicts_hint, commented with
      // core.commentChar, below the cut line under the sequencer's default_msg_cleanup:
      // commit.cleanup=scissors); another strategy's MERGE_MSG has none
      const hint = conflictsComment(
        paths,
        true,
        commentPrefixOf(this.workingCopy),
        RemoteConfigStore.from(this.workingCopy).value("commit.cleanup") === "scissors",
      );
      await state.write("MERGE_MSG", merge.external ? merged : `${merged}${hint}`);
      if (!fixup) {
        // do_pick_commit writes CHERRY_PICK_HEAD after a conflicted merge too; the rebase
        // stopping there deletes it again (REBASE_HEAD names the commit instead)
        await state.writeAndDeleteRef("CHERRY_PICK_HEAD", item.id);
      }
      return {
        kind: "conflicts",
        conflicts: [...new Set(merge.conflictPaths)].sort(),
        // git 2.43 writes the message and a blank line (make_patch); 2.5x error_with_patch's
        // ctx->message, with the conflict list merge-ort's do_recursive_merge appended
        // (another strategy adds none)
        message:
          (this.compatibility ?? this.hooks.compatibility) === "2.43"
            ? `${merged}\n`
            : merge.external
              ? merged
              : `${merged}${hint}`,
        lines: [
          `error: could not apply ${short}... ${subject}`,
          ...this.mergeConflictAdvice(),
          // do_pick_commit's repo_rerere, after the advice
          ...(await this.pickRerere(state)),
        ],
      };
    }
    if (merge.writeTreeErrors) {
      // the index git-merge-resolve left has a file and a directory of one name: the
      // commit's cache-tree update fails (verify_cache's lines) and the pick is rescheduled
      return {
        kind: "reschedule",
        result: {
          status: RebaseStatus.FAILED,
          currentCommit: item.id,
          message: [...merge.writeTreeErrors, "error: unable to update cache tree"].join("\n"),
          reschedule: true,
        },
      };
    }
    await state.write("MERGE_MSG", pickedMessage);
    // allow_empty: a commit that was empty from the start is kept; one that became empty is
    // dropped (drop_redundant_commits), kept (keep_redundant_commits) or stops the rebase
    let allowEmpty = false;
    if (treeId === headTreeId) {
      if (commit.tree === (parentTreeId ?? this.objectFormat.emptyTreeId)) allowEmpty = true;
      else if (await state.exists(`${DIR}/keep_redundant_commits`)) allowEmpty = true;
      else if (await state.exists(`${DIR}/drop_redundant_commits`)) {
        await state.removeRef("AUTO_MERGE");
        await state.remove("MERGE_MSG");
        output.push(`dropping ${item.id} ${subject} -- patch contents already upstream`);
        // do_pick_commit: a dropped final fixup still ends the chain (its files removed)
        if (finalFixup) await this.endFixupChain(state);
        return { kind: "dropped" };
      }
    }
    if (fixup) {
      // try_to_commit with AMEND_MSG: HEAD's parents and author, the chain's message
      // verbatim; the last of a chain with a squash is edited (git commit -e)
      const head = await this.commits.load(headId);
      if (!head) throw new NoHeadError("HEAD cannot be resolved");
      // without ALLOW_EMPTY an amend whose tree is that of HEAD's first parent (the empty
      // tree for a root) is left to git commit, which refuses it: the chain stops
      // (error_failed_squash), HEAD to amend
      if (!allowEmpty && head.parents.length <= 1) {
        const parentTree = head.parents[0]
          ? await this.commits.getTree(head.parents[0])
          : this.objectFormat.emptyTreeId;
        if (parentTree === treeId) {
          // do_commit: REBASE_HEAD written before git commit runs
          await state.setRef("REBASE_HEAD", item.id);
          return {
            kind: "conflicts",
            conflicts: [],
            lines: [
              "You asked to amend the most recent commit, but doing so would make",
              "it empty. You can repeat your command with --allow-empty, or you can",
              'remove the commit entirely with "git reset HEAD^".',
            ],
          };
        }
      }
      let message: string;
      if (messageFile === "edit") {
        // do_commit hands it to git commit: REBASE_HEAD first, git commit drops AUTO_MERGE
        // once it has committed (an editor that fails stops the chain as a conflict does)
        await state.setRef("REBASE_HEAD", item.id);
        try {
          message = this.editMessage((await state.read("SQUASH_MSG")) ?? "");
        } catch (error) {
          return editorFailure(error);
        }
        await state.removeRef("AUTO_MERGE");
      } else {
        message =
          (await state.read(
            messageFile === "fixup" ? `${DIR}/message-fixup` : `${DIR}/message-squash`,
          )) ?? "";
        if (signoff) message = stripspace(message);
      }
      // try_to_commit's AMEND_MSG author is HEAD's line (get_author), git commit's (the edited
      // end of a chain) HEAD's split, dated by the author-script when it has no date
      let author: PersonIdent | undefined;
      if (messageFile !== "edit") {
        const read = tryToCommitAuthor(head.author, await this.dateOptions(state));
        if ("error" in read) {
          if (!read.goesOn) return this.signingStop(item, [read.error]);
          output.push(read.error);
          this.indexMayDifferFromHead = true;
          await state.remove("MERGE_MSG");
          if (finalFixup) await this.endFixupChain(state);
          return { kind: "ok" };
        }
        author = read.author;
      }
      try {
        await this.amendHead(
          state,
          treeId,
          message,
          item.action,
          messageFile === "edit",
          undefined,
          {
            author,
            authorDate: () => ({
              timestamp: commit.author.timestamp,
              tzOffset: commit.author.tzOffset,
            }),
          },
        );
      } catch (error) {
        if (error instanceof MalformedAuthorLineError && messageFile === "edit") {
          // git commit died before its cleanup: AUTO_MERGE stays
          await state.setRef("AUTO_MERGE", treeId);
          return {
            kind: "conflicts",
            conflicts: [],
            lines: [error.message],
            toAmend: this.gitCompatibility() !== "2.43",
          };
        }
        if (!(error instanceof SigningFailedError)) throw error;
        // the end of a chain with a squash is git commit's (it dies), the rest try_to_commit's
        // (an error); then error_failed_squash, 2.43 rescheduling an in-process amend
        if (messageFile === "edit") {
          // git commit died before its cleanup: AUTO_MERGE stays
          await state.setRef("AUTO_MERGE", treeId);
          return {
            kind: "conflicts",
            conflicts: [],
            lines: [error.message, "fatal: failed to write commit object"],
            toAmend: this.hooks.compatibility !== "2.43",
          };
        }
        return this.signingStop(item, [error.message, "error: failed to write commit object"]);
      }
      // try_to_commit removes MERGE_MSG; git commit (the edited end of a chain) SQUASH_MSG too
      await state.remove("MERGE_MSG");
      if (messageFile === "edit") await state.remove("SQUASH_MSG");
    } else {
      if (treeId === headTreeId && !allowEmpty) {
        // try_to_commit refuses the empty commit; git commit says why
        await state.setRef("CHERRY_PICK_HEAD", item.id);
        return {
          kind: "conflicts",
          conflicts: [],
          message: pickedMessage,
          lines: [
            "The previous cherry-pick is now empty, possibly due to conflict resolution.",
            "If you wish to commit it anyway, use:",
            "",
            "    git commit --allow-empty",
            "",
            "Otherwise, please use 'git rebase --skip'",
          ],
        };
      }
      // try_to_commit: a signed-off message is cleaned up as whitespace (else verbatim)
      const message = signoff ? stripspace(pickedMessage) : pickedMessage;
      // try_to_commit's author: the stored line, unless a date option makes git parse it
      const read = tryToCommitAuthor(commit.author, await this.dateOptions(state));
      if ("error" in read && !read.goesOn) {
        await state.setRef("CHERRY_PICK_HEAD", item.id);
        return this.signingStop(item, [read.error], { message: pickedMessage });
      }
      // do_pick_commit writes CHERRY_PICK_HEAD for the commit to come; do_commit deletes it
      // once try_to_commit made it
      try {
        if ("error" in read) {
          // --ignore-date's refusal returns success unchanged: nothing committed, HEAD stays
          output.push(read.error);
          this.indexMayDifferFromHead = true;
          await state.writeAndDeleteRef("CHERRY_PICK_HEAD", item.id);
        } else {
          const author = read.author;
          await state.withRefDuring("CHERRY_PICK_HEAD", item.id, () =>
            this.commitOnto(state, unborn ? [] : [headId], treeId, author, message, item.action),
          );
        }
      } catch (error) {
        if (!(error instanceof SigningFailedError)) throw error;
        // try_to_commit could not sign: 2.43 reschedules the pick, 2.5x stops as after a
        // conflict, the merged result staged for `--continue` (CHERRY_PICK_HEAD left)
        await state.setRef("CHERRY_PICK_HEAD", item.id);
        return this.signingStop(item, [error.message, "error: failed to write commit object"], {
          message: pickedMessage,
        });
      }
      // do_commit: the commit made, MERGE_MSG removed
      await state.remove("MERGE_MSG");
      if (item.action === RebaseAction.REWORD) {
        try {
          await this.rewordHead(state);
        } catch (error) {
          // git commit --amend -e failed (the editor, the signing): the pick stays, the
          // rebase stops
          const authorLine = authorLineFailure(error);
          // git commit died on the author line: 2.43's error_with_patch leaves the message to
          // make_patch (the commit's, a line end added), 2.5x writes the picked one
          if (authorLine && this.gitCompatibility() === "2.43") return authorLine;
          return {
            ...(signingFailure(error) ?? authorLine ?? editorFailure(error)),
            message: pickedMessage,
          };
        }
      }
    }
    if (finalFixup) await this.endFixupChain(state);
    return fixup ? { kind: "ok" } : { kind: "ok", message: pickedMessage };
  }

  /** do_pick_commit after a final fixup: the chain's files removed. */
  private async endFixupChain(state: OperationState): Promise<void> {
    await state.remove(`${DIR}/message-fixup`, `${DIR}/message-squash`, `${DIR}/current-fixups`);
  }

  /** The commit message editor: the interactive handler, else the text as it is. */
  private editMessage(text: string): string {
    const edited = this.interactiveHandler?.modifyCommitMessage
      ? this.interactiveHandler.modifyCommitMessage(text)
      : text;
    // git commit -e: the comments stripped (commit.cleanup aside); `core.commentChar=auto`
    // is resolved from the text given to the editor (prepare_to_commit's
    // adjust_comment_line_char)
    return cleanupMessage(edited, commentPrefixOf(this.workingCopy, text));
  }

  /**
   * A reword (git commit --amend -e after the pick): HEAD committed again with its message
   * edited, logged `rebase (reword): <subject>`.
   */
  private async rewordHead(state: OperationState): Promise<void> {
    const head = await this.commits.load(await this.resolveHead());
    if (!head) return;
    // git commit dies on HEAD's author line before anything else (determine_author_info)
    gitCommitAuthorOf("HEAD", head.author, () => ({ timestamp: 0, tzOffset: "+0000" }));
    if (this.hooks.enabled) {
      // run_git_commit(EDIT_MSG | VERIFY_MSG | AMEND_MSG): git commit --amend -e, its hooks
      await state.removeRef("AUTO_MERGE");
      await this.amendHead(state, head.tree, head.message, RebaseAction.REWORD, true, {
        verify: true,
        editor: true,
        hookArgs: ["commit", "HEAD"],
        env: { GIT_REFLOG_ACTION: this.stepAction(RebaseAction.REWORD) },
      });
      await state.remove("SQUASH_MSG");
      return;
    }
    const message = this.editMessage(head.message);
    // git commit --amend: the merge state it removes
    await state.removeRef("AUTO_MERGE");
    await this.amendHead(state, head.tree, message, RebaseAction.REWORD, true);
    await state.remove("SQUASH_MSG");
  }

  /** The reflog action of a rebase step (`rebase (reword)`), git's GIT_REFLOG_ACTION for it. */
  private stepAction(step: string): string {
    return reflogMessages.rebaseStep(this.reflogAction("rebase"), step);
  }

  /**
   * git 2.43's `opts->reflog_message` as a `merge` step reads it (sequencer.c): pick_commits
   * sets it to the bare action, pick_one_commit to `reflog_message()`'s static buffer
   * (`rebase (pick)`), which every later `reflog_message()` call rewrites in place (a
   * `reset`'s `rebase (reset): '<label>'`); do_merge's `git commit` is given it as
   * GIT_REFLOG_ACTION. 2.5x passes `rebase (merge)` (statewalker/webrun-vcs#597).
   */
  private legacyReflogMessage = { buffer: "", pointsToBuffer: false };

  /** The reflog action of a `merge` step's commit: as {@link legacyReflogMessage} under 2.43. */
  private mergeStepAction(): string {
    if (this.gitCompatibility() !== "2.43") return this.stepAction("merge");
    const { buffer, pointsToBuffer } = this.legacyReflogMessage;
    return pointsToBuffer ? buffer : this.reflogAction("rebase");
  }

  /** The editor of a `git commit -e` run (the interactive handler; comments kept). */
  private modifyMessage(text: string): string {
    return this.interactiveHandler?.modifyCommitMessage
      ? this.interactiveHandler.modifyCommitMessage(text)
      : text;
  }

  /**
   * HEAD replaced by a commit of `tree` with HEAD's parents and author (an amend), its notes
   * carried over (`notes.rewriteRef`). `byGitCommit`: git runs `git commit --amend` for it,
   * whose notes commit takes the amended author (git exports it), not the environment's.
   */
  private async amendHead(
    state: OperationState,
    tree: ObjectId,
    message: string,
    step: string,
    byGitCommit = false,
    /** `git commit` run with hooks: `message` is its template, edited and checked by them */
    gitCommit?: GitCommitHookRun,
    authorOptions: {
      /** try_to_commit's author (already read by {@link tryToCommitAuthor}) */
      author?: PersonIdent;
      /** git commit's date for a HEAD author without one (default `GIT_AUTHOR_DATE`, else now) */
      authorDate?: () => Pick<PersonIdent, "timestamp" | "tzOffset">;
    } = {},
  ): Promise<ObjectId> {
    const headId = await this.resolveHead();
    const head = await this.commits.load(headId);
    if (!head) throw new NoHeadError("HEAD cannot be resolved");
    // git commit --amend splits HEAD's author line (determine_author_info); try_to_commit's
    // AMEND_MSG copies it as it is stored
    const author = byGitCommit
      ? gitCommitAuthorOf(
          "HEAD",
          head.author,
          authorOptions.authorDate ??
            (() => resolveIdentDate("author", hostEnvironmentOf(this.workingCopy))),
        )
      : (authorOptions.author ?? copyPersonIdentVerbatim(head.author));
    const id = await this.commitOnto(state, head.parents, tree, author, message, step, gitCommit);
    // commit_post_rewrite of the amend (git commit --amend, try_to_commit's AMEND_MSG)
    await copyNotesForAmend(this.notesContext(), headId, id, byGitCommit ? author : undefined);
    // ... and git commit's post-rewrite hook, told "amend"
    if (gitCommit) await gitCommitAfterHooks(this.hooks, gitCommit, { from: headId, to: id });
    return id;
  }

  /**
   * sequencer.c's update_squash_messages: the chain's message in `message-squash` (`# This
   * is a combination of N commits.`, each message after its header, a fixup's commented
   * out), `message-fixup` for a chain of fixups only (the first commit's message, or a
   * `fixup -C` commit's), the chain in `current-fixups`.
   */
  private async updateSquashMessages(
    state: OperationState,
    item: TodoItem,
    message: string,
  ): Promise<void> {
    const comment = commentPrefixOf(this.workingCopy);
    const currentFixups = (await state.read(`${DIR}/current-fixups`)) ?? "";
    let count = currentFixups === "" ? 0 : currentFixups.split("\n").length;
    const seenSquash = currentFixups.startsWith("squash") || currentFixups.includes("\nsquash");
    const fixupFlag =
      item.action === RebaseAction.FIXUP &&
      (item.replaceMessage === true || item.editMessage === true);
    let buf: string;
    if (count > 0) {
      const squash = await state.read(`${DIR}/message-squash`);
      if (!squash)
        throw new InvalidArgumentError("todo", item.id, `could not read '${DIR}/message-squash'`);
      const eol = !squash.startsWith(comment)
        ? 0
        : squash.indexOf("\n") < 0
          ? squash.length
          : squash.indexOf("\n");
      buf = `${comment} ${combinedMessage(count + 2)}${squash.slice(eol)}`;
      if (fixupFlag && !seenSquash) buf = squashMessageForFixup(buf, comment);
    } else {
      const head = await this.commits.load(await this.resolveHead());
      const headBody = messageBody(head?.message ?? "");
      if (item.action === RebaseAction.FIXUP && !fixupFlag) {
        await state.write(`${DIR}/message-fixup`, headBody);
      }
      buf = `${comment} ${combinedMessage(2)}\n${comment} ${fixupFlag ? squashTexts.skipFirstMessage : squashTexts.firstMessage}\n\n`;
      buf = fixupFlag ? commentLines(buf, headBody, comment) : buf + headBody;
    }
    const body = messageBody(message);
    if (item.action === RebaseAction.SQUASH || fixupFlag) {
      // append_squash_message
      let commented = 0;
      if (
        body.startsWith("amend!") ||
        ((item.action === RebaseAction.SQUASH || seenSquash) &&
          (body.startsWith("squash!") || body.startsWith("fixup!")))
      ) {
        commented = subjectLength(body);
      }
      buf += `\n${comment} ${squashTexts.nthMessage(++count + 1)}\n\n`;
      buf = commentLines(buf, body.slice(0, commented), comment);
      const fixupOff = buf.length;
      buf += body.slice(commented);
      if (fixupFlag && !seenSquash) {
        // the message replaced: --signoff's and --trailer's trailers appended
        // (append_squash_message)
        if (await state.exists(`${DIR}/signoff`)) {
          buf = appendSignoff(buf, this.signoffLine(), this.trailerConfig());
        }
        buf = await this.withTrailers(state, buf);
        if (
          item.replaceMessage &&
          ((await state.exists(`${DIR}/message-fixup`)) ||
            !(await state.exists(`${DIR}/message-squash`)))
        ) {
          await state.write(
            `${DIR}/message-fixup`,
            buf.slice(fixupOff).replace(/^([ \t\r]*\n)+/, ""),
          );
        } else await state.remove(`${DIR}/message-fixup`);
      } else await state.remove(`${DIR}/message-fixup`);
    } else {
      buf += `\n${comment} ${squashTexts.skipNthMessage(++count + 1)}\n\n`;
      buf = commentLines(buf, body, comment);
    }
    await state.write(`${DIR}/message-squash`, buf);
    const flag = fixupFlag && item.editMessage ? " -c" : "";
    await state.write(
      `${DIR}/current-fixups`,
      `${currentFixups}${currentFixups ? "\n" : ""}${item.action}${flag} ${item.id}`,
    );
  }

  /** One todo command run: a pick, or a `label`, `reset`, `merge`; a result when it stops. */
  private async runTodoCommand(
    state: OperationState,
    worktree: Worktree | undefined,
    todo: TodoItem[],
    output: string[],
  ): Promise<StepOutcome> {
    const item = todo[0] as TodoItem;
    if (isNoop(item)) return undefined;
    switch (item.action) {
      case RebaseAction.LABEL:
        return this.label(state, item.rest ?? "");
      case RebaseAction.RESET:
        return this.reset(state, worktree, item.rest ?? "");
      case RebaseAction.MERGE: {
        const outcome = await this.merge(state, worktree, item, output);
        if (outcome?.reschedule) return outcome;
        // record_in_rewritten after do_merge (conflicted or not)
        if (item.id) await this.recordInRewritten(state, item.id, this.nextCommand);
        return outcome;
      }
      case RebaseAction.EXEC:
        return this.exec(state, worktree, item.rest ?? "", output);
      case RebaseAction.UPDATE_REF:
        await this.updateRefRecord(state, item.rest ?? "");
        return undefined;
      default:
        // pick_one_commit: reflog_message(opts, command_to_string(item->command), NULL)
        this.legacyReflogMessage = { buffer: this.stepAction(item.action), pointsToBuffer: true };
        return this.pickOne(state, worktree, todo, output);
    }
  }

  /**
   * git's do_exec: `Executing: <command>`, the command run by the exec handler, the index
   * read again; a failure, or changes left in the index or worktree, stop the rebase (with
   * `--reschedule-failed-exec` the exec goes back to the todo list).
   */
  private async exec(
    state: OperationState,
    worktree: Worktree | undefined,
    command: string,
    output: string[],
  ): Promise<StepOutcome> {
    output.push(`Executing: ${command}`);
    let status: number;
    if (this.execHandler) {
      const result = await this.execHandler(command);
      status = result.exitCode;
      output.push(...(result.output ?? []));
    } else {
      output.push(`${command}: no exec handler to run it`);
      status = 127;
    }
    // force re-reading of the index
    await this.staging.read?.();
    const head = await this.resolveHead();
    const dirty = await this.uncleanWorktree(head, worktree, "rebase", false);
    const lines: string[] = dirty ? (dirty.message ?? "").split("\n") : [];
    if (status !== 0) {
      lines.push(
        `warning: execution failed: ${command}`,
        ...(dirty ? ["and made changes to the index and/or the working tree."] : []),
        "You can fix the problem, and then run",
        "",
        "  git rebase --continue",
        "",
      );
    } else if (dirty) {
      lines.push(
        `warning: execution succeeded: ${command}`,
        "but left changes to the index and/or the working tree.",
        "Commit or stash your changes, and then run",
        "",
        "  git rebase --continue",
        "",
      );
      status = 1;
    }
    if (status === 0) return { checkTodo: true };
    return {
      status: RebaseStatus.STOPPED,
      message: lines.join("\n"),
      ...((await state.exists(`${DIR}/reschedule-failed-exec`)) ? { reschedule: true } : {}),
    };
  }

  /** git's do_label: `refs/rewritten/<name>` at HEAD, listed in `refs-to-delete`. */
  private async label(
    state: OperationState,
    name: string,
  ): Promise<(RebaseResult & { reschedule?: boolean }) | undefined> {
    if (name === "#") {
      return {
        status: RebaseStatus.FAILED,
        message: `error: illegal label name: '${name}'`,
        reschedule: true,
      };
    }
    const head = await this.resolveHead();
    await this.refsStore.set(`refs/rewritten/${name}`, head);
    await state.append(`${DIR}/refs-to-delete`, `refs/rewritten/${name}\n`);
    return undefined;
  }

  /**
   * sequencer.c's lookup_label: `refs/rewritten/<label>`, else the label as a commit-ish;
   * the name the merge's conflict markers show (the ref, or the name as written).
   */
  private async lookupLabel(
    state: OperationState,
    label: string,
  ): Promise<{ id: ObjectId; name: string } | undefined> {
    const rewritten = `refs/rewritten/${label}`;
    const ref = await this.refsStore.resolve(rewritten).catch(() => undefined);
    if (ref?.objectId) return { id: ref.objectId, name: rewritten };
    const named = await this.refsStore.resolve(label).catch(() => undefined);
    if (named?.objectId) return { id: await this.peelToCommit(named.objectId), name: label };
    for (const prefix of ["refs/tags/", "refs/heads/", "refs/remotes/"]) {
      const r = await this.refsStore.resolve(`${prefix}${label}`).catch(() => undefined);
      if (r?.objectId) return { id: await this.peelToCommit(r.objectId), name: label };
    }
    if (/^[0-9a-f]{4,64}$/i.test(label)) {
      try {
        const id = await expandCommitId(
          { commits: this.commits, refs: this.refsStore, state },
          label.toLowerCase(),
        );
        if (id) return { id, name: label };
      } catch {
        // not an abbreviation of one commit
      }
    }
    return undefined;
  }

  /** An annotated tag peeled to what it tags. */
  private async peelToCommit(id: ObjectId): Promise<ObjectId> {
    let current = id;
    for (
      let depth = 0;
      depth < 32 && this.tagsStore && (await this.tagsStore.has(current));
      depth++
    ) {
      const tag = await this.tagsStore.load(current);
      if (!tag) break;
      current = tag.object;
    }
    return current;
  }

  /** git's do_reset: HEAD, the index and the worktree moved to a label's commit. */
  private async reset(
    state: OperationState,
    worktree: Worktree | undefined,
    arg: string,
  ): Promise<(RebaseResult & { reschedule?: boolean }) | undefined> {
    // the label ends at the first blank (a `reset <label> # <oneline>` line); `[new root]`
    // is git's squash_onto (made when the rebase has none yet)
    const newRoot = arg.startsWith("[new root]");
    const end = arg.search(/[ \t\n\r]/);
    const name = newRoot ? "[new root]" : end < 0 ? arg : arg.slice(0, end);
    let found: { id: ObjectId; name: string } | undefined;
    if (newRoot) {
      let id = (await state.read(`${DIR}/squash-onto`))?.trim();
      if (!id) {
        id = await this.createSquashOnto();
        await state.write(`${DIR}/squash-onto`, id);
      }
      found = { id, name };
    } else found = await this.lookupLabel(state, name);
    if (!found) {
      return {
        status: RebaseStatus.FAILED,
        message: `error: could not resolve '${name}'`,
        reschedule: true,
      };
    }
    const headId = await this.resolveHead();
    const headTree = await this.commits.getTree(headId);
    const targetTree = await this.commits.getTree(found.id);
    const delta = await treeDelta(this.trees, headTree, targetTree);
    const refused = await switchTrees(this.context(worktree), delta.from, delta.to, {
      action: "checkout",
      operation: "reset",
      targetTree,
    });
    if (refused) {
      return { status: RebaseStatus.FAILED, message: refused.message, reschedule: true };
    }
    // do_reset's reflog_message(opts, "reset", "'%.*s'", ...): the static buffer rewritten
    const resetMessage = `${this.stepAction("reset")}: '${name}'`;
    this.legacyReflogMessage.buffer = resetMessage;
    await this.refsStore.set("HEAD", found.id, this.reflogLine(resetMessage, this.committer));
    return undefined;
  }

  /**
   * git's do_merge for one merge head: the original merge (`-C <commit>`) recreated on HEAD
   * with its message and author, merge-ort merging the label's commit; a fast-forward to the
   * original when HEAD and the heads are its parents; nothing when the head is already in
   * HEAD. A conflict stops as a pick does (`Could not apply <abbrev>... <label> # <oneline>`).
   */
  private async merge(
    state: OperationState,
    worktree: Worktree | undefined,
    item: TodoItem,
    output: string[],
  ): Promise<(RebaseResult & { reschedule?: boolean }) | undefined> {
    const arg = item.rest ?? "";
    // the merge heads, up to a `#` that starts the oneline
    const heads: { id: ObjectId; name: string }[] = [];
    let mergeArgEnd = arg.length;
    let oneline: string | undefined;
    let p = 0;
    for (;;) {
      while (p < arg.length && /[ \t\n]/.test(arg[p] as string)) p++;
      if (p >= arg.length) break;
      if (arg[p] === "#" && (p + 1 >= arg.length || /[ \t\n\r]/.test(arg[p + 1] as string))) {
        p++;
        while (p < arg.length && /[ \t\n]/.test(arg[p] as string)) p++;
        oneline = arg.slice(p);
        break;
      }
      let k = p;
      while (k < arg.length && !/[ \t\n]/.test(arg[k] as string)) k++;
      const label = arg.slice(p, k);
      const found = await this.lookupLabel(state, label);
      if (!found) {
        return {
          status: RebaseStatus.FAILED,
          message: `error: could not resolve '${label}'\nerror: unable to parse '${label}'`,
          reschedule: true,
        };
      }
      heads.push(found);
      p = k;
      mergeArgEnd = k;
    }
    if (heads.length === 0) {
      return { status: RebaseStatus.FAILED, message: `error: nothing to merge: '${arg}'` };
    }
    const original = item.id ? await this.commits.load(item.id) : undefined;
    const headId = await this.resolveHead();
    // a merge onto a `[new root]`: a fast-forward to the merge head
    const squashOnto = (await state.read(`${DIR}/squash-onto`))?.trim();
    if (squashOnto && headId === squashOnto) {
      if (heads.length > 1) {
        return {
          status: RebaseStatus.FAILED,
          message: "error: octopus merge cannot be executed on top of a [new root]",
          reschedule: true,
        };
      }
      return this.fastForward(state, worktree, headId, (heads[0] as { id: ObjectId }).id);
    }
    const forced = !(await this.allowFastForward(state));
    // HEAD the original's first parent, the heads its other parents: the original is kept
    if (
      !forced &&
      original &&
      original.parents[0] === headId &&
      original.parents.length === heads.length + 1 &&
      heads.every((h, k) => original.parents[k + 1] === h.id)
    ) {
      const refused = await this.fastForward(state, worktree, headId, item.id);
      if (refused) return refused;
      if (item.editMessage) await this.amendMergeMessage(state, item.id);
      return undefined;
    }
    let message: string;
    let author: PersonIdent;
    if (original) {
      // find_commit_subject: the message from its first non-blank line
      message = original.message.replace(/^([ \t\r]*\n)+/, "");
      author = original.author;
    } else {
      author = this.resolveAuthor();
      message =
        oneline !== undefined
          ? oneline
          : `Merge ${heads.length > 1 ? "branches" : "branch"} '${arg.slice(0, mergeArgEnd).replace(/^[ \t\n]+/, "")}'`;
    }
    await this.writeAuthorScript(state, author);
    await state.write("MERGE_MSG", message);
    if (heads.length > 1) {
      return this.octopus(state, item, heads, author, message, output);
    }
    const head = heads[0] as { id: ObjectId; name: string };
    const bases = await revisionMergeBases(this.commits, headId, head.id);
    if (bases[0] === head.id) {
      // the head is already in HEAD: nothing to merge
      return undefined;
    }
    await state.write("MERGE_HEAD", head.id);
    await state.write("MERGE_MODE", "no-ff");
    const headCommitTree = await this.commits.getTree(headId);
    const headTree = await this.commits.getTree(head.id);
    const common = {
      style: conflictStyleOf(this.workingCopy),
      ignoreCase: coreBool(this.workingCopy, "ignorecase", false),
      ...ortConfigOptions(this.workingCopy, worktree, { commandRunner: this.mergeDriverCommands }),
    };
    const base = await mergeBaseTree(
      {
        commits: this.commits,
        trees: this.trees,
        blobs: this.blobs,
        abbreviate: (id) => this.abbreviateObjectId(id),
      },
      headId,
      head.id,
      bases,
      common,
    );
    const merge = await mergeStoredTrees(
      { trees: this.trees, blobs: this.blobs },
      base,
      headCommitTree,
      headTree,
      {
        ...common,
        oursLabel: "HEAD",
        theirsLabel: head.name,
        baseLabel: base.label,
        favor: favorOf(this.contentStrategy),
      },
    );
    const target = await ortResultEntries(this.blobs, merge);
    const treeId = await storeFlatTreeOver(this.trees, headCommitTree, merge.ours, target);
    const conflicts = [...merge.conflicts.values()];
    const delta = await treeDelta(this.trees, headCommitTree, treeId);
    const refused = await switchTrees(this.context(worktree), delta.from, delta.to, {
      action: "merge",
      operation: "merge",
      conflicts,
      targetTree: treeId,
    });
    if (refused) {
      // could not even attempt to merge: rescheduled
      await state.remove("MERGE_MSG", "MERGE_HEAD", "MERGE_MODE");
      if (item.id) await state.setRef("REBASE_HEAD", item.id);
      return {
        status: RebaseStatus.FAILED,
        currentCommit: item.id || undefined,
        message: `${refused.message}\nerror: could not even attempt to merge '${arg.slice(0, mergeArgEnd)}'`,
        reschedule: true,
      };
    }
    if (conflicts.length > 0 || !merge.clean) {
      output.push(...merge.messages);
      await state.setRef("AUTO_MERGE", treeId);
      // the message as it is (do_merge appends no conflict list), also for --continue
      await state.write(`${DIR}/message`, message);
      // record_in_rewritten (pick_commits) runs before the stop: the merge maps to HEAD
      if (item.id) {
        await state.write(`${DIR}/stopped-sha`, `${item.id}\n`);
        await state.setRef("REBASE_HEAD", item.id);
        await state.write(`${DIR}/patch`, "");
      }
      const short = item.id ? await this.abbreviateObjectId(item.id) : "";
      // do_merge's repo_rerere, before the stop is reported
      const rerere = await this.pickRerere(state);
      return {
        status: RebaseStatus.STOPPED,
        ...(item.id ? { currentCommit: item.id } : {}),
        conflicts: [...new Set(merge.conflicts.keys())].sort(),
        message: [
          ...rerere,
          item.id ? `Could not apply ${short}... ${arg}` : `Could not merge ${arg}`,
        ].join("\n"),
      };
    }
    // git commit -n -F MERGE_MSG --cleanup=verbatim (whitespace with --signoff, which the
    // merge does not get): the merge committed, its state removed
    const committed = (await state.exists(`${DIR}/signoff`)) ? stripspace(message) : message;
    let newId: ObjectId;
    try {
      newId = await this.commitOnto(state, [headId, head.id], treeId, author, committed, {
        action: this.mergeStepAction(),
      });
    } catch (error) {
      if (!(error instanceof SigningFailedError)) throw error;
      // do_merge's git commit dies signing: the merge stays staged (MERGE_HEAD, MERGE_MSG)
      // for --continue, the rebase stops as at a conflicting merge (AUTO_MERGE written)
      await state.setRef("AUTO_MERGE", treeId);
      await state.write(`${DIR}/message`, message);
      if (item.id) {
        await state.write(`${DIR}/stopped-sha`, `${item.id}\n`);
        await state.setRef("REBASE_HEAD", item.id);
        await state.write(`${DIR}/patch`, "");
      }
      const short = item.id ? await this.abbreviateObjectId(item.id) : "";
      return {
        status: RebaseStatus.STOPPED,
        ...(item.id ? { currentCommit: item.id } : {}),
        conflicts: [],
        message: [
          error.message,
          "fatal: failed to write commit object",
          item.id ? `Could not apply ${short}... ${arg}` : `Could not merge ${arg}`,
        ].join("\n"),
      };
    }
    // (git commit removes SQUASH_MSG too; the octopus' git merge leaves it)
    await state.remove("MERGE_MSG", "MERGE_HEAD", "MERGE_MODE", "SQUASH_MSG");
    await state.removeRef("AUTO_MERGE");
    if (item.editMessage) await this.amendMergeMessage(state, newId);
    return undefined;
  }

  /**
   * do_merge of several heads: git runs `git merge -s octopus --no-ff --no-edit -F MERGE_MSG
   * <heads>` with the author of `author-script`; our merge runs it (git-merge-octopus, its
   * messages, ORIG_HEAD, the reflog line `merge <heads>: Merge made by the 'octopus'
   * strategy.`). Merged, the merge maps to its commit; already up to date, to HEAD; with
   * conflicts left (the last head's) or given up ("Should not be doing an octopus."), the
   * rebase stops there as at a conflicting merge (never rescheduled), the merge mapped to
   * HEAD.
   */
  private async octopus(
    state: OperationState,
    item: TodoItem,
    heads: { id: ObjectId; name: string }[],
    picked: PersonIdent,
    message: string,
    output: string[],
  ): Promise<(RebaseResult & { reschedule?: boolean }) | undefined> {
    // the dates as the sequencer passes them to the merge (GIT_AUTHOR_DATE=, and
    // GIT_COMMITTER_DATE= the author's date or the clock)
    this.resetClock();
    let author = picked;
    let committer = this.committer ?? this.resolveCommitter();
    if (await state.exists(`${DIR}/ignore_date`)) {
      const now = this.clock();
      author = { ...author, timestamp: now, tzOffset: localTimezoneOffset(now) };
    }
    if (await state.exists(`${DIR}/cdate_is_adate`)) {
      committer = { ...committer, timestamp: author.timestamp, tzOffset: author.tzOffset };
    }
    const command = new MergeCommand(this._workingCopy)
      .setInProcess(true)
      .setFastForwardMode(FastForwardMode.NO_FF)
      .setMessage(message)
      .setAuthor(author)
      .setCommitter(committer);
    // `merge -c`: --edit, the message cleaned up as an edited one
    if (item.editMessage) command.setCleanupMode(CleanupMode.STRIP);
    // do_merge passes the run's -S<key> to git merge, else --no-gpg-sign
    const sign = await this.signRequest(state);
    if (sign !== undefined) command.setSigningKey(sign);
    else command.setSign(false);
    // the merge inherits pull's GIT_REFLOG_ACTION, not the rebase's own action
    if (this.hasReflogAction()) command.setReflogAction(this.reflogAction("rebase"));
    for (const head of heads) command.include(head.id);
    let result: MergeResult;
    try {
      result = await command.call();
    } catch (error) {
      result = {
        status: MergeStatus.FAILED,
        mergedCommits: [],
        message: error instanceof Error ? error.message : String(error),
      };
    }
    output.push(...(result.output ?? []));
    // git merge's suggest_conflicts runs rerere (no --rerere-autoupdate passed to it)
    if (result.status === MergeStatus.CONFLICTING) this.rerereLines.push(...(await this.rerere()));
    if (result.status === MergeStatus.MERGED || result.status === MergeStatus.ALREADY_UP_TO_DATE) {
      // remove_merge_branch_state
      await state.remove("MERGE_MSG", "MERGE_HEAD", "MERGE_MODE");
      await state.removeRef("AUTO_MERGE");
      return undefined;
    }
    // error_with_patch, after record_in_rewritten
    await state.write(`${DIR}/message`, message);
    if (item.id) {
      await state.write(`${DIR}/stopped-sha`, `${item.id}\n`);
      await state.setRef("REBASE_HEAD", item.id);
      await state.write(`${DIR}/patch`, "");
    }
    const arg = item.rest ?? "";
    const stop = item.id
      ? `Could not apply ${await this.abbreviateObjectId(item.id)}... ${arg}`
      : `Could not merge ${arg}`;
    return {
      status: RebaseStatus.STOPPED,
      ...(item.id ? { currentCommit: item.id } : {}),
      conflicts: result.conflicts ?? [],
      message: result.message ? `${result.message}\n${stop}` : stop,
    };
  }

  /**
   * `merge -c` without an editor to run (git's `commit --amend -e` with a no-op editor): the
   * merge committed again with its message cleaned up as an edited one (`strip`).
   */
  private async amendMergeMessage(state: OperationState, id: ObjectId): Promise<void> {
    const commit = await this.commits.load(id);
    if (!commit) return;
    const message = cleanupMessage(commit.message, commentPrefixOf(this.workingCopy));
    this.resetClock();
    let committer = this.committer ?? this.resolveCommitter();
    if (await state.exists(`${DIR}/cdate_is_adate`)) {
      committer = {
        ...committer,
        timestamp: commit.author.timestamp,
        tzOffset: commit.author.tzOffset,
      };
    }
    const newId = await this.commits.store(
      await this.signedRebaseCommit(state, {
        tree: commit.tree,
        parents: commit.parents,
        author: commit.author,
        committer,
        message,
      }),
    );
    const action = this.mergeStepAction();
    await this.refsStore.set(
      "HEAD",
      newId,
      this.reflogLine(reflogMessages.pick(action, message), this.committer),
    );
    // git commit --amend: SQUASH_MSG removed with the merge state, the notes carried over
    await state.remove("SQUASH_MSG");
    await copyNotesForAmend(this.notesContext(), id, newId, commit.author);
  }

  /**
   * git's fast_forward_to: the worktree switched to `to` (refused as a merge would be) and
   * HEAD moved there, logged `rebase: fast-forward`; the refusal reschedules the command.
   */
  private async fastForward(
    state: OperationState,
    worktree: Worktree | undefined,
    from: ObjectId,
    to: ObjectId,
  ): Promise<(RebaseResult & { reschedule?: boolean }) | undefined> {
    const delta = await treeDelta(
      this.trees,
      await this.commits.getTree(from),
      await this.commits.getTree(to),
    );
    const refused = await switchTrees(this.context(worktree), delta.from, delta.to, {
      action: "merge",
      operation: "rebase",
      targetTree: await this.commits.getTree(to),
    });
    if (refused) {
      await state.setRef("REBASE_HEAD", to);
      return {
        status: RebaseStatus.FAILED,
        currentCommit: to,
        message: refused.message,
        reschedule: true,
      };
    }
    await this.refsStore.set(
      "HEAD",
      to,
      this.reflogLine(`${this.reflogAction("rebase")}: fast-forward`, this.committer),
    );
    return undefined;
  }

  /**
   * git's allow_ff as read_populate_opts leaves it: off with --force-rebase, which the date
   * options and --signoff imply (`cdate_is_adate`, `ignore_date`, `signoff` in the state).
   */
  private async allowFastForward(state: OperationState): Promise<boolean> {
    // --trailer forces the run that starts the rebase (REBASE_FORCE) but, as in git, is not
    // read back as a reason to: a --continue may fast-forward again
    if (this.operation === RebaseOperation.BEGIN && this.trailerArgs.length > 0) return false;
    // so does --force-rebase (REBASE_FORCE, never saved in the state)
    if (this.operation === RebaseOperation.BEGIN && this.forceRebase) return false;
    for (const name of ["cdate_is_adate", "ignore_date", "signoff"]) {
      if (await state.exists(`${DIR}/${name}`)) return false;
    }
    return true;
  }

  /** The trailer configuration `--trailer` and `--signoff` apply (`trailer.*`). */
  private trailerConfig(): TrailerConfig {
    return {
      ...trailerConfigOf(this.workingCopy),
      compatibility: this.compatibility ?? this.hooks.compatibility,
    };
  }

  /**
   * do_pick_commit's message of a pick: `--signoff`'s trailer, then the `--trailer`s
   * (amend_strbuf_with_trailers) kept in `rebase-merge/trailer`.
   */
  private async pickedMessageOf(state: OperationState, body: string): Promise<string> {
    let message = body;
    if (await state.exists(`${DIR}/signoff`)) {
      message = appendSignoff(message, this.signoffLine(), this.trailerConfig());
    }
    return this.withTrailers(state, message);
  }

  /** amend_strbuf_with_trailers with the run's `--trailer`s (read_trailers), if any. */
  private async withTrailers(state: OperationState, message: string): Promise<string> {
    const args = await this.runTrailers(state);
    if (args.length === 0) return message;
    const hooks = this.hooks;
    const runCommand: TrailerCommandRunner | undefined = hooks.enabled
      ? (command) => hooks.runShellCommand("trailer", command.command, command.args)
      : undefined;
    return (await amendWithTrailers(message, args, this.trailerConfig(), runCommand)).output;
  }

  /** read_trailers: the lines of `rebase-merge/trailer` (none without the file). */
  private async runTrailers(state: OperationState): Promise<string[]> {
    const text = await state.read(`${DIR}/trailer`);
    if (text === undefined) return [];
    if (text === "") {
      throw new GitApiError("error: trailers file is empty", { exitCode: 1 });
    }
    const lines = text.split("\n");
    // a last line without its newline is not read (strchr finds none)
    lines.pop();
    if (lines.some((l) => l === "")) {
      throw new GitApiError("error: trailers file contains empty line", { exitCode: 1 });
    }
    return lines;
  }

  /**
   * print_advice's hints at a conflicting pick (`advice.mergeConflict`, 2.45+: off drops
   * them, unset adds how to turn them off; 2.43 always gives them as they are).
   */
  private mergeConflictAdvice(): string[] {
    const hints = [
      "hint: Resolve all conflicts manually, mark them as resolved with",
      'hint: "git add/rm <conflicted_files>", then run "git rebase --continue".',
      'hint: You can instead skip this commit: run "git rebase --skip".',
      'hint: To abort and get back to the state before "git rebase", run "git rebase --abort".',
    ];
    if ((this.compatibility ?? this.hooks.compatibility) === "2.43") return hints;
    const value = configValue(this.workingCopy, "advice.mergeConflict");
    if (value === undefined) {
      return [
        ...hints,
        'hint: Disable this message with "git config set advice.mergeConflict false"',
      ];
    }
    return (parseGitBool(value) ?? true) ? hints : [];
  }

  /** append_signoff's `Signed-off-by: <committer name> <email>` line. */
  private signoffLine(): string {
    const committer = this.committer ?? this.resolveCommitter();
    return `Signed-off-by: ${committer.name} <${committer.email}>\n`;
  }

  /** The labels' refs (`refs-to-delete`) removed, as git's sequencer_remove_state does. */
  private async deleteRewrittenRefs(state: OperationState): Promise<void> {
    const text = (await state.read(`${DIR}/refs-to-delete`)) ?? "";
    for (const name of text.split("\n")) {
      if (!name.startsWith("refs/rewritten/")) continue;
      if (await this.refsStore.has(name).catch(() => false)) await this.refsStore.delete(name);
    }
  }

  /**
   * git's make_script_with_merges: the todo list of `--rebase-merges` for `range` (the
   * commits to rebase, oldest first): each side branch picked from where it forked
   * (`reset`), its tip labeled, each merge recreated (`merge -C`), branch points labeled,
   * the branches in the order their merges name them, HEAD's last.
   */
  private async makeScriptWithMerges(
    headId: ObjectId,
    upstream: ObjectId,
    range: ObjectId[],
    skipped: Set<ObjectId>,
    rebaseCousins: boolean,
    keepEmpty = true,
  ): Promise<string> {
    const comment = commentPrefixOf(this.workingCopy);
    const maxLength =
      Number.parseInt(configValue(this.workingCopy, "rebase.maxLabelLength") ?? "", 10) ||
      MAX_LABEL_LENGTH;
    const commit2label = new Map<ObjectId, string>();
    const labels = new Set<string>();
    // the first merge base is the bottom of `upstream...HEAD`: labeled "onto"
    const bases = await revisionMergeBases(this.commits, upstream, headId);
    if (bases[0]) {
      commit2label.set(bases[0], "onto");
      labels.add("onto");
    }
    const encoder = new TextEncoder();
    const labelOid = async (oid: ObjectId, wanted?: string): Promise<string> => {
      const known = commit2label.get(oid);
      if (known !== undefined) return known;
      let label: string;
      if (wanted === undefined) {
        label = await this.abbreviateObjectId(oid);
        if (labels.has(label)) {
          // lengthened until no label has it, else the whole id
          const start = label.length + 1;
          label = oid;
          for (let i = start; i < oid.length; i++) {
            if (!labels.has(oid.slice(0, i))) {
              label = oid.slice(0, i);
              break;
            }
          }
        }
      } else {
        // alphanumerics and other characters than ASCII kept, the rest a single dash
        let buf = "";
        let bytes = 0;
        for (const ch of wanted) {
          if (bytes + 1 >= maxLength) break;
          if (/^[A-Za-z0-9]$/.test(ch)) {
            buf += ch;
            bytes++;
          } else if ((ch.codePointAt(0) as number) >= 0x80) {
            const n = encoder.encode(ch).length;
            if (bytes + n > maxLength) break;
            buf += ch;
            bytes += n;
          } else if (buf.length > 0 && !buf.endsWith("-")) {
            buf += "-";
            bytes++;
          }
        }
        if (buf === "") buf = `rev-${await this.abbreviateObjectId(oid)}`;
        if (
          (buf.length === this.objectFormat.hexLength && /^[0-9a-fA-F]+$/.test(buf)) ||
          buf === "#" ||
          labels.has(buf)
        ) {
          let i = 2;
          while (labels.has(`${buf}-${i}`)) i++;
          buf = `${buf}-${i}`;
        }
        label = buf;
      }
      labels.add(label);
      commit2label.set(oid, label);
      return label;
    };
    // the branch each commit is decorated by (load_branch_decorations: refs/heads/ only,
    // the last name in order is the one get_name_decoration gives)
    const branchOf = new Map<ObjectId, string>();
    const heads: { name: string; objectId?: ObjectId; target?: string }[] = [];
    for await (const ref of this.refsStore.list("refs/heads/")) {
      if (ref.name.startsWith("refs/heads/")) heads.push(ref);
    }
    heads.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ref of heads) {
      const value =
        ref.objectId && ref.target === undefined
          ? ref.objectId
          : (await this.refsStore.resolve(ref.name).catch(() => undefined))?.objectId;
      if (value) branchOf.set(await this.peelToCommit(value), ref.name.slice("refs/heads/".length));
    }

    const interesting = new Set(range);
    const commit2todo = new Map<ObjectId, string>();
    const tips: ObjectId[] = [];
    // first phase: the onelines, the tips of merged branches labeled
    for (const id of range) {
      const commit = await this.loadCommit(id);
      if (!commit) throw new CommitNotFoundError(id);
      const parentTree = commit.parents[0]
        ? (await this.loadCommit(commit.parents[0]))?.tree
        : this.objectFormat.emptyTreeId;
      const empty = commit.tree === parentTree;
      if (!empty && skipped.has(id)) continue;
      if (empty && !keepEmpty) continue;
      const oneline = await this.instructionText(id);
      const toMerge = commit.parents.slice(1);
      if (toMerge.length === 0) {
        commit2todo.set(id, `pick ${id} ${oneline}${empty ? ` ${comment} empty` : ""}`);
        continue;
      }
      // a label from the message: `Merge branch 'x'`, `Merge pull request #1 from x`
      // (git 2.43's onelines have no `# ` before the subject)
      let fromMessage = oneline;
      const quoted = /^(?:# )?Merge [^']*'([^']*)'/.exec(oneline);
      const pull = /^(?:# )?Merge pull request /.exec(oneline);
      if (quoted) fromMessage = quoted[1] as string;
      else if (pull) {
        const at = oneline.indexOf(" from ", pull[0].length);
        if (at >= 0) fromMessage = oneline.slice(at + " from ".length);
      }
      // git 2.5x labels a merged branch's tip by the branch decorating it; 2.43 always by the
      // message
      const byBranch = this.gitCompatibility() !== "2.43";
      let line = `merge -C ${id}`;
      for (const parent of toMerge) {
        const label = (byBranch ? branchOf.get(parent) : undefined) ?? fromMessage;
        if (!interesting.has(parent)) {
          line += ` ${await labelOid(parent)}`;
          continue;
        }
        tips.push(parent);
        line += ` ${await labelOid(parent, label)}`;
      }
      commit2todo.set(id, `${line} ${oneline}`);
    }
    // second phase: branch points (commits with several children) labeled, HEAD a tip
    const childSeen = new Set<ObjectId>();
    for (const [k, id] of range.entries()) {
      for (const parent of (await this.loadCommit(id))?.parents ?? []) {
        if (!interesting.has(parent)) continue;
        if (childSeen.has(parent)) await labelOid(parent, "branch-point");
        else childSeen.add(parent);
      }
      if (k === range.length - 1) tips.push(id);
    }
    // third phase: each tip's branch, walking first parents down to what is shown
    let out = "label onto\n";
    const shown = new Set<ObjectId>();
    for (const tip of tips) {
      if (shown.has(tip)) continue;
      const tipLabel = commit2label.get(tip);
      out += tipLabel !== undefined ? `\n${comment} Branch ${tipLabel}\n` : "\n";
      const list: ObjectId[] = [];
      let commit: ObjectId | undefined = tip;
      while (commit !== undefined && interesting.has(commit) && !shown.has(commit)) {
        list.unshift(commit);
        const parents: ObjectId[] = (await this.loadCommit(commit))?.parents ?? [];
        commit = parents[0];
      }
      if (commit === undefined) out += `reset ${rebaseCousins ? "onto" : "[new root]"}\n`;
      else {
        let to = commit2label.get(commit);
        if (to === undefined && !rebaseCousins) to = await labelOid(commit);
        if (to === undefined || to === "onto") out += "reset onto\n";
        else out += `reset ${to} ${await this.instructionText(commit)}\n`;
      }
      for (const id of list) {
        const todo = commit2todo.get(id);
        if (todo !== undefined) out += `${todo}\n`;
        const label = commit2label.get(id);
        if (label !== undefined) out += `label ${label}\n`;
        shown.add(id);
      }
    }
    return out;
  }

  /** The date options try_to_commit reads (`ignore_date`, `cdate_is_adate` in the state). */
  private async dateOptions(
    state: OperationState,
  ): Promise<{ ignoreDate: boolean; committerDateIsAuthorDate: boolean }> {
    return {
      ignoreDate: await state.exists(`${DIR}/ignore_date`),
      committerDateIsAuthorDate: await state.exists(`${DIR}/cdate_is_adate`),
    };
  }

  /** git's `author-script` of the commit being picked. */
  private async writeAuthorScript(state: OperationState, author: PersonIdent): Promise<void> {
    if (author.malformed && author.raw !== undefined) {
      await state.write(`${DIR}/author-script`, authorScriptOfLine(author.raw));
      return;
    }
    await state.write(
      `${DIR}/author-script`,
      `GIT_AUTHOR_NAME=${sq(author.name)}\nGIT_AUTHOR_EMAIL=${sq(author.email)}\nGIT_AUTHOR_DATE=${sq(`@${author.timestamp} ${author.tzOffset}`)}\n`,
    );
  }

  /** read_populate_todo's todo_list_write_total_nr: `end`, the commands done and to do. */
  private async writeTotal(state: OperationState, todo: TodoItem[]): Promise<void> {
    const done = countCommands((await state.read(`${DIR}/done`)) ?? "");
    await state.write(`${DIR}/end`, `${done + countTodoCommands(todo)}\n`);
  }

  /** `git rebase --continue`: what is staged committed (commit_staged_changes), the rest picked. */
  private async continueRebase(
    state: OperationState,
    worktree: Worktree | undefined,
  ): Promise<RebaseResult> {
    const apply = await this.applyInProgress(state);
    if (apply === "am")
      throw new GitApiError("fatal: It looks like 'git am' is in progress. Cannot rebase.");
    if (!apply && !(await this.inProgress(state))) throw new NoRebaseInProgressError();
    const { unmerged } = await readIndex(this.staging);
    if (unmerged.length > 0) {
      // builtin/rebase.c: refresh_index's `<path>: needs merge`, then has_unstaged_changes
      return {
        status: RebaseStatus.STOPPED,
        conflicts: unmerged,
        message: [
          ...[...new Set(unmerged)].map((path) => `${path}: needs merge`),
          "You must edit all merge conflicts and then",
          "mark them as resolved using git add",
        ].join("\n"),
      };
    }
    // builtin/rebase.c: unstaged changes refused before the sequencer reads anything
    if (worktree) {
      const unclean = await this.uncleanWorktree(
        await this.resolveHead(),
        worktree,
        "rebase",
        false,
        true,
      );
      if (unclean) {
        return {
          status: RebaseStatus.FAILED,
          message:
            "You must edit all merge conflicts and then\nmark them as resolved using git add",
        };
      }
    }
    if (apply) return this.resumeApply(state, worktree, "continue");
    return this.resume(state, worktree);
  }

  /** sequencer_continue for `--continue` and `--skip`: the stop settled, the rest picked. */
  private async resume(
    state: OperationState,
    worktree: Worktree | undefined,
    output: string[] = [],
  ): Promise<RebaseResult> {
    const loaded = await this.loadTodo(state);
    if (loaded.errors.length > 0) {
      return {
        status: RebaseStatus.FAILED,
        message: [...loaded.errors, "error: please fix this using 'git rebase --edit-todo'."].join(
          "\n",
        ),
      };
    }
    // read_populate_todo writes the total before anything may refuse to go on
    await this.writeTotal(state, loaded.items);
    if (await state.exists(`${DIR}/dropped`)) {
      // todo_list_check_against_backup: commits still dropped by mistake
      const backup = await this.resolveTodo(
        parseTodo(
          (await state.read(`${DIR}/git-rebase-todo.backup`)) ?? "",
          commentPrefixOf(this.workingCopy),
        ).items,
      );
      const level = this.missingCommitsCheckLevel(output);
      const missing = await this.missingCommits(backup.items, loaded.items, level);
      if (missing.length > 0 && level === "error") {
        return { status: RebaseStatus.FAILED, message: missing.join("\n"), output };
      }
      output.push(...missing);
      await state.remove(`${DIR}/dropped`);
    }
    const refusal = await this.commitStagedChanges(state, loaded.items);
    if (refusal) return { ...refusal, output };
    // sequencer_continue: the stopped commit maps to HEAD, committed or not
    const stopped = (await state.read(`${DIR}/stopped-sha`))?.trim();
    if (stopped && /^[0-9a-f]{40,64}$/.test(stopped)) {
      await this.recordInRewritten(state, stopped, peekCommand(loaded.items, 0));
    }
    return this.processTodo(state, worktree, output);
  }

  /**
   * sequencer.c's commit_staged_changes: unstaged changes refuse; staged ones are committed
   * with `rebase-merge/message` (a new commit, or HEAD amended where the stop asked for it:
   * `amend`), after a failed fixup or squash the chain's bookkeeping put right.
   */
  private async commitStagedChanges(
    state: OperationState,
    todo: TodoItem[],
  ): Promise<RebaseResult | undefined> {
    // (its has_unstaged_changes refusal cannot happen: `--continue` refused them before the
    // list was read, `--skip` reset them)
    const headId = await this.resolveHead();
    const headCommit = await this.commits.load(headId);
    const treeId = await this.staging.writeTree(this.trees);
    const isClean = headCommit?.tree === treeId;
    if (!isClean && !(await state.exists(`${DIR}/message`))) {
      return {
        status: RebaseStatus.FAILED,
        message: stagedChangesAdvice(await this.gpgSignOptQuoted(state)),
      };
    }
    let amend = false;
    let finalFixup = false;
    let edit = true;
    let currentFixups = (await state.read(`${DIR}/current-fixups`)) ?? "";
    let fixupCount = currentFixups === "" ? 0 : currentFixups.split("\n").length;
    const amendFile = (await state.read(`${DIR}/amend`))?.trim();
    if (amendFile !== undefined) {
      if (!/^[0-9a-f]{40,64}$/.test(amendFile)) {
        return { status: RebaseStatus.FAILED, message: `error: invalid contents: '${DIR}/amend'` };
      }
      if (!isClean && headId !== amendFile) {
        return {
          status: RebaseStatus.FAILED,
          message:
            "error: \nYou have uncommitted changes in your working tree. Please, commit them\nfirst and then run 'git rebase --continue' again.",
        };
      }
      const next = peekCommand(todo, 0);
      if (!isClean || fixupCount === 0) {
        // not the final fixup
      } else if (headId !== amendFile || !(await state.exists(`${DIR}/stopped-sha`))) {
        // a final fixup or squash done by hand
        if (!isFixup(next)) {
          await state.remove(
            `${DIR}/message-fixup`,
            `${DIR}/message-squash`,
            `${DIR}/current-fixups`,
          );
          currentFixups = "";
          fixupCount = 0;
        }
      } else {
        // a fixup/squash of a chain skipped: it is taken off the chain
        fixupCount--;
        const cut = currentFixups.lastIndexOf("\n");
        currentFixups = cut < 0 ? "" : currentFixups.slice(0, cut);
        await state.write(`${DIR}/current-fixups`, currentFixups);
        const seenSquash = currentFixups.startsWith("squash") || currentFixups.includes("\nsquash");
        const seenEdit =
          currentFixups.startsWith("fixup -c") || currentFixups.includes("\nfixup -c");
        if (fixupCount > 0 && !isFixup(next)) {
          finalFixup = true;
          // only fixups: the message cleaned up, no editor
          if (!seenSquash && !seenEdit) edit = false;
        } else if (isFixup(next)) {
          await state.write(`${DIR}/message-squash`, messageBody(headCommit?.message ?? ""));
        }
      }
      amend = true;
    }
    if (isClean) {
      await state.removeRef("CHERRY_PICK_HEAD");
      await state.remove("MERGE_MSG");
      if (!finalFixup) return undefined;
    }
    // run_git_commit hands git commit the author-script (read_env_script): a date fmt_ident
    // cannot parse (write_author_script's `@` for an author line without one) dies there
    const authorScript = await state.read(`${DIR}/author-script`);
    const badAuthorDate =
      authorScript !== undefined ? authorScriptBadDate(authorScript) : undefined;
    const scriptAuthor = authorScript !== undefined ? parseAuthorScript(authorScript) : undefined;
    const amendAuthorDate = (): Pick<PersonIdent, "timestamp" | "tzOffset"> => {
      if (badAuthorDate !== undefined) throw new InvalidAuthorDateError(badAuthorDate);
      return scriptAuthor ?? resolveIdentDate("author", hostEnvironmentOf(this.workingCopy));
    };
    const commitFailure = (error: unknown): RebaseResult | undefined =>
      error instanceof MalformedAuthorLineError || error instanceof InvalidAuthorDateError
        ? {
            status: RebaseStatus.FAILED,
            message: `${error.message}\nerror: could not commit staged changes.`,
          }
        : undefined;
    // run_git_commit: `rebase-merge/message` (HEAD's own message for a final fixup), edited
    // (git commit -e: comments stripped) or cleaned up (--cleanup=strip)
    const comment = commentPrefixOf(this.workingCopy);
    let message: string;
    // with hooks: git commit -n (-F rebase-merge/message) -e, the template edited between
    // its hooks (commit_staged_changes: EDIT_MSG without VERIFY_MSG)
    let gitCommit: GitCommitHookRun | undefined;
    try {
      if (this.hooks.enabled) {
        gitCommit = {
          verify: false,
          editor: !finalFixup || edit,
          hookArgs: finalFixup ? (amend ? ["commit", "HEAD"] : []) : ["message"],
          env: { GIT_REFLOG_ACTION: this.stepAction("continue") },
        };
        message = finalFixup
          ? (headCommit?.message ?? "")
          : ((await state.read(`${DIR}/message`)) ?? (await state.read("MERGE_MSG")) ?? "");
      } else if (finalFixup) {
        const own = headCommit?.message ?? "";
        message = edit ? this.editMessage(own) : cleanupMessage(own, comment);
      } else {
        message = this.editMessage(
          (await state.read(`${DIR}/message`)) ?? (await state.read("MERGE_MSG")) ?? "",
        );
      }
      if (gitCommit) {
        const run = gitCommit;
        if (amend) {
          await this.amendHead(state, treeId, message, "continue", true, run, {
            authorDate: amendAuthorDate,
          });
        } else {
          const mergeHeads = ((await state.read("MERGE_HEAD")) ?? "")
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => /^[0-9a-f]{40,64}$/.test(line));
          if (badAuthorDate !== undefined) throw new InvalidAuthorDateError(badAuthorDate);
          const author = scriptAuthor ?? this.resolveAuthor();
          // git commit, a child with GIT_REFLOG_ACTION: its HEAD update and its cleanup
          // (sequencer_post_commit_cleanup: CHERRY_PICK_HEAD when there, AUTO_MERGE)
          await this.withRefTransactionEnv(run.env ?? {}, async () => {
            await this.commitOnto(
              state,
              [headId, ...mergeHeads],
              treeId,
              author,
              message,
              "continue",
              run,
            );
            await state.removeRef("CHERRY_PICK_HEAD", "REVERT_HEAD");
            await state.deleteRef("AUTO_MERGE");
          });
          await gitCommitAfterHooks(this.hooks, run);
        }
      }
    } catch (error) {
      if (error instanceof SigningFailedError) return commitStagedSigningFailure(error);
      // git commit died on the author: nothing committed, the stop stays as it is
      const failed = commitFailure(error);
      if (failed) return failed;
      // git commit failed on its editor: nothing committed, the stop stays as it is
      return {
        status: RebaseStatus.FAILED,
        message: [...editorFailure(error).lines, "error: could not commit staged changes."].join(
          "\n",
        ),
      };
    }
    if (gitCommit) {
      // committed above, with git commit's hooks
    } else if (amend) {
      try {
        await this.amendHead(state, treeId, message, "continue", true, undefined, {
          authorDate: amendAuthorDate,
        });
      } catch (error) {
        if (error instanceof SigningFailedError) return commitStagedSigningFailure(error);
        const failed = commitFailure(error);
        if (failed) return failed;
        throw error;
      }
    } else {
      // a stopped merge: its other parents (git commit reads MERGE_HEAD, one per line: an
      // octopus has several)
      const mergeHeads = ((await state.read("MERGE_HEAD")) ?? "")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => /^[0-9a-f]{40,64}$/.test(line));
      if (badAuthorDate !== undefined) {
        return commitFailure(new InvalidAuthorDateError(badAuthorDate)) as RebaseResult;
      }
      const author = scriptAuthor ?? this.resolveAuthor();
      try {
        await this.commitOnto(state, [headId, ...mergeHeads], treeId, author, message, "continue");
      } catch (error) {
        if (error instanceof SigningFailedError) return commitStagedSigningFailure(error);
        throw error;
      }
    }
    // git commit's cleanup (SQUASH_MSG of a final squash too), then commit_staged_changes'
    await state.remove(`${DIR}/amend`, "MERGE_HEAD", "MERGE_MODE", "MERGE_MSG", "SQUASH_MSG");
    // git commit's repo_rerere: the resolutions recorded
    this.rerereLines.push(...(await this.rerere()));
    await state.removeRef("CHERRY_PICK_HEAD");
    // commit_staged_changes deletes AUTO_MERGE once git commit is done, whether it exists
    await state.deleteRef("AUTO_MERGE");
    if (finalFixup) await state.remove(`${DIR}/message-fixup`, `${DIR}/message-squash`);
    if (fixupCount > 0) await state.remove(`${DIR}/current-fixups`);
    return undefined;
  }

  /** `git rebase --skip`: the stopped pick dropped (`reset --hard`), then as `--continue`. */
  private async skip(state: OperationState, worktree: Worktree | undefined): Promise<RebaseResult> {
    const apply = await this.applyInProgress(state);
    if (apply === "am")
      throw new GitApiError("fatal: It looks like 'git am' is in progress. Cannot rebase.");
    if (!apply && !(await this.inProgress(state))) throw new NoRebaseInProgressError();
    await this.rerereClear();
    const headId = await this.resolveHead();
    const refused = await resetMerge(this.context(worktree), headId, "HEAD", { hard: true });
    if (refused) {
      return {
        status: RebaseStatus.FAILED,
        message: `${refused.message.replace(/\nfatal: .*$/, "")}\nfatal: could not discard worktree changes`,
      };
    }
    // remove_branch_state (REBASE_HEAD stays: the next command removes it, so a skip of the
    // last one leaves it, as git does); AUTO_MERGE deleted twice, as git's hook hears it
    await removeBranchState(this.context(worktree), state);
    if (apply) return this.resumeApply(state, worktree, "skip");
    return this.resume(state, worktree);
  }

  /**
   * The apply backend's session found as cmd_rebase finds it: `rebase-apply/` (a rebase),
   * `am` when it holds `applying` (git am's), else false.
   */
  private async applyInProgress(state: OperationState): Promise<false | "rebase" | "am"> {
    if (!(await state.exists(APPLY_DIR))) return false;
    return (await state.exists(`${APPLY_DIR}/applying`)) ? "am" : "rebase";
  }

  /**
   * cmd_rebase's choice of backend: `--apply`/`--merge` as given, the options only one
   * backend has (imply_merge dies on an explicit `--apply`), the am options (`--whitespace`,
   * `-C`) choosing `apply`, then `rebase.backend`.
   */
  private settleBackend(): "apply" | "merge" {
    const die = (message: string) => new GitApiError(`fatal: ${message}`);
    let type = this.backend ?? (this.interactiveHandler ? "merge" : undefined);
    if (this.backend === "apply" && this.interactiveHandler) {
      throw die("apply options and merge options cannot be used together");
    }
    if (this.contextLines !== undefined && !/^\d*$/.test(this.contextLines)) {
      throw die("switch `C' expects a numerical value");
    }
    const ws = this.whitespace;
    if (
      ws !== undefined &&
      !["", "fix", "strip", "warn", "nowarn", "error", "error-all"].includes(ws)
    ) {
      throw die(`Invalid whitespace option: '${ws}'`);
    }
    const implyMerge = (option: string) => {
      if (type === "apply") throw die(`${option} requires the merge backend`);
      type = "merge";
    };
    if (this.emptyMode !== undefined) implyMerge("--empty");
    if (this.reapplyCherryPicks !== undefined && !this.keepBase) {
      implyMerge(this.reapplyCherryPicks ? "--reapply-cherry-picks" : "--no-reapply-cherry-picks");
    }
    if (this.execCommands.length > 0) implyMerge("--exec");
    if (this.givenStrategyName() !== undefined) implyMerge("--strategy");
    if (this.root && this.ontoName === undefined && this.upstreamCommit === undefined) {
      implyMerge("--root without --onto");
    }
    if (this.trailerArgs.length > 0) implyMerge("--trailer");
    const amOptions = this.whitespace !== undefined || this.contextLines !== undefined;
    if (amOptions || type === "apply") {
      if (type === "merge") throw die("apply options and merge options cannot be used together");
      if (
        this.rebaseMerges === undefined &&
        configBool(this.workingCopy, "rebase.rebaseMerges", false)
      ) {
        throw die(
          "apply options are incompatible with rebase.rebaseMerges.  Consider adding --no-rebase-merges",
        );
      }
      if (
        this.updateRefs === undefined &&
        configBool(this.workingCopy, "rebase.updateRefs", false)
      ) {
        throw die(
          "apply options are incompatible with rebase.updateRefs.  Consider adding --no-update-refs",
        );
      }
      type = "apply";
    }
    if (this.updateRefs === true) implyMerge("--update-refs");
    if (this.rebaseMerges === true) implyMerge("--rebase-merges");
    if (this.autosquash === true) implyMerge("--autosquash");
    if (type === undefined) {
      const configured = configValue(this.workingCopy, "rebase.backend") ?? "merge";
      if (configured === "merge") type = "merge";
      else if (configured === "apply") type = "apply";
      else throw die(`Unknown rebase backend: ${configured}`);
    }
    if (this.rescheduleFailedExec === true && type !== "merge") {
      throw die("--reschedule-failed-exec requires --exec or --interactive");
    }
    this.backend = type;
    return type;
  }

  /**
   * The apply backend from HEAD's start on (cmd_rebase after the pre-rebase hook, then
   * run_am): HEAD detached at onto (`rebase (start): checkout <onto>`, ORIG_HEAD the branch,
   * post-checkout told), the commits upstream lacks (merges, commits empty from the start
   * and those upstream has a copy of left out, as `format-patch --cherry-pick
   * --right-only` lists them) applied by `git am --rebasing`, then the branch moved back
   * (`move_to_original_branch`) and the state removed; a stop keeps `rebase-apply/` with
   * the rebase's own files (`rebase_write_basic_state`).
   */
  private async beginApply(
    state: OperationState,
    worktree: Worktree | undefined,
    run: {
      headId: ObjectId;
      origHead: ObjectId;
      headName: string;
      branchName: string;
      onto: ObjectId;
      ontoName: string;
      base: ObjectId;
      restrict?: ObjectId;
      branchBase?: ObjectId;
      autostash?: ObjectId;
      output: string[];
    },
  ): Promise<RebaseResult> {
    const { headId, origHead, headName, onto, output } = run;
    const unstash = async () => {
      if (run.autostash) {
        output.push(...(await applyAutostash(this.context(worktree), run.autostash)));
      }
    };
    output.push("First, rewinding head to replay your work on top of it...");
    const headTree = await flatTree(this.trees, await this.commits.getTree(headId));
    const ontoTreeId = await this.commits.getTree(onto);
    const ontoTree = await flatTree(this.trees, ontoTreeId);
    const refused = await switchTrees(this.context(worktree), headTree, ontoTree, {
      action: "checkout",
      operation: "rebase",
      targetTree: ontoTreeId,
      // reset_head of onto, detached (no ref): the commit for the filter process
      metadata: { treeish: onto },
    });
    if (refused) {
      await unstash();
      return {
        status: RebaseStatus.FAILED,
        message: `${refused.message}\nerror: Could not detach HEAD`,
        output,
      };
    }
    await state.setRef("ORIG_HEAD", origHead);
    await this.refsStore.set("HEAD", onto, this.startLog());
    await runPostCheckoutHook(this.hooks, headId, onto, true);
    if (run.autostash) await state.write(`${APPLY_DIR}/autostash`, `${run.autostash}\n`);
    const basic = { headName, onto, origHead };
    // onto a proper descendant of the branch: it was a fast-forward
    if (run.branchBase === origHead) {
      output.push(`Fast-forwarded ${run.branchName} to ${run.ontoName}.`);
      return this.finishApply(state, worktree, basic, output);
    }
    // format-patch's list: no merges, no commits empty from the start, none upstream has
    const excluded = [run.base, run.restrict].filter((id): id is ObjectId => id !== undefined);
    const range = await this.commitsToRebase(origHead, excluded, false);
    const skipped = await this.appliedUpstream(origHead, run.base, range, run.restrict);
    const ids: ObjectId[] = [];
    for (const id of range) {
      if (!skipped.has(id) && !(await this.originallyEmpty(id))) ids.push(id);
    }
    // `git am --rebasing` reads nothing of a mail but its `From <id>` line (the commit gives
    // the author, the message and the diff), so the mails carry only that
    const mbox = ids.map((id) => `From ${id} Mon Sep 17 00:00:00 2001\n\n`).join("");
    const am = this.amForRebase()
      .addMbox(mbox)
      .setPatchFormat("mboxrd")
      .setApplyOptions({
        ...(this.contextLines !== undefined ? { context: Number(this.contextLines || "0") } : {}),
        ...(this.whitespace !== undefined ? { whitespace: this.whitespace } : {}),
        ...(this.ignoreWhitespace ? { ignoreWhitespace: true } : {}),
      })
      .setIgnoreDate(this.ignoreDate)
      .setCommitterDateIsAuthorDate(this.committerDateIsAuthorDate)
      .setSignoff(this.signoff);
    if (this.rerereAutoUpdate !== undefined) am.setRerereAutoUpdate(this.rerereAutoUpdate);
    return this.runAmForRebase(state, worktree, am, basic, output, true);
  }

  /** `git am --rebasing`'s command as run_am starts it (`GIT_REFLOG_ACTION=rebase (pick)`). */
  private amForRebase(): AmCommand {
    const am = new AmCommand(this.workingCopy)
      .shareHooksOf(this)
      .setRebasing(true)
      .setResolveMessage(REBASE_RESOLVEMSG)
      .setReflogAction(`${this.reflogAction("rebase")} (pick)`)
      .setLegacyMessages((this.compatibility ?? this.hooks.compatibility) === "2.43");
    if (typeof this.sign === "string") am.setSigningKey(this.sign);
    else am.setSign(this.sign);
    if (this.committer) am.setCommitter(this.committer);
    return am;
  }

  /**
   * run_am's end: am's lines given on, the branch moved back and the state removed when it
   * applied everything, else (a new run) the rebase's state written beside am's.
   */
  private async runAmForRebase(
    state: OperationState,
    worktree: Worktree | undefined,
    am: AmCommand,
    basic: { headName: string; onto: ObjectId; origHead: ObjectId },
    output: string[],
    writeBasicState: boolean,
  ): Promise<RebaseResult> {
    const result = await am.call();
    const lines = (text: string) => text.split("\n").filter((l) => l !== "");
    output.push(...lines(result.output), ...lines(result.errors));
    if (result.exitCode === 0) return this.finishApply(state, worktree, basic, output);
    if (writeBasicState && (await state.exists(APPLY_DIR))) {
      // rebase_write_basic_state
      await state.write(`${APPLY_DIR}/head-name`, `${basic.headName}\n`);
      await state.write(`${APPLY_DIR}/onto`, `${basic.onto}\n`);
      await state.write(`${APPLY_DIR}/orig-head`, `${basic.origHead}\n`);
      if (this.rerereAutoUpdate !== undefined) {
        await state.write(
          `${APPLY_DIR}/allow_rerere_autoupdate`,
          `--${this.rerereAutoUpdate ? "" : "no-"}rerere-autoupdate\n`,
        );
      }
      const sign = signRequestOf(this.workingCopy, this.sign);
      if (sign !== undefined) await state.write(`${APPLY_DIR}/gpg_sign_opt`, `-S${sign}\n`);
      if (this.signoff) await state.write(`${APPLY_DIR}/signoff`, "--signoff\n");
    }
    const { unmerged } = await readIndex(this.staging);
    return {
      status: RebaseStatus.STOPPED,
      ...(unmerged.length > 0 ? { conflicts: [...new Set(unmerged)] } : {}),
      output,
    };
  }

  /**
   * `--continue` (`git am --resolved`) and `--skip` (`git am --skip`) of the apply backend,
   * the state read back as read_basic_state reads it.
   */
  private async resumeApply(
    state: OperationState,
    worktree: Worktree | undefined,
    mode: "continue" | "skip",
  ): Promise<RebaseResult> {
    const headName = (await state.read(`${APPLY_DIR}/head-name`))?.trim();
    const onto = (await state.read(`${APPLY_DIR}/onto`))?.trim();
    const origHead =
      (await state.read(`${APPLY_DIR}/orig-head`))?.trim() ??
      (await state.read(`${APPLY_DIR}/head`))?.trim();
    if (headName === undefined || !onto || !origHead) {
      return { status: RebaseStatus.FAILED, message: "error: could not read rebase-apply state" };
    }
    const saved = (await state.read(`${APPLY_DIR}/allow_rerere_autoupdate`))?.trim();
    if (saved === "--rerere-autoupdate") this.rerereAutoUpdate = true;
    else if (saved === "--no-rerere-autoupdate") this.rerereAutoUpdate = false;
    // run_am: `--resolved` gets the run's gpg_sign_opt (read_basic_state), `--skip` none
    if (mode === "continue" && this.sign === undefined) {
      const saved = (await state.read(`${APPLY_DIR}/gpg_sign_opt`))?.trim();
      if (saved?.startsWith("-S")) this.sign = saved.length > 2 ? saved.slice(2) : true;
    }
    const am = this.amForRebase().setResume(mode === "continue" ? "resolved" : "skip");
    if (mode === "skip") am.setSign(undefined);
    return this.runAmForRebase(state, worktree, am, { headName, onto, origHead }, [], false);
  }

  /**
   * move_to_original_branch and finish_rebase: the branch at HEAD and HEAD on it again,
   * REBASE_HEAD and AUTO_MERGE deleted, the autostash applied, `rebase-apply/` removed.
   */
  private async finishApply(
    state: OperationState,
    worktree: Worktree | undefined,
    basic: { headName: string; onto: ObjectId },
    output: string[],
  ): Promise<RebaseResult> {
    const head = await this.resolveHead();
    if (basic.headName.startsWith("refs/"))
      await this.finishBranch(basic.headName, head, basic.onto);
    await state.deleteRef("REBASE_HEAD", "AUTO_MERGE");
    const autostash = (await state.read(`${APPLY_DIR}/autostash`))?.trim();
    if (autostash) output.push(...(await applyAutostash(this.context(worktree), autostash)));
    await state.remove(APPLY_DIR);
    return { status: RebaseStatus.OK, newHead: head, output };
  }

  /**
   * `git rebase --quit` and `--show-current-patch` (builtin/rebase.c's ACTION_QUIT and
   * ACTION_SHOW_CURRENT_PATCH): the backend found as cmd_rebase finds it (`rebase-apply/`
   * first, `rebase-apply/applying` being git am's), refused when no rebase is in progress.
   */
  private async quitOrShow(
    state: OperationState,
    worktree: Worktree | undefined,
    operation: RebaseOperation,
  ): Promise<RebaseResult> {
    if (await state.exists(`${APPLY_DIR}/applying`)) {
      return {
        status: RebaseStatus.FAILED,
        message: "fatal: It looks like 'git am' is in progress. Cannot rebase.",
      };
    }
    const apply = await state.exists(APPLY_DIR);
    if (!apply && !(await state.exists(DIR))) {
      const legacy = (this.compatibility ?? this.hooks.compatibility) === "2.43";
      return {
        status: RebaseStatus.FAILED,
        message: legacy ? "fatal: No rebase in progress?" : "fatal: no rebase in progress",
      };
    }
    const stateDir = apply ? APPLY_DIR : DIR;
    if (operation === RebaseOperation.SHOW_CURRENT_PATCH) {
      if (apply) {
        // run_am: `git am --show-current-patch` (its rebasing session shows the original
        // commit, `git show <original-commit>`)
        const am = await new AmCommand(this.workingCopy).setShowCurrentPatch("raw").call();
        if (am.exitCode !== 0) {
          return { status: RebaseStatus.FAILED, message: am.errors.replace(/\n$/, "") };
        }
        return { status: RebaseStatus.OK, currentPatch: am.output };
      }
      // run_sequencer_rebase: `git show REBASE_HEAD --` (its failure is rebase's exit 1)
      const id = await state.ref("REBASE_HEAD");
      if (!id) return { status: RebaseStatus.FAILED, message: "fatal: bad revision 'REBASE_HEAD'" };
      return { status: RebaseStatus.OK, currentPatch: await showCommit(this.workingCopy, id) };
    }
    // ACTION_QUIT: save_autostash (kept on refs/stash), then sequencer_remove_state for the
    // merge backend (refs-to-delete deleted, the directory removed) or the directory alone;
    // REBASE_HEAD, AUTO_MERGE, ORIG_HEAD, MERGE_MSG and HEAD stay as they are
    const output: string[] = [];
    const autostash = (await state.read(`${stateDir}/autostash`))?.trim();
    if (autostash) {
      await saveAutostash(this.context(worktree), autostash);
      await state.remove(`${stateDir}/autostash`);
      output.push(...AUTOSTASH_SAVED_LINES);
    }
    if (!apply) await this.deleteRewrittenRefs(state);
    await state.remove(stateDir);
    const head = (await this.refsStore.resolve("HEAD").catch(() => undefined))?.objectId;
    return { status: RebaseStatus.OK, ...(head ? { newHead: head } : {}), output };
  }

  /** `git rebase --abort`: back to the original branch and commit (`reset --hard`). */
  private async abort(
    state: OperationState,
    worktree: Worktree | undefined,
  ): Promise<RebaseResult> {
    const apply = await this.applyInProgress(state);
    if (apply === "am")
      throw new GitApiError("fatal: It looks like 'git am' is in progress. Cannot rebase.");
    // builtin/rebase.c dies before any action when no rebase is in progress
    if (!apply && !(await this.inProgress(state))) throw new NoRebaseInProgressError();
    const stateDir = apply ? APPLY_DIR : DIR;
    await this.rerereClear();
    const origHead = (await state.read(`${stateDir}/orig-head`))?.trim();
    const headName = (await state.read(`${stateDir}/head-name`))?.trim() ?? "detached HEAD";
    if (!origHead)
      return { status: RebaseStatus.FAILED, message: "fatal: could not read orig-head" };
    const refused = await resetMerge(this.context(worktree), origHead, origHead, { hard: true });
    if (refused) {
      return {
        status: RebaseStatus.FAILED,
        message: `${refused.message.replace(/\nfatal: .*$/, "")}\nfatal: could not move back to ${origHead}`,
      };
    }
    await this.finishBranch(headName, origHead, undefined, true);
    const autostash = (await state.read(`${stateDir}/autostash`))?.trim();
    // remove_branch_state, then finish_rebase's unconditional deletions of REBASE_HEAD and
    // AUTO_MERGE (git 2.5x's reference-transaction hook hears each)
    await removeBranchState(this.context(worktree), state);
    await state.deleteRef("REBASE_HEAD", "AUTO_MERGE");
    if (!apply) await this.deleteRewrittenRefs(state);
    await state.remove("MERGE_HEAD", "MERGE_MODE", "MERGE_MSG", "SQUASH_MSG", stateDir);
    const output = autostash ? await applyAutostash(this.context(worktree), autostash) : [];
    return { status: RebaseStatus.ABORTED, newHead: origHead, output };
  }

  /**
   * git's `require_clean_work_tree(<action>)` on this command's working copy, without
   * rebasing: the refusal (`cannot <action>: You have unstaged changes.` ...), or undefined
   * when the tree is clean or HEAD is unborn. `git pull --rebase` checks it before fetching,
   * as `pull with rebase`.
   */
  async checkCleanWorkTree(action = "rebase"): Promise<RebaseResult | undefined> {
    const headId = (await this.refsStore.resolve("HEAD").catch(() => undefined))?.objectId;
    if (!headId) return undefined;
    return this.uncleanWorktree(headId, this.worktreeAccess, action);
  }

  /** Refuses as git's require_clean_work_tree: unstaged, then staged changes. */
  private async uncleanWorktree(
    headId: ObjectId,
    worktree: Worktree | undefined,
    action = "rebase",
    /** "Please commit or stash them." after the refusal */
    hint = true,
    /** git's has_unstaged_changes: staged changes do not count */
    unstagedOnly = false,
  ): Promise<RebaseResult | undefined> {
    const { index, unmerged } = await readIndex(this.staging);
    const headTree = await flatTree(this.trees, await this.commits.getTree(headId));
    // has_uncommitted_changes: an unborn index (no index file) has none
    const staged = (await isIndexUnborn(this.staging)) ? [] : indexChanges(index, headTree);
    const unstaged: string[] = [...unmerged];
    if (worktree) {
      const trust = worktreeModeTrust(this.workingCopy, worktree);
      const indexTime = this.staging.getUpdateTime();
      // every tracked file is checked (git's refresh_index); several at a time, as git's
      // preload-index stats in parallel, the results kept in index order
      // diff-files passes over a skip-worktree entry, and an assume-unchanged one matches
      // whatever its file holds (ie_match_stat honours CE_VALID)
      const entries = [...index].filter(([, e]) => {
        const flags = e as { assumeValid?: boolean; skipWorktree?: boolean };
        return !flags.assumeValid && !flags.skipWorktree;
      });
      for (let k = 0; k < entries.length; k += WORKTREE_CHECK_BATCH) {
        const batch = entries.slice(k, k + WORKTREE_CHECK_BATCH);
        const modified = await Promise.all(
          batch.map(([path, entry]) => worktreeModified(worktree, path, entry, trust, indexTime)),
        );
        // a deleted file is an unstaged change too
        batch.forEach(([path], j) => {
          if (modified[j]) unstaged.push(path);
        });
      }
    }
    if (unstagedOnly && unstaged.length === 0) return undefined;
    if (staged.length === 0 && unstaged.length === 0) return undefined;
    const lines = [`error: cannot ${action}: You have unstaged changes.`];
    if (unstaged.length === 0)
      lines[0] = `error: cannot ${action}: Your index contains uncommitted changes.`;
    else if (staged.length > 0)
      lines.push("error: additionally, your index contains uncommitted changes.");
    if (hint) lines.push("error: Please commit or stash them.");
    return {
      status: RebaseStatus.UNCOMMITTED_CHANGES,
      uncommittedChanges: [...new Set([...unstaged, ...staged])].sort(),
      message: lines.join("\n"),
    };
  }

  /** A commit made on the detached HEAD, logged `rebase (<step>): <subject>`. */
  private async commitOnto(
    state: OperationState,
    parents: ObjectId[],
    tree: ObjectId,
    picked: PersonIdent,
    message: string,
    /** The step (`pick`), or the whole reflog action */
    step: string | { action: string },
    /**
     * A `git commit` run (sequencer.c `run_git_commit`) with its hooks, `message` its
     * template: post-commit is left to the caller (post-rewrite follows it for an amend)
     */
    gitCommit?: GitCommitHookRun,
  ): Promise<ObjectId> {
    // git's try_to_commit: reset_ident_date() first, so each pick is committed (and its
    // reflog line written) at its own time
    this.resetClock();
    // the pick keeps its author; the committer is resolved as git's git_committer_info
    let author = picked;
    let committer = this.committer ?? this.resolveCommitter();
    // git's try_to_commit: --ignore-date dates the author now (the clock, local offset),
    // --committer-date-is-author-date gives the committer the author's date
    if (await state.exists(`${DIR}/ignore_date`)) {
      const now = this.clock();
      author = { ...author, timestamp: now, tzOffset: localTimezoneOffset(now) };
    }
    if (await state.exists(`${DIR}/cdate_is_adate`)) {
      committer = { ...committer, timestamp: author.timestamp, tzOffset: author.tzOffset };
    }
    const hooked = gitCommit
      ? cleanupMessage(
          await gitCommitMessageHooks(this.hooks, state, message, gitCommit, (text) =>
            gitCommit.editor ? this.modifyMessage(text) : text,
          ),
          commentPrefixOf(this.workingCopy),
        )
      : await sequencerPrepareMessage(this.hooks, state, message);
    // commit_tree signs: when it cannot, git's failure (each step says what follows)
    const id = await this.commits.store(
      await this.signedRebaseCommit(state, { tree, parents, author, committer, message: hooked }),
    );
    const action =
      typeof step === "string"
        ? reflogMessages.rebaseStep(this.reflogAction("rebase"), step)
        : step.action;
    const log = this.reflogLine(reflogMessages.pick(action, hooked), this.committer);
    const refs = this.refsStore;
    if (refsWatched(refs)) {
      // update_head_with_reflog: HEAD expecting the commit it is at (detached while
      // rebasing), as the reference-transaction hook hears it
      const current = (await refs.resolve("HEAD").catch(() => undefined))?.objectId;
      await updateHeadExpecting(refs, id, current, log);
    } else {
      // no hook to hear an old value: one batch through HEAD to its branch, unchecked
      await updateHeadExpecting(refs, id, undefined, log);
    }
    if (!gitCommit) await sequencerPostCommit(this.hooks);
    return id;
  }

  /**
   * `name` set to `id` as git's `refs_update_ref(..., name, id, old, REF_NO_DEREF)`: one
   * transaction expecting `old` (unchecked when undefined), as the reference-transaction hook
   * sees it; a store that cannot batch the ref sets it plainly.
   */
  private async setRefExpecting(
    name: string,
    id: ObjectId,
    old: ObjectId | undefined,
    log: RefLogOptions | undefined,
  ): Promise<void> {
    if (old === undefined) {
      await this.refsStore.set(name, id, log);
      return;
    }
    const result = await this.refsStore.batch([{ name, old, new: id, noDeref: true }], log);
    if (result.ok) return;
    if (result.rejected.every((r) => r.reason === "unsupported" || r.reason === "invalid-name")) {
      await this.refsStore.set(name, id, log);
      return;
    }
    throw new Error(
      `cannot lock ref '${name}': ${result.rejected.map((r) => `${r.name}: ${r.reason}`).join(", ")}`,
    );
  }

  /** HEAD detached at upstream: `rebase (start): checkout <upstream as given>`. */
  private startLog(): RefLogOptions {
    const onto = this.runOntoName ?? this.upstreamCommitName ?? this.upstreamCommit ?? "";
    return this.reflogLine(
      reflogMessages.rebaseStart(this.reflogAction("rebase"), onto),
      this.committer,
    );
  }

  /**
   * The branch rebased moves to `id` and HEAD is attached to it again, logged as git's
   * move_to_original_branch: `rebase (finish): <branch> onto <onto>` for the branch,
   * `rebase (finish): returning to <branch>` for HEAD; an abort logs both
   * `rebase (abort): returning to <branch>`. A detached rebase leaves HEAD where it is.
   */
  private async finishBranch(
    headName: string,
    id: ObjectId,
    onto: ObjectId | undefined,
    abort = false,
    /** The value the branch is expected at (pick_commits' `orig-head`), shown to the hook */
    old?: ObjectId,
  ): Promise<void> {
    const action = this.reflogAction("rebase");
    if (headName.startsWith("refs/")) {
      const headLog = this.reflogLine(
        abort
          ? reflogMessages.rebaseAbort(action, headName)
          : reflogMessages.rebaseFinishHead(action, headName),
        this.committer,
      );
      const branchLog = abort
        ? headLog
        : this.reflogLine(
            reflogMessages.rebaseFinishBranch(action, headName, onto ?? id),
            this.committer,
          );
      await this.setRefExpecting(headName, id, old, branchLog);
      await this.refsStore.setSymbolic("HEAD", headName, headLog);
    } else {
      // git's abort of a detached rebase: HEAD back at orig-head ("rebase (abort): returning
      // to <id>"); a finished one stays where the picks left it
      const log = abort
        ? this.reflogLine(reflogMessages.rebaseAbort(action, id), this.committer)
        : undefined;
      await this.refsStore.set("HEAD", id, log);
    }
  }

  /** `git-rebase-todo` read and its names resolved (read_populate_todo). */
  private async loadTodo(state: OperationState): Promise<{ items: TodoItem[]; errors: string[] }> {
    const fixupOkay = await state.exists(`${DIR}/done`);
    const parsed = parseTodo(
      (await state.read(`${DIR}/git-rebase-todo`)) ?? "",
      commentPrefixOf(this.workingCopy),
      fixupOkay,
    );
    return this.resolveTodo(parsed.items, { fixupOkay });
  }

  /**
   * The commit names of parsed todo items resolved (git's repo_get_oid in parse_insn_line),
   * the lines git refuses made invalid: names that resolve to no commit, merges where a pick
   * cannot take one; then todo_list_parse_insn_buffer's check of a fixup with no commit
   * before it (a line that failed is none). The errors in line order.
   */
  private async resolveTodo(
    items: TodoItem[],
    options: {
      /**
       * The abbreviations of the commits the list was made of (as written for the editor): a
       * name that starts with one of them is that commit, without a look at the store
       */
      known?: Map<ObjectId, string>;
      /** `rebase-merge/done` exists: a fixup or squash may start the list */
      fixupOkay?: boolean;
    } = {},
  ): Promise<{ items: TodoItem[]; errors: string[]; warnings: string[] }> {
    const errors: string[] = [];
    const { objects: resolved, warnings } = await this.resolveObjectNames(
      items.filter(takesCommit).map((item) => item.id),
      options.known,
    );
    let fixupOkay = options.fixupOkay ?? false;
    for (const [k, item] of items.entries()) {
      // parseTodo's check of a fixup made again below, once the names are resolved
      if (!item.invalid) delete item.errors;
      if (takesCommit(item)) {
        const name = item.id;
        const named = resolved.get(name);
        const fail = (lines: string[]) => {
          item.errors = [...lines, `error: invalid line ${k + 1}: ${item.line ?? ""}`];
          item.invalid = true;
          item.rest = item.line ?? "";
          item.action = RebaseAction.COMMENT;
          item.id = "";
        };
        // lookup_commit_reference: tags peeled; another object refused with git's line
        const peeled = named?.commit
          ? { id: named.id, type: "commit" }
          : named
            ? await this.revisionResolver().peelTags(named.id)
            : undefined;
        const id = peeled?.type === "commit" ? peeled.id : undefined;
        if (!named) fail([`error: could not parse '${name}'`]);
        else if (!id) {
          fail(peeled?.type ? [`error: object ${named.id} is a ${peeled.type}, not a commit`] : []);
        } else {
          item.id = id;
          const parents = (await this.loadCommit(id))?.parents ?? [];
          if (parents.length > 1 && isPickLike(item.action)) fail(mergeCommitErrors(item.action));
        }
      }
      if (fixupOkay) {
        // nothing to check
      } else if (isFixup(item.action) && !item.invalid) {
        item.errors = [`error: cannot '${item.action}' without a previous commit`];
      } else if (!isNoop(item)) fixupOkay = true;
      if (item.errors) errors.push(...item.errors);
    }
    return { items, errors, warnings };
  }

  /** Commit names resolved at once (see {@link resolveObjectNames}), tags peeled. */
  private async resolveCommitNames(
    names: string[],
    known?: Map<ObjectId, string>,
  ): Promise<Map<string, ObjectId | undefined>> {
    const { objects } = await this.resolveObjectNames(names, known);
    const out = new Map<string, ObjectId | undefined>();
    for (const [name, named] of objects) {
      out.set(name, !named ? undefined : named.commit ? named.id : await this.commitOf(named.id));
    }
    return out;
  }

  /**
   * The objects todo names stand for, resolved at once as git's repo_get_oid (get_oid_1)
   * resolves each: a full id the store holds is that object; a ref by git's rules
   * (get_oid_basic) before an abbreviation, with git's `warning: refname '<name>' is
   * ambiguous.` when the abbreviation names one object as well (the refs listed once, a
   * ref looked up only for a name some ref could have); an abbreviation as long as one of
   * `known` that starts the same is that commit (unique in the store, as it was written);
   * the other abbreviations looked up in the store together (one listing of its ids where
   * it cannot list by prefix), a prefix of several objects refused as git's get_short_oid
   * refuses it (unless core.disambiguate tells them apart). `commit` marks the ids known to
   * be commits.
   */
  private async resolveObjectNames(
    names: string[],
    known?: Map<ObjectId, string>,
  ): Promise<{
    objects: Map<string, { id: ObjectId; commit?: boolean } | undefined>;
    warnings: string[];
  }> {
    const objects = new Map<string, { id: ObjectId; commit?: boolean } | undefined>();
    const warnings: string[] = [];
    const pending: string[] = [];
    const viaRef: string[] = [];
    let refNames: Set<string> | undefined | null = null;
    for (const name of new Set(names)) {
      if (!/^[0-9a-f]{4,39}$/i.test(name)) {
        objects.set(name, await this.objectNamed(name));
        continue;
      }
      if (refNames === null) refNames = await this.refShortNames();
      if (!refNames || refNames.has(name)) {
        const ids = await this.refsNamed(name, false);
        if (ids[0]) {
          objects.set(name, { id: ids[0] });
          if (ids.length > 1) warnings.push(`warning: refname '${name}' is ambiguous.`);
          else viaRef.push(name);
          continue;
        }
      }
      const fast = known ? knownPrefix(name.toLowerCase(), known) : undefined;
      if (fast) objects.set(name, { id: fast, commit: true });
      else pending.push(name);
    }
    if (pending.length === 0 && viaRef.length === 0) return { objects, warnings };
    const candidates = await this.objectsWithPrefixes(
      [...pending, ...viaRef].map((name) => name.toLowerCase()),
    );
    // get_oid_basic: a ref that an abbreviation of one object (get_short_oid, quietly, no
    // hint) shares
    for (const name of viaRef) {
      if (candidates?.get(name.toLowerCase())?.length === 1) {
        warnings.push(`warning: refname '${name}' is ambiguous.`);
      }
    }
    for (const name of pending) {
      const found = candidates?.get(name.toLowerCase());
      if (!found) {
        const id = await this.commitNamed(name);
        objects.set(name, id ? { id, commit: true } : undefined);
      } else if (found.length === 0) objects.set(name, undefined);
      else if (found.length === 1) objects.set(name, { id: found[0] as ObjectId });
      else {
        // ambiguous: only core.disambiguate can pick one (the revision resolver applies it)
        const id = await this.resolveRevision(name).catch(() => undefined);
        objects.set(name, id ? { id } : undefined);
      }
    }
    return { objects, warnings };
  }

  /**
   * A name that is no abbreviation, as get_oid_basic resolves it: a full id the store holds
   * (of any object), else a ref by git's rules; undefined if neither.
   */
  private async objectNamed(name: string): Promise<{ id: ObjectId; commit?: boolean } | undefined> {
    if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(name)) {
      const id = name.toLowerCase();
      if (await this.commits.has(id).catch(() => false)) return { id, commit: true };
      if (await this.revisionResolver().objectType(id)) return { id };
    }
    const ids = await this.refsNamed(name, true);
    return ids[0] ? { id: ids[0] } : undefined;
  }

  /**
   * The objects of the refs a name stands for by git's ref_rev_parse_rules (as written,
   * under refs/, a tag, a branch, a remote, a remote's HEAD), in that order; the name as
   * written only with `asWritten` (a lowercase abbreviation is no root ref).
   */
  private async refsNamed(name: string, asWritten: boolean): Promise<ObjectId[]> {
    const out: ObjectId[] = [];
    const candidates = [
      ...(asWritten ? [name] : []),
      `refs/${name}`,
      `refs/tags/${name}`,
      `refs/heads/${name}`,
      `refs/remotes/${name}`,
      `refs/remotes/${name}/HEAD`,
    ];
    for (const candidate of candidates) {
      const ref = await this.refsStore.resolve(candidate).catch(() => undefined);
      if (ref?.objectId) out.push(ref.objectId);
    }
    return out;
  }

  /**
   * The names refs/ refs answer to under git's rules (each without `refs/`, `refs/tags/`,
   * `refs/heads/`, `refs/remotes/`, and a remote's `HEAD`), from one listing; undefined
   * where the refs cannot be listed.
   */
  private async refShortNames(): Promise<Set<string> | undefined> {
    const names = new Set<string>();
    try {
      for await (const entry of this.refsStore.list("refs/")) {
        const full = entry.name;
        names.add(full.slice("refs/".length));
        for (const prefix of ["refs/tags/", "refs/heads/", "refs/remotes/"]) {
          if (full.startsWith(prefix)) names.add(full.slice(prefix.length));
        }
        if (full.startsWith("refs/remotes/") && full.endsWith("/HEAD")) {
          names.add(full.slice("refs/remotes/".length, -"/HEAD".length));
        }
      }
    } catch {
      return undefined;
    }
    return names;
  }

  /** The commit an object is (a tag peeled, as lookup_commit_reference), else undefined. */
  private async commitOf(id: ObjectId): Promise<ObjectId | undefined> {
    const peeled = await this.peelToCommit(id);
    return (await this.commits.has(peeled).catch(() => false)) ? peeled : undefined;
  }

  /**
   * The stored ids starting with each lowercase prefix: by prefix where the store can list
   * so, else one listing of every id for all of them; undefined without an object store.
   */
  private async objectsWithPrefixes(
    prefixes: string[],
  ): Promise<Map<string, ObjectId[]> | undefined> {
    const objects = this.workingCopy.history?.objects;
    if (!objects) return undefined;
    const found = new Map(prefixes.map((prefix) => [prefix, new Set<ObjectId>()]));
    try {
      if (objects.listPrefix) {
        for (const [prefix, ids] of found) {
          for await (const id of listObjectsWithPrefix(objects, prefix)) ids.add(id);
        }
      } else {
        const lengths = [...new Set(prefixes.map((prefix) => prefix.length))];
        for await (const id of objects.list()) {
          for (const length of lengths) found.get(id.slice(0, length))?.add(id);
        }
      }
    } catch {
      return undefined;
    }
    return new Map([...found].map(([prefix, ids]) => [prefix, [...ids]]));
  }

  /** A commit by name: an id (abbreviated), a ref, a branch, a tag; undefined if none. */
  private async commitNamed(name: string): Promise<ObjectId | undefined> {
    if (/^[0-9a-f]{4,64}$/i.test(name)) {
      try {
        return await expandCommitId(
          {
            commits: this.commits,
            refs: this.refsStore,
            state: new OperationState(this.workingCopy.checkout, this.refsStore),
          },
          name.toLowerCase(),
        );
      } catch {
        // not an abbreviation of one commit: maybe a ref
      }
    }
    return this.refNamed(name);
  }

  /** A commit by ref name (as given, under refs/, a tag, a branch); undefined if none. */
  private async refNamed(name: string): Promise<ObjectId | undefined> {
    for (const candidate of [name, `refs/${name}`, `refs/tags/${name}`, `refs/heads/${name}`]) {
      const ref = await this.refsStore.resolve(candidate).catch(() => undefined);
      if (ref?.objectId) {
        const id = await this.peelToCommit(ref.objectId);
        if (await this.commits.has(id).catch(() => false)) return id;
      }
    }
    return undefined;
  }

  /**
   * An `--autosquash` target that is one word (todo_list_rearrange_squash's
   * lookup_commit_reference_by_name, whose commit counts only when it is in the list): the
   * list's own commits matched by id first; a hex word no commit of the list starts with can
   * only name one of them as a ref.
   */
  private async autosquashTarget(
    name: string,
    known: Map<ObjectId, string>,
  ): Promise<ObjectId | undefined> {
    if (!/^[0-9a-f]{4,64}$/i.test(name)) return this.commitNamed(name);
    const lower = name.toLowerCase();
    if (lower.length >= 40) return known.has(lower) ? lower : this.refNamed(name);
    const fast = knownPrefix(lower, known);
    if (fast) return fast;
    for (const id of known.keys()) {
      // lookup_commit_reference_by_name: an abbreviation read as a committish
      if (id.startsWith(lower)) return this.commitNamed(name);
    }
    return this.refNamed(name);
  }

  /** is_original_commit_empty: the commit changes nothing against its parent (or none). */
  private async originallyEmpty(id: ObjectId): Promise<boolean> {
    const commit = await this.loadCommit(id);
    if (!commit) return false;
    const parentTree = commit.parents[0]
      ? (await this.loadCommit(commit.parents[0]))?.tree
      : this.objectFormat.emptyTreeId;
    return commit.tree === parentTree;
  }

  /** rebase.missingCommitsCheck (ignore, warn, error; anything else warned about). */
  private missingCommitsCheckLevel(output: string[]): "ignore" | "warn" | "error" {
    const value = configValue(this.workingCopy, "rebase.missingCommitsCheck");
    if (value === undefined || value.toLowerCase() === "ignore") return "ignore";
    if (value.toLowerCase() === "warn") return "warn";
    if (value.toLowerCase() === "error") return "error";
    output.push(
      `warning: unrecognized setting ${value} for option rebase.missingCommitsCheck. Ignoring.`,
    );
    return "ignore";
  }

  /**
   * rebase-interactive.c's todo_list_check: the commits of the list before editing that the
   * edited one dropped (newer to older), with git's warning; nothing when none or ignored.
   */
  private async missingCommits(
    before: TodoItem[],
    after: TodoItem[],
    level: "ignore" | "warn" | "error",
  ): Promise<string[]> {
    if (level === "ignore") return [];
    const seen = new Set<ObjectId>();
    for (const item of after) if (takesCommit(item)) seen.add(item.id);
    const missing: string[] = [];
    for (let i = before.length - 1; i >= 0; i--) {
      const item = before[i] as TodoItem;
      if (!takesCommit(item) || seen.has(item.id)) continue;
      missing.push(` - ${await this.abbreviateObjectId(item.id)} ${item.rest ?? ""}`);
      seen.add(item.id);
    }
    if (missing.length === 0) return [];
    return [
      "Warning: some commits may have been dropped accidentally.",
      "Dropped commits (newer to older):",
      ...missing,
      'To avoid this message, use "drop" to explicitly remove a commit.',
      "",
      "Use 'git config rebase.missingCommitsCheck' to change the level of warnings.",
      "The possible behaviours are: ignore, warn, error.",
      "",
      ...EDIT_TODO_ADVICE,
    ];
  }

  /** The abbreviated ids of the list's commits (TODO_LIST_SHORTEN_IDS), in one batch. */
  private async shortIds(items: TodoItem[]): Promise<Map<ObjectId, string>> {
    const ids = [...new Set(items.filter(takesCommit).map((item) => item.id))];
    const lengths = await this.idAbbreviator().lengths(ids);
    return new Map(ids.map((id) => [id, id.slice(0, lengths.get(id) ?? 7)]));
  }

  /**
   * The sequence editor program git would launch (`git_sequence_editor`):
   * `$GIT_SEQUENCE_EDITOR`, `sequence.editor`, then git's editor (`$GIT_EDITOR`,
   * `core.editor`, `$VISUAL` unless the terminal is dumb, `$EDITOR`); undefined where only the
   * build's default editor is left (a library never starts an interactive `vi` on its own).
   */
  private sequenceEditorProgram(): string | undefined {
    const programs = hostEnvironmentOf(this.workingCopy)?.programVariables ?? {};
    const config = RemoteConfigStore.from(this.workingCopy);
    const sequence = programs.GIT_SEQUENCE_EDITOR ?? config.value("sequence.editor");
    if (sequence !== undefined) return sequence;
    const dumb = programs.TERM === undefined || programs.TERM === "dumb";
    let editor = programs.GIT_EDITOR ?? config.value("core.editor");
    if (editor === undefined && !dumb) editor = programs.VISUAL;
    return editor ?? programs.EDITOR;
  }

  /**
   * launch_sequence_editor without an interactive handler's `editTodo`: the program of
   * {@link sequenceEditorProgram} edits `rebase-merge/git-rebase-todo` (already holding
   * `text`) through the host's hook runner, as git's `launch_specified_editor` runs it (`:`
   * edits nothing); the file's new content, or undefined when no program runs (no program,
   * no runner). A failing program throws git's "there was a problem with the editor".
   */
  private async runSequenceEditorProgram(text: string): Promise<string | undefined> {
    const program = this.sequenceEditorProgram();
    if (program === undefined || program === ":") return undefined;
    const todo = `${DIR}/git-rebase-todo`;
    const state = new OperationState(this.workingCopy.checkout, this.refsStore);
    await state.write(todo, text);
    const path = await this.hooks.gitPath(todo);
    const run = await this.hooks.runShellCommand("sequence-editor", program, [path]);
    if (!run) return undefined;
    // launch_specified_editor's error (2.43's wording, capitalised with a period)
    if (run.exitCode !== 0)
      throw new EditorProgramFailure(
        (this.compatibility ?? this.hooks.compatibility) === "2.43"
          ? `error: There was a problem with the editor '${program}'.`
          : `error: there was a problem with the editor '${program}'`,
      );
    return (await state.read(todo)) ?? "";
  }

  /**
   * launch_sequence_editor: the interactive handler edits the list (editTodo, then the
   * steps of prepareSteps); without one the list is kept.
   */
  private async runSequenceEditor(
    text: string,
    /** The abbreviations the list was written with (see {@link resolveCommitNames}) */
    known?: Map<ObjectId, string>,
  ): Promise<string> {
    const handler = this.interactiveHandler;
    let out = text;
    if (handler?.editTodo) out = await handler.editTodo(out);
    else out = (await this.runSequenceEditorProgram(out)) ?? out;
    if (handler?.prepareSteps) {
      const comment = commentPrefixOf(this.workingCopy);
      const items = parseTodo(stripspace(out, comment), comment).items.filter(
        (item) => item.action !== RebaseAction.COMMENT,
      );
      const ids = await this.resolveCommitNames(
        items.filter(takesCommit).map((item) => item.id),
        known,
      );
      const steps: RebaseTodoLine[] = [];
      for (const item of items) {
        if (takesCommit(item)) {
          const id = ids.get(item.id);
          steps.push({
            action: item.action,
            commit: item.id,
            shortMessage: subjectOf((id ? await this.loadCommit(id) : undefined)?.message ?? ""),
            ...(item.replaceMessage ? { fixupFlag: "C" as const } : {}),
            ...(item.editMessage && item.action === RebaseAction.FIXUP
              ? { fixupFlag: "c" as const }
              : {}),
          });
        } else
          steps.push({
            action: item.action,
            commit: "",
            shortMessage: "",
            argument: item.rest ?? "",
          });
      }
      try {
        handler.prepareSteps(steps);
      } catch (error) {
        throw new HandlerFailure("prepareSteps", error);
      }
      out = "";
      for (const step of steps) {
        if (step.action === RebaseAction.COMMENT) continue;
        if (!step.commit) {
          out += `${step.action}${step.argument ? ` ${step.argument}` : ""}\n`;
          continue;
        }
        const original = items.find(
          (item) =>
            takesCommit(item) &&
            (item.id.startsWith(step.commit) || step.commit.startsWith(item.id)),
        );
        const flag = step.fixupFlag ? ` -${step.fixupFlag}` : "";
        const rest = original?.rest ?? (step.shortMessage ? `# ${step.shortMessage}` : "");
        out += `${step.action}${flag} ${step.commit}${rest ? ` ${rest}` : ""}\n`;
      }
    }
    return out;
  }

  /**
   * `git rebase --edit-todo` (edit_todo_file): the rest of the list edited by the
   * interactive handler (git's help for an ongoing rebase after it), checked as git checks
   * it, written back with the full ids.
   */
  private async editTodo(state: OperationState): Promise<RebaseResult> {
    if (!(await this.inProgress(state))) throw new NoRebaseInProgressError();
    const comment = commentPrefixOf(this.workingCopy);
    const abbreviate = configBool(this.workingCopy, "rebase.abbreviateCommands", false);
    const output: string[] = [];
    const current = stripspace((await state.read(`${DIR}/git-rebase-todo`)) ?? "", comment);
    const fixupOkay = await state.exists(`${DIR}/done`);
    const old = await this.resolveTodo(parseTodo(current, comment, fixupOkay).items, {
      fixupOkay,
    });
    const incorrect = old.errors.length > 0 || (await state.exists(`${DIR}/dropped`));
    const level = this.missingCommitsCheckLevel(output);
    const help = todoHelp(countTodoCommands(old.items), comment, undefined, level === "error");
    const shorts = await this.shortIds(old.items);
    const text = `${formatTodo(old.items, { abbreviate, idOf: (id) => shorts.get(id) ?? id })}${help}`;
    await state.write(`${DIR}/git-rebase-todo`, text);
    if (!incorrect) {
      await state.write(
        `${DIR}/git-rebase-todo.backup`,
        `${formatTodo(old.items, { abbreviate })}${help}`,
      );
    }
    let edited: string;
    try {
      edited = await this.runSequenceEditor(text, shorts);
    } catch (error) {
      // edit_todo_list's -2: the list stays as written for the editor
      return { status: RebaseStatus.FAILED, message: sequenceEditorFailure(error), output };
    }
    await state.write(`${DIR}/git-rebase-todo`, edited);
    // the names read back against the list as it was before the edit
    const parsed = await this.resolveTodo(
      parseTodo(stripspace(edited, comment), comment, fixupOkay).items,
      { known: shorts, fixupOkay },
    );
    output.push(...parsed.warnings);
    if (parsed.errors.length > 0) {
      return {
        status: RebaseStatus.FAILED,
        message: [...parsed.errors, ...EDIT_TODO_ADVICE].join("\n"),
        output,
      };
    }
    let reference = old.items;
    if (incorrect) {
      reference = (
        await this.resolveTodo(
          parseTodo((await state.read(`${DIR}/git-rebase-todo.backup`)) ?? "", comment).items,
        )
      ).items;
    }
    const missing = await this.missingCommits(reference, parsed.items, level);
    if (missing.length > 0 && level === "error") {
      await state.write(`${DIR}/dropped`, "");
      return { status: RebaseStatus.FAILED, message: missing.join("\n"), output };
    }
    output.push(...missing);
    // edit_todo_list unlinks it only when `incorrect` is positive: the list read before the
    // edit parsed (todo_list_parse_insn_buffer's -1 or'ed with the file's 1 stays negative)
    if (incorrect && old.errors.length === 0) await state.remove(`${DIR}/dropped`);
    await this.filterUpdateRefs(state, parsed.items);
    await state.write(
      `${DIR}/git-rebase-todo`,
      formatTodo(
        parsed.items.map(({ line: _, ...item }) => item as TodoItem),
        { abbreviate },
      ),
    );
    return { status: RebaseStatus.OK, output };
  }

  /** `rebase-merge/update-refs`: ref, its value at the start, the value to give it. */
  private async readUpdateRefs(state: OperationState): Promise<UpdateRefRecord[]> {
    const lines = ((await state.read(`${DIR}/update-refs`)) ?? "").split("\n");
    const out: UpdateRefRecord[] = [];
    for (let k = 0; k + 2 < lines.length; k += 3) {
      out.push({
        ref: lines[k] as string,
        before: lines[k + 1] as string,
        after: lines[k + 2] as string,
      });
    }
    return out;
  }

  /** write_update_refs_state: the records sorted by ref; no file when there are none. */
  private async writeUpdateRefs(state: OperationState, records: UpdateRefRecord[]): Promise<void> {
    if (records.length === 0) {
      await state.remove(`${DIR}/update-refs`);
      return;
    }
    const sorted = [...records].sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
    await state.write(
      `${DIR}/update-refs`,
      sorted.map((r) => `${r.ref}\n${r.before}\n${r.after}\n`).join(""),
    );
  }

  /**
   * todo_list_add_update_ref_commands (`--update-refs`): after each command with a commit,
   * an `update-ref <branch>` for each other branch at that commit (the last in name order
   * first, as git's decorations list them); a branch checked out in another worktree gets a
   * comment instead. The records written to `rebase-merge/update-refs`.
   */
  private async addUpdateRefCommands(
    state: OperationState,
    items: TodoItem[],
    comment: string,
  ): Promise<TodoItem[]> {
    const headRef = await this.refsStore.get("HEAD");
    const current = headRef && isSymbolicRef(headRef) ? headRef.target : undefined;
    const branches = new Map<ObjectId, string[]>();
    const names: string[] = [];
    for await (const ref of this.refsStore.list("refs/heads/")) {
      if (ref.name.startsWith("refs/heads/")) names.push(ref.name);
    }
    names.sort();
    const values = new Map<string, ObjectId>();
    for (const name of names) {
      const value = (await this.refsStore.resolve(name).catch(() => undefined))?.objectId;
      if (!value) continue;
      values.set(name, value);
      const id = await this.peelToCommit(value);
      branches.set(id, [name, ...(branches.get(id) ?? [])]);
    }
    const checkedOut = new Map<string, string>();
    const worktrees = this.workingCopy.worktrees;
    if (worktrees) {
      for (const wt of await worktrees.list().catch(() => [])) {
        for (const name of names) {
          if (!checkedOut.has(name) && usesBranch(wt, name)) checkedOut.set(name, wt.path);
        }
      }
    }
    const records: UpdateRefRecord[] = [];
    const out: TodoItem[] = [];
    for (const item of items) {
      out.push(item);
      if (!item.id || item.action === RebaseAction.COMMENT) continue;
      for (const name of branches.get(item.id) ?? []) {
        if (name === current) continue;
        const path = checkedOut.get(name);
        if (path !== undefined) {
          out.push({
            action: RebaseAction.COMMENT,
            id: "",
            rest: `${comment} Ref ${name} checked out at '${path}'`,
            blankAfter: true,
          });
        } else {
          out.push({ action: RebaseAction.UPDATE_REF, id: "", rest: name, blankAfter: true });
          if (!records.some((r) => r.ref === name)) {
            records.push({
              ref: name,
              before: values.get(name) ?? this.objectFormat.nullId,
              after: this.objectFormat.nullId,
            });
          }
        }
      }
    }
    await this.writeUpdateRefs(state, records);
    return out;
  }

  /**
   * todo_list_filter_update_refs: the records of refs the edited list no longer updates (and
   * not updated yet) dropped, the refs it newly names added.
   */
  private async filterUpdateRefs(state: OperationState, items: TodoItem[]): Promise<void> {
    const records = await this.readUpdateRefs(state);
    const named = items
      .filter((item) => item.action === RebaseAction.UPDATE_REF && !item.invalid)
      .map((item) => item.rest ?? "");
    let updated = false;
    const kept = records.filter((r) => {
      const keep = r.after !== this.objectFormat.nullId || named.includes(r.ref);
      if (!keep) updated = true;
      return keep;
    });
    for (const ref of named) {
      if (!kept.some((r) => r.ref === ref)) {
        const value = (await this.refsStore.resolve(ref).catch(() => undefined))?.objectId;
        kept.push({
          ref,
          before: value ?? this.objectFormat.nullId,
          after: this.objectFormat.nullId,
        });
        updated = true;
      }
    }
    if (updated) await this.writeUpdateRefs(state, kept);
  }

  /** do_update_ref: the ref's record takes HEAD. */
  private async updateRefRecord(state: OperationState, ref: string): Promise<void> {
    const records = await this.readUpdateRefs(state);
    const head = await this.resolveHead();
    for (const record of records) {
      if (record.ref === ref) {
        record.after = head;
        break;
      }
    }
    await this.writeUpdateRefs(state, records);
  }

  /**
   * do_update_refs: each recorded ref moved to its new value if it still has its old one
   * (`rewritten during rebase`), with git's `Updated the following refs with --update-refs:`.
   */
  private async doUpdateRefs(state: OperationState, output: string[]): Promise<void> {
    const records = await this.readUpdateRefs(state);
    const updated: string[] = [];
    const failed: string[] = [];
    for (const record of records) {
      const value = (await this.refsStore.resolve(record.ref).catch(() => undefined))?.objectId;
      if (
        (value ?? this.objectFormat.nullId) !== record.before ||
        record.after === this.objectFormat.nullId
      ) {
        failed.push(record.ref);
        continue;
      }
      await this.refsStore.set(
        record.ref,
        record.after,
        this.reflogLine("rewritten during rebase", this.committer),
      );
      updated.push(record.ref);
    }
    if (updated.length + failed.length === 0) return;
    output.push("Updated the following refs with --update-refs:", ...updated.map((r) => `\t${r}`));
    if (failed.length > 0) {
      output.push(
        "Failed to update the following refs with --update-refs:",
        ...failed.map((r) => `\t${r}`),
      );
    }
  }

  /**
   * The text after a plain pick's id: {@link instructionText}, except that git 2.43's
   * sequencer_make_script takes the format as it is (default `%s`, no `# ` added; its
   * rebase-merges lines have it).
   */
  private pickText(id: ObjectId): Promise<string> {
    return this.instructionText(id, (this.compatibility ?? this.hooks.compatibility) !== "2.43");
  }

  /**
   * The text after a pick's id, as git 2.5x's sequencer_make_script writes it: the commit
   * through `rebase.instructionFormat` (default `# %s`; a format that does not start with
   * `#` gets `# ` before it; `hashed` false: neither), `%h` unabbreviated (its pretty
   * context has abbrev 0), trailing blanks dropped.
   */
  private async instructionText(id: ObjectId, hashed = true): Promise<string> {
    let format = configValue(this.workingCopy, "rebase.instructionFormat") ?? "";
    if (format === "") format = hashed ? "# %s" : "%s";
    if (hashed && !format.startsWith("#")) format = `# ${format}`;
    if (format === "# %s" || format === "%s") {
      let subject = this.subjects.get(id);
      if (subject === undefined) {
        subject = subjectOf((await this.commits.load(id))?.message ?? "");
        this.subjects.set(id, subject);
      }
      return format === "%s" ? subject : `# ${subject}`;
    }
    const commit = await this.commits.load(id);
    if (!commit) return format;
    // %d and friends: the refs decorate the commits (load_ref_decorations, no filter)
    if (this.decorations === undefined && /%[-+ ]?(?:[dD]|\(decorate)/.test(format)) {
      this.decorations = await this.refDecorations();
    }
    // the list goes through the todo editing's stripspace: no trailing blanks
    const text = await formatCommitPretty(format, commit, id, {
      now: this.clock(),
      ...(this.decorations ? { decorations: this.decorations } : {}),
      ...(format.includes("%(trailers") ? { trailers: trailerConfigOf(this.workingCopy) } : {}),
      ...(format.includes("%(describe") ? { describe: this.describer() } : {}),
      ...(format.includes("%G") ? { signature: () => this.instructionSignature(id) } : {}),
    });
    return text.replace(/[ \t]+$/, "");
  }

  /**
   * The `%G` placeholders of rebase.instructionFormat: the commit's signature checked through
   * the host's verifier (pretty.c's check_commit_signature, as log's), the check's own error
   * lines on stderr with the rebase's other messages.
   */
  private async instructionSignature(id: ObjectId): Promise<SignatureCheck> {
    const bytes = await readStoredObjectBytes(this._workingCopy, id);
    if (!bytes) return { result: "N", trustLevel: "undefined", failed: true, messages: [] };
    const cwd = await this.hostWorkingDir();
    const check = await verifyCommitBytes(this._workingCopy, bytes, {
      objectFormat: this.objectFormat,
      ...(cwd !== undefined ? { cwd } : {}),
    });
    this.decorationWarnings.push(...check.messages);
    return check;
  }

  /** `%(describe)` of rebase.instructionFormat: git describe over this repository's tags. */
  private describer(): (id: ObjectId, options: DescribeOptions) => Promise<string> {
    const abbreviator = createIdAbbreviator(this._workingCopy);
    const tags = this.tagsStore;
    return createDescriber({
      refs: this.refsStore,
      ...(tags ? { tags } : {}),
      commits: this.commits,
      abbreviate: async (id, length) => {
        if (length === 0) return id;
        const lengths = await abbreviator.lengths([id], length);
        return id.slice(0, lengths.get(id) ?? 7);
      },
    });
  }

  /**
   * The decorations git's sequencer shows for `%d` (load_ref_decorations without a filter):
   * every ref, HEAD, the grafted and shallow commits, the objects replace refs replace.
   */
  private async refDecorations(): Promise<RefDecorations> {
    const replacements = await this.objectReplacements();
    const shallow = (await this.refsStore.getShallow?.().catch(() => undefined)) ?? [];
    const environment = hostEnvironmentOf(this._workingCopy);
    const objects = this._workingCopy.history?.objects;
    const tags = this.tagsStore;
    return loadRefDecorations({
      refs: this.refsStore,
      ...(tags ? { tags } : {}),
      ...(environment?.replaceRefBase !== undefined
        ? { replaceRefBase: environment.replaceRefBase }
        : {}),
      useReplaceRefs: this.useReplaceRefs(),
      grafted: new Set([...(replacements?.grafts.keys() ?? []), ...shallow]),
      ...(objects ? { hasObject: (id: ObjectId) => objects.has(id) } : {}),
      onWarning: (message) => this.decorationWarnings.push(message),
    });
  }

  /**
   * The commits of `head` not in `upstream`, merges dropped, oldest first: git's
   * `rev-list --reverse --topo-order --no-merges upstream..head` as its todo list is made
   * (`sort_in_topological_order` in graph order: a commit once all its children are out,
   * the last parent's line first, then reversed).
   */
  private async commitsToRebase(
    head: ObjectId,
    excluded: ObjectId[],
    keepMerges = false,
  ): Promise<ObjectId[]> {
    const upstreamCommits = new Set<ObjectId>();
    const walk = [...excluded];
    while (walk.length > 0) {
      const id = walk.pop() as ObjectId;
      if (upstreamCommits.has(id)) continue;
      upstreamCommits.add(id);
      walk.push(...((await this.loadCommit(id))?.parents ?? []));
    }
    const parents = new Map<ObjectId, ObjectId[]>();
    const stack = [head];
    while (stack.length > 0) {
      const id = stack.pop() as ObjectId;
      if (parents.has(id) || upstreamCommits.has(id)) continue;
      const commit = await this.loadCommit(id);
      if (!commit) continue;
      parents.set(id, commit.parents);
      stack.push(...commit.parents);
    }
    // the indegree within the range (1 + the children there), as git counts it
    const indegree = new Map<ObjectId, number>();
    for (const id of parents.keys()) indegree.set(id, 1);
    for (const list of parents.values()) {
      for (const p of list) {
        const d = indegree.get(p);
        if (d) indegree.set(p, d + 1);
      }
    }
    const order: ObjectId[] = [];
    const queue: ObjectId[] = [...parents.keys()].filter((id) => indegree.get(id) === 1);
    // graph order: the queue is a stack, the tips taken in the walk's order
    queue.reverse();
    while (queue.length > 0) {
      const id = queue.pop() as ObjectId;
      for (const p of parents.get(id) ?? []) {
        const d = indegree.get(p);
        if (!d) continue;
        indegree.set(p, d - 1);
        if (d - 1 === 1) queue.push(p);
      }
      indegree.set(id, 0);
      order.push(id);
    }
    order.reverse();
    return keepMerges ? order : order.filter((id) => (parents.get(id)?.length ?? 0) <= 1);
  }

  /**
   * The commits of `range` (HEAD's side of `upstream...head`) whose patch-id one of
   * upstream's side has: git's `--cherry-mark` of the todo list (merges and commits that
   * change nothing never match). As git's cherry_pick_list and patch-ids.c: upstream's side
   * ends at the merge bases (not HEAD's whole history), every commit gets the cheap id of
   * its diff's headers, and the full patch-id is computed only where those collide.
   */
  private async appliedUpstream(
    head: ObjectId,
    upstream: ObjectId,
    range: ObjectId[],
    /** The fork point (`^<fork point>`), which limits upstream's side too */
    restrict?: ObjectId,
  ): Promise<Set<ObjectId>> {
    const skipped = new Set<ObjectId>();
    const left = await this.onlyReachableFrom(upstream, restrict ? [head, restrict] : [head]);
    if (left.length === 0 || range.length === 0) return skipped;
    // each tree read once: a commit's tree is its child's parent tree
    const treeEntries = new Map<ObjectId, TreeEntry[]>();
    const trees: PatchIdTrees = {
      loadTree: async function* (this: void, id: ObjectId) {
        let entries = treeEntries.get(id);
        if (!entries) {
          entries = [];
          for await (const e of loadTree(id)) entries.push(e);
          treeEntries.set(id, entries);
        }
        yield* entries;
      },
    };
    const loadTree = (id: ObjectId) => this.trees.loadTree(id);
    // HEAD's side added, upstream's looked up (patch-ids.c)
    const ids = new PatchIds<ObjectId>({
      trees,
      blobs: this.blobs,
      objectFormat: this.objectFormat,
      change: async (id) => {
        const commit = await this.loadCommit(id);
        if (!commit || commit.parents.length > 1) return undefined;
        const parentTree = commit.parents[0]
          ? (await this.loadCommit(commit.parents[0]))?.tree
          : undefined;
        return { ...(parentTree ? { parentTree } : {}), tree: commit.tree };
      },
    });
    let added = 0;
    for (const id of range) if (await ids.add(id)) added++;
    if (added === 0) return skipped;
    const empty = this.objectFormat.nullId;
    for (const id of left) {
      // make_script never skips a commit empty from the start
      for (const c of await ids.matches(id)) if ((await ids.fullId(c)) !== empty) skipped.add(c);
    }
    return skipped;
  }

  /**
   * The commits reachable from `tip` and not from `other` (`other..tip`), merges left out,
   * without walking `other`'s whole history: revision.c's limit_list, newest commit first,
   * what `other` reaches painted uninteresting, done once every commit still queued is
   * uninteresting (and a few more, git's slop against clock skew).
   */
  private async onlyReachableFrom(tip: ObjectId, others: ObjectId[]): Promise<ObjectId[]> {
    interface Node {
      id: ObjectId;
      time: number;
      parents?: ObjectId[];
      uninteresting: boolean;
      queued: boolean;
    }
    const nodes = new Map<ObjectId, Node>();
    const queue: Node[] = [];
    /** The interesting commits still queued */
    let interesting = 0;
    const push = async (id: ObjectId, uninteresting: boolean) => {
      const known = nodes.get(id);
      if (known) {
        if (uninteresting) markUninteresting(known);
        return;
      }
      const commit = await this.loadCommit(id);
      if (!commit) return;
      const node: Node = { id, time: commit.committer.timestamp, uninteresting, queued: true };
      nodes.set(id, node);
      if (!uninteresting) interesting++;
      // newest first, ties in the order queued (commit_list_insert_by_date)
      let k = queue.length;
      while (k > 0 && queue[k - 1].time < node.time) k--;
      queue.splice(k, 0, node);
    };
    // mark_parents_uninteresting: through the commits already walked
    const markUninteresting = (start: Node) => {
      const stack = [start];
      while (stack.length > 0) {
        const n = stack.pop() as Node;
        if (n.uninteresting && n !== start) continue;
        if (!n.uninteresting && n.queued) interesting--;
        n.uninteresting = true;
        for (const p of n.parents ?? []) {
          const pn = nodes.get(p);
          if (pn && !pn.uninteresting) stack.push(pn);
        }
      }
    };
    for (const other of others) await push(other, true);
    await push(tip, false);
    const out: Node[] = [];
    let slop = 5;
    while (queue.length > 0) {
      const node = queue.shift() as Node;
      node.queued = false;
      if (!node.uninteresting) interesting--;
      node.parents = (await this.loadCommit(node.id))?.parents ?? [];
      if (node.uninteresting) markUninteresting(node);
      else out.push(node);
      for (const p of node.parents) await push(p, node.uninteresting);
      if (interesting === 0) {
        if (--slop <= 0) break;
      } else slop = 5;
    }
    return out.filter((n) => !n.uninteresting && (n.parents?.length ?? 0) <= 1).map((n) => n.id);
  }

  /** A commit, read once for the walks that pick the todo list. */
  private async loadCommit(id: ObjectId): Promise<Commit | undefined> {
    let commit = this.loadedCommits.get(id);
    if (!commit) {
      commit = await this.commits.load(id);
      if (commit) this.loadedCommits.set(id, commit);
    }
    return commit;
  }

  /**
   * builtin/rebase.c's checkout_up_to_date: the `<branch>` argument checked out when there
   * is nothing to rebase (reset_working_tree: the worktree switched from HEAD, the branch
   * and HEAD logged `rebase: checkout <branch>`, the post-checkout hook run).
   */
  private async checkoutUpToDate(
    worktree: Worktree | undefined,
    headId: ObjectId,
    origHead: ObjectId,
    headName: string,
  ): Promise<RebaseResult | undefined> {
    const branch = this.branchArg as string;
    const headTree = await flatTree(this.trees, await this.commits.getTree(headId));
    const targetTreeId = await this.commits.getTree(origHead);
    const targetTree = await flatTree(this.trees, targetTreeId);
    const refused = await switchTrees(this.context(worktree), headTree, targetTree, {
      action: "checkout",
      operation: "rebase",
      targetTree: targetTreeId,
      // reset_head with the branch: its full name and commit for the filter process
      metadata: { ...(headName.startsWith("refs/") ? { ref: headName } : {}), treeish: origHead },
    });
    if (refused) {
      return {
        status: RebaseStatus.FAILED,
        message: `${refused.message}\nerror: could not switch to ${branch}`,
      };
    }
    const log = this.reflogLine(
      `${this.reflogAction("rebase")}: checkout ${branch}`,
      this.committer,
    );
    if (headName.startsWith("refs/")) {
      await this.refsStore.set(headName, origHead, log);
      await this.refsStore.setSymbolic("HEAD", headName, log);
    } else {
      await this.refsStore.set("HEAD", origHead, log);
    }
    await runPostCheckoutHook(this.hooks, headId, origHead, true);
    return undefined;
  }

  /**
   * builtin/rebase.c's can_fast_forward: the branch's one merge base with onto is onto
   * (`branchBase`), the fork point (if any) is that base too, the upstream (none with
   * --root) and the branch have one merge base, onto, and the first-parent line from the
   * branch down to onto has no merge (is_linear_history).
   */
  private async canFastForward(
    onto: ObjectId,
    upstream: ObjectId | undefined,
    restrict: ObjectId | undefined,
    head: ObjectId,
    branchBase: ObjectId | undefined,
  ): Promise<boolean> {
    if (branchBase === undefined || branchBase !== onto) return false;
    if (restrict !== undefined && restrict !== branchBase) return false;
    if (upstream === undefined) return false;
    const bases = await revisionMergeBases(this.commits, upstream, head);
    if (bases.length !== 1 || bases[0] !== onto) return false;
    let id: ObjectId | undefined = head;
    while (id !== undefined && id !== onto) {
      const parents: ObjectId[] = (await this.loadCommit(id))?.parents ?? [];
      if (parents.length > 1) return false;
      id = parents[0];
    }
    return true;
  }

  private async isAncestor(a: ObjectId, b: ObjectId): Promise<boolean> {
    // the store's walk: commit-graph generations cut it short
    return this.commits.isAncestor(a, b);
  }
}

/** The commands in a todo or done list (comments and blank lines not counted). */
function countCommands(text: string): number {
  return text.split("\n").filter((l) => l.trim() !== "" && !l.trim().startsWith("#")).length;
}

/**
 * sequencer.c's write_author_script over an author line as it is stored: the name up to
 * ` <`, the email up to `> `, the date after `@`, each `'` written `'\''`. Only a malformed
 * line (statewalker/webrun-vcs#697) needs it: `Bad <b@x>` gives the email `b@x>` and the
 * date `@`, as git writes them.
 */
function authorScriptOfLine(line: string): string {
  const quote = (text: string) => text.replaceAll("'", "'\\''");
  const end = line.search(/[\r\n]/);
  let rest = end < 0 ? line : line.slice(0, end);
  const field = (separator: string) => {
    const at = rest.indexOf(separator);
    const value = at < 0 ? rest : rest.slice(0, at);
    rest = at < 0 ? "" : rest.slice(at + separator.length);
    return quote(value);
  };
  const name = field(" <");
  const email = field("> ");
  return `GIT_AUTHOR_NAME='${name}'\nGIT_AUTHOR_EMAIL='${email}'\nGIT_AUTHOR_DATE='@${quote(rest)}'\n`;
}

/** git's advice where a todo command could not run and was put back (`rescheduled_advice`). */
function rescheduledAdvice(line: string): string {
  return [
    "hint: Could not execute the todo command",
    "hint:",
    `hint:     ${line}`,
    "hint:",
    "hint: It has been rescheduled; To edit the command before continuing, please",
    "hint: edit the todo list first:",
    "hint:",
    "hint:     git rebase --edit-todo",
    "hint:     git rebase --continue",
  ].join("\n");
}

/**
 * The `GIT_AUTHOR_DATE` of git's `author-script` that git commit's fmt_ident refuses
 * (`invalid date format`), as write_author_script writes it for an author line without a
 * date (`@`); undefined when there is none or it parses.
 */
function authorScriptBadDate(text: string): string | undefined {
  const match = /^GIT_AUTHOR_DATE='(.*)'$/m.exec(text);
  if (!match) return undefined;
  const date = (match[1] as string).replaceAll("'\\''", "'");
  if (date === "") return undefined;
  return parseGitDate(date) ? undefined : date;
}

/** git commit dying on the author-script's date (fmt_ident: `invalid date format: <date>`). */
class InvalidAuthorDateError extends GitApiError {
  constructor(date: string) {
    super(`fatal: invalid date format: ${date}`, { exitCode: 128 });
    this.name = "InvalidAuthorDateError";
  }
}

/** The author of git's `author-script` (`GIT_AUTHOR_NAME='...'`, ...). */
function parseAuthorScript(text: string): PersonIdent | undefined {
  const values: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const match = /^(GIT_AUTHOR_\w+)='(.*)'$/.exec(line);
    if (match) values[match[1]] = match[2].replaceAll("'\\''", "'");
  }
  const date = /^@?(\d+)\s+([+-]\d{4})$/.exec(values.GIT_AUTHOR_DATE ?? "");
  if (!values.GIT_AUTHOR_NAME || !date) return undefined;
  return {
    name: values.GIT_AUTHOR_NAME,
    email: values.GIT_AUTHOR_EMAIL ?? "",
    timestamp: Number(date[1]),
    tzOffset: date[2],
  };
}

/** check_merge_commit_insn: a merge where a pick-like command cannot take one. */
function mergeCommitErrors(action: RebaseAction): string[] {
  switch (action) {
    case RebaseAction.PICK:
      return [
        "error: 'pick' does not accept merge commits",
        "hint: 'pick' does not take a merge commit. If you wanted to",
        "hint: replay the merge, use 'merge -C' on the commit.",
        'hint: Disable this message with "git config set advice.rebaseTodoError false"',
      ];
    case RebaseAction.REWORD:
      return [
        "error: 'reword' does not accept merge commits",
        "hint: 'reword' does not take a merge commit. If you wanted to",
        "hint: replay the merge and reword the commit message, use",
        "hint: 'merge -c' on the commit",
        'hint: Disable this message with "git config set advice.rebaseTodoError false"',
      ];
    case RebaseAction.EDIT:
      return [
        "error: 'edit' does not accept merge commits",
        "hint: 'edit' does not take a merge commit. If you wanted to",
        "hint: replay the merge, use 'merge -C' on the commit, and then",
        "hint: 'break' to give the control back to you so that you can",
        "hint: do 'git commit --amend && git rebase --continue'.",
        'hint: Disable this message with "git config set advice.rebaseTodoError false"',
      ];
    default:
      return ["error: cannot squash merge commit into another commit"];
  }
}

/**
 * A message editor (the interactive handler's modifyCommitMessage) that threw, as git commit
 * failing on its editor: the pick counts as conflicted (do_pick_commit's `res = !!res`).
 */
function editorFailure(error: unknown): Extract<PickOutcome, { kind: "conflicts" }> {
  return {
    kind: "conflicts",
    conflicts: [],
    // git commit's line after the editor's
    lines: [
      editorProblem("modifyCommitMessage", error),
      "Please supply the message using either -m or -F option.",
    ],
  };
}

/** launch_sequence_editor failing (the interactive handler's editTodo or prepareSteps threw). */
function sequenceEditorFailure(error: unknown): string {
  if (error instanceof EditorProgramFailure) return error.message;
  return error instanceof HandlerFailure
    ? editorProblem(error.editor, error.reason)
    : editorProblem("editTodo", error);
}

/**
 * editor.c's `there was a problem with the editor '<editor>'`: the editor named by the
 * interactive handler's method that threw, its reason after.
 */
function editorProblem(editor: string, error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return `error: there was a problem with the editor '${editor}': ${reason}`;
}

/** The sequence editor program failed: git's line as its message. */
class EditorProgramFailure extends Error {}

/** An interactive handler's method that threw, named. */
class HandlerFailure extends Error {
  constructor(
    readonly editor: string,
    readonly reason: unknown,
  ) {
    super(reason instanceof Error ? reason.message : String(reason));
  }
}

/**
 * The commit of `known` whose abbreviation `prefix` extends (at least as long as it, so no
 * other stored object starts with it), else undefined.
 */
function knownPrefix(prefix: string, known: Map<ObjectId, string>): ObjectId | undefined {
  for (const [id, short] of known) {
    if (prefix.length >= short.length && id.startsWith(prefix)) return id;
  }
  return undefined;
}

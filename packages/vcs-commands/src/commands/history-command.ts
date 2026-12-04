/**
 * `git history reword` and `git history split` (git 2.54+, builtin/history.c): a commit is
 * rewritten (its message edited, or its changes split into two commits), the commits that
 * descend from it are replayed on top of the result (replay.c's `replay_revisions`), and the
 * branches (or HEAD alone) that pointed at them are moved in one ref transaction. No index,
 * worktree or hook is touched, so both work in a bare repository.
 *
 * @example
 * ```typescript
 * const result = await git.historyReword().addArgument("HEAD~2")
 *   .setEditor(async (_path, text) => `New subject\n${text}`).call();
 * // result.exitCode 0; result.updates: the refs moved
 *
 * const split = await git.historySplit().addArgument("HEAD").addArgument("src/")
 *   .setPatchSelector((request) => (request.type === "hunk" ? "y" : undefined))
 *   .setEditor(async () => "first part\n").call();
 * ```
 *
 * Commands report as git's process does: {@link HistoryResult} holds the exit status (255
 * after git's `error:` lines), stdout (the ref updates of `--dry-run`, split's hunk
 * selection) and stderr. `git history fixup` (2.55) is {@link HistoryFixupCommand}, `drop`
 * (2.56) {@link HistoryDropCommand}, `squash` (git master) {@link HistorySquashCommand}.
 */

import type { Commit, ObjectId } from "@statewalker/vcs-core";
import { copyPersonIdentVerbatim, EMPTY_TREE_ID, FileMode } from "@statewalker/vcs-core";
import { parseGitBool } from "@statewalker/vcs-utils";
import { decodeGitPath, encodeGitPath } from "@statewalker/vcs-utils/encoding";
import { tryReadFile } from "@statewalker/vcs-utils/files";
import type { Worktree, WorktreeAdmin } from "@statewalker/vcs-working-tree";
import { RevisionError } from "../errors/index.js";
import { GitCommand } from "../git-command.js";
import { ChangeType } from "../results/diff-entry.js";
import { RebaseAction } from "../results/rebase-result.js";
import type { Status, StatusFileEntry } from "../results/status-result.js";
import {
  PATCH_MODES,
  type PatchResult,
  type PatchSelector,
  runPatchSelection,
  type TemporaryIndex,
} from "./add-patch/index.js";
import type { CommitEditor } from "./commit-command.js";
import { coreBool } from "./core-config.js";
import { DiffCommand } from "./diff-command.js";
import { approxidateCareful } from "./git-date.js";
import type { LogResult } from "./log-command.js";
import { configValue, conflictStyleOf } from "./merge-config.js";
import { ortConfigOptions } from "./merge-drivers.js";
import {
  flatTree,
  OperationState,
  readIndex,
  storeFlatTree,
  storeFlatTreeOver,
  subjectOf,
  switchTrees,
  treeDelta,
} from "./merge-support.js";
import { commentPrefixOf, stripspace } from "./message-cleanup.js";
import { shortenUnambiguous } from "./name-rev.js";
import { ortResultEntries } from "./ort-merge.js";
import { mergeStoredTrees, storedBase } from "./ort-recursive.js";
import {
  combinedMessage,
  commentLines,
  messageBody,
  rearrangeSquash,
  squashTexts,
  subjectLength,
  type TodoItem,
} from "./rebase-todo.js";
import { CommitFilters } from "./rev-filter/index.js";
import { RevListCommand } from "./rev-list-command.js";
import { isRevisionOption } from "./revision-options.js";
import { SigningFailedError, signRequestOf } from "./signing.js";
import { formatStatusText } from "./status-format.js";

/** One ref the command moves (or, with `--dry-run`, would move). */
export interface HistoryRefUpdate {
  ref: string;
  oldId: ObjectId;
  newId: ObjectId;
}

/** What a `git history` subcommand did, as git's process reports it. */
export interface HistoryResult {
  /** 0, or 255 after git's `error:` lines */
  exitCode: number;
  /** `--dry-run`'s `update <ref> <new> <old>` lines, split's hunk selection */
  stdout: string;
  stderr: string;
  /** The ref updates made (or printed by `--dry-run`), in git's order */
  updates: HistoryRefUpdate[];
}

/**
 * What happens to a replayed commit whose change is already there (replay.c's
 * `replay_empty_commit_action`): dropped, kept as an empty commit, or the command refused.
 */
export type HistoryEmptyAction = "drop" | "keep" | "abort";

/** Which refs move: every descendant branch (git's default), or HEAD alone. */
export type HistoryUpdateRefs = "branches" | "head";

/** One of git's `error()` returns: the command stops with its lines. */
class HistoryFailure extends Error {
  constructor(
    readonly lines: string[],
    /** the process's status: 255 for `error()` returns */
    readonly exitCode = 255,
  ) {
    super(lines.join("\n"));
    this.name = "HistoryFailure";
  }
}

const fail = (...lines: string[]): never => {
  throw new HistoryFailure(lines);
};

/** A ref decorating a commit (log-tree.c's name decorations: local branches and HEAD). */
export interface HistoryDecoration {
  name: string;
  head: boolean;
}

/** builtin/history.c's shared machinery: options, the revision walk, replay, ref updates. */
export abstract class HistoryCommandBase extends GitCommand<HistoryResult> {
  protected readonly args: string[] = [];
  private dryRun = false;
  private updateRefs: HistoryUpdateRefs = "branches";
  private sign: boolean | string | undefined;
  private editor?: CommitEditor;
  protected stdout = "";
  protected stderr = "";

  /**
   * An argument as git takes it: the commit (`<commit>`), then, for split, the pathspec.
   */
  addArgument(arg: string): this {
    this.checkCallable();
    this.args.push(arg);
    return this;
  }

  /** `--dry-run`: print the ref updates (`update <ref> <new> <old>`) instead of making them. */
  setDryRun(dryRun = true): this {
    this.checkCallable();
    this.dryRun = dryRun;
    return this;
  }

  /** `--update-refs=(branches|head)` (default `branches`). */
  setUpdateRefs(mode: HistoryUpdateRefs): this {
    this.checkCallable();
    this.updateRefs = mode;
    return this;
  }

  /**
   * `--gpg-sign` (true) / `--no-gpg-sign` (false); undefined leaves it to `commit.gpgSign`.
   * Signatures are made through the host's signer (`GitHostEnvironment.signer`).
   */
  setSign(sign: boolean | undefined): this {
    this.checkCallable();
    this.sign = sign;
    return this;
  }

  /** `--gpg-sign=<key-id>`. */
  setSigningKey(keyId: string): this {
    this.checkCallable();
    this.sign = keyId;
    return this;
  }

  /**
   * The editor of the commit messages (`COMMIT_EDITMSG`, written before each launch): it
   * returns the edited text, or anything else when it edited the file in place. Without
   * one, the template is taken as it is (`GIT_EDITOR=:`). An editor that throws is git's
   * failed launch: its message (git's `error: there was a problem with the editor ...`)
   * goes to stderr.
   */
  setEditor(editor: CommitEditor): this {
    this.checkCallable();
    this.editor = editor;
    return this;
  }

  /** The subcommand's work, after its arguments are checked. */
  protected abstract run(): Promise<HistoryRefUpdate[]>;

  async call(): Promise<HistoryResult> {
    this.checkCallable();
    this.setCallable(false);
    let updates: HistoryRefUpdate[] = [];
    let exitCode = 0;
    try {
      updates = await this.run();
    } catch (error) {
      if (!(error instanceof HistoryFailure)) throw error;
      for (const line of error.lines) this.stderr += `${line}\n`;
      exitCode = error.exitCode;
    }
    return { exitCode, stdout: this.stdout, stderr: this.stderr, updates };
  }

  /** One of git's `error()` returns: the command stops with these lines (exit 255). */
  protected refuse(...lines: string[]): never {
    return fail(...lines);
  }

  /** `lookup_commit_reference_by_name`: the commit a name peels to, else undefined. */
  protected async commitNamed(name: string): Promise<ObjectId | undefined> {
    const resolver = this.revisionResolver();
    let id: ObjectId | undefined;
    try {
      id = await resolver.resolve(name);
    } catch {
      return undefined;
    } finally {
      for (const warning of resolver.warnings) this.stderr += `${warning}\n`;
    }
    if (!id) return undefined;
    try {
      return await resolver.commitReference(id);
    } catch {
      return undefined;
    }
  }

  protected async loadCommit(id: ObjectId): Promise<Commit> {
    const commit = await this.commits.load(id);
    if (!commit) fail(`error: unable to parse commit ${id}`);
    return commit as Commit;
  }

  /** first_parent_tree_oid */
  protected async firstParentTree(commit: Commit): Promise<ObjectId> {
    const parent = commit.parents[0];
    if (!parent) return this.objectFormat.emptyTreeId ?? EMPTY_TREE_ID;
    return (await this.loadCommit(parent)).tree;
  }

  /**
   * setup_revwalk: the descendants of `original` the rewrite replays, in the order git
   * replays them (`--reverse --topo-order --full-history --ancestry-path=<original>
   * ^<original>`, from the branches and HEAD, or HEAD alone), refusing merges among them.
   */
  protected async descendants(original: ObjectId): Promise<LogResult[]> {
    const revs = new RevListCommand(this.workingCopy)
      .setReverse(true)
      .setOrder("topo")
      .setFullHistory(true)
      .addAncestryPath(original)
      .addRevision(`^${original}`);
    if (this.updateRefs === "head") {
      const head = await this.commitNamed("HEAD");
      if (!head) fail("error: cannot look up HEAD");
      if (head !== original && !(await this.commits.isAncestor(original, head as ObjectId))) {
        fail("error: rewritten commit must be an ancestor of HEAD when using --update-refs=head");
      }
      revs.addRevision("HEAD");
    } else {
      revs.addBranches();
      revs.addRevision("HEAD");
    }
    const walked: LogResult[] = [];
    for await (const commit of await revs.call()) walked.push(commit);
    // revwalk_contains_merges
    if (walked.some((c) => c.parents.length > 1)) {
      fail("error: replaying merge commits is not supported yet!");
    }
    return walked;
  }

  /** The key the rewritten commits are signed with (`-S`, `commit.gpgSign`). */
  private signRequest() {
    return signRequestOf(this.workingCopy, this.sign);
  }

  /**
   * commit_tree_ext: a commit of `tree` over `parents` with `original`'s author and the
   * message given (`template`, default: `original`'s), edited first (unless `edit` is false)
   * for `action`;
   * undefined when the editor failed or the message came back empty (git's lines are in
   * stderr).
   */
  protected async rewriteCommit(
    original: Commit,
    parents: ObjectId[],
    oldTree: ObjectId,
    tree: ObjectId,
    action: string,
    edit = true,
    template?: string,
  ): Promise<ObjectId | undefined> {
    const body = template ?? original.message.replace(/^(?:[ \t\r]*\n)+/, "");
    const message = edit ? await this.editMessage(body, oldTree, tree, action) : body;
    if (message === undefined) return undefined;
    return this.writeCommit({
      tree,
      parents,
      // the author line as it is stored (commit_tree_ext copies the raw header)
      author: copyPersonIdentVerbatim(original.author),
      committer: this.resolveCommitter(),
      message,
    });
  }

  /** commit_tree_extended's signing and storing; undefined when signing failed. */
  protected async writeCommit(commit: Commit): Promise<ObjectId | undefined> {
    let signed: Commit;
    try {
      signed = await this.signedCommit(this.signRequest(), commit, []);
    } catch (error) {
      if (!(error instanceof SigningFailedError)) throw error;
      if (error.message) this.stderr += `${error.message}\n`;
      return undefined;
    }
    return this.commits.store(signed);
  }

  /**
   * fill_commit_message: COMMIT_EDITMSG gets the message, git's hint and the changes from
   * `oldTree` to `tree` as `git commit` lists them; the editor's result, cleaned up.
   */
  private async editMessage(
    message: string,
    oldTree: ObjectId,
    tree: ObjectId,
    action: string,
  ): Promise<string | undefined> {
    const comment = commentPrefixOf(this.workingCopy);
    const hint =
      `Please enter the commit message for the ${action} changes. Lines starting\n` +
      `with '${comment}' will be ignored, and an empty message aborts the commit.\n`;
    let template = `${message}\n`;
    for (const line of hint.split("\n").slice(0, -1)) {
      template += line ? `${comment} ${line}\n` : `${comment}\n`;
    }
    template += await this.changesText(oldTree, tree, comment);
    const path = "COMMIT_EDITMSG";
    const state = this.gitDirFiles();
    await state.write(path, template);
    let edited = template;
    if (this.editor) {
      let answer: unknown;
      try {
        answer = await this.editor(path, template);
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        if (text) this.stderr += `${text}\n`;
        this.stderr += "Aborting commit as launching the editor failed.\n";
        return undefined;
      }
      if (typeof answer === "string") {
        edited = answer;
        await state.write(path, edited);
      } else edited = (await state.read(path)) ?? "";
    }
    const cleaned = stripspace(stripspace(edited, comment), comment);
    if (!cleaned) {
      this.stderr += "Aborting commit due to empty commit message.\n";
      return undefined;
    }
    return cleaned;
  }

  /**
   * The git directory's files (`COMMIT_EDITMSG`): the checkout's state files, or a bare
   * repository's directory.
   */
  private gitDirFiles(): {
    read(path: string): Promise<string | undefined>;
    write(path: string, text: string): Promise<void>;
  } {
    const bare = (this.workingCopy as { bareRepository?: WorktreeAdmin["bareRepository"] })
      .bareRepository;
    const files = bare?.getFiles?.();
    if (!bare || !files) return new OperationState(this.workingCopy.checkout, this.refsStore);
    const at = (path: string) => `${bare.getGitDir?.() ?? bare.getRoot()}/${path}`;
    return {
      read: async (path) => {
        const bytes = await tryReadFile(files, at(path));
        return bytes ? decodeGitPath(bytes) : undefined;
      },
      write: (path, text) => files.write(at(path), [encodeGitPath(text)]),
    };
  }

  /** wt_status_print of wt_status_collect_changes_trees: the template's change list. */
  private async changesText(oldTree: ObjectId, tree: ObjectId, comment: string): Promise<string> {
    const entries = await new DiffCommand(this.workingCopy)
      .sharePromisorRunOf(this)
      .setOldTree(oldTree)
      .setNewTree(tree)
      .setRenames(true)
      .call();
    const files: StatusFileEntry[] = entries.map((e) => {
      const path = (e.changeType === ChangeType.DELETE ? e.oldPath : e.newPath) as string;
      let index: StatusFileEntry["index"];
      switch (e.changeType) {
        case ChangeType.ADD:
          index = "A";
          break;
        case ChangeType.DELETE:
          index = "D";
          break;
        case ChangeType.RENAME:
          index = "R";
          break;
        case ChangeType.COPY:
          index = "C";
          break;
        default:
          index = typeOf(e.oldMode) !== typeOf(e.newMode) ? "T" : "M";
      }
      return {
        path,
        index,
        worktree: " ",
        ...(index === "R" || index === "C" ? { renamedFrom: e.oldPath as string } : {}),
      } as StatusFileEntry;
    });
    return formatStatusText(
      { files } as unknown as Status,
      { isInitial: false, state: {} },
      {
        format: "long",
        commentPrefix: comment,
        commitTemplate: true,
        hints: false,
        nowarn: true,
      },
    ).text;
  }

  /**
   * handle_reference_updates: the descendants replayed onto `rewritten`, the refs on them
   * (and on `original`) moved in one transaction, or printed with `--dry-run`.
   */
  protected async updateReferences(
    original: ObjectId,
    rewritten: ObjectId,
    descendants: LogResult[],
    reflogMessage: string,
  ): Promise<HistoryRefUpdate[]> {
    const updates = await this.pendingUpdates(original, rewritten, descendants, "abort");
    if (!updates) fail("error: failed replaying descendants");
    return this.applyPendingUpdates(
      updates as HistoryRefUpdate[],
      reflogMessage,
      "error: failed replaying descendants",
    );
  }

  /**
   * compute_pending_ref_updates: the descendants replayed onto `rewritten` (replay.c's
   * `replay_revisions`), then the refs at `original` itself moved to `rewritten`, in git's
   * order; undefined when a replay conflicted or failed (its `error:` lines are in stderr).
   */
  protected async pendingUpdates(
    original: ObjectId,
    rewritten: ObjectId,
    descendants: LogResult[],
    empty: HistoryEmptyAction,
  ): Promise<HistoryRefUpdate[] | undefined> {
    const headRef = await this.refsStore.get("HEAD");
    const detached = !headRef || !("target" in headRef);
    const decorations = await this.decorations();
    // replay_revisions' update set: the branches (or HEAD's branch), HEAD when detached
    const headBranch = detached ? "HEAD" : (headRef as { target: string }).target;
    const updateSet = (name: string) =>
      this.updateRefs === "head"
        ? name === headBranch
        : name.startsWith("refs/heads/") || name === headBranch;
    const updates: HistoryRefUpdate[] = [];
    const mapped = new Map<ObjectId, ObjectId>();
    for (const commit of descendants) {
      const parent = commit.parents[0];
      const base = (parent && mapped.get(parent)) ?? rewritten;
      const replayed = await this.pickCommit(commit, base, empty);
      if (replayed === undefined) return undefined;
      mapped.set(commit.id, replayed);
      for (const d of decorations.get(commit.id) ?? []) {
        if (d.head && !detached) continue;
        if (!updateSet(d.name)) continue;
        updates.push({ ref: d.name, oldId: commit.id, newId: replayed });
      }
    }
    // the refs at the rewritten commit itself
    for (const d of decorations.get(original) ?? []) {
      if (this.updateRefs === "head" && !d.head) continue;
      if (this.updateRefs === "branches" && d.head && !detached) continue;
      updates.push({ ref: d.name, oldId: original, newId: rewritten });
    }
    return updates;
  }

  /**
   * apply_pending_ref_updates: the updates printed (`--dry-run`) or made in one transaction;
   * `failure` is the subcommand's line after a failed transaction.
   */
  protected async applyPendingUpdates(
    updates: HistoryRefUpdate[],
    reflogMessage: string,
    failure: string,
  ): Promise<HistoryRefUpdate[]> {
    if (this.dryRun) {
      for (const u of updates) this.stdout += `update ${u.ref} ${u.newId} ${u.oldId}\n`;
      return updates;
    }
    await this.applyUpdates(updates, reflogMessage, failure);
    return updates;
  }

  /** Whether `--dry-run` was given. */
  protected get isDryRun(): boolean {
    return this.dryRun;
  }

  /** `--update-refs`'s mode. */
  protected get refsMode(): HistoryUpdateRefs {
    return this.updateRefs;
  }

  /**
   * One transaction (ours: the refs under `refs/`, then a detached HEAD, which our stores
   * do not batch with other refs).
   */
  private async applyUpdates(
    updates: HistoryRefUpdate[],
    message: string,
    failure: string,
  ): Promise<void> {
    const log = this.reflogLine(message);
    const refs = updates.filter((u) => u.ref !== "HEAD");
    const head = updates.filter((u) => u.ref === "HEAD");
    for (const group of [refs, head]) {
      if (group.length === 0) continue;
      const result = await this.refsStore.batch(
        group.map((u) => ({ name: u.ref, old: u.oldId, new: u.newId })),
        log,
      );
      if (!result.ok) {
        const rejected = result.rejected[0];
        fail(
          `error: failed to commit ref transaction: cannot lock ref '${rejected?.name ?? ""}'`,
          failure,
        );
      }
    }
  }

  /**
   * load_ref_decorations: for each commit, HEAD (added last, listed first) and the local
   * branches at it in reverse name order.
   */
  protected async decorations(): Promise<Map<ObjectId, HistoryDecoration[]>> {
    const out = new Map<ObjectId, HistoryDecoration[]>();
    const add = (id: ObjectId, d: HistoryDecoration) => {
      const list = out.get(id);
      if (list) list.unshift(d);
      else out.set(id, [d]);
    };
    const branches: { name: string; id: ObjectId }[] = [];
    for await (const ref of this.refsStore.list("refs/heads/")) {
      const resolved = await this.refsStore.resolve(ref.name);
      if (resolved?.objectId) branches.push({ name: ref.name, id: resolved.objectId });
    }
    branches.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const b of branches) add(b.id, { name: b.name, head: false });
    const head = await this.refsStore.resolve("HEAD");
    if (head?.objectId) add(head.objectId, { name: "HEAD", head: true });
    return out;
  }

  /**
   * pick_regular_commit onto `base` (replay.c): the commit's change merged onto `base` with
   * merge-ort, as git replays it (`base` and the commit's parent as the sides' labels). When
   * `base` has the parent's tree (reword and split keep the trees) the merge's result is
   * the commit's own tree, taken as it is. Returns the new commit, `base` itself for a
   * commit that became empty under `--empty=drop`, or undefined on a conflict or a refusal
   * (git's `error:` line in stderr).
   */
  protected async pickCommit(
    commit: Commit & { id: ObjectId },
    base: ObjectId,
    empty: HistoryEmptyAction,
  ): Promise<ObjectId | undefined> {
    const parent = commit.parents[0];
    const emptyTree = this.objectFormat.emptyTreeId ?? EMPTY_TREE_ID;
    const parentTree = parent !== undefined ? await this.commits.getTree(parent) : emptyTree;
    const baseTree = await this.commits.getTree(base);
    if (baseTree === parentTree) return this.replay(commit, base, commit.tree);
    const pickName = await this.abbreviateObjectId(commit.id);
    const baseName = await this.abbreviateObjectId(base);
    const ancestorLabel = parent !== undefined ? `parent of ${pickName}` : "empty tree";
    const { tree: resultTree, clean } = await this.mergeTrees(
      parentTree as ObjectId,
      baseTree as ObjectId,
      commit.tree,
      { base: ancestorLabel, ours: baseName, theirs: pickName },
    );
    if (!clean) return undefined;
    if (resultTree === baseTree && commit.tree !== parentTree) {
      if (empty === "drop") return base;
      if (empty === "abort") {
        this.stderr += `error: commit ${commit.id} became empty after replay\n`;
        return undefined;
      }
    }
    return this.replay(commit, base, resultTree);
  }

  /**
   * merge-ort of `theirs` onto `ours` from `base` (three trees), as a pick merges: the result
   * tree is written (with its conflicted blobs) whether the merge is clean or not.
   */
  protected async mergeTrees(
    base: ObjectId,
    ours: ObjectId,
    theirs: ObjectId,
    labels: { base: string; ours: string; theirs: string },
  ): Promise<{ tree: ObjectId; clean: boolean }> {
    const trees = this.trees;
    const blobs = this.blobs;
    const merge = await mergeStoredTrees(
      { trees, blobs },
      storedBase(base, labels.base, () => flatTree(trees, base)),
      ours,
      theirs,
      {
        style: conflictStyleOf(this.workingCopy),
        ignoreCase: coreBool(this.workingCopy, "ignorecase", false),
        ...ortConfigOptions(this.workingCopy, this.worktreeOrNone(), {
          commandRunner: this.mergeDriverCommands,
        }),
        oursLabel: labels.ours,
        theirsLabel: labels.theirs,
        baseLabel: labels.base,
      },
    );
    // merge-ort writes its result tree (and conflicted blobs) whether clean or not
    const target = await ortResultEntries(blobs, merge);
    const tree = await storeFlatTreeOver(trees, ours, merge.ours, target);
    return { tree, clean: merge.clean };
  }

  /**
   * create_commit: `tree` over `base` with the commit's author and message, a new
   * committer, its extra headers but its signature.
   */
  private async replay(commit: Commit, base: ObjectId, tree: ObjectId): Promise<ObjectId> {
    const id = await this.writeCommit({
      tree,
      parents: [base],
      // the author line as it is stored (replay.c's create_commit copies the raw header)
      author: copyPersonIdentVerbatim(commit.author),
      committer: this.resolveCommitter(),
      message: commit.message.replace(/^(?:[ \t\r]*\n)+/, ""),
      ...(commit.encoding ? { encoding: commit.encoding } : {}),
    });
    if (!id) fail("error: failed to write commit object", "error: failed replaying descendants");
    return id as ObjectId;
  }

  /** The worktree, none in a bare repository. */
  protected worktreeOrNone(): Worktree | undefined {
    try {
      return this.worktreeAccess;
    } catch {
      return undefined;
    }
  }
}

/** parse_opt_empty's death while the options are parsed (exit 128), else undefined. */
const checkEmptyAction = (empty: string): HistoryResult | undefined =>
  empty === "drop" || empty === "keep" || empty === "abort"
    ? undefined
    : {
        exitCode: 128,
        stdout: "",
        stderr:
          `fatal: unrecognized '--empty=' action '${empty}'; ` +
          `valid values are "drop", "keep", and "abort".\n`,
        updates: [],
      };

const typeOf = (mode: number | undefined) =>
  mode === undefined
    ? undefined
    : mode === FileMode.SYMLINK
      ? "link"
      : mode === FileMode.GITLINK
        ? "gitlink"
        : mode === FileMode.TREE
          ? "tree"
          : "file";

/** `git history reword <commit>`: the commit's message edited, its descendants replayed. */
export class HistoryRewordCommand extends HistoryCommandBase {
  protected async run(): Promise<HistoryRefUpdate[]> {
    if (this.args.length !== 1) fail("error: command expects a single revision");
    const name = this.args[0] as string;
    const originalId = await this.commitNamed(name);
    if (!originalId) fail(`error: commit cannot be found: ${name}`);
    const id = originalId as ObjectId;
    const descendants = await this.descendants(id);
    const original = await this.loadCommit(id);
    const parentTree = await this.firstParentTree(original);
    const rewritten = await this.rewriteCommit(
      original,
      original.parents,
      parentTree,
      original.tree,
      "reworded",
    );
    if (!rewritten) fail("error: failed writing reworded commit");
    return this.updateReferences(
      id,
      rewritten as ObjectId,
      descendants,
      `reword: updating ${name}`,
    );
  }
}

/**
 * `git history split <commit> [<pathspec>...]`: the hunks chosen (as `git add -p` asks,
 * through {@link setPatchSelector}) become a new commit under the original one, whose own
 * changes are what remains.
 */
export class HistorySplitCommand extends HistoryCommandBase {
  private selector?: PatchSelector;
  private patchResult?: PatchResult;

  /** Answers the hunk prompts as a user would answer git on stdin (see `PatchSelector`). */
  setPatchSelector(selector: PatchSelector): this {
    this.checkCallable();
    this.selector = selector;
    return this;
  }

  /** What the hunk selection printed and did; read after {@link call}. */
  getPatchResult(): PatchResult | undefined {
    return this.patchResult;
  }

  protected async run(): Promise<HistoryRefUpdate[]> {
    if (this.args.length < 1) fail("error: command expects a committish");
    const [name, ...paths] = this.args as [string, ...string[]];
    const originalId = await this.commitNamed(name);
    if (!originalId) fail(`error: commit cannot be found: ${name}`);
    const id = originalId as ObjectId;
    const descendants = await this.descendants(id);
    const original = await this.loadCommit(id);
    if (original.parents.length > 1) fail("error: cannot split up merge commit");
    const parentTree = await this.firstParentTree(original);
    // the selection over a temporary index of the parent's tree (history-split.index)
    const temporary: TemporaryIndex = new Map(
      [...(await flatTree(this.trees, parentTree))].map(([p, e]) => [
        p,
        { mode: e.mode, objectId: e.objectId },
      ]),
    );
    const selector: PatchSelector = this.selector ?? (() => undefined);
    this.patchResult = await runPatchSelection(this.workingCopy, {
      hookSource: this,
      mode: PATCH_MODES.index,
      selector,
      diffRevision: parentTree,
      newDiffRevision: id,
      paths,
      temporaryIndex: temporary,
      disallowEdit: true,
    });
    this.stdout += this.patchResult.output;
    this.stderr += this.patchResult.errors;
    const splitTree = await storeFlatTree(
      this.trees,
      new Map([...temporary].map(([p, e]) => [p, { mode: e.mode, objectId: e.objectId }])),
    );
    if (splitTree === parentTree) fail("error: split commit is empty");
    if (splitTree === original.tree) fail("error: split commit tree matches original commit");
    const first = await this.rewriteCommit(
      original,
      original.parents,
      parentTree,
      splitTree,
      "split-out",
    );
    if (!first) fail("error: failed writing first commit");
    const second = await this.rewriteCommit(
      original,
      [first as ObjectId],
      splitTree,
      original.tree,
      "split-out",
    );
    if (!second) fail("error: failed writing second commit");
    return this.updateReferences(id, second as ObjectId, descendants, `split: updating ${name}`);
  }
}

/**
 * `git history drop <commit>` (git 2.56+): the commit removed, its descendants replayed onto
 * its parent through replay.c's merging pick, the refs on them (and on the commit) moved.
 * When HEAD's branch (or a detached HEAD) moves to another tree, the index and worktree
 * follow as `git checkout` would switch them (builtin/history.c's `update_worktree`, a
 * two-way unpack-trees): local changes in the way refuse the whole drop before any ref
 * moves, `--dry-run` included (untracked files in the way are found only by the switch
 * itself, after the refs moved, as git's dry run without update finds none). A replay that
 * conflicts changes nothing.
 *
 * @example
 * ```typescript
 * const result = await git.historyDrop().addArgument("HEAD~").call();
 * // result.exitCode 0; result.updates: the refs moved
 * ```
 */
export class HistoryDropCommand extends HistoryCommandBase {
  private empty = "drop";

  /**
   * `--empty=(drop|keep|abort)` (default `drop`): what happens to a descendant whose change
   * the drop leaves empty. Another value is git's death (exit 128).
   */
  setEmpty(empty: HistoryEmptyAction | string): this {
    this.checkCallable();
    this.empty = empty;
    return this;
  }

  override async call(): Promise<HistoryResult> {
    return checkEmptyAction(this.empty) ?? super.call();
  }

  protected async run(): Promise<HistoryRefUpdate[]> {
    if (this.args.length !== 1) fail("error: command expects a single revision");
    const name = this.args[0] as string;
    const originalId = await this.commitNamed(name);
    if (!originalId) fail(`error: commit cannot be found: ${name}`);
    const id = originalId as ObjectId;
    const original = await this.loadCommit(id);
    if (original.parents.length === 0) {
      fail(`error: cannot drop root commit ${name}: it has no parent to replay onto`);
    } else if (original.parents.length > 1) {
      fail(`error: cannot drop merge commit: ${name}`);
    }
    const descendants = await this.descendants(id);
    const rewritten = original.parents[0] as ObjectId;
    const updates = await this.pendingUpdates(
      id,
      rewritten,
      descendants,
      this.empty as HistoryEmptyAction,
    );
    if (!updates) fail("error: failed replaying descendants");
    const pending = updates as HistoryRefUpdate[];
    // the index and worktree are checked (a dry run of the switch) before any ref moves
    const worktree = this.worktreeOrNone();
    const move = worktree ? await this.headTreeChange(pending) : undefined;
    if (worktree && move) {
      const refused = await this.updateWorktree(worktree, move, true);
      if (refused) {
        fail(...refused, "error: dropping this commit would overwrite local changes; aborting");
      }
    }
    await this.applyPendingUpdates(
      pending,
      `drop: dropping ${name}`,
      "error: failed to update references",
    );
    if (worktree && move && !this.isDryRun) {
      const refused = await this.updateWorktree(worktree, move, false);
      if (refused) {
        fail(...refused, `error: could not update working tree to new commit ${move.to}`);
      }
    }
    return pending;
  }

  /**
   * find_head_tree_change: HEAD's update (its branch's, or a detached HEAD's) when it moves
   * HEAD to another tree.
   */
  private async headTreeChange(
    updates: HistoryRefUpdate[],
  ): Promise<{ from: ObjectId; to: ObjectId; fromTree?: ObjectId; toTree?: ObjectId } | undefined> {
    const head = await this.refsStore.get("HEAD");
    if (!head) fail("error: cannot look up HEAD");
    const target = head && "target" in head ? head.target : "HEAD";
    const update = updates.find((u) => u.ref === target);
    if (!update) return undefined;
    const fromTree = await this.commits.getTree(update.oldId);
    const toTree = await this.commits.getTree(update.newId);
    if (!fromTree || !toTree) fail("error: cannot resolve tree for HEAD");
    if (fromTree === toTree) return undefined;
    return { from: update.oldId, to: update.newId, fromTree, toTree };
  }

  /**
   * update_worktree (reset_working_tree's two-way unpack-trees, "checkout"'s messages): the
   * index and worktree switched from the old HEAD's tree to the new one, or only checked;
   * git's refusal lines, else undefined.
   */
  private async updateWorktree(
    worktree: Worktree,
    move: { fromTree?: ObjectId; toTree?: ObjectId },
    checkOnly: boolean,
  ): Promise<string[] | undefined> {
    const delta = await treeDelta(this.trees, move.fromTree, move.toTree);
    // the conflicted paths are compared with both trees' entries (twoway_merge's `same`),
    // which a delta leaves out where the trees agree
    const unmerged = new Set<string>();
    for await (const entry of this.staging.entries()) {
      if (entry.stage !== 0) unmerged.add(entry.path);
    }
    if (unmerged.size > 0) {
      const fromTree = move.fromTree ? await flatTree(this.trees, move.fromTree) : new Map();
      const toTree = move.toTree ? await flatTree(this.trees, move.toTree) : new Map();
      for (const path of unmerged) {
        const from = fromTree.get(path);
        const to = toTree.get(path);
        if (from) delta.from.set(path, from);
        if (to) delta.to.set(path, to);
      }
    }
    const refused = await switchTrees(
      {
        workingCopy: this.workingCopy,
        worktree,
        staging: this.staging,
        blobs: this.blobs,
        trees: this.trees,
      },
      delta.from,
      delta.to,
      {
        action: "checkout",
        operation: "drop",
        targetTree: move.toTree,
        checkOnly,
        // repo_read_index_unmerged (the dry run's index_state_unmerged_to_stage0)
        unmergedToStage0: true,
        // the dry run is unpack-trees without update: untracked files in the way are not
        // looked for, so git refuses them only in the real switch, after the refs moved
        ...(checkOnly ? { update: false } : {}),
      },
    );
    return refused ? refused.message.split("\n") : undefined;
  }
}

/**
 * `git history fixup <commit>` (git 2.55+): the staged changes (the index against HEAD)
 * merged into the commit with merge-ort, HEAD's tree as the base, the commit's tree and the
 * index's as the sides (as a cherry-pick of the staged changes), the commit rewritten with
 * its author and message (edited under {@link setReeditMessage}), its descendants replayed
 * through replay.c's merging pick and the refs on them moved. The index and worktree are
 * left as they are, and a bare repository is refused. A merge that conflicts changes
 * nothing; a commit the changes leave empty follows {@link setEmpty}.
 *
 * @example
 * ```typescript
 * await git.add().addFilepattern("file.txt").call();
 * const result = await git.historyFixup().addArgument("HEAD~2").call();
 * // result.exitCode 0; result.updates: the refs moved
 * ```
 */
export class HistoryFixupCommand extends HistoryCommandBase {
  private empty = "drop";
  private reedit = false;

  /**
   * `--empty=(drop|keep|abort)` (default `drop`): a commit the fixup leaves empty is dropped
   * (its descendants replayed onto its parent; a root commit refuses), kept, or refused, and
   * so is a descendant the replay leaves empty. Another value is git's death (exit 128).
   */
  setEmpty(empty: HistoryEmptyAction | string): this {
    this.checkCallable();
    this.empty = empty;
    return this;
  }

  /** `--reedit-message`: the commit's message goes through the editor (see `setEditor`). */
  setReeditMessage(reedit = true): this {
    this.checkCallable();
    this.reedit = reedit;
    return this;
  }

  override async call(): Promise<HistoryResult> {
    return checkEmptyAction(this.empty) ?? super.call();
  }

  protected async run(): Promise<HistoryRefUpdate[]> {
    if (this.args.length !== 1) fail("error: command expects a single revision");
    const name = this.args[0] as string;
    if (!this.worktreeOrNone()) fail("error: cannot run fixup in a bare repository");
    const originalId = await this.commitNamed(name);
    if (!originalId) fail(`error: commit cannot be found: ${name}`);
    const id = originalId as ObjectId;
    const headId = await this.commitNamed("HEAD");
    if (!headId) fail("error: cannot look up HEAD");
    const headTree = await this.commits.getTree(headId as ObjectId);
    if (!headTree) fail("error: cannot get tree for HEAD");
    const { index, unmerged } = await readIndex(this.staging);
    if (!(await this.indexHasChanges(headTree as ObjectId, index, unmerged))) {
      fail("error: nothing to fixup: no staged changes");
    }
    if (unmerged.length > 0) {
      // write_in_core_index_as_tree: git's BUG() (an abort) on unmerged entries
      return this.unmergedBug(unmerged);
    }
    // write_in_core_index_as_tree: the trees stored, the index file left as it is
    const indexTree = await this.staging.writeTree(this.trees);
    const original = await this.loadCommit(id);
    const originalTree = original.tree;
    const trees = this.trees;
    const blobs = this.blobs;
    const merge = await mergeStoredTrees(
      { trees, blobs },
      storedBase(headTree as ObjectId, "HEAD", () => flatTree(trees, headTree as ObjectId)),
      originalTree,
      indexTree,
      {
        style: conflictStyleOf(this.workingCopy),
        ignoreCase: coreBool(this.workingCopy, "ignorecase", false),
        ...ortConfigOptions(this.workingCopy, this.worktreeOrNone(), {
          commandRunner: this.mergeDriverCommands,
        }),
        oursLabel: name,
        theirsLabel: "staged",
        baseLabel: "HEAD",
      },
    );
    // merge-ort writes its result tree (and conflicted blobs) whether clean or not
    const target = await ortResultEntries(blobs, merge);
    const resultTree = await storeFlatTreeOver(trees, originalTree, merge.ours, target);
    if (!merge.clean) fail("error: fixup would produce conflicts; aborting");
    let rewritten: ObjectId | undefined;
    let skip = false;
    if (resultTree === (await this.firstParentTree(original))) {
      if (this.empty === "drop") {
        rewritten = original.parents[0];
        if (!rewritten) {
          fail(`error: cannot drop root commit ${name}: it has no parent to replay onto`);
        }
        skip = true;
      } else if (this.empty === "abort") {
        fail(`error: fixup makes commit ${name} empty`);
      }
    }
    const descendants = await this.descendants(id);
    if (!skip) {
      rewritten = await this.rewriteCommit(
        original,
        original.parents,
        originalTree,
        resultTree,
        "fixup",
        this.reedit,
      );
      if (!rewritten) fail("error: failed writing fixed-up commit");
    }
    const updates = await this.pendingUpdates(
      id,
      rewritten as ObjectId,
      descendants,
      this.empty as HistoryEmptyAction,
    );
    if (!updates) fail("error: failed replaying descendants");
    return this.applyPendingUpdates(
      updates as HistoryRefUpdate[],
      `fixup: updating ${name}`,
      "error: failed replaying descendants",
    );
  }

  /**
   * repo_index_has_changes: whether the index differs from HEAD's tree (diff-index --cached
   * with intent-to-add entries visible, as new empty files, and unmerged paths as changes).
   */
  private async indexHasChanges(
    headTree: ObjectId,
    index: Map<string, { mode: number; objectId: ObjectId; intentToAdd?: boolean }>,
    unmerged: string[],
  ): Promise<boolean> {
    if (unmerged.length > 0) return true;
    const head = await flatTree(this.trees, headTree, { asIndex: true });
    if (head.size !== index.size) return true;
    for (const [path, entry] of index) {
      const other = head.get(path);
      if (!other || entry.intentToAdd) return true;
      if (other.mode !== entry.mode || other.objectId !== entry.objectId) return true;
    }
    return false;
  }

  /** git's BUG() in write_in_core_index_as_tree: its lines, the abort's status (134). */
  private unmergedBug(paths: string[]): never {
    throw new HistoryFailure(
      [
        "BUG: there are unmerged index entries:",
        ...paths.map((p) => `BUG: ${p}`),
        "BUG: unmerged index entries when writing in-core index",
      ],
      134,
    );
  }
}

/** builtin/history.c's flags of the commits a squash walks (SQUASH_SEEN, SQUASH_AMEND_TARGET). */
const SQUASH_SEEN = 1;
const SQUASH_AMEND_TARGET = 4;

/** The autosquash prefixes (is_autosquash_subject). */
const isAutosquashSubject = (s: string) =>
  s.startsWith("amend!") || s.startsWith("fixup!") || s.startsWith("squash!");

/** skip_one_autosquash_prefix: the text after one prefix and its spaces, else undefined. */
function skipOneAutosquashPrefix(s: string): string | undefined {
  for (const prefix of ["amend!", "fixup!", "squash!"]) {
    if (s.startsWith(prefix)) return s.slice(prefix.length).replace(/^ +/, "");
  }
  return undefined;
}

/** truncate_message_to_subject: the text up to its first blank line, its newline kept. */
function truncateToSubject(message: string): string {
  const eos = message.indexOf("\n\n");
  return eos >= 0 ? message.slice(0, eos + 1) : message;
}

/** strbuf_complete_line */
const completeLine = (text: string) => (text && !text.endsWith("\n") ? `${text}\n` : text);

/** Byte order of git paths and ref names. */
function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = (a[i] as number) - (b[i] as number);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

/** git's isspace, from the start. */
const trimStart = (text: string) => text.replace(/^[ \t\n\v\f\r]+/, "");

/** git's 32-bit FNV-1 `strhash` over the UTF-8 bytes. */
function strhash(text: string): number {
  let hash = 0x811c9dc5;
  for (const c of encodeGitPath(text)) hash = (Math.imul(hash, 0x01000193) ^ c) >>> 0;
  return hash;
}

/**
 * The keys of a strmap (hashmap.c keyed by `strhash`: 64 buckets growing fourfold past 80%
 * load, each new entry first in its bucket) in the order its iteration visits them, the keys
 * added in this order.
 */
function strmapOrder(keys: Iterable<string>): string[] {
  let table: { hash: number; key: string }[][] = Array.from({ length: 64 }, () => []);
  let count = 0;
  for (const key of keys) {
    const hash = strhash(key);
    table[hash & (table.length - 1)]?.unshift({ hash, key });
    count++;
    if (count > Math.floor((table.length * 80) / 100)) {
      const size = table.length * 4;
      const old = table;
      table = Array.from({ length: size }, () => []);
      for (const bucket of old) for (const x of bucket) table[x.hash & (size - 1)]?.unshift(x);
    }
  }
  return table.flat().map((x) => x.key);
}

/** revision.c's parse_count: a whole integer, else git dies */
function parseCount(value: string): number {
  if (!/^\s*[+-]?\d+$/.test(value) || Math.abs(Number(value)) > 2147483647) {
    throw new HistoryFailure([`fatal: '${value}': not an integer`], 128);
  }
  return Number.parseInt(value, 10);
}

/** revision.c's parse_age: seconds since the epoch, else git dies */
function parseAge(value: string): number {
  if (!/^\s*\+?\d+$/.test(value)) {
    throw new HistoryFailure([`fatal: '${value}': not a number of seconds since epoch`], 128);
  }
  return Number.parseInt(value, 10);
}

/** The walk options setup_squash_revisions resets (with its warning) or takes as they are. */
const WALK_REF_OPTIONS =
  /^--(?:all|branches|tags|remotes|not|glob=.*|exclude=.*|(?:branches|tags|remotes)=.*)$/;

/** builtin/history.c's subject_data: what the subjects of the walked commits decide. */
interface SquashSubjects {
  /** subject (the base's without one autosquash prefix) → flags, in insertion order */
  subjects: Map<string, number>;
  subject: string;
  /** the message from its subject on (find_commit_subject) */
  message: string;
  squashMessage: string;
  edit: boolean;
}

/**
 * `git history squash <revision-range>` (git master): the commits of the range (a `<base>..<tip>`
 * walked as `--reverse --topo-order --full-history --ancestry-path`, other walk options
 * ignored with git's warning) folded into one commit over the oldest commit's parents, with
 * the tip's tree, the oldest commit's author and a message built from theirs: with
 * {@link setEdit} (the default) every message goes through the editor as `rebase -i` lists
 * a squash chain (`fixup!`/`squash!`/`amend!` commits grouped under their targets); with
 * `setEdit(false)` the oldest commit's message, `amend!` and `squash!` commits aimed at it
 * replacing or extending it. The descendants of the tip are replayed onto the result and
 * the branches on them moved; trees do not change, so neither do the index and worktree.
 * Merges inside the range fold when their other parents are in the range (or are parents
 * of the oldest commit); a branch pointing into the range refuses the squash unless
 * `--update-refs=head`.
 *
 * @example
 * ```typescript
 * const result = await git.historySquash().addArgument("main~3..main").setEdit(false).call();
 * // result.exitCode 0; result.updates: the refs moved
 * ```
 */
export class HistorySquashCommand extends HistoryCommandBase {
  private edit = true;
  private readonly flags = new Map<ObjectId, number>();

  /** `--[no-]edit` (default on): the combined message goes through the editor. */
  setEdit(edit = true): this {
    this.checkCallable();
    this.edit = edit;
    return this;
  }

  protected async run(): Promise<HistoryRefUpdate[]> {
    if (this.args.length === 0) fail("error: command expects a revision range");
    const reflogMessage = `squash: updating ${this.args.join(" ")}`;
    const { oldest, tip, message } = await this.resolveSquashRange();
    const descendants = await this.descendants(tip.id);
    const baseTree = (await this.loadCommit(oldest.parents[0] as ObjectId)).tree;
    const rewritten = await this.rewriteCommit(
      oldest,
      oldest.parents,
      baseTree,
      tip.tree,
      "squash",
      this.edit,
      message,
    );
    if (!rewritten) fail("error: failed writing squashed commit");
    return this.updateReferences(tip.id, rewritten as ObjectId, descendants, reflogMessage);
  }

  /**
   * setup_squash_revisions: the walk of the range; git's warning when an option would change
   * how it walks (the option then ignored).
   */
  private async squashRevisions(): Promise<RevListCommand> {
    const revs = new RevListCommand(this.workingCopy)
      .setReverse(true)
      .setOrder("topo")
      .setFullHistory(true)
      .setAncestryPath(true);
    let reverse = true;
    let sort = "graph";
    let boundary = false;
    const unknown: string[] = [];
    /** `--min-parents`/`--max-parents` as the options leave them (revision.c keeps one pair) */
    let parents: { min: number; max: number } | undefined;
    /** the last count given: git's get_revision takes a negative one for no limit */
    let maxCount: number | undefined;
    // RevListCommand reads its ref-option list apart from its mixed list, so with `--not` or
    // a ref option every revision goes to the ordered one (setup_revisions reads one argv)
    const ordered = this.args.some((arg) => WALK_REF_OPTIONS.test(arg));
    const args = this.args;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] as string;
      /** parse_long_opt's value: after `=`, else the next argument */
      const longValue = (name: string): string | undefined => {
        if (arg.startsWith(`--${name}=`)) return arg.slice(name.length + 3);
        if (arg !== `--${name}`) return undefined;
        if (i + 1 >= args.length) {
          throw new HistoryFailure([`fatal: Option '--${name}' requires a value`], 128);
        }
        return args[++i] as string;
      };
      const grep = longValue("author") ?? longValue("committer") ?? longValue("grep");
      const countOption = longValue("max-count") ?? longValue("skip");
      const age = ["since", "after", "max-age", "until", "before", "min-age"].find(
        (name) => arg === `--${name}` || arg.startsWith(`--${name}=`),
      );
      if (arg === "--reverse") reverse = !reverse;
      else if (arg === "--topo-order") sort = "graph";
      else if (arg === "--date-order") sort = "date";
      else if (arg === "--author-date-order") sort = "author";
      else if (arg === "--boundary") boundary = true;
      else if (arg === "--full-history" || arg === "--ancestry-path") {
        // what the walk already does
      } else if (arg.startsWith("--ancestry-path=")) {
        revs.addAncestryPath(arg.slice("--ancestry-path=".length));
      } else if (WALK_REF_OPTIONS.test(arg)) revs.addRevision(arg);
      else if (!arg.startsWith("-") || arg === "-" || arg === "--") {
        if (ordered && arg !== "--") revs.addRevision(arg);
        else revs.addArgument(arg);
      } else if (grep !== undefined) {
        if (arg.startsWith("--author")) revs.addAuthor(grep);
        else if (arg.startsWith("--committer")) revs.addCommitter(grep);
        else revs.addGrep(grep);
      } else if (countOption !== undefined) {
        const n = parseCount(countOption);
        if (arg.startsWith("--skip")) revs.setSkip(n);
        else maxCount = n;
      } else if (/^-\d/.test(arg)) maxCount = parseCount(arg.slice(1));
      else if (arg.startsWith("-n") && arg.length > 2) maxCount = parseCount(arg.slice(2));
      else if (age !== undefined) {
        const value = longValue(age) as string;
        const t = age.endsWith("-age") ? parseAge(value) : approxidateCareful(value).timestamp;
        if (age === "since" || age === "after" || age === "max-age") revs.setSince(t);
        else revs.setUntil(t);
      } else if (/^--(?:min|max)-parents=/.test(arg)) {
        const n = parseCount(arg.slice(arg.indexOf("=") + 1));
        parents = {
          min: 0,
          max: -1,
          ...parents,
          [arg[2] === "m" && arg[3] === "i" ? "min" : "max"]: n,
        };
      } else if (
        arg === "--merges" ||
        arg === "--no-merges" ||
        arg === "--no-min-parents" ||
        arg === "--no-max-parents"
      ) {
        const p = parents ?? { min: 0, max: -1 };
        if (arg === "--merges") p.min = 2;
        else if (arg === "--no-merges") p.max = 1;
        else if (arg === "--no-min-parents") p.min = 0;
        else p.max = -1;
        parents = p;
      } else if (!this.walkFlag(revs, arg)) {
        if (isRevisionOption(arg)) {
          const name = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
          throw new HistoryFailure(
            [`fatal: history squash option '${name}' is not supported by webrun-vcs`],
            128,
          );
        }
        unknown.push(arg);
      }
    }
    if (parents) revs.addCommitFilter(CommitFilters.parents(parents.min, parents.max));
    if (maxCount !== undefined && maxCount >= 0) revs.setMaxCount(maxCount);
    let resolved: Awaited<ReturnType<RevListCommand["resolve"]>>;
    try {
      resolved = await revs.resolve();
    } catch (error) {
      if (error instanceof RevisionError) throw new HistoryFailure(error.message.split("\n"), 128);
      throw error;
    }
    for (const warning of resolved.warnings) this.stderr += `${warning}\n`;
    if (unknown.length > 0) fail(`error: unrecognized argument: ${unknown[0]}`);
    if (!reverse || sort !== "graph" || boundary) {
      this.stderr +=
        "warning: ignoring rev-list options that would change how the range is walked\n";
    }
    // a squash needs a base to reparent onto
    if (!resolved.entries.some((e) => e.exclude)) {
      fail("error: not a '<base>..<tip>' revision range");
    }
    return revs;
  }

  /**
   * The flag-like rev-list options setup_squash_revisions leaves to setup_revisions, applied
   * to the walk as given; false for any other argument.
   */
  private walkFlag(revs: RevListCommand, arg: string): boolean {
    switch (arg) {
      case "--first-parent":
        revs.setFirstParent(true);
        return true;
      case "--simplify-merges":
        revs.setSimplifyMerges(true);
        return true;
      case "--simplify-by-decoration":
        revs.setSimplifyByDecoration(true);
        return true;
      case "--dense":
      case "--sparse":
        revs.setDense(arg === "--dense");
        return true;
      case "--show-pulls":
        revs.setShowPulls(true);
        return true;
      case "--cherry-pick":
        revs.setCherryPick(true);
        return true;
      case "--cherry-mark":
        revs.setCherryMark(true);
        return true;
      case "--left-only":
        revs.setLeftOnly(true);
        return true;
      case "--right-only":
        revs.setRightOnly(true);
        return true;
      case "--all-match":
        revs.setAllMatch(true);
        return true;
      case "--invert-grep":
        revs.setInvertGrep(true);
        return true;
      case "-i":
      case "--regexp-ignore-case":
        revs.setRegexpIgnoreCase(true);
        return true;
      case "--basic-regexp":
        revs.setPatternType("basic");
        return true;
      case "-E":
      case "--extended-regexp":
        revs.setPatternType("extended");
        return true;
      case "-F":
      case "--fixed-strings":
        revs.setPatternType("fixed");
        return true;
      case "-P":
      case "--perl-regexp":
        revs.setPatternType("perl");
        return true;
      case "--do-walk":
        return true;
      default:
        return false;
    }
  }

  /**
   * resolve_squash_range: the oldest commit and the single tip of the range (every parent
   * after the oldest commit selected, or a parent of the oldest commit), the subjects
   * checked, branches pointing into the range refused, and the message to commit.
   */
  private async resolveSquashRange(): Promise<{
    oldest: LogResult;
    tip: LogResult;
    message: string;
  }> {
    const revs = await this.squashRevisions();
    const data: SquashSubjects = {
      subjects: new Map(),
      subject: "",
      message: "",
      squashMessage: "",
      edit: this.edit,
    };
    const todo: ObjectId[] = [];
    const withCommit: ObjectId[] = [];
    const tips = new Set<ObjectId>();
    let oldest: LogResult | undefined;
    let tip: LogResult | undefined;
    let tipCount = 0;
    for await (const commit of await revs.call()) {
      if (this.edit) todo.push(commit.id);
      if (commit.parents.length === 0) fail("error: cannot squash down to root commit");
      if (oldest) {
        for (const parent of commit.parents) {
          let seen = ((this.flags.get(parent) ?? 0) & SQUASH_SEEN) !== 0;
          // parents that match the parents of the squashed commit
          for (const q of oldest.parents) {
            if (seen) break;
            if (parent === q) {
              seen = true;
              withCommit.push(commit.id);
            }
          }
          if (!seen) {
            fail(
              `error: parent ${await this.abbreviateObjectId(parent)} of commit ` +
                `${await this.abbreviateObjectId(commit.id)} is outside the revision range`,
            );
          }
          if (tips.delete(parent)) tipCount--;
        }
      }
      if (!oldest) {
        withCommit.push(commit.id);
        oldest = commit;
      }
      await this.checkSubject(commit, data);
      tip = commit;
      this.flags.set(commit.id, (this.flags.get(commit.id) ?? 0) | SQUASH_SEEN);
      tips.add(commit.id);
      tipCount++;
    }
    if (tipCount === 0) fail("error: the revision range is empty");
    else if (tipCount !== 1) fail("error: the revision range contains more than one tip commit");
    else if (oldest === tip) {
      fail("error: the revision range holds a single commit; nothing to squash");
    }
    const first = oldest as LogResult;
    const last = tip as LogResult;
    if (this.refsMode === "branches") await this.refuseBranchesInRange(withCommit, last.id);
    let message = data.squashMessage;
    if (this.edit) message = await this.buildSquashMessage(todo);
    return { oldest: first, tip: last, message };
  }

  /**
   * The branches that contain a commit of `withCommit` but not the tip (ref-filter's
   * `--contains`/`--no-contains`) refuse the squash: they could not be rewritten.
   */
  private async refuseBranchesInRange(withCommit: ObjectId[], tip: ObjectId): Promise<void> {
    const contains = async (id: ObjectId, c: ObjectId) =>
      id === c || (await this.commits.isAncestor(c, id));
    const names: string[] = [];
    for await (const ref of this.refsStore.list("refs/heads/")) {
      const id = (await this.refsStore.resolve(ref.name).catch(() => undefined))?.objectId;
      if (!id) continue;
      if (await contains(id, tip)) continue;
      let hit = false;
      for (const c of withCommit) {
        if (await contains(id, c)) {
          hit = true;
          break;
        }
      }
      if (hit) names.push(ref.name);
    }
    if (names.length === 0) return;
    const keyed = names.map((n) => ({ n, key: encodeGitPath(n) }));
    keyed.sort((a, b) => compareBytes(a.key, b.key));
    // %(refname:short): refs_shorten_unambiguous_ref
    const exists = (name: string) => this.refsStore.has(name).catch(() => false);
    const shortNames: string[] = [];
    for (const { n } of keyed) shortNames.push(await shortenUnambiguous(n, exists));
    const lines = [
      "error: the following branches cannot be rewritten as descendants of the squashed commit:",
      ...shortNames.map((n) => `  ${n}`),
    ];
    const advice = configValue(this.workingCopy, "advice.historyUpdateRefs");
    if (advice === undefined || (parseGitBool(advice) ?? true)) {
      lines.push(
        "hint: Use --update-refs=head to rewrite only the current branch and leave such branches untouched.",
        'hint: Disable this message with "git config set --global advice.historyUpdateRefs false"',
      );
    }
    fail(...lines);
  }

  /** squash_check_subject */
  private async checkSubject(commit: LogResult, data: SquashSubjects): Promise<void> {
    data.message = messageBody(commit.message);
    const eol = data.message.indexOf("\n");
    data.subject = eol < 0 ? data.message : data.message.slice(0, eol);
    if (data.subjects.size === 0) {
      data.squashMessage = completeLine(data.squashMessage + data.message);
      // a single autosquash prefix stripped, to squash `fixup! base` and `amend! base`
      const s = skipOneAutosquashPrefix(data.subject) ?? data.subject;
      data.subjects.set(s, SQUASH_AMEND_TARGET | SQUASH_SEEN);
      this.addFlags(commit.id, SQUASH_AMEND_TARGET);
    } else if (isAutosquashSubject(data.subject)) {
      await this.checkAutosquashSubject(commit, data);
    } else {
      data.subjects.set(data.subject, SQUASH_SEEN);
    }
  }

  private addFlags(id: ObjectId, flags: number): void {
    this.flags.set(id, (this.flags.get(id) ?? 0) | flags);
  }

  /** squash_check_autosquash_subject: the target of a `fixup!`/`squash!`/`amend!` commit. */
  private async checkAutosquashSubject(commit: LogResult, data: SquashSubjects): Promise<void> {
    // the prefixes skipped one at a time, to squash `a commit` with `fixup! fixup! a commit`
    let s: string | undefined = data.subject;
    for (let next = skipOneAutosquashPrefix(s); next !== undefined; ) {
      s = next;
      const flags = data.subjects.get(s) ?? 0;
      if (flags) return this.canAutosquash(commit, data, flags);
      next = skipOneAutosquashPrefix(s);
    }
    // `fixup! <hex object id>`, but not `fixup! HEAD^` or `fixup! main`
    const target = await this.commitNamed(s);
    if (target?.startsWith(s)) {
      let flags = (this.flags.get(target) ?? 0) & (SQUASH_SEEN | SQUASH_AMEND_TARGET);
      if (!flags) {
        const body = messageBody((await this.loadCommit(target)).message);
        const eol = body.indexOf("\n");
        flags = data.subjects.get(eol < 0 ? body : body.slice(0, eol)) ?? 0;
      }
      if (flags) return this.canAutosquash(commit, data, flags);
    }
    // subject prefix matches, in the strmap's order
    for (const key of strmapOrder(data.subjects.keys())) {
      let rest: string | undefined = skipOneAutosquashPrefix(data.subject);
      while (rest !== undefined) {
        if (key.startsWith(rest)) {
          return this.canAutosquash(commit, data, data.subjects.get(key) ?? 0);
        }
        rest = skipOneAutosquashPrefix(rest);
      }
    }
    fail(
      `error: cannot squash ${await this.abbreviateObjectId(commit.id)} (${data.subject}): ` +
        "its target is not being squashed",
    );
  }

  /** squash_check_can_autosquash */
  private async canAutosquash(
    commit: LogResult,
    data: SquashSubjects,
    flags: number,
  ): Promise<void> {
    this.addFlags(commit.id, flags & SQUASH_AMEND_TARGET);
    if (data.subject.startsWith("amend!")) await this.amendMessage(commit, data, flags);
    else if (data.subject.startsWith("squash!"))
      await this.squashSquashMessage(commit, data, flags);
  }

  /** squash_amend_message: an `amend!` commit's body replaces the base's message. */
  private async amendMessage(
    commit: LogResult,
    data: SquashSubjects,
    flags: number,
  ): Promise<void> {
    const body = trimStart(data.message.slice(data.subject.length));
    const name = await this.abbreviateObjectId(commit.id);
    if (!body) {
      this.stderr += `warning: ignoring ${name} (${data.subject}): message body is empty\n`;
      return;
    }
    if (data.edit) return;
    if (!(flags & SQUASH_AMEND_TARGET)) {
      fail(
        `error: cannot squash ${name} (${data.subject}) that does not target base commit ` +
          "without '--edit'",
      );
    }
    let sq = data.squashMessage;
    if (sq.startsWith("squash!")) {
      fail(
        `error: squashing ${name} (${data.subject}) would overwrite 'squash!' message, ` +
          "please combine them using '--edit'",
      );
    }
    if (sq.startsWith("fixup!")) sq = `amend${sq.slice(5)}`;
    sq = sq.startsWith("amend!") ? `${truncateToSubject(sq)}\n` : "";
    data.squashMessage = completeLine(sq + body);
  }

  /** squash_squash_message: a `squash!` commit's body appended to a `squash!` message. */
  private async squashSquashMessage(
    commit: LogResult,
    data: SquashSubjects,
    flags: number,
  ): Promise<void> {
    const body = trimStart(data.message.slice(data.subject.length));
    if (data.edit) return;
    const name = await this.abbreviateObjectId(commit.id);
    if (!(flags & SQUASH_AMEND_TARGET)) {
      fail(
        `error: cannot squash ${name} (${data.subject}) that does not target base commit ` +
          "without '--edit'",
      );
    }
    let sq = data.squashMessage;
    if (sq.startsWith("fixup!")) sq = `squash${truncateToSubject(sq).slice(5)}`;
    if (!sq.startsWith("squash!")) {
      fail(
        `error: squashing ${name} (${data.subject}) would discard its message, please ` +
          "combine them using '--edit'",
      );
    }
    data.squashMessage = completeLine(`${sq}\n${body}`);
  }

  /**
   * build_squash_message: the walked commits as a todo list rearranged as `--autosquash`
   * does, their messages under sequencer.c's headers (`# This is a combination of N
   * commits.`), a skipped message commented out, a squashing one's autosquash subject too.
   */
  private async buildSquashMessage(todo: ObjectId[]): Promise<string> {
    const comment = commentPrefixOf(this.workingCopy);
    const messages = new Map<ObjectId, string>();
    const messageOf = async (id: ObjectId) => {
      let m = messages.get(id);
      if (m === undefined) {
        m = (await this.loadCommit(id)).message;
        messages.set(id, m);
      }
      return m;
    };
    // todo_list_rearrange_squash takes a named target only when the list has it before
    const items = await rearrangeSquash(
      todo.map((id): TodoItem => ({ action: RebaseAction.PICK, id })),
      async (id) => subjectOf(await messageOf(id)),
      (name) => this.commitNamed(name),
    );
    if (!items) fail("error: could not prepare the squash message");
    const list = items as TodoItem[];
    // amend_replaces_target
    const amendReplacesTarget = (target: number) => {
      for (let i = target + 1; i < list.length && list[i]?.action !== RebaseAction.PICK; i++) {
        if (list[i]?.action === RebaseAction.SQUASH) return false;
        if (list[i]?.replaceMessage) return true;
      }
      return false;
    };
    let out = "";
    for (const [i, item] of list.entries()) {
      const squashing = item.action === RebaseAction.SQUASH || item.replaceMessage === true;
      const skip = item.action === RebaseAction.PICK ? amendReplacesTarget(i) : !squashing;
      const body = messageBody(await messageOf(item.id));
      let commented = 0;
      if (skip) commented = body.length;
      else if (squashing) {
        // squash_subject_comment_len
        if (body.startsWith("amend!") || body.startsWith("squash!") || body.startsWith("fixup!")) {
          commented = subjectLength(body);
        }
      }
      if (i === 0) out += `${comment} ${combinedMessage(list.length)}`;
      out += `\n${comment} `;
      const n = i + 1;
      out +=
        n === 1
          ? skip
            ? squashTexts.skipFirstMessage
            : squashTexts.firstMessage
          : skip
            ? squashTexts.skipNthMessage(n)
            : squashTexts.nthMessage(n);
      out += "\n\n";
      out = commentLines(out, body.slice(0, commented), comment);
      out = completeLine(out + body.slice(commented));
    }
    return out;
  }
}

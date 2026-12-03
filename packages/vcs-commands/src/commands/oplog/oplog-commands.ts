import { FileMode, type ObjectId } from "@statewalker/vcs-core";
import { decodeGitPath, encodeGitPath } from "@statewalker/vcs-utils/encoding";
import { collect } from "@statewalker/vcs-utils/streams";
import {
  attributesIndexOf,
  entryStatOf,
  findUntrackedFiles,
  modeFromWorktree,
  storeWorktreeFile,
  untrackedIndexPredicates,
  type Worktree,
} from "@statewalker/vcs-working-tree";

import { GitApiError, InvalidArgumentError } from "../../errors/index.js";
import { GitCommand } from "../../git-command.js";
import { coreBool, worktreeModeTrust } from "../core-config.js";
import { flatTree, OperationState, storeFlatTree } from "../merge-support.js";
import { markIndexUpdate } from "../post-index-change.js";
import { planTreeRestore, restoreCaseOptions, writeTreeRestorePlan } from "../tree-restore.js";
import { type CheckedEntry, pruneEmptyParents } from "../worktree-overwrite-checks.js";
import { worktreePathRules } from "../worktree-path-rules.js";
import { usesBranch } from "../worktree-support.js";
import {
  decodeIndexFlags,
  encodeIndexFlags,
  OPLOG_REF,
  OPLOG_ROOT_REFS,
  OPLOG_STATE_DIRS,
  OPLOG_STATE_FILES,
  OPLOG_UNRECORDED_REFS,
  OPLOG_VERSION,
  type OplogIndexFlag,
  type OplogTrailers,
  oplogMessage,
  parseOplogMessage,
  refRecorded,
} from "./oplog-layout.js";

/** Names this operation in worktree write failures. */
const OPLOG = "oplog";

/** A ref as a snapshot records it. */
export interface OplogRef {
  name: string;
  /** The object a direct ref names */
  id?: ObjectId;
  /** The ref a symbolic ref names */
  target?: string;
}

/** What a snapshot holds, read back. */
export interface OplogSnapshot {
  commit: ObjectId;
  trailers: OplogTrailers;
  refs: OplogRef[];
  /** The raw tag objects each direct ref peels through, by ref name */
  tags: Map<string, Uint8Array[]>;
  index?: ObjectId;
  worktree?: ObjectId;
  state?: ObjectId;
}

/** One snapshot of {@link OplogListCommand}'s list. */
export interface OplogEntry {
  /** The snapshot commit */
  commit: ObjectId;
  /** Its committer time (seconds since the epoch) */
  time: number;
  /** Its committer time zone (`+0000`) */
  tzOffset: string;
  operation: string;
  arguments: string[];
}

/** What {@link OplogSnapshotCommand} wrote. */
export interface OplogSnapshotResult {
  /** The snapshot commit, now `refs/oplog` */
  commit: ObjectId;
}

/** What {@link OplogRestoreCommand} did. */
export interface OplogRestoreResult {
  /** The snapshot restored */
  restored: ObjectId;
  /** The snapshot of the state before the restore: restoring it undoes the restore */
  snapshot: ObjectId;
  /** The refs whose value changed (deleted ones included), HEAD among them */
  refs: string[];
}

/**
 * A restore refused before anything changed: a ref it would move (or the branch the restored
 * HEAD names) is checked out in another worktree, or the snapshot was taken in another
 * worktree (`setForce(true)` restores anyway); or the restore would overwrite a file or
 * directory its own snapshot cannot give back (ignored files, a nested repository, a
 * submodule), which no option overrides.
 */
export class OplogRestoreRefusedError extends GitApiError {
  constructor(
    message: string,
    readonly details: { refName?: string; worktreePath?: string; path?: string } = {},
  ) {
    super(message);
    this.name = "OplogRestoreRefusedError";
    this.withExitCode(128);
  }
}

/** Bytes of a blob, empty when missing. */
async function blobBytes(
  blobs: { load(id: ObjectId): Promise<AsyncIterable<Uint8Array> | undefined> },
  id: ObjectId,
): Promise<Uint8Array> {
  const content = await blobs.load(id);
  return content ? collect(content) : new Uint8Array();
}

/** git's `object <id>` header of a raw tag. */
function tagTarget(raw: Uint8Array): ObjectId | undefined {
  const text = new TextDecoder("latin1").decode(raw.subarray(0, 200));
  return /^object ([0-9a-f]+)\n/.exec(text)?.[1];
}

/** The snapshot machinery the three commands share. */
abstract class OplogCommand<T> extends GitCommand<T> {
  protected get state(): OperationState {
    return new OperationState(this.workingCopy.checkout, this.refsStore);
  }

  /** The repository's object store. */
  protected get objects() {
    const objects = this.workingCopy.history.objects;
    if (!objects) throw new GitApiError("fatal: the operations log needs an object store");
    return objects;
  }

  /** The type of an object, undefined when it is missing. */
  protected async typeOf(id: ObjectId): Promise<string | undefined> {
    const objects = this.objects;
    const type = await objects.objectType?.(id).catch(() => undefined);
    if (type) return type;
    return (await objects.get(id).catch(() => undefined))?.type;
  }

  /** The current value of the refs a snapshot of `prefixes` records, HEAD and root refs too. */
  protected async currentRefs(prefixes: readonly string[] | undefined): Promise<OplogRef[]> {
    const out: OplogRef[] = [];
    const add = (name: string, value: { objectId?: ObjectId; target?: string } | undefined) => {
      if (!value) return;
      if (typeof value.target === "string") out.push({ name, target: value.target });
      else if (value.objectId) out.push({ name, id: value.objectId });
    };
    add("HEAD", (await this.refsStore.get("HEAD").catch(() => undefined)) as never);
    const listed: OplogRef[] = [];
    for await (const ref of this.refsStore.list("refs/")) {
      if ((OPLOG_UNRECORDED_REFS as readonly string[]).includes(ref.name)) continue;
      if (!refRecorded(ref.name, prefixes)) continue;
      if ("target" in ref && typeof ref.target === "string") {
        listed.push({ name: ref.name, target: ref.target });
      } else if ("objectId" in ref && ref.objectId) {
        listed.push({ name: ref.name, id: ref.objectId });
      }
    }
    listed.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    out.push(...listed);
    for (const name of OPLOG_ROOT_REFS) {
      add(name, (await this.refsStore.get(name).catch(() => undefined)) as never);
    }
    return out;
  }

  /** The state files of the operation in progress, by their path in git's directory. */
  protected async currentStateFiles(): Promise<Map<string, Uint8Array>> {
    const checkout = this.workingCopy.checkout;
    const out = new Map<string, Uint8Array>();
    if (!checkout?.readStateFile) return out;
    const walk = async (dir: string) => {
      for (const name of (await checkout.listStateDir?.(dir)) ?? []) {
        const path = `${dir}/${name}`;
        const kind = (await checkout.lstatStateFile?.(path))?.kind;
        if (kind === "directory") await walk(path);
        else if (kind === undefined || kind === "file") {
          const bytes = await checkout.readStateFile?.(path);
          if (bytes) out.set(path, bytes);
          else if (kind === undefined) await walk(path);
        }
      }
    };
    for (const dir of OPLOG_STATE_DIRS) await walk(dir);
    for (const name of OPLOG_STATE_FILES) {
      const bytes = await checkout.readStateFile(name);
      if (bytes) out.set(name, bytes);
    }
    return out;
  }

  /** The worktree's files as `git stash` stores them: tracked, and untracked when asked. */
  private async worktreeFiles(
    worktree: Worktree,
    tracked: Map<string, number>,
    untracked: boolean,
    ignored: boolean,
  ): Promise<Map<string, CheckedEntry>> {
    const trust = worktreeModeTrust(this.workingCopy, worktree);
    const out = new Map<string, CheckedEntry>();
    for (const [path, mode] of tracked) {
      if (mode === FileMode.GITLINK) continue;
      const file = await worktree.getEntry(path);
      if (!file || file.isDirectory) continue;
      const stored = await storeWorktreeFile(this.blobs, worktree, path, file);
      out.set(path, { objectId: stored.id, mode: modeFromWorktree(file.mode, mode, trust) });
    }
    if (untracked) {
      const index = untrackedIndexPredicates(
        new Set(tracked.keys()),
        coreBool(this.workingCopy, "ignorecase", false),
      );
      for await (const file of findUntrackedFiles(worktree, index.isTracked, {
        hasTrackedUnder: index.hasTrackedUnder,
        includeIgnored: ignored,
      })) {
        if (file.path.endsWith("/")) continue;
        const stored = await storeWorktreeFile(this.blobs, worktree, file.path, file.entry);
        out.set(file.path, {
          objectId: stored.id,
          mode: modeFromWorktree(file.entry.mode, undefined, trust),
        });
      }
    }
    return out;
  }

  /** A blob of `text` (its bytes as git paths: escaped bytes as themselves). */
  private async textBlob(text: string): Promise<CheckedEntry> {
    const bytes = encodeGitPath(text);
    return { objectId: await this.blobs.store([bytes], bytes.length), mode: FileMode.REGULAR_FILE };
  }

  private async bytesBlob(bytes: Uint8Array): Promise<CheckedEntry> {
    return { objectId: await this.blobs.store([bytes], bytes.length), mode: FileMode.REGULAR_FILE };
  }

  /**
   * Writes a snapshot of the repository's state and makes it `refs/oplog` (see
   * `oplog-layout.ts` for what it holds).
   */
  protected async takeSnapshot(options: {
    operation: string;
    arguments: string[];
    refs?: string[];
    untracked: boolean;
    ignored: boolean;
  }): Promise<ObjectId> {
    const objects = this.objects;
    const parents: ObjectId[] = [];
    const keepCommit = (id: ObjectId) => {
      if (!parents.includes(id)) parents.push(id);
    };
    const root = new Map<string, CheckedEntry>();

    // refs
    const refs = await this.currentRefs(options.refs);
    const refEntries = new Map<string, CheckedEntry>();
    for (const [i, ref] of refs.entries()) {
      refEntries.set(`${i}/name`, await this.textBlob(`${ref.name}\n`));
      refEntries.set(
        `${i}/target`,
        await this.textBlob(ref.target !== undefined ? `ref: ${ref.target}\n` : `${ref.id}\n`),
      );
      let id = ref.id;
      for (let k = 0; id !== undefined && k < 32; k++) {
        const type = await this.typeOf(id);
        if (type === "commit") {
          keepCommit(id);
          break;
        }
        if (type === "tree" || type === "blob") {
          refEntries.set(`${i}/peeled`, {
            objectId: id,
            mode: type === "tree" ? FileMode.TREE : FileMode.REGULAR_FILE,
          });
          break;
        }
        if (type !== "tag") break;
        const object = await objects.get(id);
        if (!object) break;
        const raw = object.bytes ?? (await collect(object.content));
        refEntries.set(`${i}/tag/${k}`, await this.bytesBlob(raw));
        id = tagTarget(raw);
      }
    }
    if (refEntries.size > 0) {
      root.set("refs", {
        objectId: await storeFlatTree(this.trees, refEntries),
        mode: FileMode.TREE,
      });
    }

    // the index and the worktree
    const worktree = this.optionalWorktree;
    if (worktree) {
      const run = async () => {
        const stages: Array<Map<string, CheckedEntry>> = [
          new Map(),
          new Map(),
          new Map(),
          new Map(),
        ];
        const flags: Array<[string, OplogIndexFlag[]]> = [];
        const tracked = new Map<string, number>();
        let emptyBlob = false;
        for await (const entry of this.staging.entries()) {
          stages[entry.stage]?.set(entry.path, { objectId: entry.objectId, mode: entry.mode });
          if (entry.stage === 0 || !tracked.has(entry.path)) tracked.set(entry.path, entry.mode);
          const f: OplogIndexFlag[] = [];
          if (entry.skipWorktree) f.push("skip-worktree");
          if (entry.intentToAdd) f.push("intent-to-add");
          if (entry.assumeValid) f.push("assume-unchanged");
          if (f.length > 0 && entry.stage === 0) flags.push([entry.path, f]);
          // an intent-to-add entry names the empty blob, which git does not store
          if (entry.intentToAdd && !emptyBlob) {
            await this.blobs.store([new Uint8Array()], 0);
            emptyBlob = true;
          }
        }
        const index = new Map<string, CheckedEntry>();
        for (const [stage, entries] of stages.entries()) {
          if (entries.size > 0) {
            index.set(`stage${stage}`, {
              objectId: await storeFlatTree(this.trees, entries),
              mode: FileMode.TREE,
            });
          }
        }
        if (flags.length > 0) index.set("flags", await this.textBlob(encodeIndexFlags(flags)));
        if (index.size > 0) {
          root.set("index", {
            objectId: await storeFlatTree(this.trees, index),
            mode: FileMode.TREE,
          });
        }
        const files = await this.worktreeFiles(
          worktree,
          tracked,
          options.untracked,
          options.ignored,
        );
        if (files.size > 0) {
          root.set("worktree", {
            objectId: await storeFlatTree(this.trees, files),
            mode: FileMode.TREE,
          });
        }
      };
      await (worktree.batch ? worktree.batch(run) : run());
    }

    // the operation in progress, and what its files name
    const stateFiles = await this.currentStateFiles();
    if (stateFiles.size > 0) {
      const state = new Map<string, CheckedEntry>();
      const kept = new Map<string, CheckedEntry>();
      const hex = this.objectFormat.hexLength;
      const idPattern = new RegExp(`\\b[0-9a-f]{${hex}}\\b`, "g");
      for (const [path, bytes] of stateFiles) {
        state.set(path, await this.bytesBlob(bytes));
        const text = new TextDecoder("latin1").decode(bytes);
        for (const id of new Set(text.match(idPattern) ?? [])) {
          const type = await this.typeOf(id);
          if (type === "commit") keepCommit(id);
          else if (type === "tree" || type === "blob") {
            kept.set(id, {
              objectId: id,
              mode: type === "tree" ? FileMode.TREE : FileMode.REGULAR_FILE,
            });
          }
        }
      }
      root.set("state", { objectId: await storeFlatTree(this.trees, state), mode: FileMode.TREE });
      if (kept.size > 0) {
        root.set("keep", { objectId: await storeFlatTree(this.trees, kept), mode: FileMode.TREE });
      }
    }

    const tree = await storeFlatTree(this.trees, root);
    const previous = (await this.refsStore.resolve(OPLOG_REF).catch(() => undefined))?.objectId;
    const author = this.resolveAuthor();
    const committer = this.resolveCommitter(author);
    const message = oplogMessage({
      operation: options.operation,
      arguments: options.arguments,
      ...(options.refs ? { refs: options.refs } : {}),
      untracked: options.untracked,
      worktree: worktree !== undefined,
      worktreeId: await this.currentWorktreeId(),
      ...(previous ? { previous } : {}),
      version: OPLOG_VERSION,
    });
    const commit = await this.commits.store({
      tree,
      parents: previous ? [previous, ...parents.filter((p) => p !== previous)] : parents,
      author,
      committer,
      message,
    });
    const result = await this.refsStore.batch(
      [{ name: OPLOG_REF, old: previous ?? null, new: commit }],
      this.reflogLine(`oplog: ${options.operation}`),
    );
    if (!result.ok) {
      const why = result.rejected.map((r) => r.reason).join(", ");
      throw new GitApiError(`fatal: cannot update ref '${OPLOG_REF}': ${why}`).withExitCode(128);
    }
    return commit;
  }

  /** This working copy's worktree as a snapshot names it: `main` or a linked worktree's id. */
  protected async currentWorktreeId(): Promise<string> {
    const list = (await this.workingCopy.worktrees?.list().catch(() => undefined)) ?? [];
    return list.find((wt) => wt.current)?.id ?? "main";
  }

  /** The commit a revision names, refused unless it is a snapshot. */
  protected async snapshotCommit(revision: string): Promise<ObjectId> {
    const id = await this.resolveRevision(revision).catch(() => undefined);
    const peeled = id
      ? await this.revisionResolver()
          .peelTags(id)
          .catch(() => undefined)
      : undefined;
    if (peeled?.type !== "commit") {
      throw new GitApiError(`fatal: not a valid snapshot: ${revision}`).withExitCode(128);
    }
    return peeled.id;
  }

  /** A snapshot read back. */
  protected async readSnapshot(commit: ObjectId): Promise<OplogSnapshot> {
    const loaded = await this.commits.load(commit).catch(() => undefined);
    const trailers = loaded ? parseOplogMessage(loaded.message) : undefined;
    if (!loaded || !trailers) {
      throw new GitApiError(`fatal: ${commit} is not an operations-log snapshot`).withExitCode(128);
    }
    if (trailers.version > OPLOG_VERSION) {
      throw new GitApiError(
        `fatal: snapshot ${commit} has layout version ${trailers.version}; this version reads ${OPLOG_VERSION}`,
      ).withExitCode(128);
    }
    const top = new Map<string, ObjectId>();
    for await (const entry of this.trees.loadTree(loaded.tree)) top.set(entry.name, entry.id);
    const snapshot: OplogSnapshot = {
      commit,
      trailers,
      refs: [],
      tags: new Map(),
      ...(top.has("index") ? { index: top.get("index") } : {}),
      ...(top.has("worktree") ? { worktree: top.get("worktree") } : {}),
      ...(top.has("state") ? { state: top.get("state") } : {}),
    };
    const refsTree = top.get("refs");
    if (refsTree) {
      const entries = await flatTree(this.trees, refsTree);
      const slots = new Set([...entries.keys()].map((p) => p.split("/")[0] as string));
      const ordered = [...slots].sort((a, b) => Number(a) - Number(b));
      for (const slot of ordered) {
        const nameEntry = entries.get(`${slot}/name`);
        const targetEntry = entries.get(`${slot}/target`);
        if (!nameEntry || !targetEntry) continue;
        const name = decodeGitPath(await blobBytes(this.blobs, nameEntry.objectId)).replace(
          /\n$/,
          "",
        );
        const value = decodeGitPath(await blobBytes(this.blobs, targetEntry.objectId)).replace(
          /\n$/,
          "",
        );
        if (value.startsWith("ref: ")) snapshot.refs.push({ name, target: value.slice(5) });
        else snapshot.refs.push({ name, id: value });
        const tags: Uint8Array[] = [];
        for (let k = 0; entries.has(`${slot}/tag/${k}`); k++) {
          tags.push(await blobBytes(this.blobs, entries.get(`${slot}/tag/${k}`)?.objectId ?? ""));
        }
        if (tags.length > 0) snapshot.tags.set(name, tags);
      }
    }
    return snapshot;
  }
}

/**
 * Records the repository's state as a snapshot commit on `refs/oplog` (the operations log,
 * statewalker/webrun-vcs#855; no git counterpart): every ref (or the prefixes given), HEAD and
 * the root refs, the index with its conflict stages, the worktree as `git stash -u` stores it
 * and the files of an operation in progress. Nothing else changes: the index, the worktree
 * and every other ref stay as they are. `refs/oplog` is an ordinary ref, so native git keeps
 * every snapshot's objects (`git gc`), checks them (`git fsck`) and can transfer them; see
 * `oplog-layout.ts` for the tree.
 *
 * @example
 * ```typescript
 * const { commit } = await git.oplogSnapshot().setOperation("rebase").setArguments(["main"]).call();
 * await git.rebase().setUpstream("main").call();
 * // undo the rebase, whatever it left
 * await git.oplogRestore().setSnapshot(commit).call();
 * ```
 */
export class OplogSnapshotCommand extends OplogCommand<OplogSnapshotResult> {
  private operation = "snapshot";
  private args: string[] = [];
  private refs?: string[];
  private untracked = true;
  private ignored = false;

  /** The operation the snapshot is taken before (its message and `Oplog-Operation:`). */
  setOperation(operation: string): this {
    this.checkCallable();
    if (!operation || operation.includes("\n")) {
      throw new InvalidArgumentError("operation", operation, "an operation is one line of text");
    }
    this.operation = operation;
    return this;
  }

  /** The operation's arguments (`Oplog-Arguments:`). */
  setArguments(args: string[]): this {
    this.checkCallable();
    this.args = [...args];
    return this;
  }

  /**
   * Records only the refs under these prefixes (`refs/heads/`) or of these names; HEAD and
   * the root refs are always recorded. Default: every ref.
   */
  setRefs(prefixes: string[] | undefined): this {
    this.checkCallable();
    this.refs = prefixes ? [...prefixes] : undefined;
    return this;
  }

  /** Whether untracked files are recorded (default true, as `git stash -u`). */
  setIncludeUntracked(untracked: boolean): this {
    this.checkCallable();
    this.untracked = untracked;
    return this;
  }

  /** Whether ignored files are recorded too (default false, as `git stash -a` when true). */
  setIncludeIgnored(ignored: boolean): this {
    this.checkCallable();
    this.ignored = ignored;
    if (ignored) this.untracked = true;
    return this;
  }

  async call(): Promise<OplogSnapshotResult> {
    this.checkCallable();
    this.setCallable(false);
    if (this.optionalWorktree) await this.readCurrentIndex();
    const commit = await this.takeSnapshot({
      operation: this.operation,
      arguments: this.args,
      ...(this.refs ? { refs: this.refs } : {}),
      untracked: this.untracked,
      ignored: this.ignored,
    });
    return { commit };
  }
}

/**
 * Brings a snapshot of the operations log back (statewalker/webrun-vcs#855): first a snapshot
 * of the current state is taken (operation `restore`, so the restore can be undone by
 * restoring it), then
 *
 * 1. the recorded refs under `refs/` move in one transaction, those created since the
 *    snapshot (within the prefixes it recorded) are deleted unless {@link setKeepNewRefs};
 *    symbolic refs, HEAD and the root refs follow (a detached HEAD cannot join a multi-ref
 *    transaction); tag objects gone since are written back;
 * 2. the worktree is brought to the snapshot's files (files it did not record are removed,
 *    untracked ones only when it recorded untracked files; ignored files stay), then the
 *    index is written with the recorded entries, stages and flags;
 * 3. the files of an operation in progress are replaced by the recorded ones.
 *
 * A ref checked out in another worktree that would move refuses the restore before anything
 * changes ({@link OplogRestoreRefusedError}) unless {@link setForce}.
 *
 * @example
 * ```typescript
 * const { snapshot } = await git.oplogRestore().setSnapshot("refs/oplog~1").call();
 * // and back
 * await git.oplogRestore().setSnapshot(snapshot).call();
 * ```
 */
export class OplogRestoreCommand extends OplogCommand<OplogRestoreResult> {
  private snapshot = OPLOG_REF;
  private force = false;
  private keepNewRefs = false;

  /** The snapshot to restore (an id or a revision: `refs/oplog~2`). Default: `refs/oplog`. */
  setSnapshot(snapshot: string): this {
    this.checkCallable();
    this.snapshot = snapshot;
    return this;
  }

  /** Moves branches checked out in other worktrees too. */
  setForce(force: boolean): this {
    this.checkCallable();
    this.force = force;
    return this;
  }

  /** Keeps the refs created since the snapshot (default: they are deleted). */
  setKeepNewRefs(keep: boolean): this {
    this.checkCallable();
    this.keepNewRefs = keep;
    return this;
  }

  async call(): Promise<OplogRestoreResult> {
    this.checkCallable();
    this.setCallable(false);
    const worktree = this.optionalWorktree;
    if (worktree) await this.readCurrentIndex();
    const commit = await this.snapshotCommit(this.snapshot);
    const target = await this.readSnapshot(commit);

    // what moves, checked before anything changes
    const current = await this.currentRefs(target.trailers.refs);
    const currentByName = new Map(current.map((r) => [r.name, r]));
    const targetByName = new Map(target.refs.map((r) => [r.name, r]));
    const same = (a: OplogRef | undefined, b: OplogRef | undefined) =>
      a?.id === b?.id && a?.target === b?.target;
    const changed: string[] = [];
    for (const ref of target.refs) {
      if (!same(currentByName.get(ref.name), ref)) changed.push(ref.name);
    }
    for (const ref of current) {
      if (targetByName.has(ref.name)) continue;
      // root refs and HEAD are state: always back as recorded
      if (this.keepNewRefs && ref.name.startsWith("refs/")) continue;
      changed.push(ref.name);
    }
    if (!this.force) {
      const here = await this.currentWorktreeId();
      const there = target.trailers.worktreeId ?? "main";
      if (here !== there) {
        throw new OplogRestoreRefusedError(
          `fatal: snapshot ${commit} was taken in worktree '${there}', not '${here}'`,
        );
      }
    }
    const head = targetByName.get("HEAD")?.target;
    await this.refuseCheckedOut(head && !changed.includes(head) ? [...changed, head] : changed);

    const pre = await this.takeSnapshot({
      operation: "restore",
      arguments: [commit],
      untracked: true,
      ignored: false,
    });
    const preSnapshot = await this.readSnapshot(pre);
    if (worktree && target.trailers.worktree) {
      const refusal = await this.overwriteRefusal(worktree, target, preSnapshot);
      if (refusal) {
        // nothing restored: the restore's own snapshot goes again
        // (a log another writer moved meanwhile keeps it: nothing is lost)
        await this.refsStore.batch(
          [{ name: OPLOG_REF, old: pre, new: preSnapshot.trailers.previous ?? null }],
          this.reflogLine("oplog: restore refused"),
        );
        throw new OplogRestoreRefusedError(
          `fatal: refusing to overwrite '${refusal}': the restore's snapshot cannot give it back (ignored, or in a nested repository)`,
          { path: refusal },
        );
      }
    }

    await this.restoreRefs(target, currentByName, changed, commit);
    if (worktree && target.trailers.worktree) {
      await this.restoreWorktreeAndIndex(worktree, target, preSnapshot);
    }
    await this.restoreState(target);
    return { restored: commit, snapshot: pre, refs: changed };
  }

  /** git's `die_if_checked_out` for every ref that moves, unless forced. */
  private async refuseCheckedOut(names: string[]): Promise<void> {
    const worktrees = this.workingCopy.worktrees;
    if (this.force || !worktrees) return;
    const list = await worktrees.list().catch(() => []);
    for (const name of names) {
      if (!name.startsWith("refs/")) continue;
      for (const wt of list) {
        if (wt.current || !usesBranch(wt, name)) continue;
        throw new OplogRestoreRefusedError(
          `fatal: refusing to move '${name}', checked out at '${wt.path}'`,
          { refName: name, worktreePath: wt.path },
        );
      }
    }
  }

  private async restoreRefs(
    target: OplogSnapshot,
    current: Map<string, OplogRef>,
    changed: string[],
    commit: ObjectId,
  ): Promise<void> {
    const objects = this.objects;
    // tag objects deleted since: written back from their recorded bytes
    for (const raws of target.tags.values()) {
      for (const raw of raws) await objects.put("tag", raw.length, [raw]);
    }
    const log = this.reflogLine(`oplog: restore ${commit}`);
    const targetByName = new Map(target.refs.map((r) => [r.name, r]));
    const isRef = (name: string) => name.startsWith("refs/");
    const commands: Array<{
      name: string;
      old?: ObjectId | null;
      new: ObjectId | null;
      noDeref: true;
    }> = [];
    const symbolic: OplogRef[] = [];
    for (const name of changed) {
      if (!isRef(name)) continue;
      const want = targetByName.get(name);
      const now = current.get(name);
      const old = now?.id !== undefined ? now.id : now ? undefined : null;
      if (want?.id !== undefined) {
        commands.push({ name, ...(old !== undefined ? { old } : {}), new: want.id, noDeref: true });
      } else {
        if (now)
          commands.push({ name, ...(old !== undefined ? { old } : {}), new: null, noDeref: true });
        if (want?.target !== undefined) symbolic.push(want);
      }
    }
    if (commands.length > 0) {
      const result = await this.refsStore.batch(commands, log);
      if (!result.ok) {
        const why = result.rejected.map((r) => `${r.name}: ${r.reason}`).join(", ");
        throw new GitApiError(`fatal: cannot restore refs: ${why}`).withExitCode(128);
      }
    }
    for (const ref of symbolic) {
      await this.refsStore.setSymbolic(ref.name, ref.target as string, log as never);
    }
    // HEAD, on its own (a detached HEAD cannot join a multi-ref transaction)
    if (changed.includes("HEAD")) {
      const want = targetByName.get("HEAD");
      if (want?.target !== undefined) {
        await this.refsStore.setSymbolic("HEAD", want.target, log as never);
      } else if (want?.id !== undefined) {
        const result = await this.refsStore.batch(
          [{ name: "HEAD", new: want.id, noDeref: true }],
          log,
        );
        if (!result.ok) throw new GitApiError("fatal: cannot restore HEAD").withExitCode(128);
      }
    }
    // the root refs: as recorded, or gone
    for (const name of changed) {
      if (isRef(name) || name === "HEAD") continue;
      const want = targetByName.get(name);
      if (want?.id !== undefined) await this.state.setRef(name, want.id);
      else await this.state.removeRef(name);
    }
  }

  /** The worktree paths a restore writes: the snapshot's files `now` lacks or holds otherwise. */
  private writingSet(
    want: Map<string, CheckedEntry>,
    have: Map<string, CheckedEntry>,
  ): Set<string> {
    const writing = new Set<string>();
    for (const [path, entry] of want) {
      const before = have.get(path);
      if (!before || before.objectId !== entry.objectId || before.mode !== entry.mode) {
        writing.add(path);
      }
    }
    return writing;
  }

  /**
   * The first path a restore would overwrite or remove whose content `now` (the restore's own
   * snapshot) does not hold: a file in the way that was not recorded (ignored), or anything in a
   * directory in the way that was not (ignored files, a nested repository, a submodule).
   */
  private async overwriteRefusal(
    worktree: Worktree,
    target: OplogSnapshot,
    now: OplogSnapshot,
  ): Promise<string | undefined> {
    const want = await flatTree(this.trees, target.worktree);
    const have = await flatTree(this.trees, now.worktree);
    const checked = new Set<string>();
    for (const path of this.writingSet(want, have)) {
      const parts = path.split("/");
      for (let k = 1; k <= parts.length; k++) {
        const at = parts.slice(0, k).join("/");
        if (checked.has(at)) continue;
        checked.add(at);
        const entry = await worktree.getEntry(at);
        if (!entry) break;
        if (entry.mode === FileMode.GITLINK) return at;
        if (!entry.isDirectory) {
          if (!have.has(at)) return at;
          break;
        }
        if (k < parts.length) continue;
        // a directory where a file goes: everything in it must be recorded
        for await (const inner of worktree.walk({
          pathPrefix: at,
          includeIgnored: true,
          includeDirectories: true,
        })) {
          if (inner.mode === FileMode.GITLINK) return inner.path;
          if (!inner.isDirectory && !have.has(inner.path)) return inner.path;
        }
      }
    }
    return undefined;
  }

  private async restoreWorktreeAndIndex(
    worktree: Worktree,
    target: OplogSnapshot,
    now: OplogSnapshot,
  ): Promise<void> {
    const want = await flatTree(this.trees, target.worktree);
    const have = await flatTree(this.trees, now.worktree);
    const trackedNow = new Set<string>();
    for await (const entry of this.staging.entries()) trackedNow.add(entry.path);
    const indexTrees = new Map<string, ObjectId>();
    if (target.index) {
      for await (const entry of this.trees.loadTree(target.index)) {
        indexTrees.set(entry.name, entry.id);
      }
    }
    const stage0 = await flatTree(this.trees, indexTrees.get("stage0"));

    const run = async () => {
      // removals first: a file `d` makes way for `d/x`
      const removing = [...have.keys()]
        .filter((p) => !want.has(p) && (target.trailers.untracked || trackedNow.has(p)))
        .sort();
      for (const path of removing) {
        const entry = await worktree.getEntry(path);
        if (entry && !entry.isDirectory) {
          await worktree.remove(path);
          await pruneEmptyParents(worktree, path);
        }
      }
      const writing = this.writingSet(want, have);
      if (writing.size > 0 && target.worktree) {
        const trust = worktreeModeTrust(this.workingCopy, worktree);
        const plan = await planTreeRestore(this.trees, this.blobs, target.worktree, OPLOG, {
          symlinks: true,
          ...(await restoreCaseOptions(worktree, coreBool(this.workingCopy, "ignorecase", false))),
          ...worktreePathRules(this.workingCopy, worktree),
          reservedNames: worktree.capabilities?.reservedNames,
          writing,
        });
        await writeTreeRestorePlan(
          worktree,
          this.blobs,
          { ...plan, entries: plan.entries.filter((e) => writing.has(e.path)), gitlinks: [] },
          OPLOG,
          {
            symlinks: trust.symlinks,
            replaceInTheWay: true,
            discardUntracked: true,
            attributes: {
              direction: "checkout",
              index: attributesIndexOf([...stage0].map(([p, e]) => [p, e.objectId] as const)),
            },
          },
        );
      }

      // the index: the recorded entries, the stat of files that hold their content
      const flags = indexTrees.has("flags")
        ? decodeIndexFlags(
            decodeGitPath(await blobBytes(this.blobs, indexTrees.get("flags") as ObjectId)),
          )
        : new Map<string, Set<OplogIndexFlag>>();
      const builder = this.staging.createBuilder();
      for (const stage of [0, 1, 2, 3] as const) {
        const entries =
          stage === 0 ? stage0 : await flatTree(this.trees, indexTrees.get(`stage${stage}`));
        for (const [path, entry] of entries) {
          const f = stage === 0 ? flags.get(path) : undefined;
          const file = want.get(path);
          const holds =
            stage === 0 &&
            entry.mode !== FileMode.GITLINK &&
            file?.objectId === entry.objectId &&
            file.mode === entry.mode;
          const disk = holds ? await worktree.getEntry(path) : undefined;
          builder.add({
            path,
            objectId: entry.objectId,
            mode: entry.mode,
            stage,
            ...(disk && !disk.isDirectory ? entryStatOf(disk) : { size: 0, mtime: 0 }),
            ...(f?.has("skip-worktree") ? { skipWorktree: true } : {}),
            ...(f?.has("intent-to-add") ? { intentToAdd: true } : {}),
            ...(f?.has("assume-unchanged") ? { assumeValid: true } : {}),
          });
        }
      }
      this.staging.clearResolveUndo?.();
      markIndexUpdate(this.staging, { workdir: true });
      await builder.finish();
      await this.staging.write();
    };
    await (worktree.batch ? worktree.batch(run) : run());
  }

  private async restoreState(target: OplogSnapshot): Promise<void> {
    const state = this.state;
    if (!state.supported) return;
    for (const name of [...OPLOG_STATE_DIRS, ...OPLOG_STATE_FILES]) await state.remove(name);
    if (!target.state) return;
    for (const [path, entry] of await flatTree(this.trees, target.state)) {
      await state.write(path, await blobBytes(this.blobs, entry.objectId));
    }
  }
}

/**
 * The operations log, newest first (statewalker/webrun-vcs#855): each snapshot on
 * `refs/oplog` with its time, operation and arguments, following each snapshot's
 * `Oplog-Previous:` trailer. An empty list when there is no log.
 *
 * @example
 * ```typescript
 * for (const e of await git.oplogList().call()) {
 *   console.log(e.commit, new Date(e.time * 1000), e.operation, e.arguments.join(" "));
 * }
 * ```
 */
export class OplogListCommand extends OplogCommand<OplogEntry[]> {
  private limit?: number;

  /** At most `limit` snapshots, the newest. */
  setLimit(limit: number | undefined): this {
    this.checkCallable();
    this.limit = limit;
    return this;
  }

  async call(): Promise<OplogEntry[]> {
    this.checkCallable();
    this.setCallable(false);
    const out: OplogEntry[] = [];
    let next = (await this.refsStore.resolve(OPLOG_REF).catch(() => undefined))?.objectId;
    const seen = new Set<ObjectId>();
    while (next && !seen.has(next) && (this.limit === undefined || out.length < this.limit)) {
      seen.add(next);
      const commit = await this.commits.load(next).catch(() => undefined);
      const trailers = commit ? parseOplogMessage(commit.message) : undefined;
      if (!commit || !trailers) break;
      out.push({
        commit: next,
        time: commit.committer.timestamp,
        tzOffset: commit.committer.tzOffset,
        operation: trailers.operation,
        arguments: trailers.arguments,
      });
      next = trailers.previous;
    }
    return out;
  }
}

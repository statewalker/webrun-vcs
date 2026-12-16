import type {
  BlobRead,
  Blobs,
  Commit,
  Commits,
  CompatObjects,
  ObjectId,
  PersonIdent,
  PromisorRun,
  Ref,
  RefLogOptions,
  RefRemoveOptions,
  Refs,
  RefTransactionHook,
  SymbolicRef,
  Tag,
  Tags,
  Tree,
  TreeEntry,
  Trees,
} from "@statewalker/vcs-core";
import {
  createReplacedBlobs,
  createReplacedCommits,
  createReplacedTags,
  createReplacedTrees,
  type GraftFileBase,
  graftFileBaseDir,
  graftFileReader,
  hasReplacements,
  isSymbolicRef,
  type LoadedObjectReplacements,
  loadObjectReplacements,
  objectFormatOf,
  overlayMethods,
} from "@statewalker/vcs-core";
import { PackedRefsInvalidLineError, packedRefsLineMessage } from "@statewalker/vcs-store-files";
import {
  type ObjectFormat,
  OrderedMap,
  type ProgressMonitor,
  parseGitBool,
} from "@statewalker/vcs-utils";
import {
  type AttributesSourceResolver,
  basicStatMatches,
  clearSkipWorktreeFromPresentFiles,
  compareWithWorktree,
  IndexChangedError,
  IndexCorruptError,
  isIndexUnborn,
  type OperationOptions,
  type SparseCheckoutPatterns,
  type Staging,
  type WorkingCopy,
  type Worktree,
} from "@statewalker/vcs-working-tree";
import { vreportf } from "./commands/apply/apply-parse.js";
import { attributesSourceResolver } from "./commands/attributes-source.js";
import {
  checkAutoCommentChar,
  enterAutoCommentCharWarning,
} from "./commands/comment-char-config.js";
import {
  configLoadError,
  createIdAbbreviator,
  type IdAbbreviator,
  whitespaceConfigError,
  worktreeModeTrust,
} from "./commands/core-config.js";
import type { ForkPointSource } from "./commands/fork-point.js";
import { FSMONITOR_DAEMON_IPC_NAME, queryFsmonitorDaemon } from "./commands/fsmonitor-ipc.js";
import { type FsmonitorRun, refreshFsmonitor } from "./commands/fsmonitor-refresh.js";
import { type HookHost, HookSession, refTransactionHookOf } from "./commands/git-hooks.js";
import {
  authorIdentOf,
  committerIdentOf,
  hostEnvironmentOf,
  type IdentRole,
  resolveIdentDate,
  withoutCrud,
} from "./commands/git-ident.js";
import { indexHostOf, indexReadErrorsOf, indexVersionConfigError } from "./commands/index-host.js";
import { loadLegacyRemote } from "./commands/legacy-remotes.js";
import { type Mailmap, readRepositoryMailmap } from "./commands/mailmap.js";
import type { MergeBaseGraph } from "./commands/merge-bases.js";
import { mergeDriverCommandRunnerOf } from "./commands/merge-driver-command.js";
import type { MergeDriverCommandRunner } from "./commands/merge-drivers.js";
import type { NotesContext } from "./commands/notes-support.js";
import { commonGitFileDisplay } from "./commands/object-store/objects-directory.js";
import { walkTreeDesc } from "./commands/plumbing-shared.js";
import { postIndexChangeHookOf } from "./commands/post-index-change.js";
import { createPromisorFetcher, promisorOf } from "./commands/promisor-remote.js";
import { reflogLine } from "./commands/reflog-messages.js";
import { rerereClear, runRerere } from "./commands/rerere.js";
import {
  type ArgumentFiles,
  lstatExists,
  type WorktreeLookup,
} from "./commands/revision-filenames.js";
import { type ResolveOptions, RevisionResolver } from "./commands/revision-resolver.js";
import { type SignRequest, signCommit } from "./commands/signing.js";
import { readSparseCheckoutPatterns } from "./commands/sparse-checkout-support.js";
import type { CheckoutRef } from "./commands/tree-restore.js";
import { indexReadDeath } from "./commands/worktree-support.js";
import {
  GitApiError,
  InvalidConfigError,
  NoHeadError,
  NotACommitError,
  RefNotFoundError,
} from "./errors/index.js";
import { RemoteConfigStore } from "./remote-config/index.js";

/**
 * Extended Trees interface with legacy method names for command compatibility.
 */
export interface CommandTrees extends Trees {
  /** Load tree entries - alias for load() */
  loadTree(id: ObjectId): AsyncIterable<TreeEntry>;
  /** Store tree - alias for store() */
  storeTree(entries: Tree): Promise<ObjectId>;
}

/**
 * Extended Refs interface with legacy method names for command compatibility.
 */
/** A ref store that runs the reference-transaction hook (the files store). */
interface TransactionHookStore {
  setTransactionHook?(hook: RefTransactionHook | undefined): void;
  getTransactionHook?(): RefTransactionHook | undefined;
}

/**
 * The reference-transaction hooks commands installed: a command without hooks removes one
 * of these left on its store (a command that wrote refs outside its `call`), never a hook
 * someone else set (the receive side of a local push, a library user).
 */
const commandTransactionHooks = new WeakSet<RefTransactionHook>();
/** The post-index-change hooks commands installed (see `installIndexWriteHook`). */
const commandIndexWriteHooks = new WeakSet<() => Promise<void>>();

export interface CommandRefs extends Refs {
  /** Delete a reference - alias for remove() */
  delete(name: string, options?: RefRemoveOptions): Promise<boolean>;
}

/**
 * Extended Tags interface with legacy method names for command compatibility.
 */
export interface CommandTags extends Tags {
  /** Store tag - alias for store() */
  storeTag(tag: Tag): Promise<ObjectId>;
  /** Load tag - alias for load() */
  loadTag(id: ObjectId): Promise<Tag | undefined>;
}

/**
 * Extended Commits interface with legacy method names for command compatibility.
 */
export interface CommandCommits extends Commits {
  /** Load commit - alias for legacy loadCommit() */
  load(id: ObjectId): Promise<Commit | undefined>;
  /** Store commit - alias for legacy storeCommit() */
  store(commit: Commit): Promise<ObjectId>;
}

/**
 * Create a CommandTrees adapter wrapping a Trees instance.
 */
function wrapTrees(trees: Trees): CommandTrees {
  const wrapper = trees as CommandTrees;
  if (!wrapper.loadTree) {
    wrapper.loadTree = async function* (id: ObjectId): AsyncIterable<TreeEntry> {
      const result = await trees.load(id);
      if (result) {
        yield* result;
      }
    };
  }
  if (!wrapper.storeTree) {
    wrapper.storeTree = (entries: Tree) => trees.store(entries);
  }
  return wrapper;
}

/**
 * Create a CommandRefs adapter wrapping a Refs instance.
 */
function wrapRefs(refs: Refs): CommandRefs {
  const wrapper = refs as CommandRefs;
  if (!wrapper.delete) {
    wrapper.delete = (name: string, options?: RefRemoveOptions) => refs.remove(name, options);
  }
  return wrapper;
}

/**
 * Create a CommandTags adapter wrapping a Tags instance.
 * Handles both new Tags interface (load/store) and legacy TagStore (loadTag/storeTag).
 */
function wrapTags(tags: Tags): CommandTags {
  const wrapper = tags as CommandTags & {
    loadTag?: (id: ObjectId) => Promise<Tag | undefined>;
    storeTag?: (tag: Tag) => Promise<ObjectId>;
  };
  // Add load/store if missing (old TagStore uses loadTag/storeTag)
  if (!wrapper.load && wrapper.loadTag) {
    wrapper.load = wrapper.loadTag;
  }
  if (!wrapper.store && wrapper.storeTag) {
    wrapper.store = wrapper.storeTag;
  }
  // Add loadTag/storeTag as aliases for new interface
  // Bind methods to preserve 'this' context
  if (!wrapper.loadTag) {
    const loadFn = wrapper.load;
    if (loadFn) {
      wrapper.loadTag = (id: ObjectId) => loadFn.call(wrapper, id);
    }
  }
  if (!wrapper.storeTag) {
    const storeFn = wrapper.store;
    if (storeFn) {
      wrapper.storeTag = (tag: Tag) => storeFn.call(wrapper, tag);
    }
  }
  return wrapper as CommandTags;
}

/**
 * Create a CommandCommits adapter wrapping a Commits instance.
 * Handles legacy CommitStore interface that uses loadCommit/storeCommit.
 */
function wrapCommits(commits: Commits): CommandCommits {
  const wrapper = commits as CommandCommits & {
    loadCommit?: (id: ObjectId) => Promise<Commit | undefined>;
    storeCommit?: (commit: Commit) => Promise<ObjectId>;
  };
  // Add load/store if missing (old CommitStore uses loadCommit/storeCommit)
  if (!wrapper.load && wrapper.loadCommit) {
    wrapper.load = wrapper.loadCommit;
  }
  if (!wrapper.store && wrapper.storeCommit) {
    wrapper.store = wrapper.storeCommit;
  }
  return wrapper as CommandCommits;
}

/** git's advice when it reads a grafts file (2.5x wording). */
const GRAFT_FILE_ADVICE = [
  "hint: Support for <GIT_DIR>/info/grafts is deprecated",
  "hint: and will be removed in a future Git version.",
  "hint:",
  'hint: Please use "git replace --convert-graft-file"',
  "hint: to convert the grafts into replace refs.",
  "hint:",
  "hint: Turn this message off by running",
  'hint: "git config set advice.graftFileDeprecated false"',
];

/**
 * Abstract base class for all Git commands.
 *
 * Implements the Command pattern with single-use semantics.
 * Each command instance can only be called once.
 *
 * Commands are constructed with a WorkingCopy that provides access to all repository components.
 *
 * Based on JGit's GitCommand<T> class.
 *
 * @typeParam T - The return type of the command's call() method
 */
/** Trees the commands sharing reads keep (see `GitCommand.shareReadsOf`). */
const SHARED_TREES = 1024;
/** Bytes of blob content the commands sharing reads keep, and the largest blob kept */
export const SHARED_BLOB_BYTES = 64 * 2 ** 20;
export const SHARED_BLOB_MAX = 2 ** 20;

/** Blob contents kept for the commands sharing reads, most recently used last */
export interface SharedBlobs {
  recent: OrderedMap<ObjectId, Uint8Array>;
  bytes: number;
}

/**
 * `blobs` keeping the small blobs it reads in `shared` until they are read again: `git log -p`
 * reads a file's version as the old side of one commit's diff and again as the new side of
 * the next one down, then no more. The bytes handed out are shared between the readers,
 * never to be changed.
 */
export function sharingBlobs(blobs: Blobs, shared: SharedBlobs): Blobs {
  const open = async (id: ObjectId): Promise<BlobRead | undefined> => {
    const known = shared.recent.get(id);
    if (known) {
      // the second read is mostly the last (newest first, a version is read as the old side
      // of the change after it, then as the new side of its own): it leaves the cache, which
      // so holds the versions still to come instead of the ones done with
      shared.recent.delete(id);
      shared.bytes -= known.length;
      return { size: known.length, bytes: known, content: single(known) };
    }
    const blob = await blobs.open?.(id);
    if (blob?.bytes && blob.size <= SHARED_BLOB_MAX) {
      // another open of the same id may have kept it while this one read: hand out that copy
      const kept = shared.recent.get(id);
      if (kept) return { size: kept.length, bytes: kept, content: single(kept) };
      shared.recent.set(id, blob.bytes);
      shared.bytes += blob.bytes.length;
      while (shared.bytes > SHARED_BLOB_BYTES && shared.recent.size > 0) {
        const oldest = shared.recent.oldestKey() as ObjectId;
        shared.bytes -= shared.recent.get(oldest)?.length ?? 0;
        shared.recent.delete(oldest);
      }
      if (shared.recent.size === 0) shared.bytes = 0;
    }
    return blob;
  };
  return overlayMethods(blobs, {
    open,
    load: async (id: ObjectId) => {
      const blob = await open(id);
      if (!blob) return undefined;
      return blob.bytes ? single(blob.bytes) : blob.content;
    },
    size: async (id: ObjectId) => {
      const blob = await open(id);
      if (!blob) return -1;
      if (!blob.bytes) await blob.content[Symbol.asyncIterator]().return?.();
      return blob.size;
    },
  });
}

/** One chunk as a stream */
async function* single(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  yield bytes;
}

/** The entry points (`call`, `callText`, ...) of each command class, found once per class */
const ENTRY_POINTS = new WeakMap<object, readonly string[]>();

/**
 * The names of the entry points a command's prototype chain defines (`call` and `callX`
 * methods), looked up once per class: `git log -p` makes a command per commit.
 */
function entryPointNames(prototype: object): readonly string[] {
  const known = ENTRY_POINTS.get(prototype);
  if (known) return known;
  const names = new Set<string>();
  for (
    let proto = prototype;
    proto && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto)
  ) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (!/^call(?:[A-Z]\w*)?$/.test(name)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(proto, name);
      if (typeof descriptor?.value === "function") names.add(name);
    }
  }
  const found = [...names];
  ENTRY_POINTS.set(prototype, found);
  return found;
}

export abstract class GitCommand<T> {
  protected readonly _workingCopy: WorkingCopy;
  private callable = true;
  private racyCheckInstalled = false;
  /** `--no-replace-objects` (false) or not given (undefined: config and environment decide) */
  protected useReplaceRefsOverride?: boolean;
  private replacementsLoad?: Promise<LoadedObjectReplacements | undefined>;
  private reflogActionOverride?: string;
  /** The time of this command's reflog lines, read once (git's ident_default_date). */
  private reflogClock?: number;
  /** The hooks this command runs (made when first asked for) */
  private hookSession?: HookSession;

  constructor(workingCopy: WorkingCopy) {
    this._workingCopy = workingCopy;
    this.installAttributesSource();
    // a partial clone's absent objects come from its promisor remotes (unless the library
    // user installed a fetcher of their own)
    const promisor = promisorOf(workingCopy);
    if (promisor && !promisor.fetcher) promisor.setFetcher(createPromisorFetcher(workingCopy));
    this.releaseHooksAfterCalls();
    this.dieOnUnreadablePackedRefs();
    this.dieOnUnreadableIndex();
    this.warnOfAutoCommentChar();
    this.holdFilterProcessesDuringCalls();
    this.startPromisorRunDuringCalls();
  }

  /**
   * Each outermost entry point is a run of the store's promisor (git's process,
   * statewalker/webrun-vcs#824): its batch fetches print to it, and its once-per-process
   * `lazy fetching disabled` warning is its own, whatever runs overlapping it do. A command
   * git runs in the same process, linked with {@link sharePromisorRunOf} or
   * {@link shareReadsOf}, runs in that command's run.
   */
  private startPromisorRunDuringCalls(): void {
    this.aroundEntryPoints(() => {
      if (this.promisorRunDepth++ > 0) {
        return () => {
          this.promisorRunDepth--;
        };
      }
      const inherited = this.promisorRunSource?.promisorRun();
      const handle = inherited ? undefined : promisorOf(this._workingCopy)?.startRun?.();
      this.activePromisorRun = inherited ?? handle?.run;
      return () => {
        if (--this.promisorRunDepth > 0) return;
        // reads after the call returned (a stream consumed later) stay in its run
        this.lastPromisorRun = this.activePromisorRun;
        this.activePromisorRun = undefined;
        handle?.end();
      };
    });
  }

  private promisorRunDepth = 0;
  private activePromisorRun?: PromisorRun;
  private lastPromisorRun?: PromisorRun;
  /** The command whose run this one shares ({@link sharePromisorRunOf}, {@link shareReadsOf}) */
  private promisorRunSource?: GitCommand<unknown>;

  /**
   * The promisor run this command's batch fetches belong to (see
   * {@link startPromisorRunDuringCalls}): the call's, else the run of the command it shares,
   * else its last call's; undefined before any call (the promisor's current run then).
   */
  protected promisorRun(): PromisorRun | undefined {
    return this.activePromisorRun ?? this.promisorRunSource?.promisorRun() ?? this.lastPromisorRun;
  }

  /** `blobs` whose batch fetches ({@link Blobs.prefetch}) belong to this command's run. */
  private inPromisorRun(blobs: Blobs): Blobs {
    const run = this.promisorRun();
    const prefetch = blobs.prefetch;
    if (!run || !prefetch) return blobs;
    const known = this.runBlobsViews.get(blobs);
    if (known?.run === run) return known.view;
    const view = Object.create(blobs) as Blobs;
    view.prefetch = (ids, given) => prefetch.call(blobs, ids, given ?? run);
    this.runBlobsViews.set(blobs, { run, view });
    return view;
  }

  /** {@link inPromisorRun}'s views, kept so each store reads as one object per run */
  private readonly runBlobsViews = new WeakMap<Blobs, { run: PromisorRun; view: Blobs }>();

  /**
   * Each entry point keeps the worktree's long-running filter processes
   * (`filter.<driver>.process`) running until it ends, then shuts them down (unless an outer
   * call still holds them): git starts such a process once per command run and stops it at
   * its exit, whatever the number of files filtered.
   */
  private holdFilterProcessesDuringCalls(): void {
    this.aroundEntryPoints(() => {
      let worktree: Worktree | undefined;
      try {
        worktree = this._workingCopy.worktree;
      } catch {
        // a bare repository's working copy refuses its worktree
        return undefined;
      }
      return worktree?.contentFilter?.holdProcesses?.();
    });
  }

  /**
   * The entry points that give git 2.5x's `core.commentChar=auto` deprecation warning (the
   * commands setting `warn_on_auto_comment_char`: commit, merge, rebase, revert,
   * cherry-pick); none by default.
   */
  protected autoCommentCharWarningEntryPoints(): readonly string[] {
    return [];
  }

  /** The git version whose rules this command follows (default the hook runner's). */
  protected gitCompatibility(): "2.43" | "2.56" {
    return this.hooks.compatibility;
  }

  /**
   * Wraps {@link autoCommentCharWarningEntryPoints}: the warning's lines go in front of the
   * result's `warnings` (git prints them as the configuration is first read), or of a
   * {@link GitApiError}'s `warnings` when the call fails; an inner call (a command this one
   * runs) adds none, as git's children see `GIT_AUTO_COMMENT_CHAR_CONFIG_WARNING_GIVEN`.
   */
  private warnOfAutoCommentChar(): void {
    const names = this.autoCommentCharWarningEntryPoints();
    if (names.length === 0) return;
    const self = this as unknown as Record<string, unknown>;
    for (const name of names) {
      const method = self[name];
      if (typeof method !== "function") continue;
      self[name] = async (...args: unknown[]) => {
        const { lines, leave } = enterAutoCommentCharWarning(
          this._workingCopy,
          this.gitCompatibility(),
        );
        try {
          const result = await (method as (...a: unknown[]) => Promise<unknown>).apply(this, args);
          if (!lines || !result || typeof result !== "object") return result;
          const earlier = (result as { warnings?: string[] }).warnings ?? [];
          return { ...(result as object), warnings: [...lines, ...earlier] };
        } catch (error) {
          if (lines && error instanceof GitApiError) {
            error.warnings = [...lines, ...(error.warnings ?? [])];
          }
          throw error;
        } finally {
          leave();
        }
      };
    }
  }

  /**
   * Each entry point turns the ref store's refusal of a packed-refs file (a last line without
   * its newline, a line too short to be a ref) into git's death (packed-backend.c
   * `die_unterminated_line`/`die_invalid_line`, exit 128), the
   * file named as git names it (`.git/packed-refs`, `./packed-refs` when bare, the common
   * directory's absolute path from a linked worktree).
   */
  private dieOnUnreadablePackedRefs(): void {
    const self = this as unknown as Record<string, unknown>;
    for (const name of entryPointNames(Object.getPrototypeOf(this))) {
      const method = self[name];
      if (typeof method !== "function") continue;
      self[name] = (...args: unknown[]) => {
        const result = (method as (...a: unknown[]) => unknown).apply(this, args);
        if (!result || typeof (result as Promise<unknown>).catch !== "function") return result;
        return (result as Promise<unknown>).catch(async (error: unknown) => {
          if (!(error instanceof PackedRefsInvalidLineError)) throw error;
          const path = await commonGitFileDisplay(this.hooks, this._workingCopy, "packed-refs");
          const message = vreportf("fatal: ", packedRefsLineMessage(error.kind, path, error.line));
          throw new GitApiError(message.slice(0, -1), {
            cause: error,
            exitCode: 128,
          });
        });
      };
    }
  }

  /**
   * Each entry point turns an index file the command could not read (`IndexCorruptError`:
   * a working copy keeps a corrupt index's error for the commands reading it, as git dies in
   * `do_read_index` only there) into git's death (`IndexUnreadableError`, exit 128), the file
   * named as git's `repo->index_file` names it (the working copy's `indexFileName`: `.git/index`
   * at a worktree's top, setup's spelling of `$GIT_DIR`, ...).
   */
  private dieOnUnreadableIndex(): void {
    const self = this as unknown as Record<string, unknown>;
    for (const name of entryPointNames(Object.getPrototypeOf(this))) {
      const method = self[name];
      if (typeof method !== "function") continue;
      self[name] = (...args: unknown[]) => {
        const result = (method as (...a: unknown[]) => unknown).apply(this, args);
        if (!result || typeof (result as Promise<unknown>).catch !== "function") return result;
        return (result as Promise<unknown>).catch((error: unknown) => {
          if (!(error instanceof IndexCorruptError)) throw error;
          // only the working copy's own deferred read is named after its index file: another
          // index a command reads (a linked worktree's in gc, a temporary one) goes as it is
          const wc = this._workingCopy as { indexFileName?: string; stagingReadError?: unknown };
          if (error !== wc.stagingReadError) throw error;
          const location = (this._workingCopy as { staging?: Staging }).staging?.indexLocation?.();
          throw indexReadDeath(error, wc.indexFileName ?? location?.path ?? ".git/index");
        });
      };
    }
  }

  /**
   * Each entry point of the command (`call`, `callText`, ...) puts back the ref store's
   * reference-transaction hook when it ends, whatever the outcome.
   */
  private releaseHooksAfterCalls(): void {
    const self = this as unknown as Record<string, unknown>;
    for (const name of entryPointNames(Object.getPrototypeOf(this))) {
      const method = self[name];
      if (typeof method !== "function") continue;
      self[name] = (...args: unknown[]) => {
        let result: unknown;
        try {
          result = (method as (...a: unknown[]) => unknown).apply(this, args);
        } catch (error) {
          this.releaseRefTransactionHook();
          throw error;
        }
        if (result && typeof (result as Promise<unknown>).finally === "function") {
          return (result as Promise<unknown>).finally(() => this.releaseRefTransactionHook());
        }
        this.releaseRefTransactionHook();
        return result;
      };
    }
  }

  /**
   * Runs `enter` as each entry point of the command (`call`, `callText`, ...) starts; the
   * function it returns runs when that call ends, whatever the outcome (subclasses scope
   * state to their calls with it: a transport command's promisor fetcher).
   */
  protected aroundEntryPoints(enter: () => (() => void | Promise<void>) | undefined): void {
    const self = this as unknown as Record<string, unknown>;
    for (const name of entryPointNames(Object.getPrototypeOf(this))) {
      const method = self[name];
      if (typeof method !== "function") continue;
      self[name] = (...args: unknown[]) => {
        const leave = enter();
        let result: unknown;
        try {
          result = (method as (...a: unknown[]) => unknown).apply(this, args);
        } catch (error) {
          void Promise.resolve(leave?.()).catch(() => {});
          throw error;
        }
        if (leave && result && typeof (result as Promise<unknown>).finally === "function") {
          // a leave returning a promise is awaited before the call settles
          return (result as Promise<unknown>).finally(leave);
        }
        void Promise.resolve(leave?.()).catch(() => {});
        return result;
      };
    }
  }

  /**
   * Lets git's content filter resolve an attribute source (`$GIT_ATTR_SOURCE`, `attr.tree`)
   * with git's revision syntax over this repository.
   */
  private installAttributesSource(): void {
    let worktree: Worktree | undefined;
    try {
      worktree = this._workingCopy.worktree;
    } catch {
      // a bare repository's working copy refuses its worktree
      return;
    }
    const filter = worktree?.contentFilter as
      | { setAttributesSourceResolver?: (resolve: AttributesSourceResolver) => void }
      | undefined;
    if (!filter?.setAttributesSourceResolver || !this._workingCopy.history) return;
    filter.setAttributesSourceResolver(attributesSourceResolver(() => this.revisionResolver()));
  }

  /**
   * git's `tweak_fsmonitor` on the index `staging` holds (see `refreshFsmonitor`): the monitor
   * asked once per index read, through the host's `fsmonitor` callback, else the hook
   * program `core.fsmonitor` names, run by the hook runner in the worktree top.
   */
  protected fsmonitorRefresh(staging: Staging): Promise<FsmonitorRun | undefined> {
    const config = RemoteConfigStore.from(this._workingCopy);
    const environment = hostEnvironmentOf(this._workingCopy);
    return refreshFsmonitor({
      staging,
      owner: this,
      // fsm_settings: a bare repository is incompatible, the monitor off (tweak_fsmonitor
      // then removes the extension)
      config: (key) =>
        key === "core.fsmonitor" && !this.hasWorktree() ? undefined : config.value(key),
      ignoreCase: parseGitBool(config.value("core.ignorecase")) === true,
      query: async (query) => {
        if (environment?.fsmonitor) return environment.fsmonitor.query(query);
        if (query.mode === "ipc") {
          // the builtin daemon at <git dir>/fsmonitor--daemon.ipc, through the host's port
          if (!environment?.openIpcPort) return undefined;
          const gitDir = await this.hooks.hostGitDir({ real: false });
          if (!gitDir) return undefined;
          const port = await environment.openIpcPort({
            service: "fsmonitor--daemon",
            path: `${gitDir}/${FSMONITOR_DAEMON_IPC_NAME}`,
          });
          const stdout = await queryFsmonitorDaemon(port, query.token);
          return stdout ? { exitCode: 0, stdout } : undefined;
        }
        if (query.command === undefined) return undefined;
        return this.hooks.runShellCommandBytes("fsmonitor", query.command, [
          String(query.version),
          query.token,
        ]);
      },
    });
  }

  /** Whether the working copy has a worktree (a bare repository's refuses to give one). */
  protected hasWorktree(): boolean {
    return "worktree" in this._workingCopy && !!this._workingCopy.worktree;
  }

  /**
   * The hooks this command runs (git's `run_hooks_opt`), through the host environment's
   * `hookRunner`; with none, no hook runs.
   */
  protected get hooks(): HookSession {
    if (!this.hookSession) this.hookSession = new HookSession(this._workingCopy);
    return this.hookSession;
  }

  /**
   * Runs configured merge drivers' commands (`merge.<name>.driver`, git's `ll_ext_merge`)
   * through {@link hooks}: their output joins the hooks', and without a hook runner a path
   * is a conflict keeping ours, with a warning.
   */
  protected get mergeDriverCommands(): MergeDriverCommandRunner {
    return mergeDriverCommandRunnerOf(this.hooks);
  }

  /**
   * `commit` signed for `sign` as git's `commit_tree_extended` signs what a command writes
   * (`-S[<keyid>]`, `commit.gpgSign`), the signing program run in the worktree top; `commit`
   * as it is when `sign` is undefined. `tail`: the command's lines after a failed signing
   * (default `fatal: failed to write commit object`).
   *
   * @throws SigningFailedError when the signature cannot be made
   */
  protected async signedCommit(
    sign: SignRequest,
    commit: Commit,
    tail?: readonly string[],
  ): Promise<Commit> {
    if (sign === undefined) return commit;
    let cwd: string | undefined;
    try {
      cwd = await this.hooks.hostWorkingDirectory();
    } catch {
      cwd = undefined;
    }
    return signCommit(this._workingCopy, sign, commit, {
      ...(cwd !== undefined ? { cwd } : {}),
      ...(tail ? { tail } : {}),
    });
  }

  /**
   * Reads the legacy remote `name` (`$GIT_COMMON_DIR/remotes/<name>`, then `branches/<name>`)
   * as git 2.x's `remote_get` does before it looks the remote up, so this working copy's
   * `RemoteConfigStore`s see it (see `loadLegacyRemote`); nothing under git 3.0.
   *
   * @returns what git prints on stderr reading them, for this command's compatibility
   */
  protected async loadLegacyRemote(name: string): Promise<string[]> {
    return (await loadLegacyRemote(this._workingCopy, name, this.hooks.compatibility)).messages;
  }

  /**
   * Runs this command's hooks in another command's session: a command that runs another
   * (merge committing, rebase picking) gathers the output of both in one place. With `env`,
   * this command's hooks also get those variables, as the hooks of a git command git runs as
   * a child process with them set (a sequencer's `git commit` with GIT_REFLOG_ACTION).
   */
  shareHooksOf(source: GitCommand<unknown>, env?: Record<string, string>): this {
    this.hookSession = env ? source.hooks.withEnv(env) : source.hooks;
    return this;
  }

  /**
   * Runs this command's batch fetches in `source`'s promisor run (statewalker/webrun-vcs#845):
   * a command git runs in the same process (log's diff per commit, status's verbose diff), so
   * the once-per-process `lazy fetching disabled` warning is given once for both. A child git
   * runs as a process of its own (bisect's `git checkout`, checkout's `git stash create`) is
   * not linked and keeps a run of its own (statewalker/webrun-vcs#847), as does one over
   * another store (a submodule's). `shareHooksOf` and `configureChild` do not link: pull's
   * `git merge`/`git fetch` and cherry-pick's `git commit` warn once more, as git's child
   * processes do; `shareReadsOf` (an in-process diff of log or show) links.
   */
  sharePromisorRunOf(source: GitCommand<unknown>): this {
    if (source === this) return this;
    const own = promisorOf(this._workingCopy);
    if (own && own === promisorOf(source._workingCopy)) this.promisorRunSource = source;
    return this;
  }

  /**
   * @internal Runs this command's hooks in their own session over `host` (where they are
   * found, the directory they run in, `GIT_DIR`): a git child process started elsewhere than
   * the worktree top, as a submodule's fetch runs in its git directory; `env`: variables its
   * hooks get too (the child's own, as `GIT_WORK_TREE` from `--work-tree`).
   */
  useHookHost(host: HookHost, env?: Record<string, string>): this {
    const session = new HookSession(host);
    this.hookSession = env ? session.withEnv(env) : session;
    return this;
  }

  /**
   * What the hooks this command ran wrote, in order, with git's hints about hooks it ignored
   * (`advice.ignoredHook`): git relays all of it on its stderr (a hook's stdout included,
   * except for the hooks whose stdout git keeps apart). Empty when no hook ran.
   */
  getHookOutput(): string {
    return this.hookSession?.output ?? "";
  }

  /** What the hooks whose stdout git keeps on its own stdout (pre-push) wrote there. */
  getHookStdout(): string {
    return this.hookSession?.stdout ?? "";
  }

  /**
   * Reports the progress of the command's long local phases, as `--progress` makes git print
   * them, with git's phase names and totals (JGit's `ProgressMonitor`): checkout and clone's
   * checkout ("Updating files"), gc and repack ("Enumerating objects", "Counting objects",
   * "Compressing objects", "Writing objects", "Removing duplicate objects"), a clone's or
   * fetch's index-pack ("Receiving objects", "Resolving deltas") and fsck ("Checking object
   * directories", "Checking objects", "Verifying reverse pack-indexes", "Checking
   * connectivity"). Commands without such phases report nothing. "Compressing objects" counts
   * pack-objects' delta candidates (`prepare_pack`'s `should_attempt_deltas`), including the
   * objects too large for our delta search; gc's commit-graph phases and cruft packs report
   * nothing.
   *
   * A monitor that throws cancels the command: the error propagates out of `call()`, and the
   * repository is left as git leaves the command interrupted there (no temporary pack, no
   * index lock, refs and HEAD unchanged).
   *
   * @example
   * ```typescript
   * await git.checkout().setName("main").setProgress(({ phase, done, total }) => {
   *   console.error(`${phase}: ${done}/${total}`);
   * }).call();
   * ```
   */
  setProgress(monitor: ProgressMonitor | undefined): this {
    this.checkCallable();
    this.progress = monitor;
    return this;
  }

  /** The monitor given to {@link setProgress}. */
  protected progress?: ProgressMonitor;

  /**
   * The action named in the reflog lines this command writes, in place of its own (git's
   * `GIT_REFLOG_ACTION`): `git pull` runs its merge as `pull`, so the line reads
   * `pull: Fast-forward`. Each command uses it where git does: as the whole message of
   * `checkout`, as the prefix of `commit`, `merge`, `fetch`, `rebase`, `cherry-pick`.
   */
  setReflogAction(action: string): this {
    this.checkCallable();
    this.reflogActionOverride = action;
    return this;
  }

  /** The reflog action set with {@link setReflogAction}, else `fallback`. */
  protected reflogAction(fallback: string): string {
    return this.reflogActionOverride ?? fallback;
  }

  /** Whether {@link setReflogAction} named an action. */
  protected hasReflogAction(): boolean {
    return this.reflogActionOverride !== undefined;
  }

  /**
   * A reflog line's options: `message` with `who` (a commit's committer) as its identity,
   * else git's committer ident from the environment and configuration, at the time this
   * command first asked for a line.
   */
  protected reflogLine(message: string, who?: PersonIdent): RefLogOptions {
    return reflogLine(this._workingCopy, message, who, this.clock());
  }

  /**
   * The clock of this command's identities and reflog lines, in seconds: read once per
   * command (a rebase's finish logs the branch and HEAD at one time, as git's process reads
   * its default date once), and again where git resets it ({@link resetClock}).
   */
  protected clock(): number {
    this.reflogClock ??= Math.floor(Date.now() / 1000);
    return this.reflogClock;
  }

  /**
   * git's `reset_ident_date()`: the clock read again, for the commit about to be made and
   * the lines after it (the sequencer does this before each pick).
   */
  protected resetClock(): number {
    this.reflogClock = Math.floor(Date.now() / 1000);
    return this.reflogClock;
  }

  /**
   * The committer of a commit (or tagger of a tag) this command makes, as git resolves it
   * (`resolveCommitterIdent`): `GIT_COMMITTER_*`, `committer.*`, `user.*`, the clock;
   * `fallback`'s name and email (an identity given explicitly) where git would guess them;
   * never `fallback`'s date.
   */
  protected resolveCommitter(fallback?: Pick<PersonIdent, "name" | "email">): PersonIdent {
    return committerIdentOf(this._workingCopy, { now: this.clock(), fallback });
  }

  /**
   * The author of a commit this command makes, as git resolves it (`resolveAuthorIdent`):
   * `GIT_AUTHOR_*`, `author.*`, `user.*`, the clock; `fallback`'s name and email where git
   * would guess them.
   */
  protected resolveAuthor(fallback?: Pick<PersonIdent, "name" | "email">): PersonIdent {
    return authorIdentOf(this._workingCopy, { now: this.clock(), fallback });
  }

  /**
   * An identity named explicitly (`--author=<who>`), dated as git dates `role` now; its
   * name and email without crud, as git writes them.
   */
  protected datedIdent(role: IdentRole, who: { name: string; email: string }): PersonIdent {
    const date = resolveIdentDate(role, hostEnvironmentOf(this._workingCopy), this.clock());
    return { name: withoutCrud(who.name), email: withoutCrud(who.email), ...date };
  }

  /** What git's notes code reads and writes through this command (`notes-support.ts`). */
  protected notesContext(): NotesContext {
    const tags = this.tagsStore;
    return {
      workingCopy: this._workingCopy,
      blobs: this.blobs,
      trees: this.trees,
      commits: this.commits,
      refs: this.refsStore,
      ...(tags ? { tags } : {}),
      author: () => this.resolveAuthor(),
      committer: () => this.resolveCommitter(),
      reflogLine: (message) => this.reflogLine(message),
      objectFormat: this.objectFormat,
      // a full object id is itself (get_oid_basic); the resolver would also look for refs
      // spelled as it, for an ambiguity warning the notes commands do not print — a ref
      // lookup per line of `git notes copy --stdin` that costs most of its time
      resolve: (name) =>
        name.length === this.objectFormat.hexLength && /^[0-9a-fA-F]+$/.test(name)
          ? Promise.resolve(name.toLowerCase())
          : this.revisionResolver()
              .resolve(name)
              .catch(() => undefined),
    };
  }

  // ============ Store Accessors ============

  /**
   * The repository's object format (`extensions.objectFormat`): the length of its ids, its
   * null id, empty tree and empty blob. SHA-1 unless the repository is SHA-256.
   */
  protected get objectFormat(): ObjectFormat {
    return objectFormatOf(this._workingCopy.history);
  }

  /**
   * The repository's compatibility object format (`extensions.compatObjectFormat`): its id
   * map and converted objects; undefined without one.
   */
  protected get compatObjects(): CompatObjects | undefined {
    return this._workingCopy.history.objects?.compat;
  }

  /** Whether `id` is a full lowercase hex id of the repository's format (40, or 64 digits) */
  protected isFullObjectId(id: string): boolean {
    return id.length === this.objectFormat.hexLength && /^[0-9a-f]+$/.test(id);
  }

  /**
   * Whether this command reads objects through replace refs and grafts (see {@link commits}).
   * git applies them to every object read but those of gc, prune, pack-objects, upload-pack,
   * index-pack, fsck and commit-graph; the commands doing those override this to read the
   * objects as stored.
   */
  protected readsReplacedObjects(): boolean {
    return true;
  }

  /** The stored objects, as {@link storedCommits} reads commits. */
  private historyOf(): NonNullable<WorkingCopy["history"]> {
    if (this.objectsView) return this.objectsView;
    if (!this._workingCopy.history) {
      throw new Error("WorkingCopy.history is required for commands");
    }
    return this._workingCopy.history;
  }

  /** The stores this command reads and writes objects through (see {@link setObjectsView}) */
  private objectsView?: NonNullable<WorkingCopy["history"]>;

  /**
   * Read and write blobs, trees and commits through `history` instead of the working copy's
   * stores: a view over them, such as `--remerge-diff`'s in-memory overlay (git's
   * `tmp_objdir`), so what this command stores never reaches the repository.
   */
  setObjectsView(history: NonNullable<WorkingCopy["history"]>): this {
    this.checkCallable();
    this.objectsView = history;
    this.replacedViews = undefined;
    return this;
  }

  /** Whether an object was read through the replacements (git then read them, and printed) */
  private replacementsRead = false;

  /** The views of the stored objects through the replacements, made once per command */
  private replacedViews?: {
    blobs: Blobs;
    trees: CommandTrees;
    commits: CommandCommits;
    tags?: CommandTags;
  };

  private views() {
    if (!this.replacedViews) {
      const history = this.historyOf();
      const load = () => {
        this.replacementsRead = true;
        return this.objectReplacements();
      };
      const storedTrees = wrapTrees(history.trees as unknown as Trees);
      const trees = createReplacedTrees(storedTrees, load);
      const rawTags = history.tags ? wrapTags(history.tags as unknown as Tags) : undefined;
      const tags = rawTags ? createReplacedTags(rawTags, load) : undefined;
      this.replacedViews = {
        blobs: createReplacedBlobs(history.blobs as unknown as Blobs, load),
        // the legacy names read through the view too
        trees: overlayMethods(trees, {
          loadTree: async function* (id: ObjectId): AsyncIterable<TreeEntry> {
            const entries = await trees.load(id);
            if (entries) yield* entries;
          },
        }),
        commits: createReplacedCommits(
          wrapCommits(history.commits as unknown as Commits),
          load,
        ) as CommandCommits,
        ...(tags
          ? { tags: overlayMethods(tags, { loadTag: (id: ObjectId) => tags.load(id) }) }
          : {}),
      };
    }
    return this.replacedViews;
  }

  /**
   * Access blob storage: a blob replaced by `refs/replace/<id>` reads as its replacement,
   * unless this command reads the objects as stored ({@link readsReplacedObjects}).
   */
  protected get blobs(): Blobs {
    const blobs = this.readsReplacedObjects() ? this.views().blobs : this.storedBlobs;
    const shared = this.sharedBlobs;
    if (!shared || !blobs.open) return this.inPromisorRun(blobs);
    if (this.sharedBlobsView?.of !== blobs) {
      this.sharedBlobsView = { of: blobs, view: sharingBlobs(blobs, shared) };
    }
    return this.inPromisorRun(this.sharedBlobsView.view);
  }

  /** Blob contents read lately by the commands sharing reads ({@link shareReadsOf}) */
  private sharedBlobs?: SharedBlobs;
  private sharedBlobsView?: { of: Blobs; view: Blobs };

  /**
   * Access tree storage: a tree replaced by `refs/replace/<id>` reads as its replacement,
   * unless this command reads the objects as stored ({@link readsReplacedObjects}).
   */
  protected get trees(): CommandTrees {
    return this.readsReplacedObjects() ? this.views().trees : this.storedTrees;
  }

  /**
   * Access commit storage, as git reads commits: a commit replaced by `refs/replace/<id>`
   * reads as its replacement (keeping its id), a commit in `info/grafts` with its grafted
   * parents, a shallow commit with none; merge bases, ancestry and walks follow them (see
   * `createReplacedCommits`). Without replace refs or grafts, or in a command that reads the
   * objects as stored ({@link readsReplacedObjects}), it is the store itself.
   */
  protected get commits(): CommandCommits {
    return this.readsReplacedObjects() ? this.views().commits : this.storedCommits;
  }

  /** The blobs as stored, without replace refs. */
  protected get storedBlobs(): Blobs {
    return this.inPromisorRun(this.historyOf().blobs as unknown as Blobs);
  }

  /** The trees as stored, without replace refs. */
  protected get storedTrees(): CommandTrees {
    return wrapTrees(this.historyOf().trees as unknown as Trees);
  }

  /** The commits as stored, without replace refs or grafts. */
  protected get storedCommits(): CommandCommits {
    return wrapCommits(this.historyOf().commits as unknown as Commits);
  }

  /**
   * Whether replace refs apply to this command's history walks: `false` is git's
   * `--no-replace-objects`. Unset, `core.useReplaceRefs` (default true) decides, and
   * `GIT_NO_REPLACE_OBJECTS` in the host environment turns them off.
   */
  setUseReplaceRefs(use: boolean): this {
    this.checkCallable();
    this.useReplaceRefsOverride = use;
    return this;
  }

  /** Whether replace refs apply (see {@link setUseReplaceRefs}). */
  protected useReplaceRefs(): boolean {
    if (this.useReplaceRefsOverride !== undefined) return this.useReplaceRefsOverride;
    if (hostEnvironmentOf(this._workingCopy)?.noReplaceObjects) return false;
    const value = this._workingCopy.config
      ? RemoteConfigStore.from(this._workingCopy).value("core.useReplaceRefs")
      : undefined;
    return parseGitBool(value) ?? true;
  }

  /**
   * Where a relative `GIT_GRAFT_FILE` is read from: the worktree top (the git directory when
   * `core.bare`), as the host names it (the working copy's `hostGitDir`), where git's setup
   * has changed to before opening the file; undefined when the host path is unknown.
   */
  protected graftFileBase(): GraftFileBase | undefined {
    const gitDir = (this._workingCopy.config as { hostGitDir?: string } | undefined)?.hostGitDir;
    if (gitDir === undefined) return undefined;
    const bare = this._workingCopy.config
      ? parseGitBool(RemoteConfigStore.from(this._workingCopy).value("core.bare"))
      : undefined;
    return { dir: graftFileBaseDir(gitDir, bare) };
  }

  /**
   * The directory git runs in, as the host names it: the worktree top (the git directory when
   * `core.bare`), where git reads a relative path from the configuration
   * (`fetch.fsck.skipList`); from the working copy's `hostGitDir`, else from the repository's
   * FilesApi root. Undefined when the host path is unknown.
   */
  protected async hostWorkingDir(): Promise<string | undefined> {
    const known = this.graftFileBase()?.dir;
    if (known !== undefined) return known;
    const gitDir = await this.hooks.hostGitDir({ real: false }).catch(() => undefined);
    if (gitDir === undefined) return undefined;
    const bare = this._workingCopy.config
      ? parseGitBool(RemoteConfigStore.from(this._workingCopy).value("core.bare"))
      : undefined;
    return graftFileBaseDir(gitDir, bare);
  }

  /** The commits as git's history walks read them: {@link commits}. */
  protected get walkCommits(): CommandCommits {
    return this.commits;
  }

  /**
   * The replace refs and grafts this command's reads apply, read once; undefined when there
   * are none (or they cannot be read).
   */
  protected objectReplacements(): Promise<LoadedObjectReplacements | undefined> {
    return this.loadedReplacements().then((r) => (hasReplacements(r) ? r : undefined));
  }

  /**
   * The replace refs and grafts as read, with the messages git prints while reading them
   * (`bad graft data`, `bad replace ref name`), read once.
   */
  protected loadedReplacements(): Promise<LoadedObjectReplacements | undefined> {
    if (!this.replacementsLoad) {
      const environment = hostEnvironmentOf(this._workingCopy);
      const replaceRefBase = environment?.replaceRefBase;
      // GIT_GRAFT_FILE: that file is read in place of info/grafts (an empty one is a grafts
      // file all the same: git gives its deprecation advice)
      const readGraftFile = graftFileReader(environment, this.graftFileBase());
      this.replacementsLoad = loadObjectReplacements({
        refs: this.refsStore,
        useReplaceRefs: this.useReplaceRefs(),
        ...(replaceRefBase !== undefined ? { replaceRefBase } : {}),
        ...(readGraftFile ? { readGraftFile } : {}),
      }).catch(() => undefined);
    }
    return this.replacementsLoad;
  }

  /**
   * What git prints on stderr while it reads the replace refs and grafts, once this command
   * has read an object through them (`git log`, `git rev-parse HEAD~1`; not `git rev-parse
   * HEAD`, which reads no object): `warning: bad replace ref name: <name>`, the advice that
   * `info/grafts` is deprecated (unless `advice.graftFileDeprecated` is false), `error: bad
   * graft data: <line>`. The advice is worded as git 2.5x words it.
   */
  async replacementMessages(): Promise<string[]> {
    if (!this.replacementsRead) return [];
    const loaded = await this.loadedReplacements();
    if (!loaded) return [];
    const advice =
      loaded.graftFile &&
      parseGitBool(
        this._workingCopy.config
          ? RemoteConfigStore.from(this._workingCopy).value("advice.graftFileDeprecated")
          : undefined,
      ) !== false
        ? GRAFT_FILE_ADVICE
        : [];
    return [...loaded.replaceMessages, ...advice, ...loaded.graftMessages];
  }

  /**
   * The error lines git prints on stderr when it prepares the object database and reads the
   * repository's alternates (odb.c: `error: object directory <path> does not exist; check
   * .git/objects/info/alternates`, `error: unable to normalize alternate object path: <path>`,
   * `error: <path>: ignoring alternate object stores, nesting too deep`), in git's order; empty
   * when the alternates read cleanly. git prints them once per process, when it first looks up
   * an object (status, log, diff, fsck, gc, fetch, push, commit all do), so a caller printing a
   * command's stderr prints these once, first. Where git runs child git processes it repeats
   * them per child (gc's repack and prune, 2.5x fsck's `refs verify` and index-pack checks,
   * commit), and 2.43's `rev-parse HEAD` reads no object and prints none: ours are read with
   * the repository, once.
   *
   * This is the channel for these lines: commands whose results have no stderr of their own
   * (status, log, diff, commit, fetch, push, clone, ...) leave them here for the caller to print
   * first. Where a result carries git's stderr they are folded in as well, first and once:
   * `FsckResult.errorOutput`/`findings` and `GcResult.errors`.
   */
  alternatesErrors(): string[] {
    return [...(this._workingCopy.history?.objects?.alternates?.errors ?? [])];
  }

  /** Marks that this command read objects through the replacements (see replacementMessages). */
  protected markReplacementsRead(): void {
    this.replacementsRead = true;
  }

  /**
   * Access tag storage: an annotated tag replaced by `refs/replace/<id>` reads as its
   * replacement, unless this command reads the objects as stored.
   * Named tagsStore to avoid conflict with command properties.
   */
  protected get tagsStore(): CommandTags | undefined {
    if (this.readsReplacedObjects()) return this.views().tags;
    const tags = this.historyOf().tags as unknown as Tags | undefined;
    return tags ? wrapTags(tags) : undefined;
  }

  /**
   * Access refs storage.
   * Named refsStore to avoid conflict with command properties.
   */
  protected get refsStore(): CommandRefs {
    if (!this._workingCopy.history) {
      throw new Error("WorkingCopy.history is required for commands");
    }
    const refs = wrapRefs(this._workingCopy.history.refs as unknown as Refs);
    this.installRefTransactionHook(refs);
    return refs;
  }

  /**
   * Deletes `names` whatever their values, as git's `delete_refs` (branch -d, tag -d, remote
   * prune): on a store with `removeAll`, one transaction for them all (git 2.5x), or as git
   * 2.43's files backend when the hooks follow 2.43 (their reference-transaction calls and
   * a failure's outcome differ); else one by one. Returns the names that no longer exist
   * and the failure, if any (git reports it after the others are deleted).
   */
  protected async removeRefsAsGit(
    names: string[],
    message?: string,
    /** As git 2.43 (default: the hooks' compatibility is 2.43) */
    legacy = this.hooks.compatibility === "2.43",
  ): Promise<{ removed: string[]; error?: unknown }> {
    const refs = this.refsStore;
    let error: unknown;
    try {
      if (refs.removeAll) {
        await refs.removeAll(names, {
          legacy,
          ...(message !== undefined ? { message } : {}),
        });
      } else {
        for (const name of names) {
          try {
            await refs.delete(name, { deleteRefs: true });
          } catch (e) {
            error ??= e;
          }
        }
      }
    } catch (e) {
      error = e;
    }
    const removed: string[] = [];
    for (const name of names) if (!(await refs.has(name).catch(() => true))) removed.push(name);
    return error === undefined ? { removed } : { removed, error };
  }

  /** The reference-transaction hook this command installs on its ref store (made once). */
  private refTransactionHook?: RefTransactionHook;
  /** The store it is installed on, and the hook that was there before (put back at the end) */
  private refTransactionInstalled?: {
    store: TransactionHookStore;
    previous: RefTransactionHook | undefined;
  };

  /**
   * git's reference-transaction hook (see {@link refTransactionHookOf}) on a ref store that
   * supports it (the files store), while this command runs: the hook that was there before
   * is put back when the command's `call` ends ({@link releaseRefTransactionHook}), so a
   * later write never routes its output to this command. A command without hooks (no
   * runner) removes a command's hook left there, and leaves any other hook in place.
   */
  private installRefTransactionHook(refs: Refs): void {
    const store = refs as TransactionHookStore;
    if (!store.setTransactionHook) return;
    if (!this.hooks.enabled) {
      const current = store.getTransactionHook?.();
      if (current && commandTransactionHooks.has(current)) store.setTransactionHook(undefined);
      return;
    }
    if (!this.refTransactionHook) {
      const env = this.refTransactionHookEnv();
      const objectFormat = this.objectFormat;
      const plain = refTransactionHookOf(this.hooks, { ...(env ? { env } : {}), objectFormat });
      // a git child process with variables of its own (withRefTransactionEnv) runs it with them
      this.refTransactionHook = (state, updates, context) => {
        const extra = this.refTransactionExtraEnv;
        if (!extra) return plain(state, updates, context);
        return refTransactionHookOf(this.hooks, {
          env: { ...(env ?? {}), ...extra },
          objectFormat,
        })(state, updates, context);
      };
      commandTransactionHooks.add(this.refTransactionHook);
    }
    if (!this.refTransactionInstalled) {
      this.refTransactionInstalled = { store, previous: store.getTransactionHook?.() };
    }
    store.setTransactionHook(this.refTransactionHook);
  }

  /** Variables the reference-transaction hook gets for now (see {@link withRefTransactionEnv}) */
  private refTransactionExtraEnv?: Record<string, string>;

  /**
   * Runs `body` with `env` added to the reference-transaction hook's variables: the ref
   * updates of a git command git runs as a child process with variables set (a sequencer's
   * `git commit` with GIT_REFLOG_ACTION).
   */
  protected async withRefTransactionEnv<T>(
    env: Record<string, string>,
    body: () => Promise<T>,
  ): Promise<T> {
    const previous = this.refTransactionExtraEnv;
    this.refTransactionExtraEnv = { ...(previous ?? {}), ...env };
    try {
      return await body();
    } finally {
      this.refTransactionExtraEnv = previous;
    }
  }

  /**
   * Variables git's command exports for every hook it runs, the reference-transaction hook
   * included (merge's GIT_REFLOG_ACTION); none by default.
   */
  protected refTransactionHookEnv(): Record<string, string> | undefined {
    return undefined;
  }

  /** The post-index-change hook this command installs on its staging (made once). */
  private indexWriteHook?: () => Promise<void>;
  /** The staging it is installed on, and the hook that was there before (put back at the end) */
  private indexWriteInstalled?: {
    staging: Staging;
    previous: (() => Promise<void>) | undefined;
  };

  /**
   * git's post-index-change hook (see {@link postIndexChangeHookOf}) after each index write
   * of this command's staging (one that supports it), while the command runs: the hook
   * that was there before is put back when its `call` ends. Without a hook runner, a
   * command's hook left there is removed.
   */
  private installIndexWriteHook(staging: Staging): void {
    if (!staging.setWriteHook) return;
    if (!this.hooks.enabled) {
      const current = staging.getWriteHook?.();
      if (current && commandIndexWriteHooks.has(current)) staging.setWriteHook(undefined);
      return;
    }
    if (this.indexWriteInstalled?.staging === staging) {
      if (staging.getWriteHook?.() !== this.indexWriteHook) {
        staging.setWriteHook(this.indexWriteHook);
      }
      return;
    }
    if (!this.indexWriteHook) {
      const run = postIndexChangeHookOf(this.hooks, staging);
      this.indexWriteRun = run;
      this.indexWriteHook = async () => {
        const scope = this.indexWriteScope;
        if (!scope) return run();
        // one hook run for the writes of a scope (see withOneIndexWrite)
        if (scope.written) return;
        scope.written = true;
        if (scope.at === "first") await run();
      };
      commandIndexWriteHooks.add(this.indexWriteHook);
    }
    this.indexWriteInstalled = { staging, previous: staging.getWriteHook?.() };
    staging.setWriteHook(this.indexWriteHook);
  }

  /** What the installed hook runs (post-index-change with the flags marked) */
  private indexWriteRun?: () => Promise<void>;
  /** Index writes git makes once (see {@link withOneIndexWrite}) */
  private indexWriteScope?: { at: "first" | "last"; written: boolean };

  /**
   * Runs `body` with its index writes counted as git's one write of the index: the
   * post-index-change hook runs once, at the first write (`first`: `commit -a`, while the
   * lock is held) or after `body` when it wrote (`last`: a reset that writes the index
   * again after updating the worktree), with every flag marked meanwhile.
   */
  protected async withOneIndexWrite<T>(
    at: "first" | "last",
    body: () => Promise<T>,
    options: { holdWrites?: boolean } = {},
  ): Promise<T> {
    if (this.indexWriteScope) return body();
    const scope = { at, written: false };
    this.indexWriteScope = scope;
    // `holdWrites`: the writes before the last one are held back, the index written once at
    // the end (a body that reads the index back between its writes must not hold them)
    const release = options.holdWrites ? this.staging.holdWrites?.() : undefined;
    try {
      const result = await body();
      await release?.();
      return result;
    } catch (error) {
      await release?.();
      throw error;
    } finally {
      this.indexWriteScope = undefined;
      if (at === "last" && scope.written) await this.indexWriteRun?.();
    }
  }

  /** Puts back the post-index-change hook the staging had before this command's. */
  private releaseIndexWriteHook(): void {
    const installed = this.indexWriteInstalled;
    if (!installed) return;
    this.indexWriteInstalled = undefined;
    const current = installed.staging.getWriteHook?.();
    if (current === undefined || current === this.indexWriteHook) {
      installed.staging.setWriteHook?.(installed.previous);
    }
  }

  /**
   * Puts back the reference-transaction hook the store had before this command installed
   * its own (when its own is still the one installed), and the post-index-change hook.
   */
  protected releaseRefTransactionHook(): void {
    this.releaseIndexWriteHook();
    const installed = this.refTransactionInstalled;
    if (!installed) return;
    this.refTransactionInstalled = undefined;
    const current = installed.store.getTransactionHook?.();
    if (current === undefined || current === this.refTransactionHook) {
      installed.store.setTransactionHook?.(installed.previous);
    }
  }

  /**
   * git's `repo_rerere` where a command stops on conflicts (merge's `suggest_conflicts`, a
   * failed pick, am's three-way fallback, stash apply) and after `git commit`: conflicts'
   * preimages recorded, recorded resolutions replayed (staged with `autoUpdate`, else as
   * `rerere.autoUpdate` says), resolved paths' postimages recorded. Returns what rerere
   * printed on stderr; nothing where rerere is off or there is no worktree.
   */
  protected async rerere(options: { autoUpdate?: boolean } = {}): Promise<string[]> {
    const worktree = this.worktreeAccess;
    if (!worktree) return [];
    const host = {
      workingCopy: this.workingCopy,
      staging: this.staging,
      worktree,
      blobs: this.blobs,
      objectFormat: this.objectFormat,
      commandRunner: this.mergeDriverCommands,
    };
    return (await runRerere(host, options)).messages;
  }

  /** git's `rerere_clear` (`rebase --skip`/`--abort`, `am --skip`/`--abort`). */
  protected async rerereClear(): Promise<void> {
    const worktree = this.worktreeAccess;
    if (!worktree) return;
    await rerereClear({
      workingCopy: this.workingCopy,
      staging: this.staging,
      worktree,
      blobs: this.blobs,
      objectFormat: this.objectFormat,
    });
  }

  /**
   * Access staging area.
   * Supports both new architecture (checkout.staging) and legacy/init (staging directly).
   */
  protected get staging(): Staging {
    const staging = this.resolveStaging();
    if (!this.racyCheckInstalled) {
      this.racyCheckInstalled = true;
      this.installRacyCheck(staging);
    }
    this.installIndexWriteHook(staging);
    this.installIndexHost(staging);
    return staging;
  }

  /**
   * Gives the staging what its index file reads from the repository (`indexHostOf`: the
   * split and sparse index settings, the trees), once: a host already there stays (the
   * sparse-checkout command installs its own while it writes new patterns).
   */
  private installIndexHost(staging: Staging): void {
    if (!staging.setIndexHost || staging.getIndexHost?.() !== undefined) return;
    staging.setIndexHost(
      indexHostOf(this._workingCopy, staging, () => this.historyOf().trees as unknown as Trees),
    );
  }

  /**
   * The index as it is on disk at the start of an index-writing command, as git reads the
   * index at the start of every command (`repo_read_index`): when another writer replaced
   * the index since this instance read or wrote it, the index is read again, unless this
   * instance holds edits it has not written (they would be lost), which refuses the
   * command with `IndexChangedError` before it touches the worktree, the index or a ref.
   * A staging area that cannot be outdated (no index file) is left as it is.
   *
   * @param refuseUnwritten false for a command that writes no index (`clean`): unwritten
   *   edits are then kept and used instead of refusing
   *
   * The file system monitor is then asked (git's `tweak_fsmonitor`, see `fsmonitorRefresh`).
   */
  protected async readCurrentIndex(
    refuseUnwritten = true,
    /** false: the command asks the monitor itself (it needs what the read found first) */
    fsmonitor = true,
  ): Promise<void> {
    // a bare repository's index (`worktreeAdminWorkingCopy`) is read when first used
    const wc = this._workingCopy as { readStaging?: () => Promise<void> };
    if ("readStaging" in wc && typeof wc.readStaging === "function") await wc.readStaging();
    const staging = this.staging;
    this.indexReadErrorLines.push(...(await this.indexReadErrors()));
    if (await staging.isOutdated()) {
      if (staging.hasUnwrittenChanges?.() !== false) {
        if (!refuseUnwritten) return;
        throw new IndexChangedError("index");
      }
      await staging.read();
    }
    await this.clearPresentSkipWorktree();
    // do_read_index's tweak_fsmonitor: the monitor asked (an extension added when missing,
    // the valid bits dropped on a failed answer) for every index read, not only by the
    // commands that use the bits; a missing index file is read without it
    if (fsmonitor && !(await isIndexUnborn(staging))) await this.fsmonitorRefresh(staging);
  }

  /**
   * The `error:` lines the index reads of this command printed so far (see
   * {@link readCurrentIndex}, {@link indexReadErrors}), in order: a command prints them on
   * stderr before its own output.
   */
  protected readonly indexReadErrorLines: string[] = [];

  /**
   * What git prints as it reads the index file at the start of a command (do_read_index): a
   * garbled IEOT under `index.threads` (`error: invalid IEOT version <n>`). Our staging
   * keeps what it read, so the file is looked at again only when `index.threads` could
   * reach its IEOT.
   *
   * @throws IndexConfigError for an `index.threads` git cannot parse, when an index file exists
   */
  protected indexReadErrors(): Promise<string[]> {
    return indexReadErrorsOf(this._workingCopy, this.staging);
  }

  /**
   * git's `clear_skip_worktree_from_present_files`, which `repo_read_index` runs on every
   * index read: with `core.sparseCheckout` on (and `sparse.expectFilesOutsideOfPatterns`
   * off), a skip-worktree entry whose path exists in the worktree loses the flag, written
   * with the index when the command writes it. Nothing is stat'ed outside a sparse checkout.
   */
  protected async clearPresentSkipWorktree(): Promise<void> {
    // a bare repository's working copy refuses its worktree: asked without touching it
    if (!("worktree" in this._workingCopy)) return;
    const worktree = this._workingCopy.worktree;
    if (!worktree || !this._workingCopy.config) return;
    const config = RemoteConfigStore.from(this._workingCopy);
    if (parseGitBool(config.value("core.sparseCheckout")) !== true) return;
    if (parseGitBool(config.value("sparse.expectFilesOutsideOfPatterns")) === true) return;
    await clearSkipWorktreeFromPresentFiles(this.staging, worktree);
  }

  /**
   * The sparse checkout's patterns (`$GIT_DIR/info/sparse-checkout`, cone matching with
   * `core.sparseCheckoutCone`, case folded with `core.ignoreCase`) for git's
   * `path_in_sparse_checkout`, or undefined when `core.sparseCheckout` is off (every path
   * is in the checkout).
   */
  protected async sparseCheckoutPatterns(): Promise<SparseCheckoutPatterns | undefined> {
    return readSparseCheckoutPatterns(this._workingCopy);
  }

  /**
   * Gives the staging git's racy-git smudging for its writes: an entry whose mtime second is
   * not older than the index file and whose content changed behind a matching stat is
   * written with size 0 (`ce_smudge_racily_clean_entry`), so a later same-size edit in that
   * second is never taken as clean.
   */
  private installRacyCheck(staging: Staging): void {
    // a bare repository's working copy (its index alone) refuses its worktree: none
    const worktree = this.optionalWorktree;
    if (!worktree || typeof staging.setRacyCheck !== "function") return;
    const trust = worktreeModeTrust(this._workingCopy, worktree);
    staging.setRacyCheck(async (entry, indexTime) => {
      try {
        // git returns early when the basic stat already differs: changed, nothing to smudge
        const current = await worktree.getEntry(entry.path);
        if (!current || current.isDirectory || !basicStatMatches(entry, current, trust)) {
          return false;
        }
        return (await compareWithWorktree(worktree, entry, { trust, indexTime })).smudge === true;
      } catch {
        return false;
      }
    });
  }

  protected resolveStaging(): Staging {
    // a bare repository's working copy (`worktreeAdminWorkingCopy`): its index alone, no
    // checkout (asking for one refuses: this operation must be run in a work tree)
    if (!("checkout" in this._workingCopy) && "staging" in this._workingCopy) {
      return (this._workingCopy as unknown as { staging: Staging }).staging;
    }
    // Try new architecture first (checkout.staging)
    if (this._workingCopy.checkout?.staging) {
      return this._workingCopy.checkout.staging as unknown as Staging;
    }
    // Fall back to legacy pattern (staging directly on workingCopy)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const wcAny = this._workingCopy as any;
    if (wcAny.staging) {
      return wcAny.staging as unknown as Staging;
    }
    throw new Error("WorkingCopy.checkout.staging is required for commands");
  }

  /**
   * Access worktree interface.
   */
  protected get worktreeAccess(): Worktree | undefined {
    return this._workingCopy.worktree;
  }

  /**
   * The worktree when there is one, undefined for a bare repository's working copy (which
   * refuses it: {@link worktreeAccess} throws `this operation must be run in a work tree`),
   * for what git does with or without a work tree (index-only plumbing).
   */
  protected get optionalWorktree(): Worktree | undefined {
    return "worktree" in this._workingCopy ? this._workingCopy.worktree : undefined;
  }

  /**
   * Runs `fn` as one worktree operation (`Worktree.batch`, which nests): the configuration,
   * `info/attributes` and the `.gitattributes` files are read once for every path the
   * command converts, filters or checks, instead of once per path (each attributes lookup
   * outside an operation opens one of its own). Without a worktree, `fn` runs as it is.
   * `options` go to the content filter's operation (`keepAttributes`).
   */
  protected inOneOperation<T>(fn: () => Promise<T>, options?: OperationOptions): Promise<T> {
    const worktree = "worktree" in this._workingCopy ? this._workingCopy.worktree : undefined;
    return worktree?.batch ? worktree.batch(fn, options) : fn();
  }

  /**
   * Get the WorkingCopy.
   */
  protected get workingCopy(): WorkingCopy {
    return this._workingCopy;
  }

  /**
   * Execute the command.
   * Can only be called once per instance.
   */
  abstract call(): Promise<T>;

  /**
   * Verify the command hasn't been called yet, and that the configuration loads as git
   * loads it (see {@link checkConfigOnLoad}). Every `call()` starts here, before it reads or
   * writes anything, so a command git would refuse to start changes nothing.
   * @throws Error if command was already executed
   * @throws InvalidConfigError if git would die loading the configuration
   */
  protected checkCallable(): void {
    if (!this.callable) {
      throw new Error(`Command ${this.constructor.name} has already been called`);
    }
    this.checkConfigOnLoad();
  }

  /** Mark command as no longer callable (or callable again). */
  protected setCallable(value: boolean): void {
    this.callable = value;
  }

  /**
   * What every git command dies on before it runs, `status` included: configuration git's
   * `git_default_config` refuses (an unknown `core.disambiguate`, see {@link configLoadError}).
   * Checked each time, so a setter run before the configuration changed does not excuse
   * the `call()` after it.
   *
   * @throws InvalidConfigError with git's `error:` and `fatal:` lines
   */
  protected checkConfigOnLoad(): void {
    const failure = configLoadError(this._workingCopy);
    if (failure) throw new InvalidConfigError(failure.key, failure.message);
    // repo_read_config's check_deprecated_config: core.commentChar=auto dies in git 3.0
    checkAutoCommentChar(this._workingCopy);
    // git_default_core_config's core.whitespace, unless the command reads no core settings
    if (this.readsCoreConfig()) {
      const whitespace = whitespaceConfigError(this._workingCopy);
      if (whitespace) throw new InvalidConfigError(whitespace.key, whitespace.message);
    }
    // prepare_repo_settings, which every command but `git config` runs before its work
    const indexVersion = indexVersionConfigError(this._workingCopy);
    if (indexVersion) throw indexVersion;
  }

  /**
   * Whether git's command reads the core settings (`git_default_core_config`, through
   * `git_default_config`) as it starts, and so dies on a `core.whitespace` it cannot parse
   * before it does anything. True for nearly every command; `git config`, `git remote`,
   * `git ls-remote` and `git bisect` (whose checkout dies instead) override it.
   */
  protected readsCoreConfig(): boolean {
    return true;
  }

  /**
   * Resolve HEAD to its target commit.
   *
   * @returns ObjectId of the commit HEAD points to
   * @throws NoHeadError if HEAD doesn't exist or cannot be resolved
   */
  protected async resolveHead(): Promise<ObjectId> {
    const ref = await this.refsStore.resolve("HEAD");
    if (!ref?.objectId) {
      throw new NoHeadError("HEAD cannot be resolved");
    }
    return ref.objectId;
  }

  /**
   * Get the current branch name (if HEAD is not detached).
   *
   * @returns Branch name (e.g., "refs/heads/main") or undefined if detached
   */
  protected async getCurrentBranch(): Promise<string | undefined> {
    const head = await this.refsStore.get("HEAD");
    if (head && isSymbolicRef(head)) {
      return head.target;
    }
    return undefined;
  }

  /**
   * The repository's mailmap as mailmap.c's read_mailmap reads it: the worktree's
   * `.mailmap` (not in a bare repository), `mailmap.blob` (default `HEAD:.mailmap` in a bare
   * repository), `mailmap.file`. git's `error:` lines (a `mailmap.blob` that is no blob) go
   * to `onError`.
   */
  protected readMailmap(onError?: (line: string) => void): Promise<Mailmap> {
    const config = RemoteConfigStore.from(this._workingCopy);
    let worktree: Worktree | undefined;
    try {
      worktree = this.worktreeAccess;
    } catch {
      // a bare repository's working copy refuses its worktree
    }
    return readRepositoryMailmap({
      config: (key) => config.value(key),
      worktree,
      environment: hostEnvironmentOf(this._workingCopy),
      readObjectNamed: (name) => this.readObjectNamed(name),
      ...(onError ? { onError } : {}),
    });
  }

  /** The object a revision names, with its type (`bytes` undefined when it cannot be read). */
  protected async readObjectNamed(
    name: string,
  ): Promise<{ type: string; bytes?: Uint8Array } | undefined> {
    const resolver = this.revisionResolver();
    const id = await resolver.resolve(name).catch(() => undefined);
    if (!id) return undefined;
    const type = await resolver.objectType(id).catch(() => undefined);
    if (!type) return { type: "unknown" };
    if (type !== "blob") return { type, bytes: new Uint8Array(0) };
    try {
      const content = await this.blobs.load(id);
      if (!content) return { type };
      const chunks: Uint8Array[] = [];
      for await (const c of content) chunks.push(c);
      let size = 0;
      for (const c of chunks) size += c.length;
      const bytes = new Uint8Array(size);
      let at = 0;
      for (const c of chunks) {
        bytes.set(c, at);
        at += c.length;
      }
      return { type, bytes };
    } catch {
      return { type };
    }
  }

  /**
   * git's checkout metadata (`init_checkout_metadata`) of a checkout of `name` (the revision
   * as given) at `id`: the ref the name names (`repo_dwim_ref`; with `fullRefsOnly` only one
   * under `refs/`, as `git reset` keeps it), and `id` peeled to its commit (else `id` as it
   * is: a tree). A long-running filter process is told them with each file's blob.
   */
  protected async checkoutRefOf(
    name: string | undefined,
    id: ObjectId | undefined,
    options: { fullRefsOnly?: boolean } = {},
  ): Promise<CheckoutRef> {
    const resolver = this.revisionResolver();
    let ref: string | undefined;
    if (name !== undefined) {
      ref = (await resolver.dwimRef(name).catch(() => []))[0]?.ref;
      if (ref !== undefined && options.fullRefsOnly && !ref.startsWith("refs/")) ref = undefined;
    }
    let treeish = id;
    if (id !== undefined) {
      const peeled = await resolver.peelTags(id).catch(() => undefined);
      if (peeled?.type === "commit") treeish = peeled.id;
    }
    return { ...(ref !== undefined ? { ref } : {}), ...(treeish ? { treeish } : {}) };
  }

  /**
   * A resolver for git's revision syntax over this command's stores (see
   * {@link RevisionResolver}); its `warnings` hold what git would print.
   */
  protected revisionResolver(): RevisionResolver {
    return new RevisionResolver({
      refs: this.refsStore,
      commits: this.walkCommits,
      trees: this.trees,
      blobs: this.blobs,
      tags: this.tagsStore,
      staging: () => this.staging,
      workingCopy: this._workingCopy,
      objects: this._workingCopy.history?.objects,
      abbreviate: (ids) => this.idAbbreviator().lengths(ids),
      ...this.worktreeSources(),
    });
  }

  /**
   * What git's get_fork_point reads (`merge-base --fork-point`, `rebase --fork-point`): refs
   * by git's rules, their reflogs oldest first, and which ids are commits.
   */
  protected forkPointSource(graph: MergeBaseGraph): ForkPointSource {
    const resolver = this.revisionResolver();
    return {
      dwimRef: (name) => resolver.dwimRef(name),
      reflog: async (ref) => {
        const log = await this.refsStore.getReflog?.(ref);
        return log ? (await log.getReverseEntries()).reverse() : undefined;
      },
      isCommit: async (id) =>
        (await this.walkCommits.load(id).catch(() => undefined)) !== undefined,
      graph,
    };
  }

  /**
   * The worktree as git's checks of revision-or-path arguments see it (`check_filename`),
   * from the current directory `prefix` below the top.
   */
  protected argumentFiles(prefix = ""): ArgumentFiles {
    const exists = this.worktreeSources().fileExists;
    return {
      inWorktree: exists !== undefined,
      prefix,
      exists: exists ?? (async () => false),
    };
  }

  /** What a resolver checks in the worktree (git's `lstat` of an argument). */
  protected worktreeSources(): {
    fileExists?: (path: string) => Promise<boolean>;
    worktreeHostPath?: string;
  } {
    let worktree: Worktree | undefined;
    try {
      worktree = this._workingCopy.worktree;
    } catch {
      // a bare repository's admin copy refuses its worktree (no work tree)
      return {};
    }
    if (!worktree) return {};
    const host = (worktree as { hostPath?: string }).hostPath;
    const wt = worktree;
    const lookup: WorktreeLookup = {
      kind: async (path) => {
        const entry = await wt.getEntry(path).catch(() => undefined);
        if (!entry) return undefined;
        if ((entry.mode & 0o170000) === 0o120000) return "symlink";
        return entry.isDirectory ? "directory" : "file";
      },
      readlink: async (path) => {
        try {
          const chunks: Uint8Array[] = [];
          for await (const chunk of wt.readContent(path)) chunks.push(chunk);
          return new TextDecoder().decode(concatBytes(chunks));
        } catch {
          return undefined;
        }
      },
      ...(host !== undefined ? { hostPath: host } : {}),
    };
    return {
      // git's lstat of the path as written, from the top (links among its parents followed)
      fileExists: async (path) => {
        try {
          return await lstatExists(lookup, path);
        } catch {
          return false;
        }
      },
      ...(host !== undefined ? { worktreeHostPath: host } : {}),
    };
  }

  private abbreviator?: IdAbbreviator;

  /**
   * This command's id abbreviator: the objects are counted once for git's automatic length,
   * however many ids the command prints (see {@link createIdAbbreviator}).
   */
  protected idAbbreviator(): IdAbbreviator {
    this.abbreviator ??= createIdAbbreviator(this._workingCopy, {
      cacheListings: this.writesNoObjects(),
    });
    return this.abbreviator;
  }

  /**
   * Whether this command stores no objects while it abbreviates ids: its abbreviator then
   * lists each loose fan-out directory once (see `IdAbbreviatorOptions.cacheListings`).
   */
  protected writesNoObjects(): boolean {
    return false;
  }

  /**
   * Read objects through the replace refs and grafts `source` reads, and abbreviate ids with
   * its object count: git reads both once per process, so a command run for each commit of
   * another (`git log -p` runs a diff per commit) reads them once.
   */
  shareReadsOf(source: GitCommand<unknown>): this {
    this.sharePromisorRunOf(source);
    this.replacementsLoad = source.loadedReplacements();
    this.abbreviator = source.idAbbreviator();
    source.sharedTrees ??= new OrderedMap();
    this.sharedTrees = source.sharedTrees;
    source.sharedBlobs ??= { recent: new OrderedMap(), bytes: 0 };
    this.sharedBlobs = source.sharedBlobs;
    return this;
  }

  /** Trees read lately by the commands sharing reads ({@link shareReadsOf}), newest last */
  private sharedTrees?: OrderedMap<ObjectId, TreeEntry[]>;

  /**
   * A tree's entries through the replacements (`trees.loadTree`), kept a while for the
   * commands that share reads: one commit's tree is the next one's parent tree.
   */
  protected async treeEntries(id: ObjectId): Promise<readonly TreeEntry[]> {
    const trees = this.trees;
    // a store that caches decoded trees hands them out as they are (no copy per read)
    if (trees.entries) {
      // a missing tree reads as empty, as `loadTree` yields nothing for it
      return (await trees.entries(id)) ?? [];
    }
    const cache = this.sharedTrees;
    const known = cache?.get(id);
    if (known) {
      cache?.delete(id);
      cache?.set(id, known);
      return known;
    }
    const entries: TreeEntry[] = [];
    for await (const e of this.trees.loadTree(id)) entries.push(e);
    if (cache) {
      cache.set(id, entries);
      while (cache.size > SHARED_TREES) cache.delete(cache.oldestKey() as ObjectId);
    }
    return entries;
  }

  /**
   * A tree's entries for a listing (`ls-tree`, `cat-file -p`, `ls-files --with-tree`), as
   * git's readers walk them (tree-walk.c's `tree_desc`, {@link walkTreeDesc}): from the stored
   * bytes, names not checked (a tree holding `..` lists), each entry yielded once the next one
   * decoded, a corrupt entry git's death ({@link CorruptTreeError}) when the walk reaches it.
   * Undefined when the tree cannot be read (missing, or not a tree).
   */
  protected async listedTreeEntries(id: ObjectId): Promise<Iterable<TreeEntry> | undefined> {
    const compat = this.compatObjects;
    if (compat && id.length !== this.objectFormat.hexLength) {
      // a tree named by its compatibility id (GET_OID_HASH_ANY): read converted, its entries
      // the compatibility format's ids, as git's parse_tree of such an id lists them
      const tree = await compat.readAsCompat(id).catch(() => undefined);
      if (tree?.type !== "tree") return undefined;
      return walkTreeDesc(tree.content, compat.compat.rawLength, id);
    }
    const trees = this.trees;
    if (trees.raw) {
      const raw = await trees.raw(id).catch(() => undefined);
      return raw ? walkTreeDesc(raw, this.objectFormat.rawLength, id) : undefined;
    }
    // a store without stored bytes: its decoded entries
    try {
      const loaded = await trees.load(id);
      if (!loaded) return undefined;
      const entries: TreeEntry[] = [];
      for await (const e of loaded) entries.push(e);
      return entries;
    } catch {
      return undefined;
    }
  }

  /** The commits of `.git/shallow` (none in a complete repository). */
  protected async shallowCommits(): Promise<ObjectId[]> {
    return (await this.refsStore.getShallow?.().catch(() => undefined)) ?? [];
  }

  /** `id` abbreviated as git prints it, through {@link idAbbreviator}. */
  protected abbreviateObjectId(id: ObjectId): Promise<string> {
    return this.idAbbreviator().abbreviate(id);
  }

  /**
   * The object a revision names, as git's `get_oid` finds it: refs by git's rules, object
   * ids, `@`, `@{-N}`, `@{u}`, `@{push}`, `<ref>@{<n>}`, `<ref>@{<date>}`, `~`, `^`,
   * `^{<type>}`, `^{/<regex>}`, `:/<regex>`, `<rev>:<path>`, `:<n>:<path>`. An annotated
   * tag is returned as the tag object.
   *
   * @throws RefNotFoundError if it names nothing
   * @throws RevisionError where git dies (no upstream, reflog too short)
   */
  protected async resolveRevision(name: string, options?: ResolveOptions): Promise<ObjectId> {
    const id = await this.revisionResolver().resolve(name, options);
    if (id === undefined) throw new RefNotFoundError(name);
    return id;
  }

  /**
   * Resolve a revision (see {@link resolveRevision}) to a commit, as git's
   * `lookup_commit_reference` does: tags are peeled, and a revision that ends at a tree, a
   * blob or a missing object is refused with git's lines, `error: object <id> is a tree,
   * not a commit` (not for a missing object) and `fatal` (by default reset's `fatal: Could
   * not parse object '<name>'.`).
   *
   * @param name Ref name, commit ID, or any revision expression
   * @param fatal The command's last line for a revision that names no commit
   * @returns ObjectId of the resolved commit
   * @throws RefNotFoundError if it cannot be resolved
   * @throws NotACommitError if it names something else
   * @throws RevisionError where git dies (no upstream, reflog too short)
   */
  protected async resolveRef(
    name: string,
    fatal: (name: string) => string = (n) => `fatal: Could not parse object '${n}'.`,
  ): Promise<ObjectId> {
    // a commit is wanted: an abbreviation is read as a committish (repo_get_oid_committish)
    const id = await this.resolveRevision(name, { hint: "committish" });
    const peeled = await this.revisionResolver().peelTags(id);
    if (peeled.type === "commit") return peeled.id;
    const lines = peeled.type
      ? [`error: object ${peeled.id} is a ${peeled.type}, not a commit`, fatal(name)]
      : [fatal(name)];
    throw new NotACommitError(name, peeled.id, peeled.type, lines.join("\n"));
  }

  /**
   * git's `setup_branch_path` (`INTERPRET_BRANCH_LOCAL`): the local branch a name's branch
   * syntax stands for (`loc@{u}` is `main` when loc tracks main with `remote = .`), else
   * the name as given.
   *
   * @throws RevisionError where git dies reading it (`@{u}` without an upstream)
   */
  protected async interpretLocalBranch(name: string): Promise<string> {
    if (!name.includes("@")) return name;
    const value = await this.revisionResolver().interpretBranchName(name);
    return value?.startsWith("refs/heads/") ? value.slice("refs/heads/".length) : name;
  }

  /**
   * git's `interpret_nth_prior_checkout`: the name a leading `@{-N}` stands for, the
   * branch (or detached commit) the Nth most recent `checkout: moving from <x> to <y>`
   * line of HEAD's reflog left, followed by the rest of `name` (`@{-1}~2` is `main~2`).
   * A name without it, or an `@{-N}` the reflog cannot answer, is returned as given.
   *
   * @example
   * ```typescript
   * await this.expandPriorCheckout("@{-1}"); // "feat" after `checkout feat` + `checkout main`
   * ```
   */
  protected async expandPriorCheckout(name: string): Promise<string> {
    const match = /^@\{-(\d+)\}/.exec(name);
    if (!match) return name;
    const nth = Number.parseInt(match[1] ?? "0", 10);
    if (!(nth > 0)) return name;
    const log = await this.refsStore.getReflog?.("HEAD");
    if (!log) return name;
    let remaining = nth;
    for (const entry of await log.getReverseEntries()) {
      const prefix = "checkout: moving from ";
      if (!entry.comment.startsWith(prefix)) continue;
      const rest = entry.comment.slice(prefix.length);
      const to = rest.indexOf(" to ");
      if (to < 0) continue;
      if (--remaining === 0) return rest.slice(0, to) + name.slice(match[0].length);
    }
    return name;
  }

  /**
   * Get a ref by name.
   *
   * @param refName Full ref name
   * @returns Ref object or undefined
   */
  protected async getRef(refName: string): Promise<Ref | SymbolicRef | undefined> {
    return this.refsStore.get(refName);
  }
}

/** `chunks` as one array. */
function concatBytes(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * `git read-tree` (builtin/read-tree.c over unpack-trees.c): read trees into the index,
 * merging them with it (`-m`: one-, two- and three-way), optionally updating the worktree.
 */

import { FileMode, type ObjectId } from "@statewalker/vcs-core";
import { compareGitPaths } from "@statewalker/vcs-utils/encoding";
import { type FilesApi, readFile } from "@statewalker/vcs-utils/files";
import {
  attributesIndexOf,
  cacheTreeOfTree,
  entryStatOf,
  IndexCorruptError,
  type IndexEntryOptions,
  isIndexUnborn,
  repairCacheTree,
  type StagingEntry,
  type Worktree,
} from "@statewalker/vcs-working-tree";
import { InvalidPathError } from "../errors/checkout-errors.js";
import { IndexUnreadableError, ReadTreeFailedError } from "../errors/index.js";
import { GitCommand } from "../git-command.js";
import { coreBool, worktreeModeTrust } from "./core-config.js";
import { hookHostOf } from "./git-hooks.js";
import { hostEnvironmentOf } from "./git-ident.js";
import {
  firstPlainError,
  flatTree,
  type MergeWriteContext,
  plainUnpackError,
  planPathsRestore,
  rewriteIndex,
  switchTrees,
} from "./merge-support.js";
import { debugUnpack } from "./read-tree-debug-unpack.js";
import { resetMerge } from "./sequencer-support.js";
import { pushSparseWarnings, SparseUnpack, withReentering } from "./sparse-checkout-support.js";
import { recursesIntoSubmodules, SubmoduleUnpack } from "./submodule-unpack.js";
import { restoreCaseOptions, writeTreeRestorePlan } from "./tree-restore.js";
import {
  type CheckedEntry,
  entryNotUptodate,
  IndexCaseFolding,
  pruneEmptyParents,
  removeCaseVariants,
  untrackedUnder,
} from "./worktree-overwrite-checks.js";
import { firstInvalidPath, withTreePathRefusal, worktreePathRules } from "./worktree-path-rules.js";

/** unpack-trees' `MAX_UNPACK_TREES`. */
const MAX_UNPACK_TREES = 8;

/** Result of {@link ReadTreeCommand}. */
export interface ReadTreeResult {
  /**
   * What git prints on stderr without failing: the deprecation warning of a bare
   * `read-tree`, the sparse checkout's warnings
   */
  warnings: string[];
  /** The paths left unmerged (three-way merge stages 1-3) */
  unmerged: string[];
  /** What git prints on stdout: `--debug-unpack`'s dump (see {@link ReadTreeCommand.setDebugUnpack}) */
  output?: string[];
}

const same = (a: CheckedEntry | undefined, b: CheckedEntry | undefined) =>
  a === undefined || b === undefined ? a === b : a.objectId === b.objectId && a.mode === b.mode;

/**
 * Read trees into the index (`git read-tree`).
 *
 * ```typescript
 * // the index becomes HEAD's tree (stat data and flags gone)
 * await git.readTree().addTree("HEAD").call();
 *
 * // a fast-forward of the index and the worktree from HEAD to `next`
 * await git.readTree().setMerge(true).setUpdate(true).addTree("HEAD").addTree("next").call();
 *
 * // a three-way merge leaving the conflicts as stages 1-3
 * await git.readTree().setMerge(true).addTree(base).addTree("HEAD").addTree(other).call();
 * ```
 *
 * A refusal is unpack-trees' plain message for the first path refused (`error: Entry 'x'
 * would be overwritten by merge. Cannot merge.`), thrown as {@link ReadTreeFailedError}
 * before anything changed. One tree read without `--prefix` leaves the index's cache-tree
 * primed with it (`prime_cache_tree`); otherwise each directory is valid where its tree is
 * stored (`cache_tree_update` with `WRITE_TREE_REPAIR`), none while conflicts remain.
 */
export class ReadTreeCommand extends GitCommand<ReadTreeResult> {
  private treeishes: string[] = [];
  private merge = false;
  private reset = false;
  private prefix: string | undefined;
  private update = false;
  private indexOnly = false;
  private empty = false;
  private trivial = false;
  private aggressive = false;
  private skipSparseCheckout = false;
  private recurseSubmodules?: boolean;
  private dryRun = false;
  private superPrefix = "";

  /** A tree-ish to read (up to eight). */
  addTree(treeish: string): this {
    this.checkCallable();
    this.treeishes.push(treeish);
    return this;
  }

  /** `-m`: merge the trees with the index (one-, two- or three-way by their number). */
  setMerge(merge: boolean): this {
    this.checkCallable();
    this.merge = merge;
    return this;
  }

  /** `--reset`: as `-m`, unmerged entries discarded and local changes no refusal. */
  setReset(reset: boolean): this {
    this.checkCallable();
    this.reset = reset;
    return this;
  }

  /** `--prefix=<dir>/`: the tree read under `<dir>/` (bound into the index, which keeps the rest). */
  setPrefix(prefix: string | undefined): this {
    this.checkCallable();
    this.prefix = prefix;
    return this;
  }

  /** `-u`: the worktree updated with the merge's result. */
  setUpdate(update: boolean): this {
    this.checkCallable();
    this.update = update;
    return this;
  }

  /** `-i`: the worktree is not looked at (no up-to-date check). */
  setIndexOnly(indexOnly: boolean): this {
    this.checkCallable();
    this.indexOnly = indexOnly;
    return this;
  }

  /** `--empty`: empty the index. */
  setEmpty(empty: boolean): this {
    this.checkCallable();
    this.empty = empty;
    return this;
  }

  /** `--trivial`: a three-way merge only where no path needs a file-level merge. */
  setTrivial(trivial: boolean): this {
    this.checkCallable();
    this.trivial = trivial;
    return this;
  }

  /** `--aggressive`: a three-way merge also resolving deletions and identical additions. */
  setAggressive(aggressive: boolean): this {
    this.checkCallable();
    this.aggressive = aggressive;
    return this;
  }

  /**
   * `-v`: accepted for parity. git shows only a delayed progress meter ("Updating files"),
   * which an update shorter than two seconds never prints; nothing is reported here.
   */
  setVerbose(_verbose: boolean): this {
    this.checkCallable();
    return this;
  }

  /**
   * `--[no-]recurse-submodules` (default `submodule.recurse`): the active submodules' worktrees
   * are checked and moved with the superproject's (unpack-trees' `check_submodule_move_head`,
   * entry.c's `submodule_move_head`).
   */
  setRecurseSubmodules(recurse: boolean): this {
    this.checkCallable();
    this.recurseSubmodules = recurse;
    return this;
  }

  /** The git version whose messages this command prints (default: the hook runner's). */
  setCompatibility(compatibility: "2.43" | "2.56"): this {
    this.checkCallable();
    this.compatibility = compatibility;
    return this;
  }

  private compatibility?: "2.43" | "2.56";

  protected override gitCompatibility(): "2.43" | "2.56" {
    return this.compatibility ?? super.gitCompatibility();
  }

  /** `-n` / `--dry-run`: everything checked, neither the index nor the worktree written. */
  setDryRun(dryRun: boolean): this {
    this.checkCallable();
    this.dryRun = dryRun;
    return this;
  }

  /** @internal git's `--super-prefix`: the submodule's path in its superproject, in messages. */
  setSuperPrefix(prefix: string): this {
    this.superPrefix = prefix;
    return this;
  }

  /** `--no-sparse-checkout`: the sparse-checkout patterns are not applied. */
  /**
   * `--debug-unpack`: unpack-trees' traversal dump on stdout ({@link ReadTreeResult.output},
   * `* unpack mask ...` for each name, `* <n>-way merge` with the stages when merging), with
   * read-tree's `debug_merge` as the merge: nothing is merged, the index and worktree stay
   * as they are. With `--prefix` git crashes (a NULL name in `debug_path`): refused here.
   */
  setDebugUnpack(debugUnpack: boolean): this {
    this.checkCallable();
    this.debugUnpack = debugUnpack;
    return this;
  }
  private debugUnpack = false;

  /**
   * `--index-output=<file>`: the resulting index is written to `<file>` instead of the index,
   * which stays as it was; `-u` still updates the worktree. As git's `commit_lock_file_to`:
   * the index's lock is written, then renamed to `<file>`, so an empty name, a missing
   * directory or a directory at the name die `fatal: unable to write new index file` after the
   * merge. A relative name resolves from the directory git's setup went to: the worktree top,
   * else (a bare repository, `$GIT_DIR` without a worktree) the directory git started in,
   * `GitHostEnvironment.currentDirectory` (the git directory when the host gives none), never
   * the index file's directory; an absolute name is a host path (`hostFilesOf`, or the
   * repository's FilesApi when it lies below its root).
   */
  setIndexOutput(path: string): this {
    this.checkCallable();
    this.indexOutput = path;
    return this;
  }
  private indexOutput: string | undefined;

  setSkipSparseCheckout(skip: boolean): this {
    this.checkCallable();
    this.skipSparseCheckout = skip;
    return this;
  }

  /** The index file could not be read (a bare repository's): a plain read replaces it. */
  private indexUnreadable = false;

  async call(): Promise<ReadTreeResult> {
    // a tree entry the decoder refuses (`..`, `/` in a name, an empty name): git's message
    const trees: ObjectId[] = [];
    // --index-output: every write of the index is held back, the result goes to the file
    const diverted = this.indexOutput !== undefined && !this.dryRun;
    const release = diverted ? this.staging.holdWrites?.() : undefined;
    if (diverted && !release) {
      throw new ReadTreeFailedError("fatal: unable to write new index file");
    }
    try {
      const result = await this.callChecked(trees);
      if (diverted) await this.writeIndexOutput(this.indexOutput as string);
      return result;
    } catch (error) {
      // a plain read that dies after dropping an unreadable index (a tree that cannot be
      // read, an invalid path) leaves the file as it was, so its refusal comes back
      if (this.indexUnreadable && !this.dryRun) await this.readIndexAgain();
      throw error;
    } finally {
      // -n: nothing the run changed in memory outlives it; --index-output: the index stays
      if (release) await release({ write: false });
      if (this.dryRun || release) await this.readIndexAgain();
    }
  }

  /**
   * write_locked_index with an alternate output: the staging's entries written into the
   * index's lock (post-index-change runs there), then moved to `path` (commit_lock_file_to;
   * a failure dies `unable to write new index file`, the lock removed).
   */
  private async writeIndexOutput(path: string): Promise<void> {
    const fail = () => new ReadTreeFailedError("fatal: unable to write new index file");
    const location = this.staging.indexLocation?.();
    const lock = await this.staging.lockIndex?.();
    if (!lock || !location) throw fail();
    try {
      await lock.write();
      const bytes = await readFile(location.files, `${location.path}.lock`);
      const target =
        path === "" || path.endsWith("/") ? undefined : await this.indexOutputTarget(path);
      const files = target?.files;
      const name = target?.path ?? "";
      const slash = name.lastIndexOf("/");
      const parent = slash > 0 ? name.slice(0, slash) : "";
      // rename(2) needs the target's directory and refuses onto a directory
      const kind = async (at: string) =>
        files ? (await files.stats(at).catch(() => undefined))?.kind : undefined;
      if (
        !files ||
        name === "" ||
        (parent && (await kind(parent)) !== "directory") ||
        (await kind(name)) === "directory"
      ) {
        throw fail();
      }
      await files.write(name, [bytes]);
    } finally {
      await lock.rollback();
    }
  }

  /**
   * The storage and path `--index-output`'s name lands at (see {@link setIndexOutput});
   * undefined when nothing can reach it (no host access to an outside path).
   */
  private async indexOutputTarget(
    path: string,
  ): Promise<{ files: FilesApi; path: string } | undefined> {
    const worktreeFiles = this.optionalWorktree?.getFiles?.();
    if (!path.startsWith("/") && worktreeFiles) return { files: worktreeFiles, path };
    const environment = hostEnvironmentOf(this.workingCopy);
    const layout = await hookHostOf(this.workingCopy).layout();
    const rootOf = (files: FilesApi) =>
      (files as { rootDirectory?: string }).rootDirectory?.replace(/\/+$/, "");
    let hostPath = path;
    if (!path.startsWith("/")) {
      const gitDirRoot = layout ? rootOf(layout.files) : undefined;
      const base =
        environment?.currentDirectory ??
        (layout && gitDirRoot !== undefined
          ? `${gitDirRoot}/${layout.gitDir.replace(/^\/+|\/+$/g, "")}`
          : undefined);
      if (base === undefined) {
        // no host paths: the git directory inside the repository's own FilesApi
        if (!layout) return undefined;
        const dir = layout.gitDir.replace(/^\/+|\/+$/g, "");
        return { files: layout.files, path: dir ? `${dir}/${path}` : path };
      }
      hostPath = `${base.replace(/\/+$/, "")}/${path}`;
    }
    // the host's storage resolves the directories' links and `..` as the kernel's lookup
    // does; without host access, a path below the repository's root goes through its FilesApi
    const host = await environment?.hostFilesOf?.(hostPath).catch(() => undefined);
    if (host) return host;
    const normalized = normalizeHostPath(hostPath);
    const root = layout ? rootOf(layout.files) : undefined;
    if (layout && root !== undefined && (root === "" || normalized.startsWith(`${root}/`))) {
      return { files: layout.files, path: normalized.slice(root.length + 1) };
    }
    return undefined;
  }

  /**
   * The index read again from its file. One that cannot be read (a bare repository's) is
   * refused again by the staging, as before the run: the failure is the run's own business.
   */
  private async readIndexAgain(): Promise<void> {
    try {
      await this.staging.read();
    } catch (error) {
      if (!(error instanceof IndexCorruptError)) throw error;
    }
  }

  private callChecked(trees: ObjectId[]): Promise<ReadTreeResult> {
    return withTreePathRefusal(
      this.trees,
      () => trees,
      worktreePathRules(this.workingCopy, this.update ? this.worktreeAccess : undefined),
      () => this.callOnce(trees),
      (refusal) =>
        refusal instanceof InvalidPathError
          ? new ReadTreeFailedError(refusal.message, [refusal.path])
          : refusal,
    );
  }

  /** {@link call}, collecting the trees it reads into `read`. */
  private async callOnce(read: ObjectId[]): Promise<ReadTreeResult> {
    this.checkCallable();
    this.setCallable(false);
    const fatal = (message: string): never => {
      throw new ReadTreeFailedError(`fatal: ${message}`);
    };
    const result: ReadTreeResult = { warnings: [], unmerged: [] };
    const prefixSet = this.prefix !== undefined;
    if (Number(this.merge) + Number(this.reset) + Number(prefixSet) > 1) {
      fatal("Which one? -m, --reset, or --prefix?");
    }
    if (this.prefix?.startsWith("/")) fatal("Invalid prefix, prefix cannot start with '/'");
    try {
      await this.readCurrentIndex();
    } catch (error) {
      // builtin/read-tree.c reads the index only for -m, --reset or --prefix: a plain
      // read-tree replaces an index file git could not read (a bare repository's)
      if (!(error instanceof IndexUnreadableError) || this.merge || this.reset || prefixSet) {
        throw error;
      }
      this.indexUnreadable = true;
    }

    let merge = this.merge;
    let unmergedIndex = false;
    if (!this.indexUnreadable) {
      for await (const e of this.staging.entries()) {
        if (e.stage !== 0) {
          unmergedIndex = true;
          break;
        }
      }
    }
    if (this.reset || merge || prefixSet) {
      if (unmergedIndex && (prefixSet || merge)) {
        fatal("You need to resolve your current index first");
      }
      merge = true;
    }

    const treeIds: ObjectId[] = [];
    for (const name of this.treeishes) {
      if (treeIds.length >= MAX_UNPACK_TREES) {
        fatal(`I cannot read more than ${MAX_UNPACK_TREES} trees`);
      }
      const id = await this.resolveRevision(name).catch(() => undefined);
      const tree = id ? await this.revisionResolver().peelToType(id, "tree") : undefined;
      if (!id) fatal(`Not a valid object name ${name}`);
      if (!tree) fatal(`failed to unpack tree object ${name}`);
      treeIds.push(tree as ObjectId);
      read.push(tree as ObjectId);
    }
    if (treeIds.length === 0 && !this.empty && !merge) {
      result.warnings.push(
        "warning: read-tree: emptying the index with no arguments is deprecated; use --empty",
      );
    } else if (treeIds.length > 0 && this.empty) {
      fatal("passing trees as arguments contradicts --empty");
    }
    if (this.update && this.indexOnly) fatal("-u and -i at the same time makes no sense");
    if ((this.update || this.indexOnly) && !merge) {
      fatal(`${this.update ? "-u" : "-i"} is meaningless without -m, --reset, or --prefix`);
    }
    if (merge && treeIds.length === 0) fatal("you must specify at least one tree to merge");
    if (this.debugUnpack) {
      if (prefixSet) {
        fatal("read-tree --debug-unpack with --prefix is not supported by webrun-vcs");
      }
      // debug_merge merges nothing and read-tree writes no index after it
      const index: { path: string; mode: number; stage: number; objectId: ObjectId }[] = [];
      if (merge && !this.indexUnreadable) {
        for await (const e of this.staging.entries()) {
          if (e.stage !== 0 && this.reset) {
            // repo_read_index_unmerged: an unmerged path becomes one stage-0 entry, its
            // first stage's mode, the null id (`--reset` takes an unmerged index)
            if (index[index.length - 1]?.path === e.path) continue;
            index.push({
              path: e.path,
              mode: e.mode,
              stage: 0,
              objectId: this.objectFormat.nullId,
            });
            continue;
          }
          index.push({ path: e.path, mode: e.mode, stage: e.stage, objectId: e.objectId });
        }
      }
      const trees = this.trees;
      result.output = await debugUnpack({
        trees: treeIds,
        merge,
        index,
        loadTree: async (id) => {
          const entries = [];
          for await (const e of trees.loadTree(id)) {
            entries.push({ name: e.name, mode: e.mode, id: e.id });
          }
          return entries;
        },
      });
      return result;
    }
    // every argument checked: the unreadable file is replaced (refused again if the run
    // dies or is a dry run: `call`)
    if (this.indexUnreadable) await this.staging.clear();

    // the worktree checked (none with -i) and updated (-u): a merge without -i needs one
    // (setup_work_tree: a bare repository dies), a plain read none
    const checked = this.indexOnly
      ? undefined
      : merge
        ? this.worktreeAccess
        : this.optionalWorktree;
    const sequencerCtx = {
      workingCopy: this.workingCopy,
      worktree: checked,
      staging: this.staging,
      blobs: this.blobs,
      trees: this.trees,
      commits: this.commits,
      refs: this.refsStore,
      sparseWarnings: result.warnings,
    };
    const refused = (message: string | undefined, paths: string[] = []) => {
      if (!message) return;
      // --super-prefix: the paths as the superproject names them
      let text = message;
      if (this.superPrefix) {
        for (const p of new Set(paths)) {
          text = text.split(`'${p}'`).join(`'${this.superPrefix}${p}'`);
        }
      }
      throw new ReadTreeFailedError(text, paths);
    };
    // unpack-trees' submodule support (only for the merges that update or check the worktree)
    const submodules =
      merge && !prefixSet && treeIds.length <= 2 && !this.indexOnly
        ? await SubmoduleUnpack.start(this.workingCopy, {
            recurse: recursesIntoSubmodules(this.workingCopy, this.recurseSubmodules),
            reset: this.reset,
            superPrefix: this.superPrefix,
          })
        : undefined;
    // -n keeps o->update: the checks an update makes still run, nothing is written
    const update = this.update;
    const dryRunOptions = this.dryRun ? { writeIndex: false, checkOnly: true } : {};

    if (!merge) {
      await this.readWithoutMerge(treeIds);
    } else if (prefixSet) {
      const prefix = (this.prefix as string).replace(/\/*$/, "/");
      await this.bindMerge(sequencerCtx, treeIds, prefix === "/" ? "" : prefix, result);
    } else if (treeIds.length === 1) {
      const tree = treeIds[0] as ObjectId;
      const refusal = await resetMerge(sequencerCtx, tree, tree, {
        hard: this.reset,
        update,
        submodules,
        ...dryRunOptions,
        overwriteUntracked: this.reset,
        skipSparseCheckout: this.skipSparseCheckout,
        targetTree: tree,
        plain: true,
      });
      refused(refusal?.message, refusal?.paths);
    } else if (treeIds.length === 2) {
      const [h, m] = treeIds as [ObjectId, ObjectId];
      const refusal = await switchTrees(
        sequencerCtx,
        await flatTree(this.trees, h, { asIndex: true }),
        await flatTree(this.trees, m, { asIndex: true }),
        {
          action: "merge",
          operation: "read-tree",
          update,
          submodules,
          ...dryRunOptions,
          skipSparseCheckout: this.skipSparseCheckout,
          plainErrors: true,
          initialCheckout: await isIndexUnborn(this.staging),
        },
      );
      refused(refusal?.message, refusal?.paths);
    } else {
      await this.threewayMerge(sequencerCtx, treeIds, result);
    }

    // read-tree starts from no cache-tree and resolve-undo (cache_tree_free,
    // resolve_undo_clear_index); one tree read whole primes it
    if (this.dryRun) return result;
    this.staging.clearResolveUndo?.();
    if (treeIds.length === 1 && !prefixSet) {
      this.staging.setCacheTree?.(await cacheTreeOfTree(this.trees, treeIds[0] as ObjectId));
    } else {
      this.staging.setCacheTree?.(await this.repairedCacheTree());
    }
    await this.staging.write();
    for await (const e of this.staging.entries()) {
      if (e.stage !== 0 && result.unmerged[result.unmerged.length - 1] !== e.path) {
        result.unmerged.push(e.path);
      }
    }
    return result;
  }

  /** `cache_tree_update(WRITE_TREE_SILENT | WRITE_TREE_REPAIR)` of the index as it is. */
  private async repairedCacheTree() {
    const entries = await this.entryList();
    const trees = this.trees;
    return repairCacheTree(
      {
        has: async (id: ObjectId) => id === this.objectFormat.emptyTreeId || (await trees.has(id)),
      },
      entries,
      // the repository's format: an empty index has no id to tell it (read-tree --empty)
      this.objectFormat,
    );
  }

  private async entryList(): Promise<readonly StagingEntry[]> {
    const list = this.staging.entryList?.();
    if (list) return list;
    const out: StagingEntry[] = [];
    for await (const e of this.staging.entries()) out.push(e);
    return out;
  }

  /**
   * unpack-trees without `-m`: the index is the trees' entries, at stage 0, without stat
   * data or flags, added in `traverse_trees` order (at each name the trees' files in their
   * order, then what a directory of that name holds), each with `add_index_entry`'s
   * `OK_TO_REPLACE`: a later tree's entry replaces an earlier one's, a directory's files
   * replace a file of its name, whichever tree holds which.
   */
  private async readWithoutMerge(treeIds: ObjectId[]): Promise<void> {
    // tree-walk.c's fill_tree_descriptor: 2.43 dies without parentheses
    const missingTree = (id: ObjectId): never => {
      throw new ReadTreeFailedError(
        this.gitCompatibility() === "2.43"
          ? `fatal: unable to read tree ${id}`
          : `fatal: unable to read tree (${id})`,
      );
    };
    const flat = await Promise.all(treeIds.map((id) => flatTree(this.trees, id, { missingTree })));
    const all = new Set<string>();
    for (const m of flat) for (const p of m.keys()) all.add(p);
    const entries = new Map<string, CheckedEntry>();
    for (const path of traversalOrder(all)) {
      for (const m of flat) {
        const e = m.get(path);
        if (!e) continue;
        // add_index_entry with OK_TO_REPLACE: a file in place of a leading directory goes
        // (nothing beneath the path is added yet: a directory's files come after it)
        for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1)) {
          entries.delete(path.slice(0, at));
        }
        entries.set(path, e);
      }
    }
    const invalid = firstInvalidPath(
      entries,
      new Map(),
      worktreePathRules(this.workingCopy, this.update ? this.worktreeAccess : undefined),
    );
    if (invalid !== undefined) {
      throw new ReadTreeFailedError(`error: invalid path '${invalid}'`, [invalid]);
    }
    assertNoStageZeroClash(new Set(entries.keys()));
    const builder = this.staging.createBuilder();
    for (const path of [...entries.keys()].sort(compareGitPaths)) {
      const e = entries.get(path) as CheckedEntry;
      builder.add({ path, objectId: e.objectId, mode: e.mode, size: 0, mtime: 0 });
    }
    await builder.finish();
  }

  /**
   * `bind_merge` (`--prefix=<dir>/`): the tree's entries under `<dir>/`, every index entry
   * kept; a path both have is refused ("Entry 'x' overlaps with 'x'.  Cannot bind."). The
   * entries are added in `traverse_trees` order with `add_index_entry`'s `OK_TO_REPLACE`, so
   * where a file and a directory clash the directory's entries, added after, win: an index
   * file in place of a bound leading directory is dropped, and so is a bound file with index
   * entries beneath it. With `-u` the new files are written: a file in the way is refused
   * first, tracked or not ("Untracked working tree file 'a' would be overwritten by merge.",
   * as `check_ok_to_remove` finds it kept in the result); where a bound file finds a
   * directory, its tracked files must be up to date and go (`verify_clean_subdirectory` marks
   * them removed), and the bound file is written in its place.
   */
  private async bindMerge(
    ctx: MergeWriteContext,
    treeIds: ObjectId[],
    prefix: string,
    result: ReadTreeResult,
  ): Promise<void> {
    if (treeIds.length !== 1) {
      throw new ReadTreeFailedError(`error: Cannot do a bind merge of ${treeIds.length} trees`);
    }
    const tree = await flatTree(this.trees, treeIds[0] as ObjectId);
    const index = new Map<string, StagingEntry>();
    for (const e of await this.entryList()) index.set(e.path, e);
    const target = new Map<string, CheckedEntry>();
    for (const [p, e] of tree) target.set(`${prefix}${p}`, e);
    const targetDirs = directoriesOf(target);
    // an index file at a bound leading directory goes; a bound file with index files
    // beneath it is replaced by them
    const dropped = new Set<string>();
    const beneath = new Map<string, string[]>();
    for (const p of index.keys()) {
      if (targetDirs.has(p)) dropped.add(p);
      for (let at = p.indexOf("/"); at >= 0; at = p.indexOf("/", at + 1)) {
        const dir = p.slice(0, at);
        if (target.has(dir)) {
          const list = beneath.get(dir) ?? [];
          list.push(p);
          beneath.set(dir, list);
          break;
        }
      }
    }
    const checking = traversalOrder(target.keys());
    // -n keeps o->update: the checks run, nothing is written
    const worktree = this.update ? ctx.worktree : undefined;
    const sparse = worktree && !this.skipSparseCheckout ? await SparseUnpack.start(ctx) : undefined;
    const trust = worktree ? worktreeModeTrust(this.workingCopy, worktree) : undefined;
    const indexTime = this.staging.getUpdateTime();
    const removing: string[] = [];
    // core.ignorecase: verify_absent asks the source index folding case
    const folding = await this.caseFolding(worktree, index);
    const caseVariants: string[] = [];
    for (const path of checking) {
      if (index.has(path)) {
        throw new ReadTreeFailedError(
          `error: Entry '${path}' overlaps with '${path}'.  Cannot bind.`,
          [path],
        );
      }
      if (!worktree || sparse?.leavesAlone(path)) continue;
      const entry = await worktree.getEntry(path).catch(() => undefined);
      if (entry?.isDirectory && entry.mode !== FileMode.GITLINK) {
        const under = beneath.get(path) ?? [];
        for (const old of under) {
          const e = index.get(old) as StagingEntry;
          if (await entryNotUptodate(worktree, old, e, trust, indexTime)) {
            throw new ReadTreeFailedError(plainUnpackError("notUptodate", old), [old]);
          }
          removing.push(old);
          dropped.add(old);
        }
        beneath.delete(path);
      }
      const error = await verifyAbsent(worktree, path, (p) => index.has(p), "untracked", {
        folding,
        caseVariants,
      });
      if (error) throw new ReadTreeFailedError(error, [path]);
    }
    const paths = checking.filter((p) => !beneath.has(p));
    const stage0 = new Set<string>(paths);
    for (const p of index.keys()) if (!dropped.has(p)) stage0.add(p);
    assertNoStageZeroClash(stage0);
    // -n: every check made, neither worktree nor index written
    if (this.dryRun) return;

    const writing = new Set(paths.filter((p) => !sparse || sparse.writes(p)));
    let planTarget = target;
    if (worktree) {
      if (sparse) {
        const resultOf = (p: string) =>
          (beneath.has(p) ? undefined : target.get(p)) ??
          (dropped.has(p) ? undefined : index.get(p));
        // apply_sparse_checkout's unlinks before the files are written (check_updates)
        const unlink = await sparse.leaving(worktree, resultOf, { trust });
        await sparse.unlink(worktree, unlink);
        // ...and the entries coming back, written in index order with the others
        planTarget = withReentering(target, writing, await sparse.reentering(worktree, resultOf));
      }
      for (const old of removing) {
        const entry = await worktree.getEntry(old).catch(() => undefined);
        if (entry && !entry.isDirectory) {
          await worktree.remove(old);
          await pruneEmptyParents(worktree, old);
        }
      }
      // what verify_clean_subdirectory took as tracked goes with the directory
      await removeCaseVariants(worktree, caseVariants);
      if (writing.size > 0) await this.writeFiles(ctx, worktree, planTarget, writing, index);
    }
    const changes = new Map<string, IndexEntryOptions[]>();
    for (const p of dropped) changes.set(p, []);
    for (const path of paths) {
      const e = target.get(path) as CheckedEntry;
      const stat = worktree && writing.has(path) ? await worktree.getEntry(path) : undefined;
      changes.set(path, [
        {
          path,
          objectId: e.objectId,
          mode: e.mode,
          ...entryStatOf(stat && !stat.isDirectory ? stat : {}),
        },
      ]);
    }
    await rewriteIndex(this.staging, changes);
    if (sparse && worktree) {
      const outcome = await sparse.finish(ctx, { written: writing });
      pushSparseWarnings(result.warnings, sparse, outcome, false);
    }
  }

  /** The source index's case-folding lookups under `core.ignorecase` (undefined: off). */
  private async caseFolding(
    worktree: Worktree | undefined,
    index: Map<string, unknown>,
  ): Promise<IndexCaseFolding | undefined> {
    if (!worktree || !coreBool(this.workingCopy, "ignorecase", false)) return undefined;
    return new IndexCaseFolding(index, await restoreCaseOptions(worktree, true));
  }

  /** The files of `writing` written from `target` (smudged with the result's attributes). */
  private async writeFiles(
    ctx: MergeWriteContext,
    worktree: Worktree,
    target: Map<string, CheckedEntry>,
    writing: Set<string>,
    index: Map<string, CheckedEntry>,
  ): Promise<void> {
    const plan = await planPathsRestore(ctx, target, undefined, writing, "read-tree");
    const attributes = new Map<string, ObjectId>();
    for (const [p, e] of index) if (p.endsWith(".gitattributes")) attributes.set(p, e.objectId);
    for (const p of writing) {
      if (p.endsWith(".gitattributes")) attributes.set(p, (target.get(p) as CheckedEntry).objectId);
    }
    await writeTreeRestorePlan(worktree, ctx.blobs, plan, "read-tree", {
      symlinks: worktreeModeTrust(this.workingCopy, worktree).symlinks,
      gitlinks: true,
      replaceInTheWay: true,
      attributes: { direction: "checkout", index: attributesIndexOf(attributes) },
    });
  }

  /**
   * `threeway_merge` over `<base>... <head> <remote>`: the trivial cases resolved (the
   * index must hold the head's entry, or the result's where `#14ALT`/`#2ALT` allow it),
   * the rest left as stages 1 (the first base), 2 and 3, the worktree untouched there.
   * `--aggressive` resolves deletions on one side with the other unchanged, deletions on
   * both, and identical additions. `--trivial` fails where a file-level merge is needed.
   *
   * A path that is a file in some trees and a directory in others is unpack-trees'
   * file/directory conflict: the trees holding the directory (or a file in place of one of
   * the path's leading directories) stand as `df_conflict_entry` there, which matches
   * nothing, is no stage, and keeps `#14`/`#2ALT` (a conflicting head) and `#13`/`#3ALT`
   * (a conflicting remote) from resolving. Every check runs before anything is written.
   */
  private async threewayMerge(
    ctx: MergeWriteContext,
    treeIds: ObjectId[],
    result: ReadTreeResult,
  ): Promise<void> {
    const flat = await Promise.all(treeIds.map((id) => flatTree(this.trees, id)));
    const dirs = flat.map(directoriesOf);
    const bases = flat.slice(0, -2);
    const indexEntries = new Map<string, StagingEntry>();
    for (const e of await this.entryList()) if (e.stage === 0) indexEntries.set(e.path, e);
    const checkedWorktree = ctx.worktree;
    // -n keeps o->update: the checks run, nothing is written
    const worktree = this.update ? checkedWorktree : undefined;
    const sparse = worktree && !this.skipSparseCheckout ? await SparseUnpack.start(ctx) : undefined;
    const quiet = (p: string) => sparse?.leavesAlone(p) === true;
    const trust = checkedWorktree
      ? worktreeModeTrust(this.workingCopy, checkedWorktree)
      : undefined;
    const indexTime = this.staging.getUpdateTime();
    // core.ignorecase: verify_absent asks the source index folding case
    const folding = await this.caseFolding(worktree, indexEntries);
    const caseVariants: string[] = [];

    const paths = new Set<string>(indexEntries.keys());
    for (const m of flat) for (const p of m.keys()) paths.add(p);
    const sorted = traversalOrder(paths);

    /** The entry tree `k` stands with at `path` (df_conflict_entry, a file, or none). */
    const stageOf = (k: number, path: string, anyTree: boolean): CheckedEntry | undefined => {
      const m = flat[k] as Map<string, CheckedEntry>;
      const e = m.get(path);
      if (e) return e;
      if (!anyTree) return undefined;
      if ((dirs[k] as Set<string>).has(path)) return DF_CONFLICT;
      for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1)) {
        if (m.has(path.slice(0, at))) return DF_CONFLICT;
      }
      return undefined;
    };

    const changes = new Map<string, IndexEntryOptions[]>();
    const writes = new Set<string>();
    const removes = new Set<string>();
    const conflicted: string[] = [];
    let nontrivial = false;
    const fail = (message: string, path: string): never => {
      throw new ReadTreeFailedError(message, [path]);
    };
    const verifyUptodate = async (old: StagingEntry) => {
      if (!checkedWorktree || quiet(old.path)) return;
      if (await entryNotUptodate(checkedWorktree, old.path, old, trust, indexTime)) {
        fail(`error: Entry '${old.path}' not uptodate. Cannot merge.`, old.path);
      }
    };
    // check_ok_to_remove: a file in the way is expendable only where this merge already
    // removes its entry (CE_REMOVE in the result)
    const removedHere = (p: string) => removes.has(p);
    const absent = async (path: string, kind: "untracked" | "untrackedRemoved") => {
      if (!worktree || quiet(path)) return;
      const error = await verifyAbsent(worktree, path, (p) => indexEntries.has(p), kind, {
        leadingOk: removedHere,
        folding,
        caseVariants,
      });
      if (error) fail(error, path);
    };
    // verify_absent_if_directory passes over an entry leaving the checkout (CE_SKIP_WORKTREE
    // or CE_NEW_SKIP_WORKTREE): verify_uptodate then speaks for a directory in its place
    const absentIfDirectory = async (path: string, old: StagingEntry) => {
      if (!worktree || quiet(path) || old.skipWorktree || sparse?.outside(path)) return;
      const entry = await worktree.getEntry(path).catch(() => undefined);
      if (!entry?.isDirectory || entry.mode === FileMode.GITLINK) return;
      if (await untrackedUnder(worktree, path, (p) => indexEntries.has(p))) {
        fail(plainUnpackError("lostDir", path), path);
      }
    };
    const mergedEntry = async (ce: CheckedEntry, old: StagingEntry | undefined, path: string) => {
      if (!old) {
        await absent(path, "untracked");
        changes.set(path, [{ path, objectId: ce.objectId, mode: ce.mode, size: 0, mtime: 0 }]);
        writes.add(path);
        return;
      }
      if (same(old, ce)) return; // the old entry kept, stat data and flags with it
      await verifyUptodate(old);
      changes.set(path, [
        {
          path,
          objectId: ce.objectId,
          mode: ce.mode,
          size: 0,
          mtime: 0,
          ...(old.skipWorktree ? { skipWorktree: true } : {}),
        },
      ]);
      writes.add(path);
    };
    const deletedEntry = async (old: StagingEntry, path: string) => {
      await absentIfDirectory(path, old);
      await verifyUptodate(old);
      changes.set(path, []);
      removes.add(path);
    };

    for (const path of sorted) {
      const index = indexEntries.get(path);
      const anyTree = flat.some((m) => m.has(path)) || dirs.some((d) => d.has(path));
      const stages = bases.map((_, k) => stageOf(k, path, anyTree));
      let h = stageOf(flat.length - 2, path, anyTree);
      let r = stageOf(flat.length - 1, path, anyTree);
      const anyAncMissing = stages.some((s) => !s || s === DF_CONFLICT);
      const noAncExists = stages.every((s) => !s || s === DF_CONFLICT);
      const dfHead = h === DF_CONFLICT;
      const dfRemote = r === DF_CONFLICT;
      if (dfHead) h = undefined;
      if (dfRemote) r = undefined;
      let headMatch = 0;
      let remoteMatch = 0;
      if (!same(r, h)) {
        stages.forEach((s, k) => {
          if (same(s, h)) headMatch = k + 1;
          if (same(s, r)) remoteMatch = k + 1;
        });
      }
      // #14, #14ALT, #2ALT
      if (r && !dfHead && headMatch && !remoteMatch) {
        if (index && !same(index, r) && !same(index, h)) {
          fail(`error: Entry '${path}' would be overwritten by merge. Cannot merge.`, path);
        }
        await mergedEntry(r, index, path);
        continue;
      }
      if (index && !same(index, h)) {
        fail(`error: Entry '${path}' would be overwritten by merge. Cannot merge.`, path);
      }
      if (h) {
        // #5ALT, #15
        if (same(h, r)) {
          await mergedEntry(h, index, path);
          continue;
        }
        // #13, #3ALT
        if (!dfRemote && remoteMatch && !headMatch) {
          await mergedEntry(h, index, path);
          continue;
        }
      }
      // #1
      if (!h && !r && anyAncMissing) continue;
      if (this.aggressive) {
        const headDeleted = !h;
        const remoteDeleted = !r;
        const ce = index ?? h ?? r ?? stages.find((s) => s && s !== DF_CONFLICT);
        if (
          (headDeleted && remoteDeleted) ||
          (headDeleted && r && remoteMatch) ||
          (remoteDeleted && h && headMatch)
        ) {
          if (index) {
            await deletedEntry(index, path);
            continue;
          }
          if (ce && !headDeleted) await absent(path, "untrackedRemoved");
          continue;
        }
        if (noAncExists && h && r && same(h, r)) {
          await mergedEntry(h, index, path);
          continue;
        }
      }
      // the "no merge" cases: the index must be up to date
      if (index) await verifyUptodate(index);
      nontrivial = true;
      const list: IndexEntryOptions[] = [];
      if (!headMatch || !remoteMatch) {
        const base = stages.find((s) => s !== undefined && s !== DF_CONFLICT);
        if (base) list.push({ path, objectId: base.objectId, mode: base.mode, stage: 1 });
      }
      if (h) list.push({ path, objectId: h.objectId, mode: h.mode, stage: 2 });
      if (r) list.push({ path, objectId: r.objectId, mode: r.mode, stage: 3 });
      for (const e of list) Object.assign(e, { size: 0, mtime: 0 });
      changes.set(path, list);
      conflicted.push(path);
    }
    if (this.trivial && nontrivial) {
      throw new ReadTreeFailedError("error: Merge requires file-level merging");
    }
    // never an index holding a file and a directory of one name at stage 0
    const stage0 = new Set<string>();
    for (const p of indexEntries.keys()) if (!changes.has(p)) stage0.add(p);
    for (const [p, list] of changes) if (list.some((e) => !e.stage)) stage0.add(p);
    assertNoStageZeroClash(stage0);
    // -n: every check made, neither worktree nor index written
    if (this.dryRun) return;

    // the worktree: removals first, then the files written
    sparse?.conflict(conflicted);
    const target = new Map<string, CheckedEntry>();
    for (const path of writes) {
      const e = changes.get(path)?.[0];
      if (e) target.set(path, e);
    }
    const writing = new Set([...writes].filter((p) => !sparse || sparse.writes(p)));
    let planTarget = target;
    if (worktree) {
      if (sparse) {
        const resultOf = (p: string) =>
          removes.has(p) ? undefined : (target.get(p) ?? indexEntries.get(p));
        const unlink = await sparse.leaving(worktree, resultOf, { trust });
        await sparse.unlink(worktree, unlink);
        // the entries coming back, written in index order with the others
        planTarget = withReentering(target, writing, await sparse.reentering(worktree, resultOf));
      }
      for (const path of removes) {
        if (quiet(path)) continue;
        const entry = await worktree.getEntry(path);
        if (entry && !entry.isDirectory) {
          await worktree.remove(path);
          await pruneEmptyParents(worktree, path);
        }
      }
      // what verify_clean_subdirectory took as tracked goes with the directory
      await removeCaseVariants(worktree, caseVariants);
      if (writing.size > 0) {
        await this.writeFiles(ctx, worktree, planTarget, writing, indexEntries);
      }
      for (const path of writing) {
        const stat = await worktree.getEntry(path);
        const e = changes.get(path)?.[0];
        if (e && stat && !stat.isDirectory) Object.assign(e, entryStatOf(stat));
      }
    }
    await rewriteIndex(this.staging, changes);
    if (sparse && worktree) {
      const outcome = await sparse.finish(ctx, { written: worktree ? writing : new Set() });
      pushSparseWarnings(result.warnings, sparse, outcome, false);
    }
  }
}

/** unpack-trees' `df_conflict_entry`: mode 0, no id; matches only itself, never a stage. */
const DF_CONFLICT: CheckedEntry = Object.freeze({ objectId: "" as ObjectId, mode: 0 });

/** The directories a flat tree holds (every leading path of its files). */
function directoriesOf(tree: Map<string, CheckedEntry>): Set<string> {
  const out = new Set<string>();
  for (const p of tree.keys()) {
    for (let at = p.indexOf("/"); at >= 0; at = p.indexOf("/", at + 1)) out.add(p.slice(0, at));
  }
  return out;
}

/**
 * `paths` in `traverse_trees` order: the index's (a directory named as `<name>/`), except
 * that a directory some path also names as a file comes right after that file (unpack-trees
 * looks ahead for it), before the names that sort between the two.
 */
function traversalOrder(paths: Iterable<string>): string[] {
  const all = new Set(paths);
  const keys = new Map<string, string[]>();
  const keyOf = (path: string): string[] => {
    let key = keys.get(path);
    if (!key) {
      const parts = path.split("/");
      key = parts.map((part, k) =>
        k < parts.length - 1 && !all.has(parts.slice(0, k + 1).join("/")) ? `${part}/` : part,
      );
      keys.set(path, key);
    }
    return key;
  };
  return [...all].sort((a, b) => {
    const x = keyOf(a);
    const y = keyOf(b);
    for (let k = 0; k < Math.min(x.length, y.length); k++) {
      const c = compareGitPaths(x[k] as string, y[k] as string);
      if (c !== 0) return c;
    }
    return x.length - y.length;
  });
}

/**
 * The last guard before an index is written: no stage-0 path may also be a leading
 * directory of another (git's `add_index_entry` never leaves one; a tree written from such an
 * index would hold two entries of one name).
 */
function assertNoStageZeroClash(paths: Set<string>): void {
  for (const path of paths) {
    for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1)) {
      const dir = path.slice(0, at);
      if (paths.has(dir)) {
        throw new ReadTreeFailedError(
          `fatal: BUG: the index would hold both '${dir}' and '${path}'`,
          [dir, path],
        );
      }
    }
  }
}

/**
 * unpack-trees' `verify_absent` of a path the merge adds (or, `untrackedRemoved`, removes)
 * with no index entry there: an untracked file or link in the way (ignored files are
 * expendable: `preserve_ignored` is off with `-u`), or a directory holding untracked files.
 * A file in place of a leading directory is in the way even when tracked, unless the merge
 * removes its entry (`leadingOk`: `check_ok_to_remove` finds it `CE_REMOVE` in the result).
 * Returns git's plain message, or undefined.
 */
async function verifyAbsent(
  worktree: Worktree,
  path: string,
  tracked: (path: string) => boolean,
  kind: "untracked" | "untrackedRemoved",
  options: {
    leadingOk?: (path: string) => boolean;
    /** `core.ignorecase`'s folding lookups of the source index (icase_exists, read_directory) */
    folding?: IndexCaseFolding;
    /** Receives the case variants a replaced directory holds (removed before the writes) */
    caseVariants?: string[];
  } = {},
): Promise<string | undefined> {
  const parts = path.split("/");
  for (let k = 1; k < parts.length; k++) {
    const prefix = parts.slice(0, k).join("/");
    const entry = await worktree.getEntry(prefix).catch(() => undefined);
    if (!entry) return undefined;
    if (entry.isDirectory) continue;
    if (options.leadingOk?.(prefix) || (await worktree.isIgnored(prefix))) return undefined;
    // check_ok_to_remove: a case variant of an index entry's own file (icase_exists)
    if (await options.folding?.exists(worktree, prefix, entry)) return undefined;
    return firstPlainError({ [kind]: [prefix] });
  }
  const entry = await worktree.getEntry(path).catch(() => undefined);
  if (!entry) return undefined;
  if (entry.isDirectory) {
    if (entry.mode === FileMode.GITLINK) return undefined;
    const variants = options.caseVariants ? options.folding?.variants() : undefined;
    if (await untrackedUnder(worktree, path, tracked, false, variants)) {
      return firstPlainError({ lostDir: [path] });
    }
    if (variants) options.caseVariants?.push(...variants.found);
    return undefined;
  }
  if (await worktree.isIgnored(path)) return undefined;
  if (await options.folding?.exists(worktree, path, entry)) return undefined;
  return firstPlainError({ [kind]: [path] });
}

/** `.` and `..` components of an absolute host path resolved (as the kernel's lookup would). */
function normalizeHostPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

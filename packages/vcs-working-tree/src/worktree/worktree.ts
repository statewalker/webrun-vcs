/**
 * Worktree - Filesystem abstraction (Part 2 of Three-Part Architecture)
 *
 * Worktree provides access to the user's working directory.
 * It abstracts the filesystem to support:
 * - File-based repositories (normal Git)
 * - In-memory worktrees (testing, virtual filesystems)
 *
 * Worktree is:
 * - User-facing: The files the user edits
 * - Mutable: Changes as user edits files
 * - Separate from staging: Changes must be explicitly staged
 *
 * @see History for immutable repository history (Part 1)
 * @see Checkout for mutable local state (Part 3)
 */

import type { History, ObjectId } from "@statewalker/vcs-core";
import type { FilesApi } from "@statewalker/vcs-utils/files";
import type { CheckoutMetadata } from "../convert/filter-driver.js";
import type { GitHostEnvironment } from "../convert/host-environment.js";
import type { IgnoreMatch, IgnoreMatchOptions } from "../ignore/index.js";
import type { LinkedWorktrees } from "../linked-worktrees/index.js";
import type { UntrackedScanHost } from "../status/untracked-scan.js";
import type { WorkingCopy } from "../working-copy.js";
import type {
  ContentAttributesContext,
  OperationOptions,
  WorktreeContentFilter,
} from "./content-filter.js";
import type { WorktreeEntry } from "./types.js";

// Re-export types for consumers
export type { WorktreeEntry, WorktreeStoreOptions } from "./types.js";

/**
 * Options for walking the worktree.
 * Named differently to avoid conflict with history's WalkOptions.
 */
export interface WorktreeWalkOptions {
  /** Include ignored files (default: false) */
  includeIgnored?: boolean;
  /** Include directories in output (default: false) */
  includeDirectories?: boolean;
  /** Path prefix to filter */
  pathPrefix?: string;
  /** Custom ignore patterns (in addition to .gitignore) */
  ignorePatterns?: string[];
  /**
   * Exclude rules given on the command line (git's `EXC_CMDL`: `git clean -e <pattern>`),
   * for this walk only: asked before the `.gitignore` files and exclude files, each pattern
   * taken whole (`createCommandLineExcludes`), so `!x` re-includes what they ignore and a
   * directory they exclude excludes everything in it.
   */
  excludePatterns?: readonly string[];
  /** Maximum depth to traverse (undefined = unlimited) */
  maxDepth?: number;
  /**
   * Also list and enter a `.git` inside a directory that holds no repository (an empty or
   * fake `.git` directory, a dangling `.git` link, a gitfile naming no repository), and the
   * directory itself: what `git clean` removes there. Nested repositories are still not
   * entered. Off by default (a `.git` is never listed).
   */
  enterNonRepositoryGitDirs?: boolean;
  /**
   * Called with the path of each directory whose listing failed (unreadable), and the
   * error the listing failed with: the walk goes on without its content, so a caller
   * removing what it lists keeps that directory (git warns "could not open directory").
   */
  onUnreadable?: (path: string, error?: unknown) => void;
  /**
   * Files (anything but a directory) for which this answers true are passed over: not
   * yielded, and neither stat'ed nor matched against the ignore rules where the worktree can
   * tell a file from a directory without a stat. An untracked-file scan passes the index's
   * paths, as git's directory walk asks the index first (`treat_path`). Optional to honour:
   * a worktree may still yield such files, so a caller checks them again.
   */
  skipFile?: (path: string) => boolean;
}

/** Whether a directory holds a repository of its own, as far as the worktree can tell. */
export type NestedRepositoryState = "repository" | "none" | "unknown";

/**
 * The commit checked out in a nested repository (git's `resolve_gitlink_ref` of its HEAD):
 * `"none"` when there is no repository or no commit there (git's `check_removed` then takes
 * a tracked file's directory for its removal), `"unknown"` when it cannot be read here.
 */
export type GitlinkHeadState =
  | { state: "commit"; head: ObjectId }
  | { state: "none" }
  | { state: "unknown" };

/** Options for removing a worktree entry. */
export interface WorktreeRemoveOptions {
  /** Remove a directory with everything in it */
  recursive?: boolean;
  /**
   * Accept `.git` components that name no repository (what
   * {@link WorktreeWalkOptions.enterNonRepositoryGitDirs} lists); a real repository's
   * `.git` is still refused
   */
  nonRepositoryGitDirs?: boolean;
}

/**
 * Options for writing content.
 */
export interface WorktreeWriteOptions {
  /**
   * File mode (default: 0o100644 for regular files). `0o100755` sets the
   * executable bit where the worktree can; `0o120000` (symlink) makes the
   * content the link target, written as a symbolic link where the worktree can
   * create one and as a plain file holding the target otherwise (git with
   * `core.symlinks=false`). See {@link Worktree.capabilities}.
   */
  mode?: number;
  /** Overwrite existing file (default: true) */
  overwrite?: boolean;
  /** Create parent directories (default: true) */
  createParents?: boolean;
  /**
   * A forced checkout (`reset --hard`): a file or symbolic link standing where a parent
   * directory must go is unlinked (never followed), as git does with `state->force`.
   * Without it such a path is refused.
   */
  replaceInTheWay?: boolean;
  /**
   * With `replaceInTheWay`: a directory standing where the file goes is removed with
   * whatever it holds (git's `UNPACK_RESET_OVERWRITE_UNTRACKED`: `reset --hard`,
   * `checkout -f`). Without it only a directory holding nothing but ignored files and empty
   * directories is removed; an untracked file or a nested repository in it refuses the
   * write (thrown), so nothing a caller did not verify as expendable is lost.
   */
  discardUntracked?: boolean;
  /**
   * Write the content as it is, without the worktree's content filter (git's smudge:
   * end-of-line conversion, `ident`, `working-tree-encoding`, filter drivers). By default a
   * regular file is smudged where a filter is installed ({@link Worktree.setContentFilter}).
   */
  raw?: boolean;
  /**
   * Where the smudge reads the file's attributes: a checkout of a tree passes the index it
   * leaves behind (`direction: "checkout"`, git's unpack-trees). Default: the worktree's
   * `.gitattributes`, then the current index's (git's `checkout -- <path>`).
   */
  attributes?: ContentAttributesContext;
  /**
   * git's checkout metadata of the file written (`struct checkout_metadata`: the ref and
   * tree-ish checked out, the blob), which the smudge hands to a long-running filter process
   * (`ref=`, `treeish=`, `blob=`). Every checkout of an index entry gives at least the blob
   * (entry.c's `checkout_entry`).
   */
  metadata?: CheckoutMetadata;
}

/**
 * Options for checkout operations.
 */
export interface WorktreeCheckoutOptions {
  /** Force overwrite even if working tree has modifications */
  force?: boolean;
  /** Paths to checkout (undefined = all) */
  paths?: string[];
  /** Dry run - report what would be done without making changes */
  dryRun?: boolean;
}

/**
 * Result of a checkout operation.
 */
export interface WorktreeCheckoutResult {
  /** Paths that were updated */
  updated: string[];
  /** Paths that were removed */
  removed: string[];
  /** Paths with conflicts */
  conflicts: string[];
  /** Paths that failed to checkout */
  failed: Array<{ path: string; error: string }>;
}

/**
 * What a worktree can represent of git's file modes: what `git init` probes
 * the filesystem for and records as `core.filemode` and `core.symlinks`.
 */
export interface WorktreeCapabilities {
  /** Files written with mode `0o100755` are executable. */
  executable: boolean;
  /** Files written with mode `0o120000` become symbolic links. */
  symlinks: boolean;
  /**
   * The worktree is on Windows: `\` is a path separator there, and checkout applies git's
   * Windows path rules (`isValidWorktreePath(path, mode, { windows: true })`).
   */
  windowsPaths?: boolean;
  /**
   * The `verify_path` protections the worktree applies itself to every path it writes,
   * whatever the configuration (`FileWorktree`: NTFS and HFS+ on every platform). Commands
   * check tree paths at least this strictly before writing anything, so a write is never
   * refused halfway (`worktreePathRules`).
   */
  protects?: { ntfs?: boolean; hfs?: boolean };
  /**
   * Top-level names the worktree's storage reserves (a simulated-links table at its root):
   * restore plans refuse a tree entry of such a name, in any case.
   */
  reservedNames?: string[];
}

/** A file found by its path, read as a stream when wanted (see {@link Worktree.openLocalFile}). */
export interface LocalFile {
  /** The file's bytes from the start; may be called more than once */
  read(): AsyncIterable<Uint8Array>;
}

/**
 * Worktree interface - filesystem abstraction
 *
 * This is the primary interface for working with the working directory.
 */
export interface Worktree {
  /**
   * What the worktree can represent. Undefined means both executables and
   * symlinks (an in-memory worktree keeps the mode it is given).
   */
  readonly capabilities?: WorktreeCapabilities;

  /**
   * How many {@link writeContent} calls of different paths may overlap in a checkout
   * (`GitHostEnvironment.checkoutWorkers`). Undefined means one.
   */
  readonly checkoutWorkers?: number;

  /**
   * Probes whether the storage folds case (`core.ignorecase`) and Unicode composition
   * (`core.precomposeunicode`), as `git init` does. Absent, or both false, for storage that
   * folds neither (memory).
   */
  probeCaseFolding?(): Promise<{ ignoreCase: boolean; precomposeUnicode: boolean }>;

  /**
   * Whether the storage folds case (`README` and `readme` one file), looked at without
   * writing anything; undefined when there is nothing to tell by. A restore with
   * `core.ignorecase` guards against case variants unless this is false.
   */
  foldsCase?(): Promise<boolean | undefined>;

  /**
   * Runs `fn` as one batch of operations (a checkout's checks and writes), which may share
   * a cache of directories verified not to be links and one reading of the ignore rules
   * (`.gitignore` files, exclude files), both dropped when the batch ends. Outside a batch,
   * every walk and ignore check reads the rules afresh. `options` go to the content
   * filter's operation ({@link WorktreeContentFilter.batch}), nested batches included.
   */
  batch?<T>(fn: () => Promise<T>, options?: OperationOptions): Promise<T>;

  /**
   * The content filter (git's clean and smudge conversions) this worktree applies, when one
   * is installed: {@link computeHash} hashes a regular file as its filter cleans it, and
   * {@link writeContent} smudges what it writes. {@link readContent} always gives the file
   * as it is on disk.
   */
  readonly contentFilter?: WorktreeContentFilter;

  /**
   * Installs (or, with undefined, removes) the content filter. Working copies install git's
   * (`createGitContentFilter`) unless one is installed already.
   */
  setContentFilter?(filter: WorktreeContentFilter | undefined): void;

  /**
   * Reads a file of the repository's git directory (`info/attributes`), where the worktree
   * knows it; undefined when absent.
   */
  readGitDirFile?(path: string): Promise<Uint8Array | undefined>;

  /**
   * Sets how the global excludes file (`core.excludesFile`, by default
   * `$XDG_CONFIG_HOME/git/ignore`) is read when the worktree was given none: the function
   * returns its text, or undefined when there is none. Working copies set it from their
   * configuration chain and the host's environment.
   */
  setExcludesFileReader?(read: (() => Promise<string | undefined>) | undefined): void;

  /**
   * Sets how `core.ignoreCase` is read for the ignore rules: with it, rules match ASCII
   * letters in either case, as in git (`*.TXT` ignores `a.txt`; `É` never matches `é`).
   * Working copies set it from their configuration.
   */
  setIgnoreCaseReader?(read: (() => boolean) | undefined): void;

  /**
   * Sets how a `.gitignore` absent from the worktree is read from the index: the function
   * gets the file's path (`.gitignore`, `dir/.gitignore`) and returns the text of its index
   * entry when that entry is skip-worktree, else undefined. git reads such a file's patterns
   * from the index (dir.c `read_skip_worktree_file_from_index`), so a sparse checkout that
   * removed a directory still ignores, and un-ignores, what its `.gitignore` says. Working
   * copies set it from their staging area.
   */
  setSkipWorktreeIgnoreReader?(
    read: ((path: string) => Promise<string | undefined>) | undefined,
  ): void;

  // ========== Reading ==========

  walk(options?: WorktreeWalkOptions): AsyncIterable<WorktreeEntry>;
  /**
   * What `scanUntracked` (git's directory walk with the untracked cache) reads of this
   * worktree, the repository's exclude files loaded: directories in readdir order, stats,
   * `.gitignore` files with their bytes. Call it within a `batch` (the ignore rules it
   * loads serve the rest of the batch). Optional: without it untracked files are found
   * through `walk`, and no untracked cache is used.
   */
  untrackedScanHost?(): Promise<UntrackedScanHost>;

  /**
   * The worktree's root as the host names it (an absolute path on Node); undefined when not
   * known. git's untracked cache names it in its ident (`Location <path>, system <name>`).
   */
  readonly hostPath?: string;
  getEntry(path: string): Promise<WorktreeEntry | undefined>;
  /**
   * {@link getEntry} of many paths at once, the answers in the order of `paths`: the stat
   * pass of status, diff, `add -u` and `commit -a` over every index entry (git's
   * `refresh_index`). Optional: callers fall back to `getEntry` per path
   * (`getWorktreeEntries`).
   */
  getEntries?(paths: readonly string[]): Promise<Array<WorktreeEntry | undefined>>;
  /**
   * The blob id of the file at `path`: of its content as the content filter cleans it (what
   * `git add` would store), a symbolic link's target as it is.
   */
  computeHash(path: string): Promise<ObjectId>;
  /** The file's content as it is on disk (never converted). */
  readContent(path: string): AsyncIterable<Uint8Array>;
  exists(path: string): Promise<boolean>;
  /**
   * Whether the ignore rules exclude `path`, judged as a directory when one is there, or
   * with `asDirectory` whatever is there (a pathspec element ending in "/", as git's
   * `is_excluded` judges it).
   */
  isIgnored(path: string, asDirectory?: boolean): Promise<boolean>;

  /**
   * The pattern deciding whether `path` is ignored (git's `last_matching_pattern`, what `git
   * check-ignore -v` prints): an excluded leading directory's, else the path's last matching
   * one, negated or not; undefined when none matches. The path is judged as a directory when
   * one is there (never through a link), or with `asDirectory`. With `options.asWritten` the
   * path keeps its `.` and `..` components (a `:/` element of `git check-ignore`): see
   * {@link IgnoreMatchOptions}.
   */
  ignoreMatch?(
    path: string,
    asDirectory?: boolean,
    options?: IgnoreMatchOptions,
  ): Promise<IgnoreMatch | undefined>;

  // ========== Writing ==========

  /**
   * Writes a file; a regular file's content is smudged by the content filter unless
   * `options.raw` is set.
   */
  writeContent(
    path: string,
    content: AsyncIterable<Uint8Array> | Iterable<Uint8Array> | Uint8Array,
    options?: WorktreeWriteOptions,
  ): Promise<void>;
  remove(path: string, options?: WorktreeRemoveOptions): Promise<boolean>;
  /**
   * Tells `listener` which files {@link writeContent}, {@link remove} and `rename` changed:
   * once per operation (at the end of the outermost `batch`, else after the call), paths
   * worktree-relative. Returns what removes the listener. Absent: a worktree that tells
   * nothing.
   */
  addModifiedListener?(
    listener: (modified: readonly string[], deleted: readonly string[]) => void,
  ): () => void;
  /** Tells the modified listeners now what a batch in progress changed so far. */
  flushModified?(): void;
  /**
   * Removes the directory at `path` only if it holds nothing at all (git's `rmdir`): no
   * file, link, directory, `.git`, FIFO or ignored file. Returns whether it was removed.
   * Absent: callers fall back to a check through `walk`.
   */
  removeEmptyDirectory?(
    path: string,
    options?: Pick<WorktreeRemoveOptions, "nonRepositoryGitDirs">,
  ): Promise<boolean>;

  /**
   * The commit checked out in the submodule at `path` (its `HEAD`), read from its `.git`
   * directory or `gitdir:` file; undefined when it is not populated or cannot be read.
   */
  readGitlinkHead?(path: string): Promise<ObjectId | undefined>;

  /**
   * The commit checked out in the repository at `path`, or whether there is none
   * (`"none"`: no repository, or no commit) or it cannot be read here (`"unknown"`).
   */
  gitlinkHeadState?(path: string): Promise<GitlinkHeadState>;

  /**
   * The repository checked out in the submodule at `path`, opened as a working copy (its
   * own HEAD, index, config and worktree), so its status can be read as git's
   * `is_submodule_modified` reads it; undefined when it is not populated or its repository
   * cannot be read here (beyond the storage's root).
   *
   * With `options.name`, a path that holds no repository (a submodule not checked out, or
   * one whose directory is gone) falls back to the repository git keeps for the submodule
   * of that name, `<gitdir>/modules/<name>` (git's `submodule_to_gitdir`); its worktree is
   * still rooted at `path`.
   *
   * `options.environment` opens it with another environment than this worktree's (`git
   * submodule` runs its children with `GIT_PROTOCOL_FROM_USER=0`).
   *
   * `options.gitDir` (a path of this worktree's storage) is the repository to open when the
   * path's own `.git` cannot be read here: a caller that followed a `.git` link, or a gitfile
   * naming a place through a link, physically (the storage never reads through a link) passes
   * where it leads, as git's discovery would find it from the submodule's directory.
   */
  openGitlink?(
    path: string,
    options?: { name?: string; environment?: GitHostEnvironment; gitDir?: string },
  ): Promise<WorkingCopy | undefined>;

  /**
   * The repository a local remote names (`../other`, `/srv/repo.git`, the path of a
   * `file://` URL), opened over this worktree's storage, as git's upload-pack and
   * receive-pack find it (`enter_repo`): `<path>/.git`, `<path>`, `<path>.git/.git`, then
   * `<path>.git`, a gitfile followed. A relative location is read from the worktree top
   * (where git runs a fetch), an absolute one in the real directory the storage is rooted
   * at (from its root when that is unknown). Undefined when no repository is there or it
   * lies beyond the storage's root. `options.configIncludes` decides which include
   * directives of its configuration are followed (see {@link OpenRepositoryOptions}).
   */
  openRepository?(
    location: string,
    options?: OpenRepositoryOptions,
  ): Promise<OpenedRepository | undefined>;

  /**
   * The bytes of the regular file a local path names (a bundle given as a remote: git's
   * `is_file` before `is_bundle`), read as {@link openRepository} finds its location: a
   * relative one from the worktree top, an absolute one in the real directory the storage is
   * rooted at. Undefined when nothing, or no regular file, is there, or it lies beyond the
   * storage's root.
   */
  readLocalFile?(location: string): Promise<Uint8Array | undefined>;

  /**
   * The regular file {@link readLocalFile} finds, not read yet: `read` streams it from its
   * start, each time it is called, so a file of any size (a bundle) is never held.
   */
  openLocalFile?(location: string): Promise<LocalFile | undefined>;

  /**
   * The repository directory of the submodule at `path`, in this worktree's FilesApi: its
   * `.git` directory, or the place its gitfile names (resolved as git resolves it, whether a
   * repository is there or not). Null when the gitfile names a place this FilesApi cannot
   * reach (above its root, or an absolute path outside it); undefined without a `.git`.
   */
  gitlinkRepository?(path: string): Promise<string | null | undefined>;

  /**
   * git's `connect_work_tree_and_git_dir` after a submodule moved to `path`: its gitfile
   * written to name `gitDir` (as {@link gitlinkRepository} gave it before the move)
   * relative to the new place, and the repository's `core.worktree` set to the new place
   * relative to it.
   */
  connectGitlink?(path: string, gitDir: string): Promise<void>;

  /**
   * Whether the directory at `path` holds a repository of its own: a `.git` directory with
   * `HEAD`, `objects` and `refs` (or a `gitdir:` file), as git's `is_nonbare_repository_dir`.
   * An empty `.git` directory is none.
   */
  isRepository?(path: string): Promise<boolean>;

  /**
   * Whether the directory at `path` holds a repository of its own: `"unknown"` when that
   * cannot be checked here (its `.git` names a place beyond the storage's root, or cannot be
   * read). `isRepository` takes an unknown as a repository.
   */
  repositoryState?(path: string): Promise<NestedRepositoryState>;

  /**
   * Whether the entry at `path` is a FIFO, socket or device: there, but nothing git can add
   * ("can only add regular files, symbolic links or git-directories"). `getEntry` gives
   * undefined for it, as for a missing path; this tells the two apart.
   */
  isSpecialFile?(path: string): Promise<boolean>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;

  // ========== Checkout Operations ==========

  checkoutTree(
    treeId: ObjectId,
    options?: WorktreeCheckoutOptions,
  ): Promise<WorktreeCheckoutResult>;
  checkoutPaths(
    treeId: ObjectId,
    paths: string[],
    options?: WorktreeCheckoutOptions,
  ): Promise<WorktreeCheckoutResult>;

  // ========== Metadata ==========

  getRoot(): string;
  /**
   * The repository's git directory in the worktree's FilesApi (where its storage is), when
   * the worktree knows it: walks list it like any other directory unless it is named `.git`.
   */
  getGitDir?(): string | undefined;
  /**
   * The FilesApi the worktree and its git directory are paths of ({@link getRoot},
   * {@link getGitDir}): where the commands look for hooks (`$GIT_DIR/hooks`,
   * `core.hooksPath`). Absent for a worktree that keeps no files.
   */
  getFiles?(): FilesApi;
  refreshIgnore(): Promise<void>;
}

/**
 * Extended Worktree interface with additional capabilities.
 */
export interface WorktreeExtended extends Worktree {
  pathsEqual?(path1: string, path2: string): boolean;
  getAttributes?(path: string): Promise<{ executable?: boolean; symlinkTarget?: string }>;
  setAttributes?(
    path: string,
    attrs: { executable?: boolean; symlinkTarget?: string },
  ): Promise<void>;
  watch?(
    callback: (events: Array<{ path: string; type: "add" | "change" | "remove" }>) => void,
  ): () => void;
}

/**
 * How {@link Worktree.openRepository} reads the repository's configuration.
 *
 * @example
 * ```ts
 * // a server: the repository's includes stay inside the storage
 * const opened = await worktree.openRepository?.(gitDir, { configIncludes: "files" });
 * ```
 */
export interface OpenRepositoryOptions {
  /**
   * Which `include.path` / `includeIf.*.path` directives of the repository's own config are
   * followed. `true` (the default, as git): every one, a `~/`, absolute or climbing path read
   * from the host through the worktree's environment. `"files"`: only those naming a file
   * inside the repository's own git directory (its common directory and, for a linked
   * worktree's, that git directory: no other repository of the storage), where its symbolic
   * links lead, no `~/` path, and no file above 1 MiB (our hardening; git has no limit), for a
   * server whose repositories' owners must not read the host's files; none where the storage
   * cannot tell links apart. `false`: none. The system and global files keep git's rules.
   */
  configIncludes?: boolean | "files";
  /**
   * Whether the repository's alternate object directories (`objects/info/alternates`) are
   * read, as git always reads them (default true). `$GIT_ALTERNATE_OBJECT_DIRECTORIES` is
   * never applied to a repository opened here: git starts the upload-pack or receive-pack
   * of another repository with it cleared (`local_repo_env`). A server whose storage holds
   * repositories of owners who must not borrow each other's objects passes false.
   */
  alternates?: boolean;
  /**
   * Refuse a repository another user owns, as git's `enter_repo` does for receive-pack,
   * http-backend and git-daemon (default true): the gitfile it was reached through and its
   * git directory must belong to the current user (`GitHostEnvironment.effectiveUid`,
   * `$SUDO_UID` for root), or the protected configuration's `safe.directory` must list it;
   * else `openRepository` throws git's `DubiousOwnershipError` ("detected dubious ownership in
   * repository at '<path>'"). A no-op where owners cannot be told (no effective uid, a
   * storage without owners). False opens it whatever its owner, as git 2.48+'s upload-pack
   * does (`ENTER_REPO_ANY_OWNER_OK`); {@link OpenedRepository.checkOwnership} checks later.
   */
  checkOwnership?: boolean;
  /** The rules of this git version where the ownership checks differ (default 2.56) */
  compatibility?: "2.43" | "2.56";
  /**
   * Whether the worktree environment's command-line configuration
   * (`GitHostEnvironment.commandLineConfig`, `git -c`) applies to the repository opened:
   * its config reads, its ownership check (`safe.directory`) and the stores opened with it
   * (default true, as in a server process: git's http-backend, receive-pack and
   * upload-pack read the `-c` they were started with). False for the remote side of a
   * local transport, which git starts with `local_repo_env` cleared (`git -c x=1 push
   * ../r`: r's receive-pack sees no `x`); {@link OpenedRepository.checkOwnership}'s
   * `gitDirOnly` check (clone's own copy of the objects) still reads it.
   */
  commandLineConfig?: boolean;
}

/** A repository {@link Worktree.openRepository} opened. */
export interface OpenedRepository {
  /** Its objects and refs (HEAD the one of the git directory opened) */
  history: History;
  /** Its git directory, in the storage's paths */
  gitDir: string;
  /**
   * Its repository directory: the one a linked worktree's git directory names in
   * `commondir`, else `gitDir`
   */
  commonDir?: string;
  /**
   * Whether it has no working tree (`core.bare`, else no `.git` directory name; a linked
   * worktree's git directory never is)
   */
  bare: boolean;
  /** Its configuration, as git reads it there (system, global, then the repository's) */
  config?: OpenedRepositoryConfig;
  /** Its worktrees: the main one and the linked ones (git's `get_worktrees`) */
  worktrees?: LinkedWorktrees;
  /**
   * The storage its directories are in (`gitDir` and `commonDir` are paths of it): what a
   * server reads the files of its git directory through (a dumb HTTP client's objects and
   * packs, `servedRepositoryOf`)
   */
  files?: FilesApi;
  /**
   * git's ownership check of this repository (see {@link OpenRepositoryOptions.checkOwnership}):
   * resolves when it may be used, throws `DubiousOwnershipError` when not. `gitDirOnly`
   * checks only the git directory, as `git clone` does before it copies a local repository's
   * objects (clone.c's `copy_or_link_directory`), naming it as cloned.
   */
  checkOwnership?(options?: { gitDirOnly?: boolean; path?: string }): Promise<void>;
}

/** The configuration of an {@link OpenedRepository}, values as written. */
export interface OpenedRepositoryConfig {
  /** Every value of `key` in the order git reads them; null for a key without `=` */
  getAll(key: string): Array<string | null>;
  /** Every entry in the order git reads them */
  list(): Array<{ key: string; value: string | null }>;
  /**
   * Every entry in the order git reads them with where it was read: the file and line (for
   * git's `bad config variable` messages) and the file's scope (`local`, `global`, ..., `command` for the command line, whose own values have no file)
   */
  listWithOrigin?(): Array<{
    key: string;
    value: string | null;
    file?: string;
    line?: number;
    scope?: string;
  }>;
}

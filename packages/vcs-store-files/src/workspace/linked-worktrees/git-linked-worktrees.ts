/**
 * The worktrees of a git repository on files, as git's `worktree.c` keeps them.
 *
 * @example
 * ```typescript
 * const files = createNodeFilesApi({ rootDir: "/home/me/src" });
 * const { history } = await createGitFilesBackend({ files, gitDir: "repo/.git" });
 * const worktrees = await openGitLinkedWorktrees({ files, gitDir: "repo/.git", history });
 * const workingCopy = await worktrees.openCurrent(); // the main worktree, with `worktrees`
 * await Git.fromWorkingCopy(workingCopy).worktreeList().call();
 * ```
 *
 * Layout (git's): the main worktree is the directory above the repository (`repo` for
 * `repo/.git`), or none for a bare one. Each linked worktree has `.git/worktrees/<id>` with
 * `gitdir` (the worktree's `.git` file, an absolute host path), `commondir` (`../..`),
 * HEAD, the worktree's index, reflog and pseudo refs, and while locked `locked` (the
 * reason). The worktree's `.git` file says `gitdir: <repository>/.git/worktrees/<id>`.
 *
 * Host paths: git writes real paths. Where the FilesApi's root is on the host (`rootPath`,
 * else its `rootDirectory`) maps them; paths are compared lexically (the FilesApi resolves
 * no symbolic links, which git's `strbuf_realpath` would).
 *
 * @module
 */

import type { FilesApi, History, ObjectId, Refs } from "@statewalker/vcs-core";
import {
  createHistoryFromStores,
  isSymbolicRef,
  type MemoryProfile,
  memoryProfileOf,
  objectFormatOf,
} from "@statewalker/vcs-core";
import { decodeGitPath, encodeGitPath, parseGitBool } from "@statewalker/vcs-utils/encoding";
import {
  appendByRewrite,
  normalizePath,
  type PosixFilesApi,
  tryReadFile,
} from "@statewalker/vcs-utils/files";
import { isHexObjectId, type ObjectFormat } from "@statewalker/vcs-utils/hash";
import type {
  ContentFilterSetup,
  CreatedLinkedWorktree,
  CreateLinkedWorktreeOptions,
  LinkedWorktrees,
  WorkingCopy,
  WorktreeAdmin,
  WorktreeInfo,
  WorktreeLinkOptions,
  WorktreePathState,
  WorktreePruneCheck,
  WorktreeRepairReport,
} from "@statewalker/vcs-working-tree";
import {
  type DeferredIndexRead,
  deferIndexReadError,
  IndexCorruptError,
  readIndexFileEntries,
  WorktreeFormatUpgradeError,
} from "@statewalker/vcs-working-tree";
import { createGitFilesBackend } from "../../create-git-files-backend.js";
import {
  createFileRefStore,
  createWorktreeRefs,
  peelTag,
  ReftableRefStore,
} from "../../refs/index.js";
import { readRepositoryFormat } from "../../repository-format.js";
import { GitCheckout, type GitCheckoutFilesApi } from "../checkout/index.js";
import {
  HostPaths,
  hostRootOf,
  isAbsoluteGitPath,
  parseCommonDir,
  parseGitfile,
  parseWorktreeGitdir,
  sanitizeRefnameComponent,
} from "../git-dir/index.js";
import { FileStagingStore } from "../staging/index.js";
import { createGitStashStore } from "../working-copy/stash-store.files.js";
import { GitWorkingCopy, type WorkingCopyFilesApi } from "../working-copy/working-copy.files.js";
import {
  type ConfigFilesApi,
  configFilesApiOf,
  createWorkingCopyConfig,
  type GitConfigOptions,
  type GitWorkingCopyConfig,
} from "../working-copy/working-copy-config.files.js";
import { createFileWorktree } from "../worktree/index.js";

const ZERO_ID = "0000000000000000000000000000000000000000";
const GITLINK_MODE = 0o160000;

/** git's `read_gitfile_gently` error codes. */
const GITFILE_STAT_FAILED = 1;
const GITFILE_NOT_A_FILE = 2;
const GITFILE_INVALID_FORMAT = 5;
const GITFILE_NO_PATH = 6;
const GITFILE_NOT_A_REPO = 7;

/** Options of {@link openGitLinkedWorktrees}. */
export interface GitLinkedWorktreesOptions
  extends Pick<GitConfigOptions, "environment" | "includes">,
    Omit<ContentFilterSetup, "environment"> {
  /** The FilesApi the repository and its worktrees are in. */
  files: FilesApi;
  /** The git directory of the current worktree: the repository's, or `.git/worktrees/<id>`. */
  gitDir: string;
  /** The repository's history (its refs are the main worktree's). */
  history: History;
  /** Where the FilesApi's root is on the host. Default: the FilesApi's `rootDirectory`. */
  rootPath?: string;
  /**
   * The current linked worktree's directory (a FilesApi path, or a host path below the
   * root), as git takes it from the directory holding the `.git` file it came through.
   * Only used by {@link GitLinkedWorktrees.openCurrent} when `gitDir/../gitdir` is missing
   * or empty, so the worktree is not listed; without it such a worktree is refused.
   */
  workTree?: string;
  /**
   * The current worktree's top as git's setup found it (`$GIT_WORK_TREE`, `core.worktree`;
   * `setupGitDirectory`'s `workTree`): {@link GitLinkedWorktrees.openCurrent} opens it in
   * place of the listed directory. A FilesApi path, or a host path below the root.
   */
  currentWorkTree?: string;
  /**
   * The current worktree's index file (`$GIT_INDEX_FILE`, as `setupGitDirectory` resolves
   * it: `index.lock` in a `commit -a` hook), a FilesApi path; default `<gitDir>/index`.
   * Only the current worktree's working copy reads it; the other worktrees keep their own.
   */
  indexFile?: string;
  /**
   * The current index file as git names it in its messages (`setupGitDirectory`'s
   * `indexFileName`: `$GIT_INDEX_FILE` verbatim, else the git directory as setup spelled it
   * plus `/index`); given to the current working copy, or to an admin without a worktree,
   * as `indexFileName`
   */
  indexFileName?: string;
  /**
   * git's setup found no worktree (`setupGitDirectory`'s `workTree` undefined: a directory
   * inside the git directory, `$GIT_IMPLICIT_WORK_TREE=0`, `core.bare`): {@link
   * GitLinkedWorktrees.openAdmin} gives the repository without a working copy whatever
   * `core.bare` says, as git runs there
   */
  noWorkTree?: boolean;
}

/**
 * The worktrees of the repository `options.gitDir` belongs to, seen from that git
 * directory (its worktree is the `current` one).
 */
export async function openGitLinkedWorktrees(
  options: GitLinkedWorktreesOptions,
): Promise<GitLinkedWorktrees> {
  const paths = new HostPaths(hostRootOf(options.files, options.rootPath));
  const gitDir = normalizePath(options.gitDir);
  const commonDir = await resolveCommonDir(options.files, paths, gitDir);
  return new GitLinkedWorktrees(options, paths, commonDir, gitDir);
}

/** git's `get_common_dir_noenv`: `commondir`, relative to the git directory unless absolute. */
async function resolveCommonDir(
  files: FilesApi,
  paths: HostPaths,
  gitDir: string,
): Promise<string> {
  const content = await readIfFile(files, `${gitDir}/commondir`);
  const text = content === undefined ? undefined : parseCommonDir(decodeGitPath(content));
  if (!text) return gitDir;
  if (isAbsoluteGitPath(text)) return normalizePath(paths.filesPath(text));
  return normalizePath(new HostPaths().normalize(`${gitDir}/${text}`));
}

/** A file's bytes; undefined unless it is a file (a FilesApi may read a missing one as empty). */
async function readIfFile(files: FilesApi, path: string): Promise<Uint8Array | undefined> {
  const kind = (await files.stats(path).catch(() => undefined))?.kind;
  if (kind !== "file") return undefined;
  return tryReadFile(files, path).catch(() => undefined);
}

/**
 * git's `relative_path(in, prefix)` (path.c) for two absolute host paths: `in` relative to the
 * directory `prefix`, `./` when they are the same.
 */
export function relativeGitPath(inPath: string, prefix: string): string {
  const isSep = (c: string | undefined) => c === "/";
  const inLen = inPath.length;
  const prefixLen = prefix.length;
  if (!inLen) return "./";
  if (!prefixLen) return inPath;
  if (isSep(inPath[0]) !== isSep(prefix[0])) return inPath;
  let inOff = 0;
  let prefixOff = 0;
  let i = 0;
  let j = 0;
  while (i < prefixLen && j < inLen && prefix[i] === inPath[j]) {
    if (isSep(prefix[i])) {
      while (isSep(prefix[i])) i++;
      while (isSep(inPath[j])) j++;
      prefixOff = i;
      inOff = j;
    } else {
      i++;
      j++;
    }
  }
  if (i >= prefixLen && prefixOff < prefixLen) {
    if (j >= inLen) {
      inOff = inLen;
    } else if (isSep(inPath[j])) {
      while (isSep(inPath[j])) j++;
      inOff = j;
    } else {
      i = prefixOff;
    }
  } else if (j >= inLen && inOff < inLen) {
    if (isSep(prefix[i])) {
      while (isSep(prefix[i])) i++;
      inOff = inLen;
    }
  }
  const rest = inPath.slice(inOff);
  if (i >= prefixLen) return rest === "" ? "./" : rest;
  let out = "";
  while (i < prefixLen) {
    if (isSep(prefix[i])) {
      out += "../";
      while (isSep(prefix[i])) i++;
      continue;
    }
    i++;
  }
  if (!isSep(prefix[prefixLen - 1])) out += "../";
  return out + rest;
}

/** git's `strbuf_trim`: ASCII white space (space, tab, line feed, carriage return) only. */
function trimAscii(text: string): string {
  return text.replace(/^[ \t\n\r]+|[ \t\n\r]+$/g, "");
}

/** `write_file`'s text: a line end added when missing, an empty text an empty file. */
function lineText(text: string): string {
  return text === "" || text.endsWith("\n") ? text : `${text}\n`;
}

/** The files backend's {@link LinkedWorktrees}. */
export class GitLinkedWorktrees implements LinkedWorktrees {
  private readonly files: FilesApi;
  private readonly history: History;
  private config?: GitWorkingCopyConfig;
  private readonly refsByDir = new Map<string, Refs>();

  constructor(
    private readonly options: GitLinkedWorktreesOptions,
    private readonly paths: HostPaths,
    /** The repository directory (a FilesApi path). */
    readonly commonDir: string,
    /** The current worktree's git directory (a FilesApi path). */
    readonly gitDir: string,
  ) {
    this.files = options.files;
    this.history = options.history;
  }

  // ----------------------------------------------------------------- paths

  hostPath(path: string): string {
    return this.paths.hostPath(this.toFiles(path));
  }

  /**
   * A path given by the caller in this FilesApi: an absolute host path below the root is
   * mapped, anything else is taken as a FilesApi path.
   */
  private toFiles(path: string): string {
    if (this.paths.known && isAbsoluteGitPath(path) && this.paths.inside(path)) {
      return normalizePath(this.paths.filesPath(path));
    }
    return normalizePath(new HostPaths().normalize(path));
  }

  /** The FilesApi path of a host path git wrote (undefined: beyond the FilesApi's root). */
  private fromHost(hostPath: string): string | undefined {
    if (!this.paths.known) return normalizePath(new HostPaths().normalize(hostPath));
    if (!this.paths.inside(hostPath)) return undefined;
    return normalizePath(this.paths.filesPath(hostPath));
  }

  private adminDir(id: string): string {
    return `${this.commonDir}/worktrees/${id}`;
  }

  /** The main worktree's directory (a FilesApi path): the repository's parent for `.git`. */
  private mainPath(): string {
    return this.commonDir.endsWith("/.git")
      ? this.commonDir.slice(0, -"/.git".length) || "/"
      : this.commonDir;
  }

  commonDirPath(): string {
    return this.paths.hostPath(this.commonDir);
  }

  // ----------------------------------------------------------------- reading

  /** A file's text (its bytes kept, `decodeGitPath`); undefined unless it is a file. */
  private async readText(path: string): Promise<string | undefined> {
    const content = await readIfFile(this.files, path);
    return content === undefined ? undefined : decodeGitPath(content);
  }

  private async kind(path: string | undefined): Promise<"file" | "directory" | undefined> {
    if (path === undefined) return undefined;
    return (await this.files.stats(path).catch(() => undefined))?.kind;
  }

  private async repositoryConfig(): Promise<GitWorkingCopyConfig> {
    if (!this.config) {
      // git's whole sequence (the command line last), as repo_config reads core.bare and
      // core.logAllRefUpdates
      this.config = await createWorkingCopyConfig(this.configFiles(), this.commonDir, undefined, {
        ...this.includeOptions(),
        ...(this.options.environment ? { environment: this.options.environment } : {}),
      });
    }
    return this.config;
  }

  /** The include rule the options give (git's by default). */
  private includeOptions(): Pick<GitConfigOptions, "includes"> {
    return this.options.includes === undefined ? {} : { includes: this.options.includes };
  }

  /** The config files, with the storage's root and links (what confined includes check) */
  private configFiles(): ConfigFilesApi {
    const base = configFilesApiOf(this.files);
    return {
      ...base,
      read: (path: string) => readIfFile(this.files, path),
      // a directory reads as absent here too; a confined include no further than its cap
      readPrefix: async (path: string, maxBytes: number) => {
        const kind = (await this.files.stats(path).catch(() => undefined))?.kind;
        if (kind !== "file" || !base.readPrefix) return undefined;
        return base.readPrefix(path, maxBytes).catch(() => undefined);
      },
    };
  }

  /**
   * The reflog settings of a linked worktree: core.logAllRefUpdates, by default true, as
   * git's `is_bare_repository()` is false inside a linked worktree even when the repository
   * is bare. `repositoryDefault` is what the repository's own ref store uses (false for a
   * bare one without the setting).
   */
  private async reflogSettings(): Promise<{
    logAllRefUpdates: boolean | "always";
    repositoryDefault: boolean | "always";
    identity: { name: string; email: string };
  }> {
    const config = await this.repositoryConfig();
    const setting = config.get("core.logAllRefUpdates");
    const explicit =
      typeof setting === "string" && setting.toLowerCase() === "always"
        ? "always"
        : parseGitBool(setting);
    const logAllRefUpdates = explicit ?? true;
    const repositoryDefault = explicit ?? !(parseGitBool(config.get("core.bare")) ?? false);
    const name = config.get("user.name");
    const email = config.get("user.email");
    return {
      logAllRefUpdates,
      repositoryDefault,
      identity: {
        name: typeof name === "string" ? name : "webrun-vcs",
        email: typeof email === "string" ? email : "vcs@localhost",
      },
    };
  }

  /** The refs a worktree's git directory sees (the repository's own for the main worktree). */
  async refsOf(entry: WorktreeInfo): Promise<Refs> {
    return this.refsOfDir(entry.id === undefined ? this.commonDir : this.adminDir(entry.id));
  }

  private async refsOfDir(gitDir: string): Promise<Refs> {
    if (gitDir === this.commonDir) return this.history.refs;
    let refs = this.refsByDir.get(gitDir);
    if (!refs && this.history.refs instanceof ReftableRefStore) {
      // a reftable repository: the worktree's own stack (worktrees/<id>/reftable) over the
      // repository's, under the worktree's reflog setting
      const { logAllRefUpdates, identity } = await this.reflogSettings();
      refs = this.history.refs.forGitDir(gitDir, {
        logAllRefUpdates,
        ...(identity ? { reflogIdentity: identity } : {}),
      });
      this.refsByDir.set(gitDir, refs);
    }
    if (!refs) {
      const { logAllRefUpdates, identity } = await this.reflogSettings();
      // the repository's refs as this worktree updates them: under the worktree's reflog
      // setting (a linked worktree of a bare repository logs the branches it moves, as git
      // runs there as in a non-bare repository), and without the repository's HEAD logging
      // a branch it points at (this worktree's own HEAD logs it, as git's split_head_update)
      // packed-refs is the repository's: written with the main store's peeling (git's
      // packed store is the common directory's, whichever worktree writes it)
      const objects = this.history.objects;
      const common = createFileRefStore(this.files, this.commonDir, {
        logAllRefUpdates,
        reflogIdentity: identity,
        logHeadUpdates: false,
        ...(objects?.objectFormat ? { objectFormat: objects.objectFormat } : {}),
        ...(objects
          ? {
              peel: (id: ObjectId) => peelTag(objects, id),
              hasObject: (id: ObjectId) => objects.has(id),
            }
          : {}),
      });
      refs = createWorktreeRefs({
        common,
        ...(objects?.objectFormat ? { objectFormat: objects.objectFormat } : {}),
        files: this.files,
        gitDir,
        logAllRefUpdates,
        reflogIdentity: identity,
      });
      this.refsByDir.set(gitDir, refs);
    }
    return refs;
  }

  /** git's `add_head_info`, and the rebase or bisect a worktree is in (`wt_status_check_*`). */
  private async headInfo(gitDir: string) {
    const out: {
      head?: ObjectId;
      headRef?: string;
      detached: boolean;
      rebasing?: string;
      bisecting?: string;
    } = { detached: false };
    try {
      const refs = await this.refsOfDir(gitDir);
      const head = await refs.get("HEAD");
      if (head && isSymbolicRef(head)) {
        out.headRef = head.target;
        out.head = (await refs.resolve("HEAD"))?.objectId;
      } else if (head?.objectId) {
        out.detached = true;
        out.head = head.objectId;
      }
    } catch {
      // an unreadable HEAD: neither branch nor commit, as git's failed resolve
    }
    const branchAt = async (path: string) => {
      const text = (await this.readText(path))?.trim();
      if (!text) return undefined;
      if (text.startsWith("refs/heads/")) return text;
      if (
        text.startsWith("refs/") ||
        isHexObjectId(text, objectFormatOf(this.history.objects)) ||
        text === "detached HEAD"
      ) {
        return undefined;
      }
      return `refs/heads/${text}`;
    };
    // wt_status_check_rebase: rebase-apply first (an `am` there when it has `applying`)
    if ((await this.kind(`${gitDir}/rebase-apply`)) !== undefined) {
      if ((await this.kind(`${gitDir}/rebase-apply/applying`)) === undefined) {
        out.rebasing = await branchAt(`${gitDir}/rebase-apply/head-name`);
      }
    } else if ((await this.kind(`${gitDir}/rebase-merge`)) !== undefined) {
      out.rebasing = await branchAt(`${gitDir}/rebase-merge/head-name`);
    }
    out.bisecting = await branchAt(`${gitDir}/BISECT_START`);
    return out;
  }

  private async mainEntry(): Promise<WorktreeInfo> {
    const config = await this.repositoryConfig();
    const bare = parseGitBool(config.get("core.bare")) === true;
    return {
      path: this.paths.hostPath(this.mainPath()),
      bare,
      current: this.gitDir === this.commonDir,
      ...(await this.headInfo(this.commonDir)),
    };
  }

  /** git's `get_linked_worktree`: undefined when its `gitdir` file is missing or empty. */
  private async linkedEntry(id: string): Promise<WorktreeInfo | undefined> {
    const admin = this.adminDir(id);
    const content = await this.readText(`${admin}/gitdir`);
    if (!content) return undefined;
    let path = parseWorktreeGitdir(content);
    if (path.endsWith("/.git")) path = path.slice(0, -"/.git".length);
    if (!isAbsoluteGitPath(path)) {
      // a relative gitdir (worktree.useRelativePaths): relative to the admin directory
      path = this.paths.normalize(`${this.paths.hostPath(admin)}/${path}`);
    }
    const locked = await this.readText(`${admin}/locked`);
    return {
      id,
      path,
      bare: false,
      current: this.gitDir === admin,
      ...(locked !== undefined ? { lockReason: trimAscii(locked) } : {}),
      ...(await this.headInfo(admin)),
    };
  }

  async adminIds(): Promise<string[]> {
    const root = `${this.commonDir}/worktrees`;
    if ((await this.kind(root)) !== "directory") return [];
    const ids: string[] = [];
    for await (const entry of this.files.list(root)) ids.push(entry.name);
    return ids;
  }

  async list(): Promise<WorktreeInfo[]> {
    const out: WorktreeInfo[] = [await this.mainEntry()];
    for (const id of await this.adminIds()) {
      const entry = await this.linkedEntry(id);
      if (entry) out.push(entry);
    }
    return out;
  }

  async find(arg: string): Promise<WorktreeInfo | undefined> {
    const list = await this.list();
    // find_worktree_by_suffix: a unique worktree whose path ends with `arg` at a separator
    if (arg !== "") {
      const found = list.filter((wt) => {
        const start = wt.path.length - arg.length;
        if (start < 0 || !this.samePath(wt.path.slice(start), arg)) return false;
        return start === 0 || wt.path[start - 1] === "/";
      });
      if (found.length === 1) return found[0];
    }
    return this.byPath(list, arg);
  }

  async findByPath(path: string): Promise<WorktreeInfo | undefined> {
    return this.byPath(await this.list(), path);
  }

  private samePath(a: string, b: string): boolean {
    return this.paths.windows ? a.toLowerCase() === b.toLowerCase() : a === b;
  }

  private byPath(list: WorktreeInfo[], path: string): WorktreeInfo | undefined {
    const host = this.hostPath(path);
    return list.find((wt) => this.paths.same(wt.path, host));
  }

  async pathState(path: string): Promise<WorktreePathState> {
    const at = this.toFiles(path);
    const kind = await this.kind(at);
    if (kind === undefined) return "missing";
    if (kind === "file") return "file";
    // git's is_empty_dir: a directory it cannot open is not empty
    try {
      for await (const _ of this.files.list(at)) return "directory";
    } catch {
      return "directory";
    }
    return "empty-directory";
  }

  async pruneCheck(id: string, expire: number): Promise<WorktreePruneCheck> {
    const admin = this.adminDir(id);
    if ((await this.kind(admin)) !== "directory") return { reason: "not a valid directory" };
    if ((await this.kind(`${admin}/locked`)) !== undefined) return {};
    if ((await this.kind(`${admin}/gitdir`)) === undefined) {
      return { reason: "gitdir file does not exist" };
    }
    const content = await this.readText(`${admin}/gitdir`);
    if (content === undefined) return { reason: "unable to read gitdir file" };
    let end = content.length;
    while (end > 0 && (content[end - 1] === "\n" || content[end - 1] === "\r")) end--;
    if (end === 0) return { reason: "invalid gitdir file" };
    const gitdirPath = content.slice(0, end);
    const target = isAbsoluteGitPath(gitdirPath)
      ? gitdirPath
      : this.paths.normalize(`${this.paths.hostPath(admin)}/${gitdirPath}`);
    // a place beyond this storage (outside the FilesApi's root, or written through a path
    // the root does not match, such as a symbolic link's target) cannot be looked at: it
    // counts as present, so a live worktree is never pruned
    const at = this.fromHost(target);
    if (at !== undefined && (await this.kind(at)) === undefined) {
      const index = await this.files.stats(`${admin}/index`).catch(() => undefined);
      const mtime = index?.lastModified;
      if (mtime === undefined || Math.floor(mtime / 1000) <= expire) {
        return { reason: "gitdir file points to non-existent location" };
      }
    }
    return { gitdirPath };
  }

  /** git's `read_gitfile_gently` of the `.git` file at the FilesApi path `dotGit`. */
  private async readGitfile(
    dotGit: string,
  ): Promise<{ error?: number; target?: string; written?: string }> {
    const kind = await this.kind(dotGit);
    if (kind === undefined) return { error: GITFILE_STAT_FAILED };
    if (kind === "directory") return { error: GITFILE_NOT_A_FILE };
    const content = (await this.readText(dotGit)) ?? "";
    if (!content.startsWith("gitdir: ")) return { error: GITFILE_INVALID_FORMAT };
    const written = parseGitfile(content);
    if (written === undefined) return { error: GITFILE_NO_PATH };
    const dir = this.paths.hostPath(dotGit.slice(0, dotGit.lastIndexOf("/")) || "/");
    const target = isAbsoluteGitPath(written)
      ? this.paths.normalize(written)
      : this.paths.normalize(`${dir}/${written}`);
    if (!(await this.isGitDirectory(this.fromHost(target)))) {
      return { error: GITFILE_NOT_A_REPO, target, written };
    }
    return { target, written };
  }

  /** git's `is_git_directory`: a HEAD, and objects (here or through `commondir`). */
  private async isGitDirectory(dir: string | undefined): Promise<boolean> {
    if (dir === undefined) return false;
    if ((await this.kind(`${dir}/HEAD`)) !== "file") return false;
    if ((await this.kind(`${dir}/commondir`)) === "file") return true;
    return (await this.kind(`${dir}/objects`)) === "directory";
  }

  async validate(
    entry: WorktreeInfo,
    options: { missingOk?: boolean } = {},
  ): Promise<string | undefined> {
    const dotGit = `${entry.path}/.git`;
    if (entry.id === undefined) {
      if ((await this.kind(this.fromHost(dotGit))) === "directory") return undefined;
      return `'${dotGit}' at main working tree is not the repository directory`;
    }
    const admin = this.paths.hostPath(this.adminDir(entry.id));
    if (!isAbsoluteGitPath(entry.path)) {
      return `'${admin}/gitdir' file does not contain absolute path to the working tree location`;
    }
    const root = this.fromHost(entry.path);
    if (options.missingOk && root !== undefined && (await this.kind(root)) === undefined) {
      return undefined;
    }
    if ((await this.kind(this.fromHost(dotGit))) === undefined) return `'${dotGit}' does not exist`;
    const dotGitFiles = this.fromHost(dotGit);
    const read = dotGitFiles ? await this.readGitfile(dotGitFiles) : { error: GITFILE_STAT_FAILED };
    if (read.error !== undefined || read.target === undefined) {
      return `'${dotGit}' is not a .git file, error code ${read.error}`;
    }
    if (!this.paths.same(read.target, admin)) {
      return `'${entry.path}' does not point back to '${admin}'`;
    }
    return undefined;
  }

  reachable(entry: WorktreeInfo): boolean {
    return this.fromHost(entry.path) !== undefined;
  }

  async hasSubmodules(entry: WorktreeInfo): Promise<boolean> {
    const gitDir = entry.id === undefined ? this.commonDir : this.adminDir(entry.id);
    if ((await this.kind(`${gitDir}/modules`)) === "directory") return true;
    if ((await this.kind(`${gitDir}/index`)) !== "file") return false;
    // read_index_from: a split index merged (its shared index in the worktree's git
    // directory), a sparse index read as it is (sparse directories are no gitlinks); an index
    // git cannot read makes it die, so the error is thrown, never taken as no submodules
    const objectFormat = this.history.objects?.objectFormat;
    const read = await readIndexFileEntries(this.files, `${gitDir}/index`, {
      gitDir,
      ...(objectFormat ? { objectFormat } : {}),
    });
    if (!read) return false;
    const root = this.fromHost(entry.path);
    if (root === undefined) return false;
    for (const e of read.entries) {
      if (e.mode !== GITLINK_MODE) continue;
      // is_submodule_populated_gently: the submodule's .git leads to a repository
      const dotGit = `${root}/${e.path}/.git`;
      const kind = await this.kind(dotGit);
      if (kind === "directory" && (await this.isGitDirectory(dotGit))) return true;
      if (kind === "file" && (await this.readGitfile(dotGit)).error === undefined) return true;
    }
    return false;
  }

  // ----------------------------------------------------------------- writing

  private async writeText(path: string, text: string): Promise<void> {
    await this.files.write(path, [encodeGitPath(text)]);
  }

  /**
   * git's `write_worktree_linking_files`: `<admin>/gitdir` naming the worktree's `.git`, the
   * worktree's `.git` file naming `<admin>`, both absolute, or (`relative`) relative to each
   * other's directory, the repository upgraded to `extensions.relativeWorktrees` first.
   */
  private async writeLinkingFiles(root: string, admin: string, relative: boolean): Promise<void> {
    const worktree = this.paths.normalize(this.paths.hostPath(root));
    const repository = this.paths.normalize(this.paths.hostPath(admin));
    if (relative) await this.enableRelativeWorktrees();
    const gitdir = relative ? relativeGitPath(worktree, repository) : worktree;
    const dotGit = relative ? relativeGitPath(repository, worktree) : repository;
    await this.writeText(`${admin}/gitdir`, `${gitdir}/.git\n`);
    await this.writeText(`${root}/.git`, `gitdir: ${dotGit}\n`);
  }

  /**
   * `upgrade_repository_format(repo, 1)` and `extensions.relativeWorktrees = true`, unless
   * the repository has the extension already.
   */
  private async enableRelativeWorktrees(): Promise<void> {
    const format = await this.checkRelativeUpgrade();
    if (format.relativeWorktrees) return;
    const config = await createWorkingCopyConfig(configFilesApiOf(this.files), this.commonDir);
    if (format.version < 1) config.set("core.repositoryformatversion", "1");
    config.set("extensions.relativeWorktrees", "true");
    await config.save();
    this.config = undefined;
  }

  /**
   * The repository's format, refused (`WorktreeFormatUpgradeError`) when relative links would
   * need `upgrade_repository_format` to version 1 and the repository (version 0) has an
   * extension git does not know: checked before anything is written.
   */
  private async checkRelativeUpgrade() {
    const format = await readRepositoryFormat(this.files, this.commonDir);
    const unknown = format.unknownExtensions ?? [];
    if (!format.relativeWorktrees && format.version < 1 && unknown.length > 0) {
      throw new WorktreeFormatUpgradeError(unknown[0]);
    }
    return format;
  }

  async create(options: CreateLinkedWorktreeOptions): Promise<CreatedLinkedWorktree> {
    const path = this.toFiles(options.path);
    // worktree_basename: the last component, trailing separators aside
    const base = path.replace(/\/+$/, "").split("/").pop() ?? "";
    if (base === "") throw new Error(`invalid path '${options.path}'`);
    const name = sanitizeRefnameComponent(base);
    if (name === "" || name.includes("/")) throw new Error(`invalid path '${options.path}'`);

    // the head as HEAD will name it, resolved before anything is written
    const headId =
      "id" in options.head
        ? options.head.id
        : (await this.history.refs.resolve(options.head.ref).catch(() => undefined))?.objectId;

    // a repository whose format cannot take relative links: refused before any write (git
    // dies in write_worktree_linking_files and removes what it created)
    if (options.relativePaths) await this.checkRelativeUpgrade();

    // worktrees/<name>, numbered when taken (add_worktree's mkdir loop)
    const root = `${this.commonDir}/worktrees`;
    let id = name;
    for (let counter = 1; (await this.kind(`${root}/${id}`)) !== undefined; counter++) {
      id = `${name}${counter}`;
    }
    const admin = `${root}/${id}`;
    const existed = (await this.kind(path)) !== undefined;
    const created: CreatedLinkedWorktree = { id, createdDirectory: !existed };
    try {
      await this.files.mkdir(admin);
      // locked while it is set up, so a concurrent prune keeps it
      await this.writeText(`${admin}/locked`, lineText(options.lockReason ?? "initializing"));
      await this.files.mkdir(path);
      await this.writeLinkingFiles(path, admin, options.relativePaths === true);
      const head = "id" in options.head ? options.head.id : `ref: ${options.head.ref}`;
      const reftable = this.history.refs instanceof ReftableRefStore;
      // a reftable repository: HEAD and `refs/heads` are stubs for older gits, the worktree's
      // HEAD goes into its own stack (worktrees/<id>/reftable), logged there
      await this.writeText(`${admin}/HEAD`, reftable ? "ref: refs/heads/.invalid\n" : `${head}\n`);
      await this.writeText(`${admin}/commondir`, "../..\n");
      if (reftable) {
        await this.writeText(`${admin}/refs/heads`, "this repository uses the reftable format\n");
        const refs = await this.refsOfDir(admin);
        const settings = await this.reflogSettings();
        const callerLogs =
          this.gitDir === this.commonDir ? settings.repositoryDefault : settings.logAllRefUpdates;
        const log =
          callerLogs !== false
            ? { message: "", ...(options.ident ? { ident: options.ident } : {}) }
            : undefined;
        if ("id" in options.head) await refs.set("HEAD", options.head.id, log);
        else await refs.setSymbolic("HEAD", options.head.ref, log);
        return created;
      }
      // update-ref / symbolic-ref log the new HEAD: no message, from the zero id. git 2.5x
      // writes it in the calling process, so the calling repository's core.logAllRefUpdates
      // default decides: from a bare repository itself (no setting) nothing is logged, from
      // one of its linked worktrees (not bare to git) it is
      const settings = await this.reflogSettings();
      const callerLogs =
        this.gitDir === this.commonDir ? settings.repositoryDefault : settings.logAllRefUpdates;
      if (headId && callerLogs !== false) {
        await this.appendHeadLog(admin, ZERO_ID, headId, options.ident, "");
      }
    } catch (error) {
      await this.discardCreate(created, path).catch(() => undefined);
      throw error;
    }
    return created;
  }

  /** A line of `<gitDir>/logs/HEAD`, as core.logAllRefUpdates allows. */
  async appendHeadLog(
    gitDir: string,
    oldId: ObjectId,
    newId: ObjectId,
    ident: string | undefined,
    message: string,
  ): Promise<void> {
    const { logAllRefUpdates, identity } = await this.reflogSettings();
    const path = `${gitDir}/logs/HEAD`;
    if (logAllRefUpdates === false && (await this.kind(path)) === undefined) return;
    const who =
      ident ?? `${identity.name} <${identity.email}> ${Math.floor(Date.now() / 1000)} +0000`;
    const line = `${oldId} ${newId} ${who}${message ? `\t${message}` : ""}\n`;
    const bytes = [new TextEncoder().encode(line)];
    if (this.files.append) await this.files.append(path, bytes);
    else await appendByRewrite(this.files, path, bytes);
  }

  async finishCreate(id: string, keepLocked: boolean): Promise<void> {
    if (!keepLocked) await this.files.remove(`${this.adminDir(id)}/locked`);
  }

  async discardCreate(created: CreatedLinkedWorktree, path: string): Promise<void> {
    await this.files.remove(this.adminDir(created.id)).catch(() => false);
    if (created.createdDirectory) await this.files.remove(this.toFiles(path)).catch(() => false);
  }

  async lock(entry: WorktreeInfo, reason: string): Promise<void> {
    if (entry.id === undefined)
      throw new Error("The main working tree cannot be locked or unlocked");
    await this.writeText(`${this.adminDir(entry.id)}/locked`, lineText(reason));
  }

  async unlock(entry: WorktreeInfo): Promise<void> {
    if (entry.id === undefined)
      throw new Error("The main working tree cannot be locked or unlocked");
    await this.files.remove(`${this.adminDir(entry.id)}/locked`);
  }

  async deleteAdminDir(id: string): Promise<void> {
    await this.files.remove(this.adminDir(id));
  }

  async deleteAdminRootIfEmpty(): Promise<void> {
    // git's delete_worktrees_dir_if_empty: rmdir, a failed removal ignored
    const root = `${this.commonDir}/worktrees`;
    try {
      if ((await this.kind(root)) !== "directory") return;
      const posix = this.files as PosixFilesApi;
      if (posix.rmdir) {
        await posix.rmdir(root);
        return;
      }
      for await (const _ of this.files.list(root)) return;
      await this.files.remove(root);
    } catch {
      // ignored, as git ignores a failed rmdir
    }
  }

  async deleteWorkTree(entry: WorktreeInfo): Promise<void> {
    const path = this.fromHost(entry.path);
    if (path === undefined) throw new Error(`failed to delete '${entry.path}'`);
    await this.files.remove(path);
  }

  async move(
    entry: WorktreeInfo,
    destination: string,
    options: WorktreeLinkOptions = {},
  ): Promise<void> {
    if (entry.id === undefined) throw new Error("can't relocate main worktree");
    const from = this.fromHost(entry.path);
    const to = this.toFiles(destination);
    // refused before the rename (git renames first, then dies in write_worktree_linking_files,
    // leaving the worktree moved with stale links)
    if (options.relativePaths) await this.checkRelativeUpgrade();
    if (from === undefined || !(await this.files.move(from, to))) {
      throw new Error(`failed to move '${entry.path}' to '${this.paths.hostPath(to)}'`);
    }
    // update_worktree_location: both link files name the new place
    const admin = this.adminDir(entry.id);
    if (!this.paths.same(entry.path, this.paths.hostPath(to))) {
      await this.writeLinkingFiles(to, admin, options.relativePaths === true);
    }
  }

  async repair(
    paths: string[],
    options: WorktreeLinkOptions = {},
  ): Promise<WorktreeRepairReport[]> {
    const reports: WorktreeRepairReport[] = [];
    const relative = options.relativePaths;
    try {
      for (const path of paths) await this.repairAtPath(path, reports, relative);
      const list = await this.list();
      for (const wt of list.slice(1)) await this.repairGitfile(wt, reports, relative);
    } catch (error) {
      // git dies at the first write it cannot make, after what it reported
      if (error instanceof WorktreeFormatUpgradeError) error.reports = reports;
      throw error;
    }
    return reports;
  }

  /** git's `repair_worktree_at_path`: the `gitdir` back-link of the worktree at `path`. */
  private async repairAtPath(
    path: string,
    reports: WorktreeRepairReport[],
    relative: boolean | undefined,
  ): Promise<void> {
    const at = this.toFiles(path);
    if (this.paths.same(this.paths.hostPath(at), this.paths.hostPath(this.mainPath()))) return;
    const dotGit = `${at}/.git`;
    const hostDotGit = this.paths.hostPath(dotGit);
    if ((await this.kind(dotGit)) === undefined) {
      reports.push({ error: true, path, message: "not a valid path" });
      return;
    }
    const read = await this.readGitfile(dotGit);
    let backlink: string | undefined = read.target;
    const inferred = await this.inferBacklink(dotGit);
    if (read.error === GITFILE_NOT_A_FILE) {
      reports.push({
        error: true,
        path: hostDotGit,
        message: "unable to locate repository; .git is not a file",
      });
      return;
    }
    if (read.error === GITFILE_NOT_A_REPO) {
      if (!inferred) {
        reports.push({
          error: true,
          path: hostDotGit,
          message: "unable to locate repository; .git file does not reference a repository",
        });
        return;
      }
      backlink = inferred;
    } else if (read.error !== undefined || backlink === undefined) {
      reports.push({
        error: true,
        path: hostDotGit,
        message: "unable to locate repository; .git file broken",
      });
      return;
    }
    // a copied repository: the worktree's .git file names the original's admin directory
    if (inferred && !this.paths.same(backlink, inferred)) backlink = inferred;
    const admin = this.fromHost(backlink);
    if (admin === undefined) return;
    const gitdir = `${admin}/gitdir`;
    const old = await this.readText(gitdir);
    let message: string | undefined;
    if (old === undefined) message = "gitdir unreadable";
    else if (relative !== undefined && relative === isAbsoluteGitPath(old)) {
      message = "gitdir absolute/relative path mismatch";
    } else {
      // a relative gitdir names the .git file from the administrative directory
      let written = parseWorktreeGitdir(old);
      if (!isAbsoluteGitPath(written)) written = this.paths.normalize(`${backlink}/${written}`);
      if (!this.paths.same(written, hostDotGit)) message = "gitdir incorrect";
    }
    if (message) {
      reports.push({ error: false, path: this.paths.hostPath(gitdir), message });
      // 2.48+ writes both link files; 2.43 the gitdir file alone
      if (relative !== undefined) await this.writeLinkingFiles(at, admin, relative);
      else await this.writeText(gitdir, `${hostDotGit}\n`);
    }
  }

  /** git's `infer_backlink`: `worktrees/<id>` of this repository for the id the `.git` file names. */
  private async inferBacklink(dotGit: string): Promise<string | undefined> {
    const content = await this.readText(dotGit);
    if (!content?.startsWith("gitdir:")) return undefined;
    const trimmed = content.trim();
    const slash = trimmed.lastIndexOf("/");
    if (slash < 0) return undefined;
    const id = trimmed.slice(slash + 1);
    if (id === "") return undefined;
    const admin = this.adminDir(id);
    return (await this.kind(admin)) === "directory" ? this.paths.hostPath(admin) : undefined;
  }

  /** git's `repair_gitfile`: a linked worktree's `.git` file. */
  private async repairGitfile(
    wt: WorktreeInfo,
    reports: WorktreeRepairReport[],
    relative: boolean | undefined,
  ): Promise<void> {
    if (wt.id === undefined) return;
    const root = this.fromHost(wt.path);
    const kind = await this.kind(root);
    if (kind === undefined || root === undefined) return;
    if (kind !== "directory") {
      reports.push({ error: true, path: wt.path, message: "not a directory" });
      return;
    }
    const admin = this.paths.hostPath(this.adminDir(wt.id));
    const dotGit = `${root}/.git`;
    const read = await this.readGitfile(dotGit);
    let message: string | undefined;
    if (read.error === GITFILE_NOT_A_FILE) {
      reports.push({ error: true, path: wt.path, message: ".git is not a file" });
      return;
    }
    if (read.error !== undefined) {
      message = ".git file broken";
    } else if (read.target === undefined || !this.paths.same(read.target, admin)) {
      message = ".git file incorrect";
    } else if (
      relative !== undefined &&
      read.written !== undefined &&
      relative === isAbsoluteGitPath(read.written)
    ) {
      message = ".git file absolute/relative path mismatch";
    }
    if (message) {
      reports.push({ error: false, path: wt.path, message });
      // 2.48+ writes both link files; 2.43 the .git file alone
      if (relative !== undefined)
        await this.writeLinkingFiles(root, this.adminDir(wt.id), relative);
      else await this.writeText(dotGit, `gitdir: ${admin}\n`);
    }
  }

  // ----------------------------------------------------------------- working copies

  /**
   * The working copy of the current worktree. Refused for a bare repository (no working
   * tree), and for a linked worktree that is not listed (its `gitdir` file is missing or
   * empty) unless the options name its directory (`workTree`, as git takes the directory
   * holding the `.git` file): its HEAD and index must not be paired with another directory.
   */
  async openCurrent(): Promise<WorkingCopy> {
    const current = (await this.list()).find((wt) => wt.current);
    // $GIT_WORK_TREE gives even a bare repository a work tree (GIT_DIR=x.git GIT_WORK_TREE=.)
    const { currentWorkTree } = this.options;
    if (current && currentWorkTree !== undefined) {
      return this.open({ ...current, bare: false, path: this.hostPath(currentWorkTree) });
    }
    if (current?.bare) throw new Error("this operation must be run in a work tree");
    if (current) return this.open(current);
    const id = this.gitDir.slice(this.gitDir.lastIndexOf("/") + 1);
    const workTree = this.options.workTree;
    if (workTree === undefined) {
      throw new Error(
        `cannot find the working tree of '${this.paths.hostPath(this.gitDir)}': its gitdir file is missing or empty`,
      );
    }
    return this.open({
      id,
      path: this.hostPath(workTree),
      bare: false,
      detached: false,
      current: true,
    });
  }

  /**
   * `git worktree` from the current git directory ({@link LinkedWorktrees.openAdmin}): a
   * bare repository gives its history and configuration, without a working copy; a
   * worktree gives its working copy ({@link openCurrent}).
   */
  /**
   * git clone's `initialize_repository_version` (see {@link LinkedWorktrees}): an empty
   * repository switched to `format` and opened again, with these options. Refused for a
   * repository that holds objects or refs, and for a linked worktree.
   */
  async reopenWithObjectFormat(format: ObjectFormat): Promise<WorktreeAdmin> {
    if (this.gitDir !== this.commonDir) {
      throw new Error("cannot change the object format from a linked worktree");
    }
    for await (const ref of this.history.refs.list()) {
      if (!isSymbolicRef(ref))
        throw new Error("cannot change the object format of a repository with refs");
    }
    // the repository's own objects: what its alternates hold is not its own (the caller
    // removes `objects/info/alternates` only once this check passed)
    const own = await createGitFilesBackend({
      files: this.files,
      gitDir: this.commonDir,
      alternates: false,
      ...(this.options.includes === undefined ? {} : { configIncludes: this.options.includes }),
    });
    for await (const _id of own.history.objects?.list?.() ?? []) {
      throw new Error("cannot change the object format of a repository with objects");
    }
    const config = await createWorkingCopyConfig(configFilesApiOf(this.files), this.commonDir);
    if (format.name === "sha1") {
      config.unset("extensions.objectFormat");
    } else {
      config.set("core.repositoryformatversion", "1");
      config.set("extensions.objectFormat", format.name);
    }
    await config.save();
    const { history } = await createGitFilesBackend({
      files: this.files,
      gitDir: this.commonDir,
      ...(this.options.environment ? { environment: this.options.environment } : {}),
      ...(this.options.includes === undefined ? {} : { configIncludes: this.options.includes }),
      ...memoryOf(this.history),
    });
    const reopened = await openGitLinkedWorktrees({ ...this.options, history });
    return reopened.openAdmin();
  }

  async openAdmin(): Promise<WorktreeAdmin> {
    // the current working copy (open() gives every one its worktrees), unless setup found
    // no worktree (a non-bare repository entered from inside its git directory, ...)
    if (!this.options.noWorkTree) {
      const current = (await this.list()).find((wt) => wt.current);
      if (!current?.bare || this.options.currentWorkTree !== undefined) {
        return (await this.openCurrent()) as WorkingCopy & WorktreeAdmin;
      }
    }
    const config = await createWorkingCopyConfig(this.configFiles(), this.commonDir, undefined, {
      ...(this.options.environment ? { environment: this.options.environment } : {}),
      ...this.includeOptions(),
      gitDirPath: this.paths.hostPath(this.commonDir),
    });
    // the bare repository's own directory, for local remotes and hooks (never a work tree)
    const place = createFileWorktree({
      files: this.files,
      rootPath: this.commonDir,
      gitDir: this.commonDir,
      blobs: this.history.blobs,
      trees: this.history.trees,
      ...(this.options.environment ? { environment: this.options.environment } : {}),
      ...memoryOf(this.history),
    });
    const readFetchHead = async () => {
      const content = await readIfFile(this.files, `${this.commonDir}/FETCH_HEAD`);
      return content === undefined ? undefined : new TextDecoder().decode(content);
    };
    const bareRepository: NonNullable<WorktreeAdmin["bareRepository"]> = {
      getRoot: () => place.getRoot(),
      getGitDir: () => place.getGitDir?.(),
      getFiles: () => place.getFiles?.() as FilesApi,
      openRepository: (location, options) =>
        place.openRepository?.(location, options) ?? Promise.resolve(undefined),
      readLocalFile: (location) => place.readLocalFile?.(location) ?? Promise.resolve(undefined),
      openLocalFile: (location) => place.openLocalFile?.(location) ?? Promise.resolve(undefined),
      readFetchHead: () => readFetchHead(),
      writeFetchHead: async (content, options) => {
        const path = `${this.commonDir}/FETCH_HEAD`;
        const before = options?.append ? ((await readFetchHead()) ?? "") : "";
        await this.files.write(path, [new TextEncoder().encode(`${before}${content}`)]);
      },
    };
    // $GIT_INDEX_FILE (else <git dir>/index): the index git's index-only plumbing uses here
    const indexFile =
      this.options.indexFile !== undefined
        ? normalizePath(this.options.indexFile)
        : `${this.gitDir}/index`;
    const staging = new FileStagingStore(this.files, indexFile, {
      defaultTrees: this.history.trees,
      gitDir: this.gitDir,
      objectFormat: objectFormatOf(this.history.objects),
    });
    // git reads no index for a command that does not use it: an unreadable index file is
    // kept as `stagingReadError` (the staging left empty), refused by the commands that read
    // it (worktreeAdminWorkingCopy's `readStaging`), not by opening the repository
    let stagingReadError: unknown;
    try {
      await staging.read();
    } catch (error) {
      stagingReadError = error;
    }
    return {
      history: this.history,
      config,
      worktrees: this,
      bareRepository,
      staging,
      ...(this.options.indexFileName !== undefined
        ? { indexFileName: this.options.indexFileName }
        : {}),
      ...(stagingReadError !== undefined ? { stagingReadError } : {}),
    };
  }

  async updateHead(
    entry: WorktreeInfo,
    target: string,
    log: { message: string; ident?: string },
  ): Promise<void> {
    const gitDir = entry.id === undefined ? this.commonDir : this.adminDir(entry.id);
    const refs = await this.refsOfDir(gitDir);
    if (refs instanceof ReftableRefStore) {
      // the stack logs the change itself, as its ref store logs (core.logAllRefUpdates)
      await refs.setSymbolic("HEAD", target, log);
      return;
    }
    const old = (await refs.resolve("HEAD").catch(() => undefined))?.objectId;
    await refs.setSymbolic("HEAD", target);
    const next = (await refs.resolve(target).catch(() => undefined))?.objectId;
    if (next === undefined) return;
    if (gitDir === this.commonDir) {
      // the repository's own HEAD: logged as its ref store logs (a bare one: not by default)
      const path = `${gitDir}/logs/HEAD`;
      const { repositoryDefault } = await this.reflogSettings();
      if (repositoryDefault === false && (await this.kind(path)) === undefined) return;
    }
    await this.appendHeadLog(gitDir, old ?? ZERO_ID, next, log.ident, log.message);
  }

  async open(entry: WorktreeInfo): Promise<WorkingCopy> {
    if (entry.bare) throw new Error("this operation must be run in a work tree");
    const gitDir = entry.id === undefined ? this.commonDir : this.adminDir(entry.id);
    const root = this.fromHost(entry.path);
    if (root === undefined) throw new Error(`'${entry.path}' is beyond this storage`);
    const refs = await this.refsOfDir(gitDir);
    const base = this.history;
    const history =
      refs === base.refs
        ? base
        : createHistoryFromStores({
            blobs: base.blobs,
            trees: base.trees,
            commits: base.commits,
            tags: base.tags,
            refs,
            objects: base.objects,
            packs: base.packs,
          });
    // $GIT_INDEX_FILE: the current worktree's index where git's setup put it
    const indexFile =
      entry.current && this.options.indexFile !== undefined
        ? normalizePath(this.options.indexFile)
        : `${gitDir}/index`;
    const stored = new FileStagingStore(this.files, indexFile, {
      defaultTrees: this.history.trees,
      // shared indexes in the git directory and the repository's object format, wherever
      // $GIT_INDEX_FILE puts the index
      gitDir,
      objectFormat: objectFormatOf(this.history.objects),
    });
    // git reads no index for a command that does not use it: an index file it cannot read
    // fails the commands that read it (`readStaging`, the staging's reads), not the opening
    let deferred: DeferredIndexRead | undefined;
    try {
      await stored.read();
    } catch (error) {
      if (!(error instanceof IndexCorruptError)) throw error;
      deferred = deferIndexReadError(stored, error);
    }
    const staging = deferred?.staging ?? stored;
    const checkout = new GitCheckout({
      staging,
      refs,
      files: this.checkoutFiles(),
      gitDir,
    });
    const workers = this.options.environment?.checkoutWorkers;
    const worktree = createFileWorktree({
      files: this.files,
      rootPath: root,
      gitDir: this.commonDir,
      blobs: history.blobs,
      trees: history.trees,
      ...memoryOf(history),
      ...(workers === undefined ? {} : { checkoutWorkers: workers }),
    });
    let config: Awaited<ReturnType<typeof createWorkingCopyConfig>> | undefined;
    const stash = createGitStashStore({
      history,
      staging,
      worktree,
      getHead: async () => checkout.getHeadCommit(),
      getBranch: async () => checkout.getCurrentBranch(),
      coreAbbrev: () => config?.get("core.abbrev"),
    });
    const configOptions: GitConfigOptions = {
      ...(this.options.environment ? { environment: this.options.environment } : {}),
      ...this.includeOptions(),
      gitDirPath: this.paths.hostPath(gitDir),
    };
    if (gitDir !== this.commonDir) {
      configOptions.worktreeConfigPath = `${gitDir}/config.worktree`;
      configOptions.readHead = async () => {
        if (refs instanceof ReftableRefStore) {
          const head = await refs.get("HEAD").catch(() => undefined);
          return head && isSymbolicRef(head) ? head.target : undefined;
        }
        const text = (await this.readText(`${gitDir}/HEAD`))?.trim();
        return text?.startsWith("ref: ") ? text.slice(5).trim() : undefined;
      };
    }
    config = await createWorkingCopyConfig(
      this.configFiles(),
      this.commonDir,
      undefined,
      configOptions,
    );
    const worktrees = new GitLinkedWorktrees(this.options, this.paths, this.commonDir, gitDir);
    const {
      files: _files,
      gitDir: _gitDir,
      history: _history,
      rootPath: _root,
      ...setup
    } = this.options;
    const workingCopy = new GitWorkingCopy({
      history,
      checkout,
      worktree,
      stash,
      config,
      files: this.workingCopyFiles(),
      ...setup,
      gitDir,
      worktrees,
    });
    // the index as git names it in its messages (repo->index_file): setup's name for the
    // current worktree, else `.git/index` at a main worktree's top, the real path of a linked
    // worktree's (read_gitfile's) or of another index file
    const indexFileName =
      entry.current && this.options.indexFileName !== undefined
        ? this.options.indexFileName
        : normalizePath(indexFile) === normalizePath(`${root}/.git/index`)
          ? ".git/index"
          : this.paths.hostPath(indexFile);
    Object.defineProperty(workingCopy, "indexFileName", { value: indexFileName });
    if (deferred) {
      // `readStaging` (vcs-commands' `readCurrentIndex`): the deferred read, thrown as it is
      Object.defineProperty(workingCopy, "readStaging", { value: () => deferred.readStaging() });
      Object.defineProperty(workingCopy, "stagingReadError", { get: () => deferred.error });
    }
    return workingCopy;
  }

  private workingCopyFiles(): WorkingCopyFilesApi {
    return {
      read: (path: string) => readIfFile(this.files, path),
      exists: (path: string) => this.files.exists(path),
      stats: async (path: string) => {
        const kind = await this.kind(path);
        return kind === undefined ? undefined : { isDirectory: kind === "directory" };
      },
    } as WorkingCopyFilesApi;
  }

  private checkoutFiles(): GitCheckoutFilesApi {
    const files = this.files;
    const posix = files as PosixFilesApi;
    return {
      read: (path: string) => readIfFile(files, path),
      exists: (path: string) => files.exists(path),
      stats: async (path: string) => {
        const kind = await this.kind(path);
        return kind === undefined ? undefined : { isDirectory: kind === "directory" };
      },
      write: (path: string, content: Iterable<Uint8Array> | AsyncIterable<Uint8Array>) =>
        files.write(path, content),
      mkdir: (path: string) => files.mkdir(path),
      remove: async (path: string) => {
        await files.remove(path);
      },
      removeDir: async (path: string) => {
        await files.remove(path);
      },
      ...(files.createExclusive ? { createExclusive: files.createExclusive.bind(files) } : {}),
      ...(files.append ? { append: files.append.bind(files) } : {}),
      ...(posix.lstat ? { lstat: posix.lstat.bind(posix) } : {}),
      ...(posix.readlink ? { readlink: posix.readlink.bind(posix) } : {}),
      list: (path: string) => files.list(path),
    } as unknown as GitCheckoutFilesApi;
  }
}

/** The memory profile a history's store was opened with, as an option. */
function memoryOf(history: History): { memory?: MemoryProfile } {
  const memory = memoryProfileOf(history);
  return memory ? { memory } : {};
}

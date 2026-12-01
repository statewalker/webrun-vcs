/**
 * What the `git worktree` commands, and the commands that respect other worktrees
 * (`branch -d`, `branch -f`, `checkout`), share: git's `die_if_checked_out`,
 * `is_shared_symref`, `check_candidate_path` and expiry dates.
 *
 * @module
 */

import { parseGitBool } from "@statewalker/vcs-utils";
import {
  IndexCorruptError,
  type LinkedWorktrees,
  type Staging,
  type WorkingCopy,
  type WorktreeAdmin,
  type WorktreeInfo,
} from "@statewalker/vcs-working-tree";
import {
  BranchUsedByWorktreeError,
  IndexUnreadableError,
  WorktreeError,
  WorktreesUnsupportedError,
} from "../errors/index.js";
import { RemoteConfigStore } from "../remote-config/index.js";

/**
 * Whether `worktree move`/`repair` write relative links: the option, else
 * `worktree.useRelativePaths` (false). git 2.43 has neither: the option is refused there.
 */
export function useRelativePaths(
  workingCopy: WorkingCopy,
  option: boolean | undefined,
  compatibility: "2.43" | "2.56",
): boolean {
  if (compatibility === "2.43") {
    if (option !== undefined) {
      throw new WorktreeError(`unknown option \`${option ? "" : "no-"}relative-paths'`);
    }
    return false;
  }
  if (option !== undefined) return option;
  const value = RemoteConfigStore.from(workingCopy).value("worktree.useRelativePaths");
  return value === undefined ? false : (parseGitBool(value) ?? false);
}

/**
 * A working copy for the `git worktree` commands from a {@link WorktreeAdmin}: the admin's
 * working copy when it has one, else (a bare repository) its history, configuration and
 * worktrees (and `bareRepository`, the repository's directory: see {@link repositoryPlaceOf}),
 * and its index (`WorktreeAdmin.staging`, as `staging`: no `checkout`) for git's index-only
 * plumbing, with every other part of a working tree (files, stash, the checkout) refused as
 * git refuses them there: `this operation must be run in a work tree`.
 */
export function worktreeAdminWorkingCopy(admin: WorktreeAdmin): WorkingCopy {
  if ("checkout" in admin) return admin as WorkingCopy;
  const refuse = (): never => {
    throw new WorktreeError("this operation must be run in a work tree");
  };
  // a bare repository's directory (`repositoryPlaceOf`): not a `worktree`, which commands
  // test for to tell a bare repository
  const adminStaging = admin.staging;
  let readError = admin.stagingReadError;
  // git's death for the kept error, the index file named as git's repo->index_file names it
  // in a bare repository (`./index`; `$GIT_INDEX_FILE` as given otherwise)
  const death = (error: unknown): unknown =>
    error instanceof IndexCorruptError
      ? new IndexUnreadableError(error.linesAt(indexDisplayPath(admin)), { cause: error })
      : error;
  const ensureRead = async (): Promise<void> => {
    if (readError === undefined || !adminStaging) return;
    try {
      await adminStaging.read();
    } catch (error) {
      throw death(error);
    }
    readError = undefined;
  };
  const staging = adminStaging
    ? unreadableIndexGuard(adminStaging, {
        failed: () => readError !== undefined,
        ensureRead,
        refuse: () => death(readError),
        replaced: () => {
          readError = undefined;
        },
        failedAgain: (error) => {
          if (error instanceof IndexCorruptError) readError = error;
        },
      })
    : undefined;
  const base = {
    history: admin.history,
    config: admin.config,
    worktrees: admin.worktrees,
    ...(admin.bareRepository ? { bareRepository: admin.bareRepository } : {}),
    // the index ($GIT_INDEX_FILE) for index-only plumbing (`GitCommand.resolveStaging`); no
    // `checkout`, which commands test for to tell a bare repository
    // `readStaging` (`GitCommand.readCurrentIndex`): an index file that could not be read on
    // open is read again there, so only commands reading the index refuse with its error
    // (and one repaired since reads)
    ...(staging
      ? {
          staging,
          readStaging: ensureRead,
        }
      : {}),
  };
  return new Proxy(base, {
    get(target, key, receiver) {
      if (key in target) return Reflect.get(target, key, receiver);
      if (typeof key === "symbol" || key === "then") return undefined;
      return refuse();
    },
    has: (target, key) => key in target,
  }) as unknown as WorkingCopy;
}

/** How git names a bare repository's index file in its messages (repo->index_file). */
function indexDisplayPath(admin: WorktreeAdmin): string {
  if (admin.indexFileName !== undefined) return admin.indexFileName;
  const location = admin.staging?.indexLocation?.()?.path;
  const gitDir = admin.bareRepository?.getGitDir?.();
  if (location === undefined || gitDir === undefined) return "./index";
  const normalize = (p: string) => p.replace(/^\/+/, "").replace(/\/+$/, "");
  return normalize(location) === `${normalize(gitDir)}/index`.replace(/^\//, "")
    ? "./index"
    : location;
}

/** The index reads {@link unreadableIndexGuard} refuses while the file cannot be read. */
const GUARDED_READS = new Set<PropertyKey>([
  "getEntryCount",
  "hasEntry",
  "getEntry",
  "getEntries",
  "hasConflicts",
  "getConflictedPaths",
  "writeTree",
  "setEntry",
  "removeEntry",
  "resolveConflict",
]);

/**
 * A bare repository's staging whose index file could not be read when it was opened (it is
 * then empty): every read of its entries reads the file again first and dies with git's
 * lines while that fails (`ensureRead`), as git dies in do_read_index whoever reads the
 * index, instead of seeing an empty index. Replacing the whole index (`readTree`, `clear`:
 * `read-tree <tree>`, `read-tree --empty`, which git runs without reading it) ends the
 * refusal.
 */
function unreadableIndexGuard(
  staging: Staging,
  guard: {
    failed: () => boolean;
    ensureRead: () => Promise<void>;
    refuse: () => unknown;
    replaced: () => void;
    /** A read of the file failed: the refusal holds again (git reads it per process). */
    failedAgain: (error: unknown) => void;
  },
): Staging {
  return new Proxy(staging, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      const method = value as (...args: unknown[]) => unknown;
      if (GUARDED_READS.has(key)) {
        return async (...args: unknown[]) => {
          if (guard.failed()) await guard.ensureRead();
          return method.apply(target, args);
        };
      }
      if (key === "entries") {
        return (...args: unknown[]) =>
          (async function* () {
            if (guard.failed()) await guard.ensureRead();
            yield* method.apply(target, args) as AsyncIterable<unknown>;
          })();
      }
      if (key === "entryList" || key === "createEditor") {
        return (...args: unknown[]) => {
          if (guard.failed()) throw guard.refuse();
          return method.apply(target, args);
        };
      }
      if (key === "readTree" || key === "clear") {
        return async (...args: unknown[]) => {
          const result = await method.apply(target, args);
          guard.replaced();
          return result;
        };
      }
      if (key === "read") {
        return async () => {
          try {
            await method.apply(target, []);
          } catch (error) {
            guard.failedAgain(error);
            throw error;
          }
          guard.replaced();
        };
      }
      return method.bind(target);
    },
  });
}

/**
 * Where a working copy opens other repositories by path (local remotes): its worktree, or,
 * for a bare repository's working copy ({@link worktreeAdminWorkingCopy}), the repository's
 * directory (`WorktreeAdmin.bareRepository`), relative paths read from the git directory as
 * git reads them there. Undefined when it has neither.
 */
export function repositoryPlaceOf(
  workingCopy: WorkingCopy,
): NonNullable<WorktreeAdmin["bareRepository"]> | undefined {
  if ("worktree" in workingCopy) {
    return (workingCopy.worktree as WorkingCopy["worktree"] | undefined) ?? undefined;
  }
  return (workingCopy as { bareRepository?: WorktreeAdmin["bareRepository"] }).bareRepository;
}

/** The working copy's worktrees, or WorktreesUnsupportedError for a backend without them. */
export function requireWorktrees(workingCopy: WorkingCopy, operation: string): LinkedWorktrees {
  const worktrees = workingCopy.worktrees;
  if (!worktrees) throw new WorktreesUnsupportedError(operation);
  return worktrees;
}

/**
 * git's `find_worktree` with the refusals every subcommand makes: `'<arg>' is not a working
 * tree`, and `mainMessage` (its `%s` the argument) for the main worktree.
 */
export async function findLinkedWorktree(
  worktrees: LinkedWorktrees,
  arg: string | undefined,
  mainMessage: string,
): Promise<WorktreeInfo> {
  if (arg === undefined) throw new WorktreeError("<worktree> is required");
  const wt = await worktrees.find(arg);
  if (!wt) throw new WorktreeError(`'${arg}' is not a working tree`);
  if (wt.id === undefined) throw new WorktreeError(mainMessage.replace("%s", arg));
  return wt;
}

/** `refs/heads/x` as `x`. */
export function shortBranchName(ref: string): string {
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
}

/**
 * git's `is_shared_symref(wt, "HEAD", ref)`: the worktree's HEAD points at `ref`, or, with
 * HEAD detached, a rebase or bisect in progress there works on it. A bare main worktree
 * uses no branch.
 */
export function usesBranch(wt: WorktreeInfo, ref: string): boolean {
  if (wt.bare) return false;
  if (wt.detached && (wt.rebasing === ref || wt.bisecting === ref)) return true;
  return wt.headRef === ref;
}

/** The first worktree that uses the branch `ref` (git's `find_shared_symref`). */
export async function worktreeUsingBranch(
  worktrees: LinkedWorktrees,
  ref: string,
  options: { ignoreCurrent?: boolean } = {},
): Promise<WorktreeInfo | undefined> {
  for (const wt of await worktrees.list()) {
    if (options.ignoreCurrent && wt.current) continue;
    if (usesBranch(wt, ref)) return wt;
  }
  return undefined;
}

/**
 * git's `die_if_checked_out`: `'x' is already used by worktree at '<path>'` when another
 * worktree (or, unless `ignoreCurrent`, this one) uses the branch `ref`.
 */
export async function refuseIfCheckedOut(
  worktrees: LinkedWorktrees,
  ref: string,
  ignoreCurrent: boolean,
): Promise<void> {
  const wt = await worktreeUsingBranch(worktrees, ref, { ignoreCurrent });
  if (!wt) return;
  const name = shortBranchName(ref);
  throw new BranchUsedByWorktreeError(
    name,
    wt.path,
    `'${name}' is already used by worktree at '${wt.path}'`,
  );
}

/**
 * git's `check_candidate_path` for `worktree add` and `worktree move`: refuses a path that
 * exists and is not an empty directory, and a missing path a worktree is still registered
 * at, unless forced (once for an unlocked one, twice for a locked one: its administrative
 * directory is then deleted).
 */
export async function checkCandidatePath(
  worktrees: LinkedWorktrees,
  path: string,
  force: number,
  command: "add" | "move",
): Promise<void> {
  const state = await worktrees.pathState(path);
  if (state !== "missing" && state !== "empty-directory") {
    throw new WorktreeError(`'${path}' already exists`);
  }
  const wt = await worktrees.findByPath(path);
  if (!wt) return;
  const locked = wt.lockReason !== undefined;
  if ((!locked && force > 0) || (locked && force > 1)) {
    if (wt.id === undefined) throw new WorktreeError(`unusable worktree destination '${path}'`);
    try {
      await worktrees.deleteAdminDir(wt.id);
    } catch {
      throw new WorktreeError(`unusable worktree destination '${path}'`);
    }
    return;
  }
  if (locked) {
    throw new WorktreeError(
      `'${path}' is a missing but locked worktree;\nuse '${command} -f -f' to override, or 'unlock' and 'prune' or 'remove' to clear`,
    );
  }
  throw new WorktreeError(
    `'${path}' is a missing but already registered worktree;\nuse '${command} -f' to override, or 'prune' or 'remove' to clear`,
  );
}

/** An expiry as `--expire` takes it: a date, seconds since the epoch, or git's words. */
export type WorktreeExpiry = Date | number | string;

const UNIT_SECONDS: Record<string, number> = {
  second: 1,
  minute: 60,
  hour: 3600,
  day: 86400,
  week: 7 * 86400,
};

/**
 * git's `parse_expiry_date` (seconds since the epoch): `never`/`false` expire nothing (0),
 * `now`/`all` everything (`Infinity`, git's TIME_MAX); `<n>.<unit>[s].ago` (seconds to
 * years, a month and a year counted on the calendar), a date `Date.parse` reads, or a
 * number of seconds.
 */
export function parseExpiry(value: WorktreeExpiry, now: Date = new Date()): number {
  if (value instanceof Date) return Math.floor(value.getTime() / 1000);
  if (typeof value === "number") return value;
  const text = value.trim().toLowerCase();
  if (text === "never" || text === "false") return 0;
  if (text === "now" || text === "all") return Number.POSITIVE_INFINITY;
  const relative = /^(\d+)[. ](second|minute|hour|day|week|month|year)s?[. ]ago$/.exec(text);
  if (relative) {
    const n = Number(relative[1]);
    const unit = relative[2];
    if (unit === "month" || unit === "year") {
      const date = new Date(now.getTime());
      date.setMonth(date.getMonth() - (unit === "year" ? 12 * n : n));
      return Math.floor(date.getTime() / 1000);
    }
    return Math.floor(now.getTime() / 1000) - n * UNIT_SECONDS[unit];
  }
  if (/^\d+$/.test(text)) return Number(text);
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) throw new WorktreeError(`malformed expiration date '${value}'`);
  return Math.floor(parsed / 1000);
}

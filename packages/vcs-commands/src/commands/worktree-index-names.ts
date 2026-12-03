import { WorktreeIndexUnreadableError } from "@statewalker/vcs-store-files";
import type { FilesApi } from "@statewalker/vcs-utils/files";
import type { WorkingCopy } from "@statewalker/vcs-working-tree";
import type { HookSession } from "./git-hooks.js";
import { hostEnvironmentOf } from "./git-ident.js";

/**
 * Every worktree's index file as the commands reading them all (fsck, gc's repack and prune:
 * `get_worktrees` loops) find it and as git names it in their deaths.
 */
export interface WorktreeIndexFiles {
  /** The repository's FilesApi */
  files: FilesApi;
  /** The common git directory within {@link files} (`""` at the FilesApi's root) */
  commonDir: string;
  /** The id of the linked worktree the command runs in; undefined in the main worktree */
  current?: string;
  /**
   * git's name for a worktree's index (`worktree_git_path(wt, "index")`; `id` undefined: the
   * main worktree's): from the main worktree the git directory as git's setup spelled it
   * (`.git/index`, `.git/worktrees/<id>/index`; `worktrees/<id>/index` in a bare repository
   * found in the current directory, `b.git/worktrees/<id>/index` for `--git-dir=b.git`), from
   * a linked worktree absolute paths (the common directory is read through `commondir`).
   */
  name(id: string | undefined): Promise<string>;
}

/**
 * The worktrees' index files of the working copy's repository (see {@link WorktreeIndexFiles}),
 * undefined for a repository without files (in memory).
 */
export async function worktreeIndexFiles(
  hooks: HookSession,
  workingCopy: WorkingCopy,
): Promise<WorktreeIndexFiles | undefined> {
  const main = await hooks.commonGitFile("index");
  if (!main) return undefined;
  const commonDir = main.path.replace(/\/?index$/, "");
  const list = await workingCopy.worktrees?.list().catch(() => undefined);
  const current = list?.find((w) => w.current)?.id;
  const nameOf = (id: string | undefined) => (id === undefined ? "index" : `worktrees/${id}/index`);
  // the git directory as setup spelled it (repo->gitdir: `--git-dir` as given, `.git` at the
  // top), known from the current index's name unless `$GIT_INDEX_FILE` replaced that
  // (asked with `in`: a bare repository's working copy refuses what it lacks)
  const indexFileName =
    "indexFileName" in workingCopy
      ? (workingCopy as { indexFileName?: string }).indexFileName
      : undefined;
  const spelled =
    current === undefined &&
    hostEnvironmentOf(workingCopy)?.indexFile === undefined &&
    indexFileName !== undefined &&
    /(?:^|\/)index$/.test(indexFileName)
      ? indexFileName.replace(/\/?index$/, "")
      : undefined;
  const joinPath = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
  return {
    files: main.files,
    commonDir,
    ...(current !== undefined ? { current } : {}),
    name: async (id) => {
      if (current !== undefined) return hooks.hookPathOf(joinPath(commonDir, nameOf(id)));
      // worktree_git_path normalises the path (`./index` is `index`)
      if (spelled !== undefined) return joinPath(spelled.replace(/^(?:\.\/?)+$/, ""), nameOf(id));
      return hooks.gitPath(nameOf(id));
    },
  };
}

/**
 * git's lines for a worktree's index gc, repack or prune could not read (the store's
 * `WorktreeIndexUnreadableError`): `IndexCorruptError.linesAt` of git's name for that index
 * (see {@link WorktreeIndexFiles.name}); undefined for any other error.
 */
export async function worktreeIndexDeathLines(
  hooks: HookSession,
  workingCopy: WorkingCopy,
  error: unknown,
): Promise<readonly string[] | undefined> {
  if (!(error instanceof WorktreeIndexUnreadableError)) return undefined;
  const found = await worktreeIndexFiles(hooks, workingCopy);
  const name = found ? await found.name(error.worktree) : await hooks.hookPathOf(error.indexPath);
  return error.cause.linesAt(name);
}

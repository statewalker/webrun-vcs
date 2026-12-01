/**
 * A commit of a repository read as a read-only FilesApi: the commit's tree, straight from the
 * object store, with no checkout and no worktree (a bare clone is enough).
 */

import {
  createTreeFilesApi,
  type TreeFilesApi,
  type TreeFilesHistory,
  TreeSourceError,
} from "@statewalker/vcs-core";

/**
 * The files of the commit `commitId` (a commit id, an annotated tag of one, or a ref name the
 * history's refs resolve), as a read-only `PosixFilesApi` over `history`'s object store:
 *
 * - `list` (recursive too), `stats`, `lstat`, `exists`, `read` (ranged) and `readlink` read the
 *   commit's tree, a subtree only when a path reaches it, blob content streamed;
 * - a symbolic link (mode 120000) is a link: `lstat` says `symlink`, `readlink` gives its
 *   target, `read` yields nothing; `lstat().mode` is the entry's git mode, so an executable
 *   file shows 100755; a submodule is an empty directory, as `git checkout` leaves it;
 * - names that are not UTF-8 come as `decodeGitPath`'s escapes (`encodeGitPath` gives the bytes);
 * - every entry's `lastModified` is the commit's committer time;
 * - every write method (`write`, `createExclusive`, `append`, `mkdir`, `remove`, `move`,
 *   `copy`, `touch`, `chmod`, `symlink`, `rmdir`) rejects with `ReadOnlyFilesError`
 *   (`code` `EROFS`) and writes nothing.
 *
 * The commit is resolved once: the view never follows a ref later. Rejects with
 * `TreeSourceError` when `commitId` names no commit (a tree, a blob, a missing object).
 *
 * @example
 * ```ts
 * const files = await commitFilesApi(history, "refs/heads/main");
 * for await (const info of files.list("/site", { recursive: true })) console.log(info.path);
 * const config = await readText(files, "/site/site.config.ts");
 * ```
 */
export async function commitFilesApi(
  history: TreeFilesHistory,
  commitId: string,
): Promise<TreeFilesApi> {
  let files: TreeFilesApi;
  try {
    files = await createTreeFilesApi(history, { tree: commitId });
  } catch (error) {
    if (error instanceof TreeSourceError && error.reason === "blob") {
      throw new TreeSourceError(commitId, "blob", `${commitId} is not a commit: it names a blob`);
    }
    throw error;
  }
  if (files.commitId === undefined) {
    throw new TreeSourceError(
      commitId,
      "unknown",
      `${commitId} is not a commit: it names the tree ${files.treeId}`,
    );
  }
  return files;
}

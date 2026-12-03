---
"@statewalker/vcs-commands": patch
---

`read-tree --index-output=<file>` works without a worktree (statewalker/webrun-vcs#829): in a bare repository (or with `$GIT_DIR` and no worktree) a relative name resolves from the directory git started in (`GitHostEnvironment.currentDirectory`, else the git directory), never from the index file's directory, as git's `commit_lock_file_to` renames the lock; an absolute name is a host path reached through `hostFilesOf` (or the repository's FilesApi when it lies below its root). With a worktree a relative name still resolves from its top.

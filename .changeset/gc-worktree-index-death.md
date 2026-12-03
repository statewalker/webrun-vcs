---
"@statewalker/vcs-store-files": minor
"@statewalker/vcs-commands": patch
---

gc, repack and prune die with git's lines when a worktree's index cannot be read (statewalker/webrun-vcs#837). The reachability walk throws the new `WorktreeIndexUnreadableError` (which worktree's index, its `IndexCorruptError` as `cause`) before the repack changes anything; `git.gc()` dies with `fatal: <index>: index file smaller than expected` and then `fatal: failed to run repack` (2.43) or `error: failed to run (null)` (2.5x), exit 128, and `git.repack()` and `git.prune()` die with the index line alone. The index is named as git names it: `.git/worktrees/<id>/index` from the main worktree, absolute paths from a linked one, `worktrees/<id>/index` in a bare repository, `<git-dir>/worktrees/<id>/index` for an explicit git directory.

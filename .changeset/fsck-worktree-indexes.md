---
"@statewalker/vcs-commands": patch
---

`git fsck` reads every worktree's index, with or without `setRepositoryFiles`, as git's `get_worktrees` loop does: a linked worktree's entries, cache-tree and resolve-undo are roots and checks, and an index it cannot read ends fsck with git's lines naming it as `worktree_git_path` does (`fatal: .git/worktrees/<id>/index: index file smaller than expected`; absolute paths from a linked worktree, `worktrees/<id>/index` in a bare repository).

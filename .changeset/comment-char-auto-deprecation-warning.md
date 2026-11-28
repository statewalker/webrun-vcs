---
"@statewalker/vcs-commands": minor
---

`commit`, `merge`, `rebase`, `revert` and `cherry-pick` give git 2.5x's deprecation warning for `core.commentChar=auto` / `core.commentString=auto` (with its advice) once per command call, first in the result's `warnings` (new on `CommitResult` and `RebaseResult`) or, when the command fails, in the new `GitApiError.warnings`. Commands one of them runs inside (`merge --continue`'s commit, a rebase step) do not repeat it, as git's `GIT_AUTO_COMMENT_CHAR_CONFIG_WARNING_GIVEN`; 2.43 compatibility gives none, and git 3.0 (`breakingChanges`) still dies.

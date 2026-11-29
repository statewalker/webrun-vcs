---
"@statewalker/vcs-commands": minor
---

`git history drop` (git 2.56): `HistoryDropCommand` / `git.historyDrop()` removes a commit, replays its descendants onto its parent through replay.c's merging pick (`--empty=drop|keep|abort`), moves the branches (or HEAD alone with `--update-refs=head`) and switches the index and worktree when HEAD's tree changes, refusing local changes in the way as git does.

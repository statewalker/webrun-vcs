---
"@statewalker/vcs-commands": minor
---

Add `git history squash` (git master): `HistorySquashCommand` / `git.historySquash()` folds a `<base>..<tip>` range into one commit, builds the message from `amend!`/`squash!` commits (`--no-edit`) or rebase's squash list (the editor), refuses branches pointing into the range unless `--update-refs=head`, and replays the descendants.

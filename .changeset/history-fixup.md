---
"@statewalker/vcs-commands": minor
---

`git history fixup` (git 2.55): `HistoryFixupCommand` / `git.historyFixup()` merges the staged changes into a commit (merge-ort with HEAD's tree as the base, the commit's and the index's trees as the sides), keeps its author and message (`--reedit-message` through the editor), handles a commit the changes leave empty with `--empty=drop|keep|abort`, replays its descendants through replay.c's merging pick and moves the branches (or HEAD alone with `--update-refs=head`), leaving the index and worktree alone. Conflicts and bare repositories are refused as git refuses them.

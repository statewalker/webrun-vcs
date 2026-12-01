---
"@statewalker/vcs-commands": patch
---

A conflict stopped under the `scissors` cleanup (`commit.cleanup=scissors`, or `--cleanup=scissors`) writes the cut line before the `# Conflicts:` list in MERGE_MSG (and 2.5x's `rebase-merge/message`), as git's `append_conflicts_hint` does, for merge, cherry-pick, revert and rebase picks (statewalker/webrun-vcs#760). `CherryPickCommand.setCleanupMode` and `RevertCommand.setCleanupMode` are git's `--cleanup=<mode>`, and cherry-pick's and revert's conflict lists follow `core.commentChar`.

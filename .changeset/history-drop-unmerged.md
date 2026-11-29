---
"@statewalker/vcs-commands": patch
---

`git history drop` over an unfinished merge reads the index as git's `repo_read_index_unmerged` does: a conflicted path takes the new HEAD tree's entry, with its file rewritten, where the old and new HEAD trees agree on it, and is refused with checkout's "would be overwritten" lines where they differ, in the dry run too. Before, the conflict stages were kept. `switchTrees` gains the `unmergedToStage0` option for this.

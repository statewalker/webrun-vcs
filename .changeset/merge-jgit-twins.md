---
"@statewalker/vcs-commands": patch
---

`git merge` follows native git in four more places. The reflog action names only the heads left after git's reduce_heads, so `merge <id> master` where `<id>` is an ancestor of master logs `merge master: Fast-forward`. `--ff-only` prints git's `advice.diverging` hint before its fatal line (2.43's and 2.5x's wording), unless `advice.diverging` is false. The MERGE_MSG `Conflicts:` block uses `core.commentChar`/`core.commentString`. `-s resolve` refuses with read-tree's plumbing lines (`Entry 'x' not uptodate. Cannot merge.`), and its trivial in-index merge checks the worktree as unpack-trees does before it gives up with `Merge requires file-level merging`.

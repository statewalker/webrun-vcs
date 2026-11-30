---
"@statewalker/vcs-commands": patch
---

`write-tree` checks entries' objects as cache-tree.c's `update_one` does: nothing below a valid cache-tree node whose tree is stored, and no skip-worktree entry when the repository has a promisor remote (`must_check_existence`), so a sparse partial clone writes its tree without fetching, as native git.

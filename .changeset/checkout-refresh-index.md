---
"@statewalker/vcs-commands": patch
---

A branch or commit switch without `--force` (checkout, switch) refreshes the index before its two-way merge, as git's `merge_working_tree` runs `refresh_index(REFRESH_QUIET)`: entries whose stat moved but whose content did not (a repository copied with `cp -r`) take their files' current stat, so the next status writes nothing; fsmonitor-valid, skip-worktree and assume-unchanged entries are not stat'ed, and the refresh is written only with a switch that succeeds. A refusal over unmerged entries now also gives git's `<path>: needs merge` stdout lines (`CheckoutResult.output`).

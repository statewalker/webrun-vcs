---
"@statewalker/vcs-commands": patch
---

Under git 2.43 compatibility, a `rebase --rebase-merges` `merge` step is logged with the reflog action git 2.43 gives it, its stale `opts->reflog_message`: that of the previous pick-family step (`rebase (pick)`, `rebase (reword)`, ...), or a later `reset`'s `rebase (reset): '<label>'`, which rewrites the same buffer, or the bare action before any pick of the run (the first command, or after `--continue`). 2.5x keeps `rebase (merge)`.

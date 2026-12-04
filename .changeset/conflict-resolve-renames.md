---
"@statewalker/vcs-commands": patch
---

`conflictResolve()` takes a side from the index stages of the conflicted commit's merge made again, so renamed, rename/delete and directory/file paths resolve as native git's `checkout --ours|--theirs` (or the base stage) and `add` do, rather than being refused.

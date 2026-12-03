---
"@statewalker/vcs-commands": patch
---

Files coming back into a sparse checkout are written in index order with the unpack's other files, as git's `check_updates` writes every `CE_UPDATE` entry (statewalker/webrun-vcs#745): `SparseUnpack.reentering` decides them (`verify_absent_sparse`, orphaned files kept and reported) before any write, and `switchTrees` (merge, checkout_fast_forward, two-tree read-tree), checkout, read-tree's other unpacks, `reset --merge`/`--keep` and stash apply merge them into their own write plan (`withReentering`), so a long-running filter sees the smudges in native git's order. `read-tree` and merge-resolve's read-tree print the sparse warnings as unpack-trees' plain `error: Path '<p>' already present; will not overwrite with sparse update.` lines, as git does without porcelain messages.

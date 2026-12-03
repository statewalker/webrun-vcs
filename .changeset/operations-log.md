---
"@statewalker/vcs-commands": minor
---

An operations log, undo for whole operations (statewalker/webrun-vcs#855; no git counterpart): `git.oplogSnapshot()` records every ref (or the prefixes given), HEAD and the root refs, the index with its conflict stages and flags, the worktree as `git stash -u` stores it and the files of an operation in progress as a commit on `refs/oplog`; `git.oplogRestore()` snapshots the current state, then moves the refs in one transaction (refs created since deleted unless `setKeepNewRefs(true)`), brings back the worktree, the index and the operation's state files, and refuses to move a branch checked out in another worktree unless `setForce(true)` (`OplogRestoreRefusedError`); `git.oplogList()` lists the snapshots with their time, operation and arguments. Snapshots are ordinary commits (layout in `oplog-layout.ts`), so native git keeps them through `gc --prune=now` and checks them with `fsck --strict`.

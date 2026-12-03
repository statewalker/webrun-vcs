---
"@statewalker/vcs-commands": patch
"@statewalker/vcs-working-tree": patch
"@statewalker/vcs-store-files": patch
---

`read-tree --index-output=<file>` (statewalker/webrun-vcs#798): `ReadTreeCommand.setIndexOutput` writes the resulting index to `<file>` and leaves the index as it was, as git's `commit_lock_file_to` (the index's lock written, then moved; `-u` still updates the worktree; an empty or unwritable name dies `fatal: unable to write new index file`). `git merge -s resolve -X index-output[=<file>]` passes it to git-merge-resolve's read-tree instead of refusing it: the merge commits HEAD's tree, as native git does, and a read-tree that dies after updating the worktree is restored from the index. `Staging.holdWrites`' release takes `{ write: false }` to let held writes go unwritten.

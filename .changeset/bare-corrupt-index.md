---
"@statewalker/vcs-working-tree": patch
"@statewalker/vcs-commands": patch
"@statewalker/vcs-store-files": patch
---

A bare repository's index that cannot be read now makes every command reading it die as git does (`diff --cached`, `rev-parse :<path>`, `fsck`, `merge-index`, `ls-files`), instead of reading as an empty index. An index file smaller than its header and trailer is `IndexTooSmallError`, whose `linesAt(path)` gives git's `fatal: <path>: index file smaller than expected`; commands throw `IndexUnreadableError` with git's lines.

A plain `read-tree <tree>` replaces such an index without reading it, as git does: `IndexFile.forgetUnreadable()` (called by `FileStagingStore.clear()`) lets the next write replace an index file that the last read refused. `write-tree` returns the death in its output.

`read-tree` of a tree naming a subtree the repository lacks dies as git does (`fatal: unable to read tree (<id>)`, 2.43 without the parentheses: `ReadTreeCommand.setCompatibility`) instead of reading it as empty.

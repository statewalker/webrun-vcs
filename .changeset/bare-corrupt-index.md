---
"@statewalker/vcs-working-tree": patch
"@statewalker/vcs-commands": patch
---

A bare repository's index that cannot be read now makes every command reading it die as git does (`diff --cached`, `rev-parse :<path>`, `fsck`, `merge-index`, `ls-files`), instead of reading as an empty index. An index file smaller than its header and trailer is `IndexTooSmallError`, whose `linesAt(path)` gives git's `fatal: <path>: index file smaller than expected`; commands throw `IndexUnreadableError` with git's lines.

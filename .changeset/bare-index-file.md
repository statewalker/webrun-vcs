---
"@statewalker/vcs-working-tree": patch
"@statewalker/vcs-store-files": patch
"@statewalker/vcs-commands": patch
---

A bare repository's working copy (`Git.fromWorktreeAdmin`) reads and writes the index `$GIT_INDEX_FILE` names (`WorktreeAdmin.staging`), so index-only plumbing works there as in git: `ls-files -s`, `read-tree <tree>`, `write-tree` (new `WriteTreeCommand`, `git.writeTree()`), `update-index --cacheinfo`/`--index-info` and `merge-index` (t6060 "merge-one-file fails without a work tree"), while commands needing a working tree still die `this operation must be run in a work tree`.

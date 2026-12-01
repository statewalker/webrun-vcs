---
"@statewalker/vcs-store-files": patch
"@statewalker/vcs-working-tree": patch
"@statewalker/vcs-commands": patch
---

A corrupt index in a bare repository is named in the fatal line as git's setup spells it (`repo_get_index_file`): `$GIT_INDEX_FILE` verbatim, else the git directory as set up plus `/index` (`./index` at the bare directory, the absolute path when discovery climbed from a subdirectory or for an absolute `$GIT_DIR`, `$GIT_DIR` as given otherwise; statewalker/webrun-vcs#756). `setupGitDirectory` gives `gitDirName` and `indexFileName`, `openGitLinkedWorktrees` takes `indexFileName`, and a bare `WorktreeAdmin` carries it.

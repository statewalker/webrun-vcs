---
"@statewalker/vcs-commands": patch
---

`Git.init()` over a FilesApi gives its working copy the repository's `<gitDir>/config` (a `GitWorkingCopyConfig`), so what commands configure through it (a clone's remote and upstream, `git remote add`, `git config`) is written to the file, survives a reopen and reads the same in native git (statewalker/webrun-vcs#866).

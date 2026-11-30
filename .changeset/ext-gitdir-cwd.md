---
"@statewalker/vcs-commands": patch
"@statewalker/vcs-working-tree": patch
"@statewalker/vcs-utils-node": patch
---

`ext::` commands get the `GIT_DIR` and directory native git gives them in more setups. A lazy fetch from an `ext::` promisor remote now passes the working copy's repository like any fetch. An explicit `$GIT_DIR` without a worktree setting passes the value as given and keeps the starting directory. A bare repository discovered from a subdirectory gets its absolute path and stays in that subdirectory. To support this, the new `GitHostEnvironment.currentDirectory` gives the directory git started in, and `createNodeGitHostEnvironment({ currentDirectory })` sets it (default `process.cwd()`).

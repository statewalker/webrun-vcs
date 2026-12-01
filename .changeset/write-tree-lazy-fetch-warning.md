---
"@statewalker/vcs-commands": patch
---

`git write-tree` in a partial clone under `GIT_NO_LAZY_FETCH` now prints the promisor's `warning: lazy fetching disabled; some objects may not be available` before its result, whether it fails on an invalid entry or writes the tree, as git 2.45+ does. Before, only a death from fetching a promisor object printed it. It prints only the warnings its own fetches collected, each once (statewalker/webrun-vcs#768).

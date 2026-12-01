---
"@statewalker/vcs-commands": patch
---

A push under `receive.denyCurrentBranch=updateInstead` now updates the served worktree while the served store holds a promisor fetcher that asks no `credential.helper` of the served repository's configuration, and puts the store's previous fetcher back afterwards (statewalker/webrun-vcs#725). The guard is `withServedPromisorFetcher`, shared with `receive.autogc`'s maintenance.

---
"@statewalker/vcs-commands": patch
---

A served push's `receive.autogc` no longer leaves a promisor fetcher on the served store that runs a `credential.helper` named by the served repository's configuration: while the auto maintenance runs, lazy fetches ask no configured helper, and the store's previous fetcher comes back afterwards (#694).

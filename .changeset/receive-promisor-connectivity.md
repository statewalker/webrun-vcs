---
"@statewalker/vcs-transport": patch
"@statewalker/vcs-commands": patch
---

receive-pack's (and fetch's) connectivity check reads absent objects as rev-list does: an absent tree or blob the trees of the edge commits name counts as present (`mark_edges_uninteresting`), and in a repository with a promisor remote an absent promisor object is not followed (`--exclude-promisor-objects`, `RepositoryFacade.isPromisorObject`), so a push into a partial clone is accepted without a lazy fetch (statewalker/webrun-vcs#783).

---
"@statewalker/vcs-transport": patch
"@statewalker/vcs-commands": patch
"@statewalker/vcs-core": patch
---

receive-pack's connectivity check skips what git's `check_connected` never looks at: in a repository with a promisor remote an object a promisor pack holds is uninteresting from the start (`RepositoryFacade.isInPromisorPack`), so a push whose every tip a promisor pack holds needs no walk (`check_connected_promisor`) and a new commit on a promisor-pack commit is not walked into its history; the trees of commits found reachable from the refs late (`limit_list`) count as edges, painted as git's revision walk paints them (statewalker/webrun-vcs#819). `ObjectPromisor.promisorPackObjects` lists the promisor packs' ids from their indexes alone, inflating no object.

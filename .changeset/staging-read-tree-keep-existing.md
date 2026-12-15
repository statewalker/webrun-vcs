---
"@statewalker/vcs-working-tree": minor
"@statewalker/vcs-store-mem": patch
"@statewalker/vcs-store-sql": patch
"@statewalker/vcs-store-files": patch
---

`readTree(trees, tree, { keepExisting: true })` lays the tree over the staged entries in every store, as native `git read-tree T1 T2` (no `-m`) does: an entry of the tree replaces a staged entry with the same path and stage, and the others stay (statewalker/webrun-vcs#904). The SQL staging failed with a UNIQUE constraint error partway through. The mem and Git stagings kept both entries. `FileStagingStore` ignored the option. The KV staging already overwrote. The rule lives in `overlayTreeEntries` (vcs-working-tree), and the Staging contract suite has a case for it.

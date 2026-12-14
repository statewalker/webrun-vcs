---
"@statewalker/vcs-core": minor
"@statewalker/vcs-commands": patch
---

`editTree(trees, base, edits)` (vcs-core, statewalker/webrun-vcs#885): a stored tree with entries set or removed under paths, only the trees on the edited paths read and stored again. Its trees are native git's for the same edits through an index (`read-tree`, `update-index --replace --index-info`, `write-tree`): later edits win, a removal takes only a non-tree entry, empty directories go, modes are canonical. `commit <paths>` builds its partial commit's tree with it instead of a private copy.

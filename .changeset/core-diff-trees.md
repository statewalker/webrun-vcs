---
"@statewalker/vcs-core": minor
---

`diffTrees(trees, a, b, prefix)` (vcs-core, statewalker/webrun-vcs#892): a lazy iterator of the pairs native `git diff-tree -r a b` gives (path, old and new mode and id), in its order. Equal subtrees are skipped by id and never read; stopping the iteration stops the reads.

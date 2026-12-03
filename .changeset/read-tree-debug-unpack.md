---
"@statewalker/vcs-commands": patch
---

`read-tree --debug-unpack` (statewalker/webrun-vcs#815): `ReadTreeCommand.setDebugUnpack` prints unpack-trees' traversal dump byte for byte in `ReadTreeResult.output` (`* unpack mask <m>, dirmask <d>, cnt <n> <path>` and the `ent#<i>` lines for every name `traverse_trees` visits, `* <n>-way merge` with the `index`/`ent#<i>` stages when merging, the left-over index entries last) and merges nothing, as read-tree's `debug_merge`. `git merge -s resolve -X debug-unpack` passes it to git-merge-resolve's read-tree instead of refusing it: the dump is printed and the merge commits HEAD's tree. `--prefix` with `--debug-unpack` is refused, because native git crashes on that combination.

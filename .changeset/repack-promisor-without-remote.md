---
"@statewalker/vcs-store-files": patch
---

`repack -a` repacks the objects of `.promisor` packs into a new promisor pack whether or not the repository has a promisor remote, as git's `repack_promisor_objects`. The main pack leaves those objects out only with `-d` and without `--cruft`. The promisor objects are handed over in index order, so a new promisor pack is never an old pack rewritten under the same name (statewalker/webrun-vcs#653).

---
"@statewalker/vcs-store-files": patch
---

`gc` makes 2.6x fewer FilesApi calls (statewalker/webrun-vcs#900): each loose object is read once per run (`withLooseObjectCache`, shared by the reachability walk, the repack's delta search and pack writes, the cruft pack and the prune), and loose objects' sizes and times come from the directory listings (`FileRawStorage.entries()`) instead of one `stats` each. On a 7850-object repository with 2 ms per call (a slow OPFS), `gc` takes 42 s instead of 108 s.

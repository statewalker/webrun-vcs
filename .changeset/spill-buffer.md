---
"@statewalker/vcs-utils": minor
"@statewalker/vcs-core": patch
"@statewalker/vcs-store-files": patch
---

A reusable spill buffer (`@statewalker/vcs-utils/files`): `spill(content, { files, dir })` and the push-based `createSpill` keep content up to `memoryLimit` (1 MiB) in memory and write longer content, whole, to a temporary file of the given FilesApi, then offer its `size`, a re-readable `read(range?)`, `moveTo(path)` (a `move` of the temporary, no byte copied) and `dispose()`; `sweepSpills` removes the temporaries a host evicted mid-write left behind. `GitObjects.putUnsized`, the files staging store's `spool` and `writePackSplit`'s spool now use it, with unchanged behaviour.

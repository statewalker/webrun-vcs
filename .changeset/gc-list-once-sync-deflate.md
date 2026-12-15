---
"@statewalker/vcs-store-files": minor
"@statewalker/vcs-core": patch
"@statewalker/vcs-utils-node": patch
---

gc is faster (statewalker/webrun-vcs#908): the loose objects directory is listed once per run instead of five times (`FileRawStorage.withCachedListing()`, kept up to date by the run's own writes and removes, `noteStored` for objects written beside it; emptied fan-out directories go through `rmdir` where the FilesApi has it, never listed or stat'ed first), `sweepStaged` takes that listing, pack entries of at most 64 KiB are deflated in one synchronous call (pako, web-only) instead of a `CompressionStream` each, and gc and repack run over `files.withLstatCache?.()` (Node: each path component is checked for links once per run). The Node FilesApi's lstat-cache view keeps what it verified when it removes a file (only a directory's removal forgets it). On a repository of 7850 loose objects gc went from 17.8k to 16.5k FilesApi calls (1353 `list` to 324, 363 `stats` to 100) and from 3.4 s to 1.8 s locally (native git: 0.75 s).

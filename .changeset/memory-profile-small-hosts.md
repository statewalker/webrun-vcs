---
"@statewalker/vcs-core": minor
"@statewalker/vcs-store-files": minor
---

A memory profile for small hosts (statewalker/webrun-vcs#954). `MemoryProfile` bounds the pack set's delta-base cache, the delta search window and delta cache of `writePack`, index-pack's resolved-base cache and delta stash, `bigFileThreshold` and the largest object held whole; `SMALL_HOST_MEMORY_PROFILE` is the preset for 128 MB hosts (16 MiB caches and window, blobs over 1 MiB never delta-searched). `openPack`, `openPackSet`, `writePack`, `writePackSplit`, `installPack`, `importPack`, `unpackObjects`, `exportPack`/`importPack` of the serialization API, `createGitFilesBackend`, `repack` and `gc` take it as `memory`; an explicit option wins and the repository's config applies only where it is lower. With `keepOversizedBase: false` the delta-base cache drops a base larger than its limit instead of keeping it. `writePack` and `installPack` report their peaks through `memoryStats`, and a pack set exposes its `baseCache`. Without a profile nothing changes.

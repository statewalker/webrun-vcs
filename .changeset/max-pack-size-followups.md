---
"@statewalker/vcs-core": patch
"@statewalker/vcs-store-files": patch
"@statewalker/vcs-commands": patch
---

`--max-pack-size`/`pack.packSizeLimit` follow-ups: `writePackSplit` takes a `spool` and streams each part through a temporary pack file instead of holding it (a blob over `bigFileThreshold` or a long reused entry is never held whole; packed entries give their `rawLength`); `multi-pack-index repack` and maintenance's loose-objects task split their packs at `pack.packSizeLimit` as git's pack-objects children do (`installPackParts`, `packSizeLimitOf`), the midx repack now with pack-objects' delta search and `pack.*` settings; `PackSet.packs()` gives `PackFile`s.

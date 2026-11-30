---
"@statewalker/vcs-core": patch
"@statewalker/vcs-store-files": patch
---

Multi-pack-index bitmaps follow git more closely: an incremental layer's bitmap takes a base commit's stored bitmap from the base layers instead of walking the base history (same bytes, much less work); the commit walk that selects a midx bitmap's commits leaves out promisor-pack objects, as git's `find_commits_for_midx_bitmap` does, so a partial clone's midx bitmap equals git's; and `multi-pack-index write`/`compact` die as git on a `pack.writeBitmapHashCache` or `pack.writeBitmapLookupTable` that is no boolean.

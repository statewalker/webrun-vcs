---
"@statewalker/vcs-utils": minor
"@statewalker/vcs-core": minor
---

The pack writer's delta search picks native git's delta bases (statewalker/webrun-vcs#487). `encodeGitDelta`/`createGitDeltaIndex` are now diff-delta.c ported exactly (one Rabin window per 16 bytes, walked from the end, identical consecutive blocks dropped, buckets culled at `HASH_LIMIT`; git's bytes and its `max_size` cut-off); the former dense index stays available as `encodeDenseDelta`/`createDenseDeltaIndex` and as `writePack`'s `deltaSearch.deltaIndex: "dense"` (smaller packs, other bases). `writePack`'s search follows find_deltas and try_delta (type_size_sort's descending name hash, the last accepted delta under the depth-scaled `max_size`, shallower same-size deltas, the best base moved up in the window, a target at the depth limit evicted), and `listObjects` walks trees in git's process_tree order (entries in tree order, subtrees where they stand), the delta search's tie-break.

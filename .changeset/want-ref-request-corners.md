---
"@statewalker/vcs-commands": patch
"@statewalker/vcs-transport": patch
---

v2 fetch requests match git's in three more corners. A `clone --single-branch --branch <b>` (and `--revision`) seeks no remote HEAD (clone.c's `wants_head`; `fetchFromConnection`'s new `cloneWithoutHead`). A deepening fetch asks only for the refs not up to date (all of them when none is left, as transport.c's `transport_fetch_refs`) and tells no remote ref as common (`mark_complete_and_common_ref` marks nothing complete when deepening), so its want and have lines follow git's. A tag backfill round seeks the tags by name (`want-ref refs/tags/<t>`, builtin/fetch.c's `backfill_tags`).

---
"@statewalker/vcs-commands": patch
"@statewalker/vcs-transport": patch
---

v2 fetch requests now match git's in three more corners:

- A `clone --single-branch --branch <b>` (and `--revision`) does not seek the remote HEAD (clone.c's `wants_head`; `fetchFromConnection`'s new `cloneWithoutHead`).
- A deepening fetch follows transport.c's `transport_fetch_refs`:
  - It asks only for the refs that are not up to date, or all of them when none is left.
  - It counts the tags `find_non_local_tags` adds as never up to date.
  - A merge ref that `add_merge_config` marks on a configured entry is up to date with that entry (the new `mergeRefspecs` option).
  - No remote ref is told as common (`mark_complete_and_common_ref` marks nothing complete when deepening), so the want and have lines follow git's.
- A tag backfill round seeks the tags by name (`want-ref refs/tags/<t>`, builtin/fetch.c's `backfill_tags`) and takes the ids the server's `wanted-refs` section gives.

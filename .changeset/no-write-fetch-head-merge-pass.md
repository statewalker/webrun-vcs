---
"@statewalker/vcs-transport": patch
"@statewalker/vcs-commands": patch
---

fetch demotes a merge entry that is no commit to not-for-merge only while FETCH_HEAD is written, as git's `store_updated_refs`: with `--no-write-fetch-head` or `--dry-run` it stays in the first pass (display order, git 2.43's per-ref transactions); every transaction mode now queues the refs in that pass order, git 2.5x's batch and `--atomic` included (statewalker/webrun-vcs#658)

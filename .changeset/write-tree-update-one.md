---
"@statewalker/vcs-commands": patch
---

`write-tree` checks entries' objects as cache-tree.c's `update_one` does: nothing below a valid cache-tree node whose tree is stored, and no skip-worktree entry when the repository has a promisor remote (`must_check_existence`), so a sparse partial clone writes its tree without fetching them, as native git. In a partial clone whose cache-tree is not fully valid the entries it does check are fetched first in one batch (`prefetch_cache_entries`, not under `--missing-ok`), and each check fetches what is still absent, so an invalidated index over filtered blobs is written as native git writes it; a promisor object no remote sends is git's `fatal: could not fetch <id> from promisor remote` (exit 128).

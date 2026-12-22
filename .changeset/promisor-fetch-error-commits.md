---
"@statewalker/vcs-core": patch
---

`Commits.load` (and every header read and walk over it: `getHeader`, `walkAncestry`, `isAncestor`, `findMergeBase`) passes `PromisorFetchError` and `CorruptObjectError` through instead of reading the commit as absent, so a walk into a partial clone's part whose promisor remote is unreachable fails with git's `could not fetch <id> from promisor remote` rather than ending the history there, and `GCController.collectGarbage` fails instead of deleting the blobs only such a commit reaches (statewalker/webrun-vcs#972). The typed stores share one read rule: `isObjectReadFailure` tells which errors a reader must pass through.

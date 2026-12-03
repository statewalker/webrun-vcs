---
"@statewalker/vcs-core": minor
"@statewalker/vcs-commands": minor
---

Batch fetches of a partial clone belong to the command run that makes them (statewalker/webrun-vcs#824): `ObjectPromisor.startRun()` gives a `PromisorRun` (its lines and once-per-process flags), `prefetch`, `fetchObjects` and `Blobs.prefetch` take it, and a `PromisorFetcher` gets it as a `PromisorFetchContext` (`run.once`, `report`). Every outermost `GitCommand` entry point starts a run that the commands it runs share (`shareHooksOf`, `configureChild`, `shareReadsOf`), so two runs overlapping on one working copy each give `GIT_NO_LAZY_FETCH`'s `lazy fetching disabled` warning once, as two git processes do, and print only their own fetch lines; `PromisorFetchError.warnings` holds its own fetch's lines. `PromisorFetcher.startRun` is gone.

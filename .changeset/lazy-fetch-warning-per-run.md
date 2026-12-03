---
"@statewalker/vcs-core": patch
"@statewalker/vcs-commands": patch
---

Under `GIT_NO_LAZY_FETCH`, the `lazy fetching disabled` warning is given once per command run (git's once per process), not once per working copy: `PromisorFetcher.startRun` (optional) starts a run, and every `GitCommand` entry point starts one on the store's fetcher (statewalker/webrun-vcs#787).

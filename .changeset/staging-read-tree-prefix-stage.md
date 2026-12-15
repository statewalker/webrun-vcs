---
"@statewalker/vcs-store-files": patch
---

`FileStagingStore.readTree` honours `prefix` and `stage` (statewalker/webrun-vcs#911), as the mem, SQL, KV and Git stagings already did: a tree read with `prefix: "p"` is staged under `p/`, and one read with `stage: 2` is staged at stage 2 beside the stage-0 entries. It always read at the top level and at stage 0 before. The Staging contract suite has a case for each, run against all five stores.

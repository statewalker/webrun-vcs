---
"@statewalker/vcs-core": patch
---

Typed stores stream blobs into packs: `exportObject` gives a blob's size (`Blobs.size`), so `typedStoreObjects` (a history without `objects`, as SQL and test stores build it) reads the blob as the pack is written instead of collecting it whole, twice (statewalker/webrun-vcs#962, #963).

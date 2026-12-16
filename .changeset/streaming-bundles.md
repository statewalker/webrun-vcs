---
"@statewalker/vcs-commands": minor
---

Bundles stream (statewalker/webrun-vcs#952): `bundleCreate().callStream()` gives the header and then the pack's chunks as pack-objects writes them (`call()` still collects them), and `bundleVerify()`, `bundleListHeads()` and `bundleUnbundle()` take the bundle as a stream (`setBundle(asyncIterable)`), reading it only up to its header, or handing the rest to index-pack as it comes. Neither side holds the pack: a 60 MiB bundle is written and unbundled on the files store within 16 MiB. `readBundleStream()` and `writeBundleStream()` are the same for other callers. The delta search's window still holds its candidates (bounded by statewalker/webrun-vcs#954).

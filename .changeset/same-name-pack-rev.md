---
"@statewalker/vcs-core": patch
"@statewalker/vcs-store-files": patch
---

A pack installed under a name that already exists now gets a `.rev` when reverse indexes are written and it has none. This matches git's index-pack, which keeps an existing `.rev` and adds a missing one (`installPack`). When `pack.writeReverseIndex` is false, `repack` and cruft packs remove such a pack's existing `.rev`, as git's `generated_pack_install` does. Before, a pack first written without a `.rev` never got one (statewalker/webrun-vcs#505).

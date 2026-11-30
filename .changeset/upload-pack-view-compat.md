---
"@statewalker/vcs-core": patch
"@statewalker/vcs-store-files": patch
---

`historyWithPromisorFetcher`'s view rebuilds the store's `compat` over the view's objects (`CompatObjects.withObjects`), so a compat read through upload-pack's lazy-fetch view fetches with the view's fetcher, never the store's; a compat that cannot be rebound is not offered through the view (#700).

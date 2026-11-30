---
"@statewalker/vcs-core": patch
"@statewalker/vcs-transport": patch
"@statewalker/vcs-commands": patch
---

Served upload-pack's lazy-fetch view is made per connection and only for upload-pack (statewalker/webrun-vcs#609): `ServedRepository.openUploadPackRepository` (vcs-transport, with `repositoryForService`) is asked once per upload-pack request, so `servedRepositoryOf` no longer lists promisor packs or opens the admin working copy for a push, and a refusing view warns `lazy fetching disabled` once per connection instead of growing a shared list. `historyWithPromisorFetcher`'s view carries the store's `objects.compat`.

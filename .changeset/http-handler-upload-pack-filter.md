---
"@statewalker/vcs-transport": patch
---

`createHttpHandler` (so `createFetchHandler` too) and `createGitHttpServer` take `uploadPackFilter` and forward it to upload-pack, as `handleUploadPack*` take it: a server made with `{ uploadPackFilter: { allowFilter: true } }` advertises `filter` and serves `filter blob:none` without blobs. Before, the option could not be passed and every blob was sent (statewalker/webrun-vcs#973).

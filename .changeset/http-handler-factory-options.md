---
"@statewalker/vcs-transport": patch
---

The HTTP handler factories take every server option (statewalker/webrun-vcs#981). `HttpHandlerOptions` (`createHttpHandler`, `createFetchHandler`) is now `HttpHandlerServerOptions` (every `HttpServerOptions` field but the per-repository `capabilities`) plus `resolveRepository` and `logger`, and `GitHttpServerOptions` is the same type. So `keepAliveMs`, `uploadPackRequestPolicy`, `namespace`, and, through `createGitHttpServer`, `memory`, `allowRefInWant`, `allowSidebandAll`, `blobPackfileUris`, `bundleUris`, `advertiseSID`/`sessionId`, `promisorRemoteInfo`, `packObjectsHook` and the rest now reach every request instead of being dropped.

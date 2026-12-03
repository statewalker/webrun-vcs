---
"@statewalker/vcs-core": minor
"@statewalker/vcs-store-sql": minor
"@statewalker/vcs-transport": patch
"@statewalker/vcs-commands": minor
"@statewalker/vcs-store-files": patch
---

API typing and comment cleanups (statewalker/webrun-vcs#813):

- `createHistory(type, config)` is typed per backend: the new `HistoryBackendConfigs` map gives each type its config (`"git-files"`: `GitFilesBackendConfig`, `"memory"`: `MemoryBackendConfig`), and `@statewalker/vcs-store-sql` adds `sql: SQLStorageBackendConfig` by module augmentation. `createHistory("sql", { db })` now typechecks, while another backend's config or an unknown key is a type error. `HistoryBackendType` is the map's keys, and `registerHistoryBackendFactory(type, factory)` hands the factory that type's config (`HistoryBackendFactoryFunction`). vcs-core's `SQLBackendConfig` (`connectionString`, which no backend read) is removed, and so is `"kv"`, which no backend registers. An unregistered type still fails at run time with `Unknown history backend type`.
- `WebSocketLikeEvent` gains `type`, so the `ws` package's `WebSocket` fits `WebSocketLike` (`serveGitOverWebSocket`, `webSocketDuplex`, `createWebSocketConnector({ createWebSocket })`) without a cast.
- `TransportCommand.setProgressMonitor(cb)` is deprecated: it is accepted and ignored, as it already was in effect. Use `setProgress(monitor)`. The dead protected `progressCallback` field, `getTransportOptions()` and the internal `TransportOptions` type are gone (a breaking change for subclasses that read them), and child commands no longer receive the callback.
- Doc comments corrected: the working-copy config evaluates `includeIf.hasconfig:remote.*.url:`, and `FsckCommand` verifies reverse indexes and the commit-graphs of alternates.

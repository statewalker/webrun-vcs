---
"@statewalker/vcs-transport": patch
"@statewalker/vcs-transport-adapters": patch
---

Served packs can be written under the host's `MemoryProfile` (statewalker/webrun-vcs#976): `createRepositoryFacade({ history, memory })` applies it to every pack the facade exports, `HttpServerOptions.memory` (and `createHttpHandler({ memory })`) to every upload-pack pack over v0/v1 and v2, and `ExportPackOptions.memory` to one export, winning over the facade's. Forward a backend's own with `memory: backend.memory`. Without one, nothing changes.

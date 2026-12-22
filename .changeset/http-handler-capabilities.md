---
"@statewalker/vcs-transport": patch
---

The HTTP handler factories (`createHttpHandler`, `createFetchHandler`, `createGitHttpServer`) take an explicit `capabilities` list for v0 upload-pack and advertise it as given. Without one they derive the list per repository, as before. Receive-pack keeps its own capabilities: before this fix, a `capabilities` passed through the factories at runtime also replaced receive-pack's, which lost `report-status` (statewalker/webrun-vcs#985).

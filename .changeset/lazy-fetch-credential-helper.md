---
"@statewalker/vcs-commands": patch
---

A partial clone's lazy fetch asks the configured `credential.helper` (through the host's hook runner) when no helper was given in code, as git's child `fetch` reads it: a `clone --filter=blob:none` behind authentication checks out, and later commands fetch missing blobs, with the helper's credentials (statewalker/webrun-vcs#635).

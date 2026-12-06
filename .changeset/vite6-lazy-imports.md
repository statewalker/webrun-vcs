---
"@statewalker/vcs-commands": patch
---

Lazy imports survive a Vite 5 or 6 build (statewalker/webrun-vcs#863). Seven internal `await import()` sites (the fsck of fetched objects, `receive.autogc`'s maintenance, the promisor fetcher's credential helper and transports) no longer destructure the awaited module. Rolldown chains such an import (`import("./chunk.js").then((n) => n.r)`), and Vite 5/6's dynamic-import tree-shaking then read the names off the wrong object: in a page bundled by Vite 6, every push logged `after-push task failed TypeError: Cannot destructure property 'MaintenanceRunCommand'`, and the lazy fetch, credential helper and fetch fsck paths failed the same way. `tests/dynamic-import-shape.test.ts` builds the package with its rolldown config and fails on that shape.

---
"@statewalker/vcs-core": patch
"@statewalker/vcs-utils": patch
"@statewalker/vcs-working-tree": patch
"@statewalker/vcs-store-files": patch
"@statewalker/vcs-store-mem": patch
"@statewalker/vcs-store-sql": patch
"@statewalker/vcs-store-kv": patch
"@statewalker/vcs-transport": patch
"@statewalker/vcs-transport-lfs": patch
"@statewalker/vcs-transport-httpeers": patch
"@statewalker/vcs-commands": patch
---

README: document the 0.18/0.20 features (`diffTrees`, `editTree`, `Blobs.read` ranges, `createOverlayTreeFilesApi`, bulk check-in, `needsAutoGc`/`maybeAutoGc`, SQL small-blob compression and `compact()`, `KvGcStrategy`, incremental staging, LFS `put` without an oid, `git init`'s SHA-256 default under `breakingChanges`) and fix examples that no longer matched the code (statewalker/webrun-vcs#915).

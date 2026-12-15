---
"@statewalker/vcs-store-kv": minor
"@statewalker/vcs-store-sql": patch
---

`KvGcStrategy`: garbage collection for KV-backed object stores. `KvGcStrategy` and `SqlGcStrategy` take an optional `staging` whose entries are gc roots, so gc no longer prunes a staged blob that no commit holds yet.

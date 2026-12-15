---
"@statewalker/vcs-store-sql": minor
---

Native SQL blobs of at most 256 KB that deflate shrinks by 10% or more are stored as one compressed chunk row, a shape every published reader already reads; no schema change. `SqlGcStrategy.compact()` converts old inline rows. `initializeSchema`, and `createHistory`/`createOperations` with `autoMigrate: false`, refuse a database of a newer schema version instead of misreading it.

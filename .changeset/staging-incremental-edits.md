---
"@statewalker/vcs-working-tree": minor
"@statewalker/vcs-store-sql": patch
"@statewalker/vcs-store-kv": patch
"@statewalker/vcs-store-mem": patch
---

SQL and KV staging edits write only the entries that change; `writeTree` in the SQL, KV and memory staging stores stores only the trees on paths edited since its last call (`StagingTreeCache`, `writeTreeOfEntries`).

---
"@statewalker/vcs-store-kv": minor
"@statewalker/vcs-store-sql": minor
---

`createKvObjectStores`, `createSqlObjectStores`, `KVRefStore` and `SQLRefStore` take an
`objectFormat` option, so the KV and SQL stores hold SHA-256 repositories: object ids are
SHA-256 and refs accept 64-digit ids.

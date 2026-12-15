---
"@statewalker/vcs-core": patch
"@statewalker/vcs-store-files": patch
---

Ref batches refuse an `old` value that is no full hex id of the repository's object format (a 40-hex id in a SHA-256 repository, for one) as `invalid-object-id`, as `git update-ref --stdin` dies `invalid <old-oid>`, instead of comparing it and reporting a `mismatch` (statewalker/webrun-vcs#923). This covers `planRefBatch` and the files and reftable stores' own path for a root ref (`ORIG_HEAD`, ...) written alone.

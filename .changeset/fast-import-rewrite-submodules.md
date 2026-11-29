---
"@statewalker/vcs-commands": minor
---

`git fast-import --rewrite-submodules-from/-to` (`addRewriteSubmodulesFrom`, `addRewriteSubmodulesTo`, and their `feature` forms): every hex dataref a submodule's `from` marks name is rewritten to the id of the same mark in its `to` marks, as fast-import.c's `parse_mapped_oid_hex`; marks files are read through `FastMarksFiles`, which now resolves `.` and `..` in their paths. A dataref of another hash than the repository's that nothing maps is refused as git refuses it (t9300 series Y, t9350). Either feature from a stream needs `--allow-unsafe-features`, under 2.43 compatibility too (2.43 read them: a deliberate divergence).

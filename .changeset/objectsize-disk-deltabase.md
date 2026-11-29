---
"@statewalker/vcs-commands": minor
---

`%(objectsize:disk)` and `%(deltabase)` in `for-each-ref` (and branch/tag listings, `%(*...)` and sort keys too) and `cat-file --batch`/`--batch-check`/`--batch-command` formats: an object's pack entry span or loose file size, and its pack entry's delta base (OFS_DELTA resolved through the idx, REF_DELTA as written; the null id otherwise), read from entry headers through the measure `rev-list --disk-usage` uses (`objectDiskInfoOf`, which gains `deltaBase`). They no longer refuse.

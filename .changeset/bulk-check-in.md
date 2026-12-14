---
"@statewalker/vcs-store-files": minor
---

`beginBulkCheckIn(backend, { geometric })` writes a batch of new objects as one pack (statewalker/webrun-vcs#884). Objects stored through the batch's `history` or `objects` stay in memory until `commit()`, which writes them as one pack with its `.idx` and `.rev` (no loose file per object) and, with `geometric`, runs `git repack --geometric=<factor> -d` so the pack count stays logarithmic. Native git reads the result (`fsck --strict`, `cat-file --batch-all-objects`).

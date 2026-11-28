---
"@statewalker/vcs-commands": minor
---

`git rev-list --disk-usage[=human]`: `RevListCommand.setDiskUsage` prints the bytes on disk of what the walk shows (each object once, as its pack entry or loose file) instead of the list, with `setObjects` (`--objects`, revisions alone), `setFilter` (`--filter`) and `setUseBitmapIndex` (`--use-bitmap-index`); git's deaths for an unknown format and for a filter without `--objects`. The on-disk measure is shared with `git repo structure` (`objectDiskInfoOf`).

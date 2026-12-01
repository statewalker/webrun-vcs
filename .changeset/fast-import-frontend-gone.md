---
"@statewalker/vcs-commands": patch
---

fast-import: a write the output or `--cat-blob-fd` stream refuses ends the run as git's SIGPIPE death (exit status 141, empty stderr, no marks exported, no ref moved), and `--export-pack-edges` naming a directory or a path under a missing directory dies as git's `could not open '<path>' for writing` (marks dumped, exit 128); without `setMarksFiles` it refuses as `--export-marks` does. `cat-blob` answers are written as three chunks, so a blob is no longer copied (`FastMarksFiles.openToAppend`, statewalker/webrun-vcs#741).

---
"@statewalker/vcs-commands": minor
---

`git range-diff --diff-merges=<format>` and `--remerge-diff` (git 2.48): `RangeDiffCommand.setDiffMerges`/`setRemergeDiff` read the merges of both ranges too, diffed with that format, and pair them like the other commits; an invalid format dies as git's log does, and `setCompatibility("2.43")` refuses the options as git 2.43 does.

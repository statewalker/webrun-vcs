---
"@statewalker/vcs-commands": patch
---

`git init` with `GitHostEnvironment.breakingChanges` (git 3.0) creates SHA-256 repositories when neither `--object-format`, `$GIT_DEFAULT_HASH` nor `init.defaultObjectFormat` chooses, as git master does since 02a08d785a ("setup: fix hash algorithm detection"). Without `breakingChanges` the default stays SHA-1.

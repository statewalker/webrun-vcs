---
"@statewalker/vcs-workspace": minor
---

`commitFilesApi(history, commitId)` (`@statewalker/vcs-workspace/net`) reads a commit of any history, a bare clone included, as a read-only `PosixFilesApi`: listing, stats, ranged reads, symbolic links as links (`lstat`, `readlink`), git modes in `lstat().mode` (executables visible), every write method refused with `EROFS`. It refuses an id that names no commit (statewalker-root#494).

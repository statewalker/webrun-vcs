---
"@statewalker/vcs-commands": minor
"@statewalker/vcs-working-tree": minor
"@statewalker/vcs-utils-node": minor
---

Column layouts as git's column.c lays them out: `git.column()` (`git column`: `--mode`, `--raw-mode`, `--width`, `--padding`, `--indent`, `--nl`, `--command`), `--column[=<options>]`/`--no-column` on `branchList()`, `tagList()` (`setColumn`, `setColumns`) and `status().callText({ column, columns })`, with `column.ui`, `column.branch`, `column.tag` and `column.status`; `auto` never lays out (no terminal), the width is the setter's, else `$COLUMNS` (`GitHostEnvironment.columns`, read from the environment by `createNodeGitHostEnvironment`), else 80. Values and combinations git refuses die as git (`ColumnOptionError`, `InvalidConfigError`). `clean -i` uses the shared layout. New exports: `printColumns`, `parseColumnMode`, `applyColumnOption`, `readColumnConfig`, `finalizeColopts`, `columnActive`, `termColumns` and the `COL_*` bits.

Breaking: `printColumns` (formerly `clean -i`'s, taking a `ColumnLayout`) now takes git's `colopts` bits (`printColumns(list, colopts, { width, padding, indent, nl, termColumns })`); build them from a `ColumnLayout` with `COL_ENABLED | COL_ROW | COL_DENSE` and so on. `clean -i` with a terminal one column wide now lays out as git does (`term_columns() - 1`, not 79).

---
"@statewalker/vcs-commands": patch
---

`git commit` dies on a bad `column.ui`/`column.status`, and `git clean` (every mode) on a bad `column.ui`/`column.clean`, before doing anything, with git's lines (exit 128). `clean -i` takes its layout from git's own `column.*` reading (`CleanInteractiveOptions.colopts`; `parseColumnLayout` is deprecated) and its width from the host's `$COLUMNS` when `setColumns` is not called. When its layout dies (`size_t overflow`), the `ColumnOptionError` carries what was printed before it in `output`.

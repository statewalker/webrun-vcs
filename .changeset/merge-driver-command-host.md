---
"@statewalker/vcs-commands": minor
---

A configured `merge.<driver>.driver` with no registered host driver now runs through the host's hook runner, as git's `ll_ext_merge` (temporary `.merge_file_XXXXXX` files, `%O %A %B %L %P` and, from git 2.44, `%S %X %Y`; exit 0 clean, 1 to 128 a conflict, a signal a driver error). Without a hook runner the path is a conflict keeping ours with a warning, instead of a silent `text` merge. New exports: `MergeDriverCommandRunner`, `mergeDriverCommandRunnerOf`, `expandMergeDriverCommand`, `mergeDriverNotRunWarning`.

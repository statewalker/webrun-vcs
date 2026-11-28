---
"@statewalker/vcs-commands": minor
"@statewalker/vcs-working-tree": patch
---

`git cat-file --textconv`, `--filters` and `--path` (builtin/cat-file.c): `CatFileCommand.setMode("textconv" | "filters")` converts a blob for the path its name reads (`<rev>:<path>`, `:<path>`) or `setPath` gives, with its entry's mode (a symbolic link stays as it is): textconv through the driver's notes cache (`DiffCommand.textconvBlob`), else as `-p`; filters as checkout writes the file (smudge, `eol`, `ident`, `working-tree-encoding`). In the batch modes each line's rest is the path and the header keeps the object's own size, as git's `print_object_or_die`; git's deaths and usage refusals (`<object>:<path> required, only <object> 'HEAD' given`, `missing path for '<id>'`, `<rev> required with '--textconv'`, `'--path=<path|tree-ish>' needs '--filters' or '--textconv'`, `--batch-all-objects` beside them) follow 2.43 and 2.5x. `RevisionResolver` records the path a name read (`lastPath`) and takes `requirePath`.

A failing filter driver's `error:` lines (`external filter '<cmd>' failed <status>`, `external filter '<cmd>' failed`) are now reported for a required driver too, before its death, as git's `apply_single_file_filter` prints them.

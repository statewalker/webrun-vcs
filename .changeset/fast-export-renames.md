---
"@statewalker/vcs-commands": minor
---

`git fast-export` detects renames and copies (`-M[<n>]`, `-C[<n>]`, `-C -C`, `--find-copies-harder`: `FastExportCommand.setFindRenames`, `setFindCopies`, `setFindCopiesHarder`) through diffcore and writes git's `R`/`C` lines: sorted by their source path, renames after the other entries of a path, a copy or rename whose source the commit already changed written as the new file's `M` line, one with a changed content followed by its `M` line.

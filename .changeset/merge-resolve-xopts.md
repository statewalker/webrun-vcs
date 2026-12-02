---
"@statewalker/vcs-commands": patch
---

merge: `-s resolve -X <option>` runs git-merge-resolve as git does, its `-X` handed to read-tree as `--<option>`: an option read-tree does not know gives the merge up with read-tree's `error: unknown option` (or ambiguity, or value) line and `Merge with strategy resolve failed.` (exit 2, the state restored), one it knows is applied (`--trivial`, `--dry-run`, `--no-aggressive`, `--quiet`, ...). New `parseReadTreeArgv` ports parse-options over read-tree's option table, in 2.43's and 2.45+'s variants (statewalker/webrun-vcs#753).

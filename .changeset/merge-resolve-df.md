---
"@statewalker/vcs-commands": patch
---

merge: `-s resolve` always runs git-merge-resolve's steps (aggressive read-tree, write-tree, `merge-index -o git-merge-one-file -a`), so directory/file paths fail in git-merge-one-file as native git's do (`appears as both a file and as a directory`, exit 1, the index git leaves) instead of refusing as untracked files. `update-index` follows 2.43's `has_dir_name` under 2.43 compatibility (`UpdateIndexCommand.setCompatibility`, also on `MergeOneFileCommand`), and `write-tree` refuses an index holding a file and a directory of one name with git's `You have both` lines; merge then dies `git write-tree failed to write a tree` (statewalker/webrun-vcs#754).

---
"@statewalker/vcs-commands": minor
---

`git merge-index` and `git merge-one-file` as commands (`git.mergeIndex()`, `git.mergeOneFile()`, builtin/merge-index.c and git-merge-one-file.sh): `setArguments` takes git's argv. merge-index runs the program for every unmerged path (`-a`) or the named ones with the three stage ids, the path and the three modes, `-o` going on past failures (exit status the number of failures), `-q` dropping `merge program failed`; `git-merge-one-file` runs in process, any other program through the host's hook runner without a shell. merge-one-file resolves the trivial cases in the index (through `update-index` and `checkout-index` as the script runs them) and merges the rest as `git merge-file` does, with git's messages and exit statuses. The octopus strategy now shares merge-one-file's per-path logic (`planOneFile`); a content merge that fails because the empty blob is missing now also reports a permissions conflict, as the script does.

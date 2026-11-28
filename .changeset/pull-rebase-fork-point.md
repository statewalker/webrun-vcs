---
"@statewalker/vcs-commands": minor
---

`git pull --rebase` follows git's `builtin/pull.c` more closely:

- It rebases `--onto` the fetched head from the branch's fork point. The fork point is git's `merge-base --fork-point` of the upstream's tracking ref, read before the fetch. Commits the upstream rewrote away are no longer replayed.
- With a detached HEAD and no refspec, the pull fetches first and then dies with git's "You are not currently on a branch." lines (exit 1). It no longer throws `NoHeadError` before fetching.
- `PullCommand.setRebase` also takes `"merges"` (`--rebase-merges`) and `"interactive"` (`PullCommand.runInteractively`, or git's sequence editor). `pull.rebase` and `branch.<name>.rebase` are read as rebase.c's `rebase_parse_value` reads them: `merges`/`m`, `interactive`/`i`, and git's death for any other value, `preserve` included. `pull.rebase` is also read on a detached HEAD.

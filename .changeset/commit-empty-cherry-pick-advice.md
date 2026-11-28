---
"@statewalker/vcs-commands": patch
---

`git commit` refusing an empty commit during a cherry-pick or a rebase stopped at a pick now carries git's `empty_cherry_pick_advice` and its `--skip` sequel as the `EmptyCommitError`'s stderr and message (exit 1, nothing written), as git 2.43 and 2.5x print it.

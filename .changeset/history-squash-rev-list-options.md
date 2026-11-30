---
"@statewalker/vcs-commands": patch
---

`git history squash` applies the rev-list options git master's `setup_squash_revisions` leaves to `setup_revisions`: `--first-parent`, `--merges`/`--no-merges`, `--min-parents`/`--max-parents` (and their `--no-` forms), `-<n>`/`-n<n>`/`--max-count`, `--skip`, `--since`/`--after`/`--max-age`/`--until`/`--before`/`--min-age`, `--author`/`--committer`/`--grep` with their pattern options, `--simplify-merges`, `--simplify-by-decoration`, `--dense`/`--sparse`, `--show-pulls`, `--cherry-pick`/`--cherry-mark`/`--left-only`/`--right-only` and `--do-walk`, in both value forms and with revision.c's integer and age checks. Other options git takes fail with `fatal: history squash option '<option>' is not supported by webrun-vcs` (exit 128); options git does not know stay `error: unrecognized argument`. The branches a squash refuses to rewrite are named as `%(refname:short)` names them (`heads/x` beside a tag `x`).

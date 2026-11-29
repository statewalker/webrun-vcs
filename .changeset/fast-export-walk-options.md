---
"@statewalker/vcs-commands": patch
---

`git fast-export` takes more of setup_revisions' walk options as native git applies them: `--simplify-by-decoration`, `--dense`/`--sparse`, `--show-pulls`, `--author`/`--committer`/`--grep` (with `--all-match`, `--invert-grep`, `-i`, `-E`, `-F`, `-P`, `--basic-regexp`), `--cherry-pick`/`--cherry-mark`/`--cherry`/`--left-only`/`--right-only`, `--merges`/`--min-parents`/`--max-parents`/`--no-min-parents`/`--no-max-parents`, `--remove-empty` without paths, `--do-walk`, and `--stdin` (new `FastExportCommand.setStdin`). Options git takes that the walk cannot apply yet (`--reflog`, `--no-walk`, `--remove-empty` with paths, diff options) fail with `fatal: fast-export option '<option>' is not supported by webrun-vcs` (exit 128) instead of git's usage line, which stays for options setup_revisions does not know.

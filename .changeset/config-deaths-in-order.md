---
"@statewalker/vcs-commands": patch
---

`commit`, `commit --dry-run` and `status` check their config deaths (status colors, `status.showUntrackedFiles`, `column.ui`/`column.status`, `diff.submodule`) in one pass in the configuration's order, as git's `git_commit_config` → `git_status_config` → `git_diff_ui_config`; `clean` dies on a bad `clean.requireForce`, `color.interactive`, `color.interactive.<slot>` or `color.ui` in file order with `column.*`, as `git_clean_config` (statewalker/webrun-vcs#666)

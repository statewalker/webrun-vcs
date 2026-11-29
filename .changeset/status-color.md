---
"@statewalker/vcs-commands": minor
---

`git status` in color: the long, short and `-sb` formats follow `color.status`/`status.color` (else `color.ui`) and the slots `color.status.<slot>`/`status.color.<slot>` (`header`, `updated`/`added`, `changed`, `untracked`, `noBranch`, `unmerged`, `localBranch`, `remoteBranch`, `branch`) byte for byte as wt-status.c; porcelain v1 and v2 and the commit template never color, `commit --dry-run` colors as status does. `StatusCallTextOptions.color`/`colorCompatibility`, `readStatusColors`, `StatusColors`, `DEFAULT_STATUS_COLORS`.

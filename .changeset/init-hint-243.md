---
"@statewalker/vcs-commands": minor
---

`git init`'s default-branch hint follows git 2.43 under 2.43 compatibility: 2.43's own text (no "Disable this message" line), printed whatever `advice.defaultBranchName` says, as 2.43's `advise()` does; 2.5x and 3.0 are unchanged. `InitCommand.setCompatibility` (default: the hook runner's) and `InitCommand.setQuiet` (`-q`, no hint in any version) are new, `defaultInitialBranch` takes `{ compatibility, quiet }`, and a legacy `branches/` remote's hint ignores the advice setting under 2.43 too (statewalker/webrun-vcs#513).

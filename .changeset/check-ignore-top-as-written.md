---
"@statewalker/vcs-working-tree": minor
"@statewalker/vcs-store-files": patch
"@statewalker/vcs-commands": patch
---

`git check-ignore` takes `:/` elements as written, as git does: no `.`/`..` normalisation and no "outside repository" death, the ignore walk going through the raw components (`sub/../.gitignore:1:x	:/sub/../x`, `oops in prep_exclude` for an empty one) and never reading a file outside the worktree. New: `Worktree.ignoreMatch(path, asDirectory, { asWritten, hostTop })`, `IgnoreManager.matchingPatternAsWritten`, `rawPathSteps` and `PrepExcludeError` (statewalker/webrun-vcs#534).

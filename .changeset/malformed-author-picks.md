---
"@statewalker/vcs-core": patch
"@statewalker/vcs-commands": patch
---

Picks now copy a commit whose author line git reads only in part (no `<email>`, or no date) as native git does, instead of refusing it. cherry-pick, the merge backend's picks and fixups, and `git history` write the stored line byte for byte. The places where git parses the line give git's own errors: `--committer-date-is-author-date` and `--ignore-date`, the `git commit --amend` that a squash or a reword runs, and the apply backend's `am --rebasing`. A `PersonIdent` read from such a line now keeps the line as `raw`. `copyPersonIdentVerbatim` marks it so `formatPersonIdent` writes it back unchanged; every other writer still refuses it.

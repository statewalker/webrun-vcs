---
"@statewalker/vcs-commands": patch
---

`MergeCommand.setCompatibility("2.43" | "2.56")` chooses which git's behaviour the merge follows (the `core.commentChar=auto` warning, merge-ort's messages under `merge.verbosity`); default the hook runner's. `git pull` passes its own compatibility to the merge it runs, as it already did to its rebase.

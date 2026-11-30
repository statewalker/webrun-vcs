---
"@statewalker/vcs-commands": patch
---

`git rebase` follows native git in four more places. `--abort` with no rebase in progress is refused with `fatal: No rebase in progress?` (exit 128) instead of reporting an abort. A commit message edited in a rebase resolves `core.commentChar=auto` from the editor's text, as `git commit` does, so a squash chain's `#` lines survive when git picks another comment char. Under 2.5x compatibility, a pick that stops on a merge-ort conflict writes `rebase-merge/message` with its `# Conflicts:` list, and `--continue` hands that list to the editor. Under 2.43 compatibility, `--rebase-merges` labels a merged branch by its merge message, not by the branch decorating it. A stopped pick's `Conflicts:` list, in MERGE_MSG and `rebase-merge/message`, is commented with `core.commentChar`/`core.commentString`.

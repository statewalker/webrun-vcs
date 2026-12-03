---
"@statewalker/vcs-commands": patch
---

Add a hunk dependency map and `absorb`, which git lacks. `git.hunkDependencies()` maps each uncommitted hunk (worktree, index or a tree against a branch tip) to the commits of `base..tip` whose lines it touches, after GitButler's `but-hunk-dependency`: the commits `git blame` names for the lines a hunk removes. `git.absorb()` folds each hunk with exactly one dependency into that commit, as `git commit --fixup` plus `git rebase -i --autosquash` would, through an in-memory merge-ort replay, and moves the branches on the range in one ref transaction; hunks with no dependency, several, or a merge after their commit stay uncommitted and are reported.

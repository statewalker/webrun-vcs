---
"@statewalker/vcs-working-tree": minor
"@statewalker/vcs-store-files": patch
"@statewalker/vcs-commands": patch
---

A corrupt index no longer fails the opening of a repository (statewalker/webrun-vcs#803): as git, only the commands reading the index die (`fatal: .git/index: index file smaller than expected`, exit 128), while `log`, `rev-parse` and the like work. A working copy keeps the read error the way a bare repository's admin did (`deferIndexReadError`, new in `@statewalker/vcs-working-tree`), and a repository git's setup finds no worktree for (a directory inside a non-bare `.git`, `GIT_IMPLICIT_WORK_TREE=0`) opens without a working copy whatever `core.bare` says. `setupGitDirectory` now gives `gitDirName`/`indexFileName` for worktrees too, as git's setup spells the git directory.

---
"@statewalker/vcs-commands": patch
---

rename and copy detection dies as git's `diff_populate_filespec` (`fatal: unable to read <id>`, exit 128) on a blob it must compare but the repository lacks, where it scored it as empty; the plumbing diffs take `-l<n>` (`DiffPlumbingCommand.setRenameLimit`, `DiffTextOptions.renameLimit`), `diff-tree <commit>` too. Found by JGit's RenameDetectorTest, ported as native `git diff-tree` twins (statewalker/webrun-vcs#714)

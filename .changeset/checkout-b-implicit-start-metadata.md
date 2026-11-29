---
"@statewalker/vcs-commands": patch
---

`checkout -b <new>` without a start point gives a long-running filter no `ref=` (git's `switch_branches` names the target `HEAD` without `setup_branch_path`), while `checkout -b <new> HEAD` still sends HEAD's branch; files a switch writes back into a sparse checkout now carry the switch's `treeish=` (and `ref=`) as git's `check_updates` gives every write.

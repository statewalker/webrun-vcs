---
"@statewalker/vcs-commands": patch
---

Long-running filter processes (`filter.<driver>.process`) now get native git's checkout metadata in two more places. `checkout --orphan <new> <start-point>` sends `ref=` and `treeish=` for the start point it checks out. Files coming back into a sparse checkout carry the metadata of the operation that writes them, as git's `check_updates` gives it: a fast-forward merge (`treeish=`), and `reset --hard` (`ref=` for a name under `refs/`, `treeish=`). merge-ort merges, `read-tree -mu` and `stash apply` send none, as in git.

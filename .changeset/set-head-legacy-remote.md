---
"@statewalker/vcs-commands": patch
---

`git remote set-head` reads a remote defined only by `.git/remotes/<name>` or `.git/branches/<name>`, as git's `remote_get`: `-a` asks that remote, and git 2.5x's deprecation warning (every mode; 2.43 none) comes first in `getWarnings()`.

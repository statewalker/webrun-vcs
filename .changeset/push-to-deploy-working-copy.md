---
"@statewalker/vcs-commands": minor
---

`pushToDeployWorkingCopy(workingCopy, newOid)`: receive-pack.c's `push_to_deploy` for one working copy, the `receive.denyCurrentBranch=updateInstead` worktree update (refused with git's "Working directory has unstaged changes" / "staged changes" while the working tree has changes, else `read-tree -u -m` of the pushed commit). A server holding a working copy without linked worktrees (a browser window serving its repository to a peer, `Git.init()` over a FilesApi) hands it to `ReceivePackConfig.updateWorktree` (`ServedRepository.settings.updateWorktree`); `pushToDeploy` over linked worktrees runs it too (statewalker/webrun-vcs#921).

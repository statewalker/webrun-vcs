---
"@statewalker/vcs-transport": patch
"@statewalker/vcs-commands": patch
---

`ext::` commands get git's `GIT_DIR` and working directory (statewalker/webrun-vcs#642): `GitConnectRequest.localRepository` (`LocalRepositoryContext`) carries them from the transport commands (`HookSession.helperRepository`: `.git` from the worktree top, `.` when bare, a linked worktree's real git directory; the worktree top as cwd; a clone the new git directory and no cwd), and the ext connector hands them to the host as `ExtCommand.env.GIT_DIR` and `ExtCommand.cwd`, so relative paths and `$GIT_DIR` in the command resolve as with native git.

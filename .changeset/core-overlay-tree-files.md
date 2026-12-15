---
"@statewalker/vcs-core": minor
---

`createOverlayTreeFilesApi(history, { tree })` (vcs-core, statewalker/webrun-vcs#886): the writable twin of `createTreeFilesApi`. Writes, appends, removals, moves and copies stay in an overlay over the tree, read through as one FilesApi, and `commit()` stores them through `editTree` (only the trees on changed paths) and returns the new tree id, which becomes the base. No index, no worktree: the tree equals `git add -A && git write-tree` after the same operations on a checkout. `editTree` also takes a `recursive` removal (`git rm -r --cached`).

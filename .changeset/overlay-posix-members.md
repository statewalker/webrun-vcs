---
"@statewalker/vcs-core": minor
---

`createOverlayTreeFilesApi` is now a `PosixFilesApi`: `chmod` (100755 or 100644, as git's
`ce_permissions`), `symlink` (a 120000 entry), `lstat` (with the entry's git mode), `readlink`
and `listKinds`. A write over a symbolic link replaces it with a regular file, and a path beneath
a link is refused with `BeyondSymlinkError`. After the same edits, `commit()` gives the tree id
native `git add -A && git write-tree` gives (statewalker/webrun-vcs#852).

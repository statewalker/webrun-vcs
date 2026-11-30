---
"@statewalker/vcs-core": minor
---

`createTreeFilesApi(history, { tree })`: a read-only, pinned `PosixFilesApi` over a git tree (a tree, commit or annotated tag id, or a ref name): `list` (recursive too), `listKinds`, `stats`, `lstat`, `exists`, ranged `read` that stops pulling the blob at the range's end, `readlink`; symlinks as links, gitlinks as empty directories with mode 160000, `lastModified` from the committer time; listing a partial clone fetches nothing. Writes reject with `ReadOnlyFilesError` (`EROFS`), a source naming no tree with `TreeSourceError` (statewalker/webrun-vcs#276)

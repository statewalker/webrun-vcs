# Security properties

This page lists the security properties of webrun-vcs features that read or build repository
content without a checkout. Each row names the threat, the property that answers it and the test
that checks it. Transports and served repositories have their own notes in
[`packages/vcs-transport/docs/transports.md`](../packages/vcs-transport/docs/transports.md)
("Security notes").

| Feature | Threat | Property | Checked by |
|---|---|---|---|
| Writable tree view (`createOverlayTreeFilesApi`, vcs-core) | A path written beneath a symbolic link of the tree lands outside the directory the caller meant, as a write through the link would on a filesystem | Every operation on a path beneath a link is refused with `BeyondSymlinkError`, and `exists` answers false; a write over a link replaces the link and never writes through it | `packages/vcs-core/tests/history/tree-files/overlay-tree-files-api.git.test.ts` ("refuses paths beneath a symbolic link") |
| Writable tree view | Editing a tree changes refs, the index or the worktree behind the caller's back | `commit()` only adds objects: the git directory is otherwise unchanged | `packages/vcs-store-files/tests/overlay-tree-files-api-native.git.test.ts` |

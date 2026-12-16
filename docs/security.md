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
| Images (`readImage`, `composeImage`, vcs-images) | A tampered or swapped manifest mounts files other than the published layers | An image is read by commit id; `readImage` refuses an unknown `schemaVersion`, a manifest whose layers are not the commit's parents in order, a layer whose tree is not the manifest's or whose recorded inputs differ, and a tree holding anything besides `image.json`; every object is addressed by its hash | `packages/vcs-images/tests/images.test.ts` ("refuses images that are not what their manifest says") |
| Images | A layer's name does not match how it was built | The ref `refs/layers/sha256-<hex>` is the SHA-256 of the inputs record paragraph alone; `readLayer` refuses a record that no longer hashes to its `Layer-Inputs` trailer | `packages/vcs-images/tests/layer-message.test.ts` |
| Images | A layer hides content with entries that are not OCI whiteouts (a non-empty `.wh.` file, a link or an executable under a reserved name) | `writeLayer` refuses any `.wh.` name that is not an empty regular file | `packages/vcs-images/tests/images-native.test.ts` ("refuses a reserved .wh. name") |
| Images | A composed image is written through, changing what other sessions mount | The composed `PosixFilesApi` refuses every write with `EROFS`, and paths beneath its symbolic links with `BeyondSymlinkError` | `packages/vcs-images/tests/images.test.ts` ("composes a read-only PosixFilesApi") |

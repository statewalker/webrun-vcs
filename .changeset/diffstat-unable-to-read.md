---
"@statewalker/vcs-core": patch
"@statewalker/vcs-commands": patch
---

`probeBlob` throws `BlobNotFoundError` (carrying the id) for a blob it cannot read, and so does a diff side's read (`blobSide`, which a `diff` attribute reaches without a probe) instead of reading it as empty, and `DiffCommand.callDiffstat` (`git add -i`'s file lists) turns it into git's death, `fatal: unable to read <id>` (exit 128), as `diff_populate_filespec` dies; it still prefetches nothing, reading and lazily fetching each blob on its own as git's callback consumer does (statewalker/webrun-vcs#822).

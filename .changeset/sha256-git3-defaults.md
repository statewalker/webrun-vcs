---
"@statewalker/vcs-commands": patch
---

SHA-256 gaps found by running the git 3.0 twins on git 3.0's own default hash (statewalker/webrun-vcs#906). The reference-transaction hook writes the repository's null id for a side with no id (64 zeros in a SHA-256 repository: a deletion of a missing ref, a new symbolic ref), as git does: `refTransactionHookOf` takes the repository's `objectFormat`, which commands and the local receive side pass. A submodule whose repository is of another hash than the host's default is cloned in the remote's hash, as git's clone initializes it (`CloneCommand.setReopener`, which submodule clones pass), instead of failing with `cannot clone a sha256 repository into this sha1 repository`.

---
"@statewalker/vcs-core": patch
---

upload-pack serves the empty tree it does not store, as git's pack-objects reads it from its cached objects: a want of it (a git 2.43 client following a remote tag of the empty tree) and a commit naming it (`git commit-tree 4b825dc…`) are packed with a zero-length tree entry instead of failing with `MissingObjectError`. New `withCachedEmptyTree` in `pack/`.

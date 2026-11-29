---
"@statewalker/vcs-store-files": patch
"@statewalker/vcs-commands": patch
---

A packed-refs file whose last line has no newline is refused as git refuses it (packed-backend.c `verify_buffer_safe`): every packed-refs read of the files ref store (listings, lookups, batches, `packRefs`) throws `PackedRefsUnterminatedLineError` instead of reading the line as a ref, and commands die with git's `fatal: unterminated line in .git/packed-refs: <line>` (exit 128; `./packed-refs` in a bare repository, the common directory's absolute path from a linked worktree), leaving the file unchanged.

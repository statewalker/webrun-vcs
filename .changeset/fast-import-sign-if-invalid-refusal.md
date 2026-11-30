---
"@statewalker/vcs-commands": patch
---

fast-import's `--signed-commits=sign-if-invalid` dies on a commit signed only in the other hash's header instead of signing an empty payload; marks, signing and submodule options apply in the order given (as git's argv), a bare `sign-if-invalid` keeps the key an earlier `sign-if-invalid=<keyid>` named, and the invalid-signature warning finds the subject with git's `isspace` and shows control characters as `?`.

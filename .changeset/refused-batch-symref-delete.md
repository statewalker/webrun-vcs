---
"@statewalker/vcs-store-files": patch
---

A ref batch refused while preparing now tells the reference-transaction hook's nested packed-refs `aborted` call what git queued for a deletion through a symbolic ref: never the symref itself (split_symref_update makes its update log-only), and its referent last, only when the refusal comes after every update was locked.

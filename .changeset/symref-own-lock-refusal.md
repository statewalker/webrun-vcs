---
"@statewalker/vcs-store-files": patch
---

A files-store batch refused on a held lock tells the reference-transaction hook the deletions git queued before that lock, as git's `files_transaction_prepare` takes them: a symbolic ref's own lock at its update's index, a referent's at its appended slot after every command. The refusal names the update as asked.

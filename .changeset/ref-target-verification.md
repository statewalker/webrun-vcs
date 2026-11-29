---
"@statewalker/vcs-commands": patch
"@statewalker/vcs-transport": patch
---

Refs are no longer written to objects the repository lacks, nor non-commits to branches, where git refuses them. git 2.5x checks in refs.c's `ref_transaction_update`, git 2.43 in `write_ref_to_lockfile`. The new vcs-commands helper `verifyRefTargets`/`verifyRefTarget` gives git's words for each version: `trying to write ref '<ref>' with nonexistent object <id>`, and `trying to write non-commit object <id> to branch '<ref>'` (`HEAD` counts as a branch). 2.5x checks the name as asked, when the update is queued; 2.43 checks the ref written, while preparing, behind `cannot update ref '<ref>': `.

`git fetch` now uses it through vcs-transport's new `FetchClientOptions.verifyRefTarget`/`verifyRefTargetAt`. A refused ref reads `! ... (unable to update local ref)` and fetch exits 1. Its `error:` line is placed per version and appears in the new `FetchResult.refErrors`:

- **2.5x:** the error line comes first, and the fetch ends as for a refused update (no tag backfill, summary column unpadded; `--atomic` writes nothing).
- **2.43:** the error line comes right before the ref's own line, and the fetch goes on. With `--atomic` the transaction fails after the ref lines, with exit 254 (`FetchResult.exitCode`).

`remote rename` and clone's initial transaction stay unverified, as in git's `REF_SKIP_OID_VERIFICATION`.

---
"@statewalker/vcs-core": minor
"@statewalker/vcs-store-files": patch
"@statewalker/vcs-commands": patch
---

Ref batches read HEAD one level, as git's ref transactions do (statewalker/webrun-vcs#801). `planRefBatch` records HEAD's log-only update (split_head_update) only for an update of HEAD's immediate referent not reached through HEAD: with HEAD naming a symbolic ref (`HEAD -> symm -> master`), an update of master no longer writes a HEAD reflog line nor takes HEAD's lock, and an update of symm splits HEAD before symm's lock; a symbolic ref naming HEAD (`x -> HEAD -> master`) reaches HEAD as a level of its chain. New on `PlannedRefUpdate`: `chain` (the symbolic refs as read), `headSplit` and `headLogOld`; on `RefTransactionUpdate`: `headSplit`. New vcs-core helpers `gitTransactionOrder`, `headSplitLevel`, `transactionUpdateLevels` and `reflogAlsoOldId`. The files store's held-lock positions and packed deletions, and git 2.43's reference-transaction hook lines, follow git's transaction order from them; the files store writes HEAD's split line at a symbolic level with git 2.5x's old id (the command's, else the null id). A symbolic root ref written through (`ORIG_HEAD -> symm -> master`) splits HEAD the same way over its whole chain, and the files store logs every symbolic level on the way, as git's split_symref_update does.

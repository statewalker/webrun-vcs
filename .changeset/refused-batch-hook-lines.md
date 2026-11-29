---
"@statewalker/vcs-store-files": patch
---

The files ref store tells the reference-transaction hook of a batch git refuses while preparing it what each git version tells: a symbolic root ref written through (`ORIG_HEAD` naming a branch) is named as asked in `preparing`, and the nested packed-refs transaction aborted holds the deletions git had queued, which depends on where git finds the refusal: while locking (an old-value mismatch, a conflict with a loose ref, a new ref's parent created after it) or, in git 2.5x, only after every update is locked (a conflict with a packed ref or between two new refs, the parent first: every deletion), where 2.43 found it while locking.

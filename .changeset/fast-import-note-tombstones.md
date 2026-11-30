---
"@statewalker/vcs-commands": patch
---

fast-import keeps a removed tree entry as a tombstone until the tree is stored, as fast-import.c does: a later set of the name revives it in place, and a notes re-fan no longer visits (and counts) a note moved into such a revived slot, so later note trees and commit ids match native git.

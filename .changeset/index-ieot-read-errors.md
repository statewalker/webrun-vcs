---
"@statewalker/vcs-working-tree": patch
"@statewalker/vcs-store-files": patch
"@statewalker/vcs-commands": patch
---

Index reads print git's `error: invalid IEOT version <n>` / `invalid number of IEOT entries 0` for a garbled IEOT under `index.threads` (status, ls-files, add, update-index), and a bad `index.threads` dies on index reads and writes, a bad `index.recordOffsetTable` / `index.recordEndOfIndexEntries` on writes, with git's lines and exit 128.

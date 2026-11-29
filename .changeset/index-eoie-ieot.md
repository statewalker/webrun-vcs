---
"@statewalker/vcs-working-tree": minor
"@statewalker/vcs-commands": minor
---

Index writes add the EOIE (end of index entries) and IEOT (index entry offset table) extensions as git's `do_write_index` does under `index.recordEndOfIndexEntries`, `index.recordOffsetTable` and `index.threads`: IEOT first, EOIE last, in whole, sparse and split indexes and new shared indexes, SHA-256 included. `indexOffsetExtensionsOf` and the encoders' `offsetExtensions` option are new; `IndexSettings` carries the three settings (`indexOffsetSettingsOf`).

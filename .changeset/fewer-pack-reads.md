---
"@statewalker/vcs-core": minor
"@statewalker/vcs-transport": minor
"@statewalker/vcs-store-files": patch
"@statewalker/vcs-commands": patch
---

Bundles and other packs are made and imported with far fewer reads of the stored pack, which matters
where the storage unpacks a block for each read. An export copies entries in the order the pack holds
them, each once, after one read that keeps the headers, commits and trees within the pack window
budget (`PackSet.preload`, `PackSet.locate`, `WritePackOptions.storedOrder`,
`PackedEntry.raw({ singlePass })`). An import indexes the pack while it is stored and resolves most
deltas as they arrive. `ReceivedPack`, given to `importPack` and then to `connectivityErrors`, answers
the connectivity check of a self-contained pack without walking it; a fetch of a bundle or into an
empty repository uses it. Looking up many refs reads `packed-refs` once.

---
"@statewalker/vcs-core": minor
"@statewalker/vcs-store-files": minor
"@statewalker/vcs-commands": minor
---

`git repack --write-midx=incremental` (git 2.55+): `RepackCommand.setWriteMidx("incremental")` rebuilds the incremental multi-pack-index chain as repack-midx.c does (a new layer appended without `--geometric`; with it, only the tip layer's packs take part in the progression once the layer has `repack.midxNewLayerThreshold` packs, and layers are compacted by `repack.midxSplitFactor`), keeps the packs the chain names under `-a -d`, and never clears the chain when removing packs. Bad `repack.midxSplitFactor`/`repack.midxNewLayerThreshold` values and unknown `--write-midx` values die with git's lines. `RepackCommand.setCompatibility("2.57")` follows git master, whose new layer also takes the packs its bitmap needs. New in vcs-store-files: `multiPackIndexCompact` (`git multi-pack-index compact`), `writeIncrementalMidx`, and `multiPackIndexWrite`'s `base`/`writeChainFile` (`--base`, `--no-write-chain-file`); vcs-core's `encodeMultiPackIndex` takes `compact`. A repack with `--write-midx` and nothing new to pack still writes its midx, as git does.

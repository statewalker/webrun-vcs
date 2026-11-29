---
"@statewalker/vcs-core": patch
"@statewalker/vcs-store-files": patch
"@statewalker/vcs-commands": patch
---

repack and gc follow git on `repack.midx*` settings and cruft packs in a non-geometric `--write-midx`:
- `git gc` dies as git 2.55+'s repack child does on `repack.midxSplitFactor` below 2, `repack.midxNewLayerThreshold` below 1, or a value that is no number (`in file <f>` named).
- A non-geometric `repack --write-midx` leaves the cruft packs out under `repack.midxMustContainCruft=false` (2.5x). Under `setCompatibility("2.57")` (git master) it keeps them when kept packs exist or when the repack is an incremental one.
- A midx write that fails (a bitmap it cannot close) stops the repack before `-d`, with git's lines and exit 255 (`RepackMidxError`).
- A multi-pack bitmap selects only the commits the ref walk lists (`onlyListedCommits`), as git's `find_commits_for_midx_bitmap` does.
- Incremental multi-pack-index layers written with a bitmap (`multi-pack-index write --incremental --bitmap`, `compact --bitmap`, `repack --write-midx=incremental --write-bitmap-index`) get git's `multi-pack-index.d/multi-pack-index-<hash>.bitmap`, byte for byte (`writePackBitmap({ base })`, `multiPackIndexLayerBitmap`). `compact` writes the hash cache only when `pack.writeBitmapHashCache` says true, as git does.

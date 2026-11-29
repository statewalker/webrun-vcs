---
"@statewalker/vcs-core": patch
"@statewalker/vcs-store-files": patch
"@statewalker/vcs-commands": patch
---

`git repack --max-pack-size` and `pack.packSizeLimit`: `writePackSplit` splits pack-objects' output as git's write_one does, and every repack run (main, promisor, filtered, geometric, cruft) honours the limit; geometric repacks list each pack's objects in pack order, as `--stdin-packs` does.

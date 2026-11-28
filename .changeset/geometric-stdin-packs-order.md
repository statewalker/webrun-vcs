---
"@statewalker/vcs-store-files": patch
---

`repack --geometric` lists the rolled-up packs' objects in git's `--stdin-packs` order: packs by base name, then by mtime in whole seconds, newest first (read_packs_list_from_stdin), so packs of one second keep their names' order and the delta search breaks its ties as git does.

---
"@statewalker/vcs-store-files": patch
---

repack: a pack written under the name of one already there loses every optional file the run did not write (`.mtimes`, `.promisor`, `.bitmap`, `.rev`), in the non-geometric and cruft paths too, as git's `generated_pack_install` (`removeUnwrittenPackFiles`).

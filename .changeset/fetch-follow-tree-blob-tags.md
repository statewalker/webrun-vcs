---
"@statewalker/vcs-transport": patch
"@statewalker/vcs-commands": patch
---

fetch auto-follows lightweight tags of trees and blobs present after the fetch, as git's `find_non_local_tags`/`backfill_tags`; a tag of the empty tree counts as here before the fetch under git 2.43 compatibility only (statewalker/webrun-vcs#682)

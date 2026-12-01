---
"@statewalker/vcs-transport": patch
"@statewalker/vcs-commands": patch
---

`git fetch --dry-run` prints a tag a refspec fetched under its own name a second time, as git's `backfill_tags` finds it again when no update was queued (statewalker/webrun-vcs#724). `FetchClientResult.refoundTags` carries those tags' updates. A tag auto-followed while a refspec mapped its remote ref to another name (`refs/tags/t:refs/tags/other`) is now printed with the not-for-merge refs, in git's order.

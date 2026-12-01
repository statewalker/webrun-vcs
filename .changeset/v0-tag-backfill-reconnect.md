---
"@statewalker/vcs-transport": patch
"@statewalker/vcs-commands": patch
---

A tag backfill over a stateful protocol v0 connection (git://, ssh://, local paths, `ext::`) fetches the tags whose objects did not come with the first pack over a new connection, as git's `backfill_tags` does, instead of leaving them out (statewalker/webrun-vcs#732). New `FetchClientOptions.reconnect`, which `FetchCommand` supplies. `FetchClientResult.backfilledTags` is now in name order.

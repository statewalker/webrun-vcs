---
"@statewalker/vcs-commands": minor
"@statewalker/vcs-transport": patch
---

upload-pack of a partial clone handles an absent promisor object as git's does. By default (git's upload-pack sets `GIT_NO_LAZY_FETCH=1`) the pack fails with pack-objects' lines, `warning: lazy fetching disabled; some objects may not be available` and `fatal: could not fetch <id> from promisor remote`, and the local transport then prints upload-pack's own lines as git's does. Lazy fetching is an explicit opt-in: `servedRepositoryOf(opened, { lazyFetch: { transports } })` for a served repository (never read from its config), and the client's `GIT_NO_LAZY_FETCH=0` for a local remote's in-process upload-pack, which then fetches through the client's transports. The fetch never carries static credentials or headers, since the promisor URLs are the served repository's configuration. New exports: `ServedLazyFetchOptions`, `withServedLazyFetch`, `localLazyFetchOf`.

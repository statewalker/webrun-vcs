---
"@statewalker/vcs-commands": minor
"@statewalker/vcs-transport": minor
"@statewalker/vcs-core": minor
---

upload-pack of a partial clone handles an absent promisor object as git's does. By default (git's upload-pack sets `GIT_NO_LAZY_FETCH=1`) the pack fails with pack-objects' lines, `warning: lazy fetching disabled; some objects may not be available` and `fatal: could not fetch <id> from promisor remote`, and the local transport then prints upload-pack's own lines as git's does. Lazy fetching is an explicit opt-in: `servedRepositoryOf(opened, { lazyFetch: { transports } })` for a served repository (never read from its config), and the client's `GIT_NO_LAZY_FETCH=0` for a local remote's in-process upload-pack, which then fetches through the client's transports. The fetch never carries static credentials or headers, since the promisor URLs are the served repository's configuration. Upload-pack reads a view of its own (`uploadPackHistory`), so the store's promisor, its fetcher and receive-pack's reads are never touched. New exports: `ServedLazyFetchOptions`, `uploadPackHistory` and `localLazyFetchOf` (vcs-commands), `historyWithPromisorFetcher` and `promisorWithFetcher` (vcs-core), and `ServedRepository.uploadPackRepository` (vcs-transport), the facade upload-pack reads instead of `repository`.

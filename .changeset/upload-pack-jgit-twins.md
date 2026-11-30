---
"@statewalker/vcs-transport": patch
"@statewalker/vcs-commands": patch
---

upload-pack answers as git's on the points JGit's UploadPackTest, re-ported as native twins, found (statewalker/webrun-vcs#713): the v0 advertisement in `send_ref`'s order with `side-band`, `object-format=` and `agent=` (`no-done` only over stateless RPC), plain `side-band` packs; wants read after an advertisement of no ref, where only a hidden ref's own tip passes the `allow-*-sha1-in-want` checks; `ls-refs` dying on an unknown argument; v2's `shallow-info` header written before a `--shallow-since`/`--shallow-exclude` selecting nothing dies; an unshallowed commit counted as had, not packed again; `wanted-refs` in git 2.45+'s strmap order. Served under git 2.43 compatibility, `servedRepositoryOf` advertises a bare `object-info`, takes a `packfile-uris` argument without `uploadpack.blobPackfileUri` and lists `wanted-refs` in request order (`uploadPackBefore245`)

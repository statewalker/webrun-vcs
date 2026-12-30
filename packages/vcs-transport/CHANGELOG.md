# @statewalker/vcs-transport

## 0.23.0

### Minor Changes

- 4a35635: Bundles and other packs are made and imported with far fewer reads of the stored pack, which matters
  where the storage unpacks a block for each read. An export copies entries in the order the pack holds
  them, each once, after one read that keeps the headers, commits and trees within the pack window
  budget (`PackSet.preload`, `PackSet.locate`, `WritePackOptions.storedOrder`,
  `PackedEntry.raw({ singlePass })`). An import indexes the pack while it is stored and resolves most
  deltas as they arrive. `ReceivedPack`, given to `importPack` and then to `connectivityErrors`, answers
  the connectivity check of a self-contained pack without walking it; a fetch of a bundle or into an
  empty repository uses it. Looking up many refs reads `packed-refs` once.

### Patch Changes

- Updated dependencies [fefbd24]
- Updated dependencies [4a35635]
  - @statewalker/vcs-core@0.20.0

## 0.22.4

### Patch Changes

- bcf0ea3: The HTTP handler factories (`createHttpHandler`, `createFetchHandler`, `createGitHttpServer`) take an explicit `capabilities` list for v0 upload-pack and advertise it as given. Without one they derive the list per repository, as before. Receive-pack keeps its own capabilities: before this fix, a `capabilities` passed through the factories at runtime also replaced receive-pack's, which lost `report-status` (statewalker/webrun-vcs#985).

## 0.22.3

### Patch Changes

- 4d46467: The HTTP handler factories take every server option (statewalker/webrun-vcs#981). `HttpHandlerOptions` (`createHttpHandler`, `createFetchHandler`) is now `HttpHandlerServerOptions` (every `HttpServerOptions` field but the per-repository `capabilities`) plus `resolveRepository` and `logger`, and `GitHttpServerOptions` extends it. So `keepAliveMs`, `uploadPackRequestPolicy`, `namespace`, and, through `createGitHttpServer`, `memory`, `allowRefInWant`, `allowSidebandAll`, `blobPackfileUris`, `bundleUris`, `advertiseSID`/`sessionId`, `promisorRemoteInfo`, `packObjectsHook` and the rest now reach every request instead of being dropped.
- a735902: `createHttpHandler` (so `createFetchHandler` too) and `createGitHttpServer` take `uploadPackFilter` and forward it to upload-pack, as `handleUploadPack*` take it: a server made with `{ uploadPackFilter: { allowFilter: true } }` advertises `filter` and serves `filter blob:none` without blobs. Before, the option could not be passed and every blob was sent (statewalker/webrun-vcs#973).

## 0.22.2

### Patch Changes

- 5a70659: Served packs can be written under the host's `MemoryProfile` (statewalker/webrun-vcs#976): `createRepositoryFacade({ history, memory })` applies it to every pack the facade exports, `HttpServerOptions.memory` (and `createHttpHandler({ memory })`) to every upload-pack pack over v0/v1 and v2, and `ExportPackOptions.memory` to one export, winning over the facade's. Forward a backend's own with `memory: backend.memory`. Without one, nothing changes.
- Updated dependencies [28ca672]
  - @statewalker/vcs-core@0.19.2

## 0.22.1

### Patch Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-core ^0.19.0 -> ^0.19.1

## 0.22.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-core crosses a breaking line
  - @statewalker/vcs-utils crosses a breaking line

### Patch Changes

- Updated dependencies [44de5aa]
- Updated dependencies [2cd07f9]
- Updated dependencies [da81b72]
  - @statewalker/vcs-core@0.19.0
  - @statewalker/vcs-utils@0.15.0

## 0.21.0

### Minor Changes

- db62012: **vcs-transport:** `createGitHttpPassThrough` is a same-origin front for git smart-HTTP servers that send no CORS headers (GitHub, GitLab, `git http-backend`): a `(request: Request) => Promise<Response>` for the page's own server (an edge Worker, Deno, Bun or a Node adapter; not a Service Worker, whose `fetch` is CORS-bound) that forwards only git's four smart-HTTP requests to an explicit list of upstreams, with `Git-Protocol`, `Content-Type`, `Content-Encoding` and `Authorization`, never cookies, and refuses every other target (no open proxy) and every redirect to another host. `allowOrigins` lets a front on another origin answer CORS preflights. The transports guide explains the recipe (statewalker/webrun-vcs#949).

## 0.20.1

### Patch Changes

- 8738b0e: README: document the batch-11 features (repository events with ref updates and index paths, streaming smudge and archives, `pushToDeployWorkingCopy`/`updateWorktree`, `Git.init()`'s config on a FilesApi, ref batch id width, gc speed-ups, the vcs-meta API and commands) (statewalker/webrun-vcs#915).
- 4b69216: README: document the 0.18/0.20 features (`diffTrees`, `editTree`, `Blobs.read` ranges, `createOverlayTreeFilesApi`, bulk check-in, `needsAutoGc`/`maybeAutoGc`, SQL small-blob compression and `compact()`, `KvGcStrategy`, incremental staging, LFS `put` without an oid, `git init`'s SHA-256 default under `breakingChanges`) and fix examples that no longer matched the code (statewalker/webrun-vcs#915).
- Updated dependencies [8738b0e]
- Updated dependencies [4b69216]
- Updated dependencies [3637657]
- Updated dependencies [83b2718]
  - @statewalker/vcs-core@0.18.1
  - @statewalker/vcs-utils@0.14.1

## 0.20.0

### Minor Changes

- Release of the changes since the last published version:
  
  - files changed: README.md
  - @statewalker/vcs-core crosses a breaking line

### Patch Changes

- Updated dependencies [ee7d97d]
- Updated dependencies [4fd6294]
- Updated dependencies [7a506f2]
- Updated dependencies [89fce3f]
  - @statewalker/vcs-core@0.18.0

## 0.19.0

### Minor Changes

- 3f19842: `ReplayCommand.setConflicts("keep")`: a conflicting pick is written as a GitButler conflicted commit (the `gitbutler-conflicted` header, the `[conflict] ` prefix and `GitButler-Conflict` trailer, the auto-resolved tree with `.conflict-side-0`, `.conflict-side-1`, `.conflict-base-0`, `.auto-resolution` and `.conflict-files`) and the replay goes on; `git.conflictResolve()` lists and resolves such a commit's paths without a checkout and replays its descendants; `push()` refuses to send a conflicted commit unless `setAllowConflicted(true)`. send-pack's `prePush` callback now also receives the remote's advertised refs (statewalker/webrun-vcs#853).

### Patch Changes

- 9a41021: API typing and comment cleanups (statewalker/webrun-vcs#813):
  
  - `createHistory(type, config)` is typed per backend: the new `HistoryBackendConfigs` map gives each type its config (`"git-files"`: `GitFilesBackendConfig`, `"memory"`: `MemoryBackendConfig`), and `@statewalker/vcs-store-sql` adds `sql: SQLStorageBackendConfig` by module augmentation. `createHistory("sql", { db })` now typechecks, while another backend's config or an unknown key is a type error. `HistoryBackendType` is the map's keys, and `registerHistoryBackendFactory(type, factory)` hands the factory that type's config (`HistoryBackendFactoryFunction`). vcs-core's `SQLBackendConfig` (`connectionString`, which no backend read) is removed, and so is `"kv"`, which no backend registers. An unregistered type still fails at run time with `Unknown history backend type`.
  - `WebSocketLikeEvent` gains `type`, so the `ws` package's `WebSocket` fits `WebSocketLike` (`serveGitOverWebSocket`, `webSocketDuplex`, `createWebSocketConnector({ createWebSocket })`) without a cast.
  - `TransportCommand.setProgressMonitor(cb)` is deprecated: it is accepted and ignored, as it already was in effect. Use `setProgress(monitor)`. The dead protected `progressCallback` field, `getTransportOptions()` and the internal `TransportOptions` type are gone (a breaking change for subclasses that read them), and child commands no longer receive the callback.
  - Doc comments corrected: the working-copy config evaluates `includeIf.hasconfig:remote.*.url:`, and `FsckCommand` verifies reverse indexes and the commit-graphs of alternates.
- 5c6fcdb: receive-pack decides each command's connectivity as git's `set_connectivity_errors`: after a failed combined check every command is checked alone, and the leading tips a promisor pack holds are left out of the walk as `check_connected` does.
- 2612cb0: receive-pack's (and fetch's) connectivity check reads absent objects as rev-list does: an absent tree or blob the trees of the edge commits name counts as present (`mark_edges_uninteresting`), and in a repository with a promisor remote an absent promisor object is not followed (`--exclude-promisor-objects`, `RepositoryFacade.isPromisorObject`), so a push into a partial clone is accepted without a lazy fetch (statewalker/webrun-vcs#783).
- 37c1514: receive-pack's connectivity check skips what git's `check_connected` never looks at: in a repository with a promisor remote an object a promisor pack holds is uninteresting from the start (`RepositoryFacade.isInPromisorPack`), so a push whose every tip a promisor pack holds needs no walk (`check_connected_promisor`) and a new commit on a promisor-pack commit is not walked into its history; the trees of commits found reachable from the refs late (`limit_list`) count as edges, painted as git's revision walk paints them (statewalker/webrun-vcs#819). `ObjectPromisor.promisorPackObjects` lists the promisor packs' ids from their indexes alone, inflating no object.
- 7f0f6ae: Ref names that are not UTF-8 keep their bytes on the wire: pkt-line payloads (advertisements, `ls-refs` answers, `symref` targets, `want-ref`, push commands, report-status, push certificates, the dumb protocol's `info/refs` and `HEAD`) decode with `decodeGitPath` and encode with `encodeGitPath` instead of `TextDecoder`/`TextEncoder`, so a ref such as `refs/heads/caf\xe9` is listed, fetched, cloned and pushed under its own name, client and server alike (statewalker/webrun-vcs#780). New helpers `pktText`/`pktBytes` in the protocol module.
- 8c94270: The fetch's tag backfill round follows git's `backfill_tags` (statewalker/webrun-vcs#786). It asks for no `include-tag` (v0 and v2, stateful and over smart HTTP), wants each sought tag at the id the round's own listing gives (fetch-pack's `filter_refs`: a tag that moved between the two connections is wanted at its new id, one that went is not wanted), and skips only the tags COMPLETE by the refs stored by then (git 2.5x's one transaction stores none, so a lightweight tag of a fetched commit is wanted too). A stateful v2 connection is reopened for the round, as git closes its builtin transport after each fetch. A sought tag whose object still did not come fails the fetch with rev-list's `fatal: bad object <id>` and `did not send all necessary objects` (new `FetchClientResult.backfillCheckLines`), the first round's refs and FETCH_HEAD lines still written unless `--atomic`, with git 2.43's and 2.5x's line order. v0 requests now carry find_common's capabilities in its order, `deepen-since`/`deepen-not` whenever the server advertises them, and `no-done` over stateless smart HTTP (the exchange then ends at the server's `ready` without a `done`).
- Updated dependencies [9a41021]
- Updated dependencies [2d95729]
- Updated dependencies [360acda]
- Updated dependencies [f38963f]
- Updated dependencies [8286f93]
- Updated dependencies [d32e6d7]
- Updated dependencies [a575eab]
- Updated dependencies [37c1514]
- Updated dependencies [0cda87d]
  - @statewalker/vcs-core@0.17.0
  - @statewalker/vcs-utils@0.14.0

## 0.18.0

### Minor Changes

- 40821f6: upload-pack's progress text follows git's (statewalker/webrun-vcs#774). Side band 2 carries pack-objects' phases as progress.c writes them, in protocol v0 and v2 alike: `Enumerating objects: N, done.`, `Counting objects`/`Compressing objects` per percent change, then `Total N (delta D), reused R (delta RD), pack-reused 0 (from 0)` (no ` (from 0)` under 2.43 compatibility). This replaces the v0 `Sending objects: <bytes>` lines, and v2 used to send no progress. Nothing is sent under `no-progress`. New: vcs-utils `progressText` (a `ProgressMonitor` writing progress.c's text), vcs-core `ExportOptions.progress`/`onEntry`, vcs-transport `ExportPackOptions.onProgressText`/`progressBefore244` and `SendPackStreamOptions.progressText`.

### Patch Changes

- 28ee742: receive-pack's v0 capability line matches git's `show_ref` byte for byte (statewalker/webrun-vcs#764): `report-status report-status-v2 delete-refs side-band-64k quiet atomic ofs-delta`, then `push-cert=<nonce>`, `push-options`, `session-id=<sid>`, and `object-format=<hash> agent=<agent>` always, for SHA-1 repositories too, over git://, smart HTTP and the local transport. `receivePackV0Capabilities` builds the line. `withPushCertCapability` stays exported but no server path uses it.
- Updated dependencies [b3b9899]
- Updated dependencies [40821f6]
  - @statewalker/vcs-core@0.16.0
  - @statewalker/vcs-utils@0.13.0

## 0.17.0

### Minor Changes

- 703f7a0: Fetch and push give the server's side-band messages as git writes them to stderr (statewalker/webrun-vcs#761): `FetchResult.remoteStderr` and `PushResult.remoteStderr` (vcs-commands), `FetchClientResult.remoteStderr` and `PushClientResult.remoteStderr` (vcs-transport) carry sideband.c's `remote: <line>` text (on a thrown error, a band-3 one, `remoteStderrOf(error)` gives it), a line split across packets held until its end, control characters masked under git 2.5x's URL-matched `sideband.allowControlCharacters` and raw under 2.43. Our receive-pack now relays a hook's output as it comes (`ReceivePackHookContext.message` adds no newline, so an unfinished line runs on into the next hook's output) and no longer sends `Checking connectivity` progress, which git shows only after two seconds.

### Patch Changes

- 678e2d9: `git fetch --dry-run` prints a tag a refspec fetched under its own name a second time, as git's `backfill_tags` finds it again when no update was queued (statewalker/webrun-vcs#724). `FetchClientResult.refoundTags` carries those tags' updates. A tag auto-followed while a refspec mapped its remote ref to another name (`refs/tags/t:refs/tags/other`) is now printed with the not-for-merge refs, in git's order.
- 8a3ef54: A tag backfill over a stateful protocol v0 connection (git://, ssh://, local paths, `ext::`) fetches the tags whose objects did not come with the first pack over a new connection, as git's `backfill_tags` does, instead of leaving them out (statewalker/webrun-vcs#732). New `FetchClientOptions.reconnect`, which `FetchCommand` supplies. `FetchClientResult.backfilledTags` is now in name order.
- Updated dependencies
- Updated dependencies
  - @statewalker/vcs-core@0.15.1
  - @statewalker/vcs-utils@0.12.2

## 0.16.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-core crosses a breaking line

### Patch Changes

- 953b50d: a tag backfill round negotiates as git's second fetch-pack: it lists every remote ref again (a new connection's ls-refs without prefixes) and counts as complete the refs stored by then, the first round's under git 2.43's per-ref transactions, only those from before the fetch with one transaction (git 2.51+, `--atomic`) or a dry run (statewalker/webrun-vcs#655)
- 14a30ca: fetch auto-follows lightweight tags of trees and blobs present after the fetch, as git's `find_non_local_tags`/`backfill_tags`; a tag of the empty tree counts as here before the fetch under git 2.43 compatibility only (statewalker/webrun-vcs#682)
- 6fa8486: fetch demotes a merge entry that is no commit to not-for-merge only while FETCH_HEAD is written, as git's `store_updated_refs`: with `--no-write-fetch-head` or `--dry-run` it stays in the first pass (display order, git 2.43's per-ref transactions); every transaction mode now queues the refs in that pass order, git 2.5x's batch and `--atomic` included (statewalker/webrun-vcs#658)
- 4e143be: `SidebandRelay` (vcs-transport) ports git's `demultiplex_sideband` (statewalker/webrun-vcs#709). It writes what a git client prints for the side-band packets it reads:
  - **Band 2:** each line as `remote: <line>` with git's eight-space suffix, a line split across packets held until its end, and a held line written with a newline at the flush.
  - **Band 3:** the server's error as `remote: <message>`.
  - **Refusals:** git's lines for a bad band, an empty packet, or the stream ending inside the side-band.
  
  git 2.5x masks control characters (`^G`, `^?`) and keeps ANSI color sequences unless `sideband.allowControlCharacters` says otherwise, while git 2.43 writes them raw (`compatibility`).
  
  `requestRemoteArchive` now relays through it. An archive stream that ends without its flush, or that holds an empty packet, now ends as git's does: `archive: unexpected disconnect while reading sideband packet` or `archive: protocol error: missing sideband designator`, exit 1. Before, it died with exit 128 or skipped the packet. `RemoteArchiveCommand` passes on the git version and the URL-matched `sideband.allowControlCharacters`.
- efaf86d: upload-pack answers as git's on the points JGit's UploadPackTest, re-ported as native twins, found (statewalker/webrun-vcs#713): the v0 advertisement in `send_ref`'s order with `side-band`, `object-format=` and `agent=` (`no-done` only over stateless RPC), plain `side-band` packs; wants read after an advertisement of no ref, where only a hidden ref's own tip passes the `allow-*-sha1-in-want` checks; `ls-refs` dying on an unknown argument; v2's `shallow-info` header written before a `--shallow-since`/`--shallow-exclude` selecting nothing dies; an unshallowed commit counted as had, not packed again; `wanted-refs` in git 2.45+'s strmap order. Served under git 2.43 compatibility, `servedRepositoryOf` advertises a bare `object-info`, takes a `packfile-uris` argument without `uploadpack.blobPackfileUri` and lists `wanted-refs` in request order (`uploadPackBefore245`)
- 93ddd89: fetch requests and `.promisor` contents follow git in three want-ref corners: a tag of a commit already wanted is still sought by name, a deepening fetch with nothing left lists every ref it passes to fetch-pack in a filtered pack's `.promisor`, and a short `branch.<name>.merge` value matches by `refname_match` (`refs/tags/<v>` too); `refnameMatch` moves to the utils (statewalker/webrun-vcs#675)
- Updated dependencies [1a80819]
- Updated dependencies [692f262]
- Updated dependencies [003dedd]
- Updated dependencies [951ffc2]
- Updated dependencies [62f3296]
- Updated dependencies [da98aad]
  - @statewalker/vcs-utils@0.12.1
  - @statewalker/vcs-core@0.15.0

## 0.15.1

### Patch Changes

- 0296a15: `ext::` commands get git's `GIT_DIR` and working directory (statewalker/webrun-vcs#642): `GitConnectRequest.localRepository` (`LocalRepositoryContext`) carries them from the transport commands (`HookSession.helperRepository`: `.git` from the worktree top, `.` when bare, a linked worktree's real git directory; the worktree top as cwd; a clone the new git directory and no cwd), and the ext connector hands them to the host as `ExtCommand.env.GIT_DIR` and `ExtCommand.cwd`, so relative paths and `$GIT_DIR` in the command resolve as with native git.
- 814cc9d: `ext::` remotes given `--upload-pack`/`--receive-pack` (or `remote.<name>.uploadpack`/`receivepack`) naming another program warn as git's transport-helper does, `warning: setting remote service path not supported by protocol` (statewalker/webrun-vcs#639): the connector tells `GitConnectRequest.onWarning` (also `RemoteSessionOptions.onWarning`), and the line reaches `LsRemoteResult.warnings` (new), `FetchResult.messages`, `CloneResult.messages` and `PushResult.warnings`.
- cecb5ca: `git fetch` under git 2.43 compatibility (one transaction per ref) writes the refs for merge first, then the rest, each group in ref-map order, as 2.43's `store_updated_refs` does in its two passes (`fetchFromConnection`'s new `writeFirst`), so a refusing reference-transaction hook stops at the same ref and leaves the same FETCH_HEAD lines and refs as native git.
- 33d94f1: Refs are no longer written to objects the repository lacks, nor non-commits to branches, where git refuses them. git 2.5x checks in refs.c's `ref_transaction_update`, git 2.43 in `write_ref_to_lockfile`. The new vcs-commands helper `verifyRefTargets`/`verifyRefTarget` gives git's words for each version: `trying to write ref '<ref>' with nonexistent object <id>`, and `trying to write non-commit object <id> to branch '<ref>'` (`HEAD` counts as a branch). 2.5x checks the name as asked, when the update is queued; 2.43 checks the ref written, while preparing, behind `cannot update ref '<ref>': `.
  
  `git fetch` now uses it through vcs-transport's new `FetchClientOptions.verifyRefTarget`/`verifyRefTargetAt`. A refused ref reads `! ... (unable to update local ref)` and fetch exits 1. Its `error:` line is placed per version and appears in the new `FetchResult.refErrors`:
  
  - **2.5x:** the error line comes first, and the fetch ends as for a refused update (no tag backfill, summary column unpadded; `--atomic` writes nothing).
  - **2.43:** the error line comes right before the ref's own line, and the fetch goes on. With `--atomic` the transaction fails after the ref lines, with exit 254 (`FetchResult.exitCode`).
  
  `remote rename` and clone's initial transaction stay unverified, as in git's `REF_SKIP_OID_VERIFICATION`.
- 8a38574: Served upload-pack's lazy-fetch view is made per connection and only for upload-pack (statewalker/webrun-vcs#609): `ServedRepository.openUploadPackRepository` (vcs-transport, with `repositoryForService`) is asked once per upload-pack request, so `servedRepositoryOf` no longer lists promisor packs or opens the admin working copy for a push, and a refusing view warns `lazy fetching disabled` once per connection instead of growing a shared list. `historyWithPromisorFetcher`'s view carries the store's `objects.compat`.
- d1eecf2: A v2 fetch answer keeps `shallow-info` before `wanted-refs` under every compatibility (git master's order, which every client accepts; released upload-pack writes `wanted-refs` first and its own fetch-pack then dies). The client keeps accepting either order. Native twins and unit tests pin both.
- 1334bf0: v2 fetch requests now match git's in three more corners:
  
  - A `clone --single-branch --branch <b>` (and `--revision`) does not seek the remote HEAD (clone.c's `wants_head`; `fetchFromConnection`'s new `cloneWithoutHead`).
  - A deepening fetch follows transport.c's `transport_fetch_refs`:
    - It asks only for the refs that are not up to date, or all of them when none is left.
    - It counts the tags `find_non_local_tags` adds as never up to date.
    - A merge ref that `add_merge_config` marks on a configured entry is up to date with that entry (the new `mergeRefspecs` option).
    - No remote ref is told as common (`mark_complete_and_common_ref` marks nothing complete when deepening), so the want and have lines follow git's.
  - A tag backfill round seeks the tags by name (`want-ref refs/tags/<t>`, builtin/fetch.c's `backfill_tags`) and takes the ids the server's `wanted-refs` section gives.
- Updated dependencies [8f2c5bf]
- Updated dependencies [ea6bf8e]
- Updated dependencies [ec03cd1]
- Updated dependencies [a0af226]
- Updated dependencies [8a38574]
  - @statewalker/vcs-core@0.14.1

## 0.15.0

### Minor Changes

- a01e449: `ext::<command>` remotes (git's remote-ext): `createExtConnector` / `createDefaultTransports({ extExec })` expand the command line as remote-ext does (`%S`, `%s`, `% `, `%%`, `%G<repo>`, `%V<host>`) and hand the argv to a host callback returning the command's stdio as a `MessagePort` (or `Duplex`); `protocol.ext.allow` still gates it. A native remote that closes before its first packet now dies with git's "Could not read from remote repository" lines, and connector deaths in git's `fatal:` words exit 128.
- 069d7a4: `GIT_NAMESPACE` on the client side: `GitHostEnvironment.namespace` (the Node host environment reads `$GIT_NAMESPACE`) makes a local remote's in-process upload-pack and receive-pack serve that ref namespace, as git's spawned ones inherit the variable (a bad value is their `bad git namespace path` death), and receive hooks of a namespaced push, local or served (git://, smart HTTP), run with `GIT_NAMESPACE` set as git's do. New fields: `ReceivePackHookContext.namespace`, `ServedRequestContext.namespace`, `ReceivePackConfig.namespaceName`, `RemoteSessionOptions.namespace`.
- 7855008: git 2.56's `--negotiation-include`: `FetchCommand.setNegotiationIncludes` (else `remote.<name>.negotiationInclude`, an empty value clearing the list) sends those commits as `have` lines before the negotiator's own, in protocol v0 (once), v2 (every round) and `--negotiate-only`, in git's oidset order (new export `oidsetOrder`), each reported to the negotiator through the new `FetchNegotiator.haveSent` (git's `have_sent`). `push.negotiate` passes the pushed remote's `negotiationRestrict` values in place of the pushed ids and its `negotiationInclude` values (send-pack's `negotiate` callback may now answer undefined: no negotiation ran). `remote.<name>.negotiationRestrict` now resets on an empty value and is read for a remote named by URL or path too; protocol v2 replays every acknowledged commit in git's oidset order; push updates tracking refs only through the remote's configured fetch refspecs. Under 2.43 compatibility none of this exists, as in git 2.43.
- c15ea53: receive-pack's per-object limit is now the caller's to set (JGit's `ReceivePack.setMaxObjectSizeLimit`; git has no such setting, so no config key gives it): `ReceivePackConfig.maxObjectSize` (also `ServeOverDuplexOptions`/HTTP `receivePack.maxObjectSize`, a served repository's `ReceivePackHost.maxObjectSize`, and `PushCommand.setLocalReceiveMaxObjectSize` for a local path's in-process receive-pack) is passed to the pack import as `PackImportOptions.maxObjectSize` (store and transport facade alike, default 1 GiB). A pushed pack holding a larger object is refused as git reports its child's death: `unpack index-pack abnormal exit` or `unpack-objects abnormal exit` by `receive.unpackLimit`, every ref `unpacker error`, nothing kept. New: `ObjectTooLargeError` (vcs-core, a `PackError` with `size` and `limit`) and `DeltaResultTooLargeError` (vcs-utils) (statewalker/webrun-vcs#382).
- 51cb7c8: upload-pack of a partial clone handles an absent promisor object as git's does. By default (git's upload-pack sets `GIT_NO_LAZY_FETCH=1`) the pack fails with pack-objects' lines, `warning: lazy fetching disabled; some objects may not be available` and `fatal: could not fetch <id> from promisor remote`, and the local transport then prints upload-pack's own lines as git's does. Lazy fetching is an explicit opt-in: `servedRepositoryOf(opened, { lazyFetch: { transports } })` for a served repository (never read from its config), and the client's `GIT_NO_LAZY_FETCH=0` for a local remote's in-process upload-pack, which then fetches through the client's transports. The fetch never carries static credentials or headers, since the promisor URLs are the served repository's configuration. Upload-pack reads a view of its own (`uploadPackHistory`), so the store's promisor, its fetcher and receive-pack's reads are never touched. New exports: `ServedLazyFetchOptions`, `uploadPackHistory` and `localLazyFetchOf` (vcs-commands), `historyWithPromisorFetcher` and `promisorWithFetcher` (vcs-core), and `ServedRepository.uploadPackRepository` (vcs-transport), the facade upload-pack reads instead of `repository`.

### Patch Changes

- a5a278f: `git fetch --atomic` with a refused update (a non-fast-forward without `+`, a tag it would clobber) now aborts its transaction as git does: the reference-transaction hook hears `aborted` with the updates queued so far (the pruned refs, then the accepted updates; none in a dry run), in git 2.43 and 2.5x alike. `BatchOptions.abortTransaction` asks a ref store for such an aborted transaction (files, reftable and linked-worktree stores), and a linked worktree's store now tells an empty transaction to its hook too (statewalker/webrun-vcs#500). Every store answers such a batch without writing (`abortedBatch` for stores with no hook of their own: memory, KV, SQL).
- 8f797af: A fetch without `--atomic` whose reference-transaction hook refuses now leaves in `FETCH_HEAD` the lines git writes before it dies: every line under git 2.5x (one transaction after them all, a no-op fetch's empty one included), the lines up to the refused ref's own transaction under 2.43. With `--atomic` `FETCH_HEAD` stays truncated, as before. vcs-transport's `fetchResultOf(error)` and `refusedRefOf(error)` give a caller what the fetch had done when the hook refused (statewalker/webrun-vcs#503).
- 41aac9c: upload-archive follow-ups (statewalker/webrun-vcs#516): a 65th argument dies with git's `Too many options (>63)`. `serveUploadArchive`'s documentation example takes the sink, and a hung-up client still leaves no `error`, as git's SIGPIPE does. `requestRemoteArchive` sends one `argument` packet per write and returns git's SIGPIPE death (exit 141) when the request cannot be written, instead of throwing. The local `git archive --remote` buffers a pipe's 64 KiB each way, as git's pipes do.
- c880b92: A v2 fetch from a server that takes `want-ref` now writes its wants in git's `add_wants` order. The sought refs go in one pass sorted by name, a clone's `HEAD` first, followed tags as `want-ref` too, then the ids exact-id refspecs ask for as `want <id>`, even when a named ref lists the same id. `FetchPackRequest.wantRefs` takes these entries in order (`WantEntry`: a name, or an id alone).
- Updated dependencies [f728b38]
- Updated dependencies [bc2f3e3]
- Updated dependencies [a5a278f]
- Updated dependencies [1c69bdd]
- Updated dependencies [89366e2]
- Updated dependencies [70d389e]
- Updated dependencies [c15ea53]
- Updated dependencies [d331e47]
- Updated dependencies [9b9c962]
- Updated dependencies [51cb7c8]
  - @statewalker/vcs-utils@0.12.0
  - @statewalker/vcs-core@0.14.0

## 0.14.0

### Minor Changes

- 4abd851: Promisor remotes follow git 2.56's `promisor.acceptFromServerUrl` (advertised remotes whose URL an allowlist glob matches are accepted and created as `promisor-auto-*` or named remotes with `advertisedAs`) and git 2.54's `clone`/`fetch --filter=auto` (the accepted remotes' advertised filter, recorded as `auto`). Clone writes `remote.<name>.url` before it lists the refs, as git does; lazy fetches answer the server's `promisor-remote` capability and clone reports their lines; a local remote reached through a symbolic link opens the repository the link leads to.
- 61e5a77: upload-archive streams the archive instead of holding it (#413). `UploadArchiveWriter` is now `(args, sink) => Promise<number>`: it writes stdout and stderr to an `UploadArchiveSink` as it goes, and `serveUploadArchive` sends each chunk on as side-band packets of at most 16 KiB, stderr interleaved in call order, waiting for the stream before the writer goes on (`UploadArchiveOutput` is gone). `runArchiveWriter(workingCopy, args, sink, options)` writes `ArchiveCommand.callStream()`'s chunks and returns the exit status. On the client side, `requestRemoteArchive`'s `output` option and `RemoteArchiveCommand.setOutput` hand the archive on chunk by chunk instead of collecting it. `ArchiveCommand.getMessages(from)` returns the messages from an index on, and `createDuplexPair({ highWaterMark })` gives a bounded in-memory pair.

### Patch Changes

- b331c80: A clone of a shallow repository writes `.git/shallow` as native git does: the server's shallow commits in the order sent, a commit sent twice (a branch and an annotated tag reaching it, over protocol v2) on two lines (`Refs.setShallow`'s new `verbatim` option). Fetch and clone send their wants in the order the remote listed the refs (HEAD first for a clone), as fetch-pack's `filter_refs` does, so a shallow server's answer follows git's order too. Reading a shallow file merges duplicate lines. (#326)
- dc9561d: `git fetch --atomic` now writes its refs as git does. The updated refs are written loose, and packed-refs is rewritten only to drop the refs `--prune` deletes. Before, a batch of several refs went through packed-refs. The files store's `BatchOptions.loose` now also covers a batch that deletes refs, following git's `files_transaction_finish`: every lock is taken and every check made before the first rename, the updates are renamed into place, then the deletions go (#284).
- aafe7f9: fetch: commit an empty ref transaction when there is nothing to update, as git does. The reference-transaction hook hears `preparing`, `prepared`, `committed` with no ref lines. git 2.5x does this on every fetch, a dry run included; git 2.43 only with `--atomic`. New `emptyTransaction` option on `fetchFromConnection` and `applyRefUpdates`.
- 57efd2e: `git fetch <url>` from an empty remote, or one whose HEAD is unborn, dies with git's `fatal: couldn't find remote ref HEAD` (exit 128), as does any exact refspec source such a remote lacks; wildcards and configured refspecs still go through. A clone of a repository whose HEAD is unborn but which has refs now succeeds with git's configuration (`branch.<b>.*`; no fetch refspec for `--single-branch`). (#280)
- 74d81a7: The published tarballs no longer ship test code: vcs-core left out `src/__tests__/` (fixtures, setup and test utilities) and vcs-transport `src/tests/unit/*.test.ts`. Every published package's `files` now excludes test directories and `*.test.*`/`*.spec.*` files, and `scripts/check-pack-contents.mjs` (run by `lint:check`) fails a package whose `pnpm pack` would ship them or miss a file its manifest names (#342).
- d8b179e: Protocol v2 upload-pack acknowledges haves as git 2.45+ does: a have whose child (or a copy of it) came earlier in the request gets no ACK (`do_got_oid`'s `THEY_HAVE`). The new `acknowledgeEveryHave` server setting keeps git 2.43's behaviour, and `servedRepositoryOf` sets it under 2.43 compatibility.
- cbf125e: upload-pack (protocol v2) reads a request as git's serve.c and process_args do: a capability line the server does not advertise, or that names no client capability (`session-id=` without `transfer.advertiseSID`, a command name), ends the request as git's "unknown capability" death; a `filter` line without `uploadpack.allowFilter` dies as an unexpected line with no `ERR` packet; and `want`/`want-ref` refusals follow request order, so the first bad line is the one reported.
- Updated dependencies [6e40444]
- Updated dependencies [b331c80]
- Updated dependencies [dc9561d]
- Updated dependencies [66c658b]
- Updated dependencies [34b4e5b]
- Updated dependencies [e11042a]
- Updated dependencies [74d81a7]
  - @statewalker/vcs-utils@0.11.1
  - @statewalker/vcs-core@0.13.0

## 0.13.0

### Minor Changes

- b4d6c72: Smart-HTTP POSTs follow remote-curl's `post_rpc` by size: a request within `http.postBuffer` (now read, `HttpClientSettings.postBuffer`) is held whole and sent again after a 401 the credential helper answers; a larger one first authenticates `probe_rpc`'s `0000` POST and is then sent once, streamed, so a push never builds or uploads its pack twice. `SmartHttpClient.postRpc` and `PushOptions.http` are new.

### Patch Changes

- Updated dependencies [2bd8d77]
- Updated dependencies [55072b7]
  - @statewalker/vcs-core@0.12.1

## 0.12.0

### Minor Changes

- 8029d7f: HTTP authentication as native git: Digest (RFC 7616: MD5, SHA-256, SHA-512-256) answered as curl answers it, `http.proactiveAuth` (git 2.46+) asking the credential helper before the first request, and a POST answering 401 after an open `info/refs` asking the helper and sending the request again (remote-curl's `post_rpc`). vcs-utils gains a portable `md5`/`md5Hex` and synchronous `sha256Hex`/`sha512_256Hex` for Digest.

### Patch Changes

- Updated dependencies [d156c9c]
- Updated dependencies [8029d7f]
- Updated dependencies [d038d8e]
  - @statewalker/vcs-utils@0.11.0
  - @statewalker/vcs-core@0.12.0

## 0.11.0

### Minor Changes

- 869ff58: git:// over MessagePorts: `createGitDaemonConnector`'s `openSocket`, `createSshConnector`'s `exec` and `GitDaemon.serve` accept a `MessagePort` as well as a `Duplex` (`ByteStream`, `isDuplex`, `duplexOfStream`), so a Node socket through vcs-utils-node's adapter (`connectSocketPort`, `listenSocketPorts`), a `MessageChannel`, a worker or a WebSocket bridge carry the same session. `messagePortDuplex` takes `drainTimeout` (`DEFAULT_PORT_DRAIN_TIMEOUT`) for a serving side's close, which lets the far end take the whole answer before the client's input is abandoned. `listenSocketPorts` gives `onPort` the client's address (`SocketPeer`), and a socket the adapter half-closed is flushed before it is destroyed.

### Patch Changes

- Updated dependencies [9ad5c69]
  - @statewalker/vcs-core@0.11.0

## 0.10.0

### Minor Changes

- 24e477e: Bundle URIs (statewalker/statewalker-root#379). `clone().setBundleUri(uri)` is `git clone --bundle-uri`: the bundle, or bundle list, at an `http(s)://` URL, a `file://` URL or a path is downloaded and unbundled before the fetch, its refs written under `refs/bundles/` (git 2.43: branches only; 2.5x: every ref), so the fetch asks only for what the bundles lack. Lists follow git's rules: `all` and `any` modes, nested lists up to depth 4, relative URIs, and the `creationToken` heuristic (newest first until one applies, `fetch.bundleCreationToken` recorded and `fetch.bundleURI` stored by the clone). Without `--bundle-uri`, `transfer.bundleURI=true` asks a protocol v2 server for its list (`bundleUriLines`); `fetch` downloads `fetch.bundleURI` first (`setBundleUri` overrides it, `""` turns it off; `fetch --all`/`--multiple` does it once). Failures only warn, in git's words. Servers (local transport, git://, smart HTTP) advertise `bundle-uri` under `uploadpack.advertiseBundleURIs` and answer with the repository's `bundle.*` settings (`ServerConfigSettings.bundleUris`, `ServeOverDuplexOptions.bundleUris`). The list parser and walker are exported (`BundleList`, `parseBundleListLine`, `parseBundleListConfig`, `fetchBundleUri`, `fetchBundleList`).
- 9a6cdca: `git daemon`'s front end (statewalker/statewalker-root#385), the socket left to the host: `createGitDaemon` serves the connections a host accepts with `--max-connections` (git-daemon's child list: over the limit the newest idle connection of a doubled address is cut off, a connection already being served is not, and the new one waits a second, then is dropped without an answer), on top of `serveGitConnection`'s `--init-timeout`/`--timeout`. `createBasePathResolver` takes `interpolatedPath` (`%H`, `%CH`, `%IP`, `%P`, `%D`, `%%`; only for requests with `host=`, the expansion kept inside `basePath` and the whitelist) and `lookupHost` (default `lookupLiteralHost`), sets `ServedRepository.path`/`gitDir`, and throws `RepositoryNotExportedError` for a repository without `git-daemon-export-ok` (the informative refusal is now git's "repository not exported"; the smart-HTTP handler still answers 404). `serveGitConnection`/`serveGitService` take `accessHook` (git-daemon's `--access-hook`: refused with the hook's first stdout line or "service rejected") and the client's `remoteAddress`/`remotePort`; vcs-commands' `daemonAccessHookOf` runs the hook through a `HookRunner` as git-daemon starts it.
- c9cf20b: git's HTTP client configuration (statewalker/statewalker-root#363): remote commands read `http.<url>.*` for the remote's URL (`httpClientSettingsOf`, git's urlmatch; `urlMatchedEntries` in vcs-utils) and the smart-HTTP client (`SmartHttpClient`) applies `http.extraHeader`, `http.userAgent`, `http.followRedirects` (default `initial`: later requests re-rooted where the first redirect ended, as git), `http.emptyAuth`, and git 2.52's 429 retries (`http.maxRetries`, `retryAfter`, `maxRetryTime`, the `GIT_HTTP_*` variables through `GitHostEnvironment.httpVariables`). `setCredentialHelper` answers a 401 with the server's challenges and is told what worked (`approve`) or was refused (`reject`); `Credentials.authtype`/`credential` send another scheme (`Bearer`). The submodule credential guard now follows a browser's opaque redirect within the approved origin (statewalker/webrun-vcs#313). TLS, proxies, cookies and Negotiate stay the host `fetch`'s.
- 54fbfb9: Protocol v2 packfile URIs (statewalker/statewalker-root#381): served repositories read `uploadpack.blobPackfileUri` (`blobPackfileUris` in the server settings), advertise `fetch=... packfile-uris` and, for a client that asks with `sideband-all`, leave the configured objects out of the pack and name their packs in a `packfile-uris` section (`ExportPackOptions.leaveOut`, vcs-core `ExportOptions.leaveOut`). The fetch client sends `fetch.uriProtocols` (`FetchClientOptions.uriProtocols`, http and https only), keeps the server's pack, downloads each named pack (`packfileUriFetch`, without the remote's credentials), and publishes it only when its checksum is the one sent (`PackfileUriHashMismatchError`). upload-pack v2 answers nothing to a fetch without wants.
- 6caa960: Progress callbacks for local commands (statewalker/statewalker-root#365): `GitCommand.setProgress(monitor)` reports a command's long local phases as `--progress` makes git print them, JGit's `ProgressMonitor` style (`{ phase, done, total?, finished }`, vcs-utils `ProgressMonitor`/`startProgress`). Checkout and clone's checkout report "Updating files"; repack and gc "Enumerating objects", "Counting objects", "Compressing objects", "Writing objects" and "Removing duplicate objects" (`writePack({ progress })`, the store's `repack`/`gc` `progress`); index-pack "Receiving objects" (or "Indexing objects") and "Resolving deltas" (`installPack({ progress, progressTitle })`, `importPack`, fetch and clone through `FetchClientOptions.progress`); fsck "Checking object directories", "Checking objects", "Verifying reverse pack-indexes" and "Checking connectivity". "Compressing objects" counts pack-objects' delta candidates (`should_attempt_deltas`), as git's total does; gc's commit-graph phases and cruft packs are not reported. A monitor that throws cancels the command, leaving the repository as an interrupted git leaves it. fsck's 2.43 compatibility now checks `.rev` files and bitmaps before the connectivity walk, as git 2.43 does.
- 3b2522d: SHA-1 collision detection as git's sha1dc (statewalker/statewalker-root#366): object ids are hashed with sha1dc's unavoidable bit conditions and recompressions for its 32 disturbance vectors (`createSha1`, `sha1Of`, `ObjectFormat.createHasher`, the new one-shot `ObjectFormat.hashObject`), and a hash that meets a known collision attack (SHAttered, Shambles) throws `Sha1CollisionError` with git's message (`SHA-1 appears to be part of a collision attack: <id>`). Checksums of packs, idx, rev, mtimes, bitmaps, midx, commit-graphs and the index use git's "unsafe" hash without detection (`createSha1Unsafe`, `ObjectFormat.createUnsafeHasher`; `ObjectFormat.digest` stays Web Crypto), and `computeObjectId` no longer takes Web Crypto for SHA-1 object ids. `ObjectFormat` gains `createUnsafeHasher` and `hashObject` (implementers must add them).
- 192a7cc: Keep or explode a received pack as git does (statewalker/statewalker-root#371): receive-pack reads `receive.unpackLimit` (else `transfer.unpackLimit`, else 100; 0 keeps every pack), fetch reads `fetch.unpackLimit` (else `transfer.unpackLimit`; 0 unpacks every pack) and keeps every pack under `fetch.fsckObjects`/`transfer.fsckObjects`; served repositories pass the limit through. New `git.unpackObjects()` (`git unpack-objects` with `-n` and `--strict[=<list>]`). vcs-transport: `unpackLimitOf`, `parseConfigInt`, `PackImportOptions.unpackLimit`, `ReceivePackConfig.unpackLimit`, `checkUnpackedObjects`' `onWritten`; vcs-core: `PackImportOptions.unpackLimit`.

### Patch Changes

- Updated dependencies [aa43a3f]
- Updated dependencies [7267bdd]
- Updated dependencies [f335e72]
- Updated dependencies [c9cf20b]
- Updated dependencies [b6fc2b1]
- Updated dependencies [95046a3]
- Updated dependencies [54fbfb9]
- Updated dependencies [dd251cb]
- Updated dependencies [98cc0e3]
- Updated dependencies [6caa960]
- Updated dependencies [b7949e2]
- Updated dependencies [a4bc3b5]
- Updated dependencies [3b2522d]
- Updated dependencies [192a7cc]
  - @statewalker/vcs-core@0.10.0
  - @statewalker/vcs-utils@0.10.0

## 0.9.0

### Minor Changes

- bef150f: More `git clone` options (statewalker/statewalker-root#349). `CloneCommand.setConfig`/`addConfig` is `-c`/`--config`: the values are written to the new repository's config before anything is fetched, where git's config writer places them, so the fetch and the checkout use them (`url.*.insteadOf`, `protocol.*`, `fetch.fsckObjects`, `core.autocrlf`, and `remote.<name>.fetch` refspecs fetched before the clone's own, whose value is then added after them). The remote's name comes from `clone.defaultRemoteName` unless `setRemote` (`-o`) names it. `setRevision` is git 2.49's `--revision` (HEAD detached at the revision's commit, no ref or fetch refspec written; refused with `--branch`/`--mirror`, and as an unknown option under 2.43 compatibility, `setCompatibility`). `setRejectShallow` is `--[no-]reject-shallow` with `clone.rejectShallow`, for local and fetched sources. `setServerOptions` is `--server-option`, with `remote.<name>.serverOption` (git 2.5x) when none is given; a v0 server fails a clone given options, as git. vcs-transport: `FetchClientOptions.serverOptions` (sent in `ls-refs` and every v2 `fetch`; `lsRefs` takes them too) and `rejectShallow` (`ShallowRemoteRejectedError`); a clone's initial ref transaction is committed even when it writes no ref (git writes an empty `packed-refs`), which vcs-store-files' files ref store now does.

### Patch Changes

- Updated dependencies
- Updated dependencies [4f01ece]
- Updated dependencies [dcc865f]
- Updated dependencies [906ce19]
- Updated dependencies [fa1b0c4]
  - @statewalker/vcs-core@0.9.0
  - @statewalker/vcs-utils@0.9.0

## 0.8.0

### Minor Changes

- 26fba0e: `git fetch`'s flags now match native git 2.43 and 2.56 (native twins in
  `fetch-flags-native.test.ts`, from t5510, t5574 and t5553). `FetchCommand.setSetUpstream` is
  `--set-upstream`: it writes `branch.<name>.remote`/`merge` through the branch-tracking code
  `git branch -u` uses, or gives git's warnings. `--dry-run` now stores the fetched objects as git
  does (no ref, no FETCH_HEAD), so it reports forced and refused updates as a real fetch would, and
  it prints the auto-followed tags twice as git does. A fetch into the checked-out branch is refused
  in a working copy without linked worktrees too. Under 2.5x, a fetch that is not atomic writes its
  refs in one batch (`FetchClientOptions.batchNonAtomic`), and the reference-transaction hook hears
  git's create-only transaction of `refs/remotes/<name>/HEAD`. Under 2.43, a refused update keeps
  the padded summary column, and `--atomic` prints the empty `error: ` line.
- b28bc6f: `git push -u`/`--set-upstream` (`PushCommand.setSetUpstream`, through `branch-tracking.ts`'s
  `installTracking`, git's `branch 'x' set up to track 'origin/x'.` in
  `PushResult.upstreamMessages`), `--follow-tags` and `push.followTags` (`setFollowTags`;
  `PushClientOptions.followTags`, remote.c's `add_missing_tags`), and `--force-if-includes` and
  `push.useForceIfIncludes` (`setForceIfIncludes`; `PushClientOptions.includesRemote`, the
  `rejected-remote-updated` status, "remote ref updated since checkout"). Native twins for
  `--force`, `+refspec` and every `--force-with-lease` form (t5523, t5516, t5533).
- 112c5ce: `git.push()` follows `git push`'s ref modes and push options, checked against native git 2.43
  and 2.56 (statewalker/statewalker-root#306). New setters: `setMirror` (`--mirror`, also
  `remote.<name>.mirror`: every local ref pushed and forced, every other remote ref deleted),
  `setDelete` (`--delete`, with `tag <name>`), `setCompatibility`. `push.default` follows
  `setup_default_push_refspecs` with git's messages (no upstream, multiple upstreams, an upstream
  of another name, a triangular workflow, a detached HEAD, `nothing`), `push.autoSetupRemote`, and
  2.43's triangular check; a branch named alone goes where `remote.<name>.push` or (under
  `upstream`) its upstream maps it. `--all`, `--tags`, `--delete` and `--mirror` refuse each other
  and refspecs as each version does, the `tag` shorthand is read, push options come from
  `push.pushOption` (an empty value clears them, a value-less one is fatal) when none are given,
  and a refspec git refuses throws git's `error:` lines (exit 1). Pushing to a URL that is the push
  URL of one configured remote updates that remote's tracking refs (2.5x). In vcs-transport,
  receive-pack honours `receive.advertisePushOptions` (`advertisePushOptions`, off by default for
  a served repository's config, as git), `PushClientOptions.mirror` mirrors, send-pack checks
  `--atomic` and push options where git does (after the pre-push hook), and a push of nothing to
  a remote without refs reports git's "No refs in common" (`PushClientResult.noRefsInCommon`).
- 23af095: receive-pack now checks pushed objects as git does under `receive.fsckObjects` (else `transfer.fsckObjects`). Served repositories (`servedRepositoryOf`) and local pushes read `receive.fsck.<msg-id>` and `receive.fsck.skipList` in config order (`receiveFsckOf`). A pack the store unpacks is checked as unpack-objects `--strict` does; a kept pack is checked as index-pack `--strict` does. A refused pack is discarded with its quarantine. The client sees git's `remote: error: object <id>: <msg-id>: ...` lines, the unpack status `unpack-objects abnormal exit` or `index-pack abnormal exit`, and `unpacker error` for each ref. Unknown message ids warn, and a message type receive-pack cannot read kills it as git's does. `ReceivePackConfig.fsckObjects` carries the check in vcs-transport.
  
  receive-pack also reports the death of its connectivity check (`fatal: missing blob object ...`) on the progress channel. The push client records `error: remote unpack failed: <status>` in `PushResult.errors`, and keeps porcelain `Done` after a refused unpack over smart HTTP, as git's remote-curl helper does.
  
  A served repository's `receive.fsck.skipList` is read only inside its own git directories, as confined config includes are (`readConfinedFile` in vcs-store-files: symbolic links followed and checked, size cap). Any other path reads as unreadable (`could not open object name list`), so a repository's config cannot make the server read or echo another tenant's or the host's files. A local push into one's own repository reads the skip list as git does.
- be8d9ef: Requests to sign are refused as native git refuses them when gpg cannot sign, since nothing signs objects yet. Before this, `TagCommand.setSigned(true)` wrote an unsigned annotated tag without a word, and `commit.gpgSign`, `tag.gpgSign` and `push.gpgSign` were ignored.
  
  A commit, merge, cherry-pick, revert, rebase or am that would sign a commit (`setSign(true)`, `setSigningKey(key)` or `commit.gpgSign=true`) now fails with git's lines (`error: gpg failed to sign the data:`, `(no gpg output)`, `fatal: failed to write commit object`, or the sequencer's variant) and git's exit status, at the point where git signs: no commit is made and no ref moves. A fast-forward signs nothing. The new error class is `SigningFailedError`, and `setSign(false)` is `--no-gpg-sign`.
  
  `git.tag()` with `setSigned(true)`, `setSigningKey(key)`, `tag.gpgSign` or `tag.forceSignAnnotated` fails with `error: unable to sign the tag` (exit 128), and writes no tag object or ref. `setSigned(false)` is `--no-sign`.
  
  `git.push()` takes `setSigned(true | false | "if-asked")` and reads `push.gpgSign`. A server without `push-cert` refuses a signed push with `fatal: the receiving end does not support --signed push`. An `if-asked` push to such a server goes ahead unsigned, with git's warning in `PushResult.warnings`. A server that takes certificates fails with `fatal: failed to sign the push certificate`, and nothing is sent. In vcs-transport, `PushClientOptions.signed`, `PushClientResult.warnings` and `PushCertificateError` carry these.

### Patch Changes

- Updated dependencies
- Updated dependencies [99fa82a]
- Updated dependencies [1feb9c3]
- Updated dependencies [3bdea1f]
- Updated dependencies [92d0fd5]
- Updated dependencies [0215d69]
- Updated dependencies [8bbc62f]
- Updated dependencies [3df714c]
  - @statewalker/vcs-core@0.8.0
  - @statewalker/vcs-utils@0.8.0

## 0.7.0

### Minor Changes

- 990a2f7: **Legacy remotes in `.git/remotes/` and `.git/branches/`, as git 2.x reads them.**
  
  - **Remote lookup:** a remote the configuration gives no URL is read from `$GIT_COMMON_DIR/remotes/<name>` (`URL:`, `Pull:`, `Push:` lines), then `$GIT_COMMON_DIR/branches/<name>` (`<url>[#<branch>]`: fetches `refs/heads/<branch>:refs/heads/<name>`, pushes `HEAD:refs/heads/<branch>`, the branch `init.defaultBranch` else `master`, tags always followed), as remote.c's `read_remotes_file` / `read_branches_file`, by fetch, pull, push, ls-remote, `@{upstream}` and `@{push}`. Its refspecs follow those of a configuration section without URL. git 2.5x's deprecation warning is in `FetchResult.messages`, the new `PushResult.warnings` and `RemoteRenameResult.warnings` (2.43 prints none).
  - **`remote rename <name> <name>`** migrates such a remote into the configuration and deletes its file (builtin/remote.c `migrate_file`); renaming it to another name fails as git does (`Could not rename config section`, exit 1).
  - **pull** from such a remote fetches with its own refspecs and merges the FETCH_HEAD entry marked for merge (pull.c `get_merge_heads`; no candidate fails as `die_no_merge_candidates`, exit 1). When the fetch moves the checked-out branch (a branches file named after it), the index and worktree are fast-forwarded from the old head first, with pull.c's warning in the new `PullResult.warnings` (`MergeCommand.callCheckoutFastForward`, merge.c's `checkout_fast_forward`); local changes in the way fail as git (exit 128).
  - With `GitHostEnvironment.breakingChanges` (git 3.0) neither file is read, as before.
  - **vcs-transport:** `TagMode` `"auto-always"` follows tags even when no refspec writes a ref (remote.c's `fetch_tags = 1`).
- f91199d: **SHA-256 repositories open: their loose objects, trees, commits, tags and refs read and write with 64-hex ids.**
  
  - **vcs-utils:** `ObjectFormat` (git's `struct git_hash_algo`): `SHA1_OBJECT_FORMAT` and `SHA256_OBJECT_FORMAT` with their raw and hex lengths, null id, empty tree and blob ids, signature header and hashers; `objectFormatByName`, `isHexObjectId`, `isNullObjectId`, `nullObjectIdLike`. `sha256()` is a one-shot SHA-256 on Web Crypto (the portable incremental hasher where there is none); `computeObjectId(type, content, format?)` hashes in the given format. `UnsupportedObjectFormatError` and `assertSha1ObjectFormat` refuse what has no SHA-256 path yet.
  - **Worktrees:** `FileWorktree` and `MemoryWorktree` hash files in the repository's format by default (`Blobs.objectFormat`), so status, diff and checkout agree with the stored blobs in a SHA-256 repository.
  - **vcs-core:** a store carries its format (`GitObjects.objectFormat`, `createGitObjects(store, { objectFormat })`, `History.objectFormat`, `objectFormatOf()`); trees are encoded and decoded with the format's id length (`decodeTreeBytes(…, { idLength })`, `TreeEntryCursor(bytes, idLength)`), commits sign with `gpgsig-sha256` in SHA-256 (`CommitSignatureHeader`), the empty tree is the format's, abbreviations reach 64 digits (`parseCoreAbbrev(value, hexLength)`), refs check direct values against the format (`isRefObjectId(value, format)`, `RefBatchView.objectFormat`, `createMemoryRefs({ objectFormat })`, `createMemoryHistory({ objectFormat })`), and reflogs write 64-zero null ids.
  - **vcs-store-files:** `extensions.objectFormat = sha256` is no longer refused (`RepositoryFormat.objectFormat`); `createGitFilesBackend({ create: true, objectFormat })` writes `core.repositoryformatversion = 1` and `extensions.objectformat`. Refused with `UnsupportedObjectFormatError` until their tickets land: a SHA-256 repository holding packs (or a multi-pack-index) and every pack write into one, its index file (`FileStagingStore`, through `GitStagingOptions.objectFormat`), gc, repack and prune, and writing its commit-graph (which is not read either).
  - **vcs-transport:** fetch, push and serving refuse a SHA-256 repository (`createRepositoryFacade`) until the protocols' `object-format` capability is implemented.
  - **vcs-commands:** `init().setObjectFormat("sha256")`, `$GIT_DEFAULT_HASH` (`GitHostEnvironment.defaultHash`) and `init.defaultObjectFormat` choose a new repository's format; re-initialising with another one throws `ReinitializeHashError` ("attempt to reinitialize repository with different hash"), an unknown name `UnknownHashAlgorithmError`. `rev-parse --show-object-format` (`addArgument`, `showObjectFormat()`), full and abbreviated 64-hex revisions, `log`, `diff` (`--full-index` too), `fsck` and `notes` (fanned-out trees too) work in SHA-256 repositories; `gc` refuses them. Patch-ids, `format-patch`'s zero commit, porcelain v2 status, rebase's ref updates, `worktree list`, `apply` and submodule summaries use the repository's null and empty ids.
- 48b5a7e: **SHA-256 repositories are cloned, fetched, pushed and served: the protocols' `object-format` capability.**
  
  - **vcs-transport:** `createRepositoryFacade` no longer refuses a SHA-256 history and gives the facade `objectFormat`. Servers advertise `object-format=sha256` for a SHA-256 repository (v0: on the first ref line, before `agent=`, and an empty repository's `capabilities^{}` line carries a 64-zero id; v2: `object-format=sha256`); a SHA-1 repository's v0 advertisement is unchanged and its v2 one still says `object-format=sha1`. upload-pack v2 refuses a client of another format (`mismatched object format: server sha256; client sha1`), receive-pack one whose commands name another (`error: unsupported object format 'sha1'`), and both read ids, shallow lines, object-info ids and the received pack's REF_DELTA bases and trailer in the repository's width (`readRawPack(hashSize)`, `readPackFromStream(stream, hashSize)`). Clients read the advertisement in the server's format (`remoteObjectFormat`), echo it in `ls-refs` (an ls-remote of a SHA-256 remote from a SHA-1 repository lists its ids, as git), and refuse to fetch or push across formats with `ObjectFormatMismatchError` carrying git's message (`mismatched algorithms: client sha1; server sha256` in v2, `Server does not support this repository's object format` in v0, `the receiving end does not support this repository's hash algorithm` for push). `FetchClientOptions.onRemoteObjectFormat` reports the remote's hash once its refs are listed; `MatchPushRefsOptions.objectFormat` gives push the null id and id width; `ReceivedObjects`/`ReceivedLinks` take the raw width. New helpers: `formatOf`, `v0ObjectFormatCapabilities`, `v2ObjectFormatCapabilities`, `isObjectIdOf`, `isNullId`, `mismatchedAlgorithms`. The duplex v0 upload-pack now advertises `symref=HEAD:<branch>` as the smart-HTTP one does.
  - **vcs-working-tree:** `LinkedWorktrees.reopenWithObjectFormat(format)` (optional): an empty repository switched to another hash and opened again.
  - **vcs-store-files:** `GitLinkedWorktrees.reopenWithObjectFormat` writes `extensions.objectFormat` (and `core.repositoryformatversion = 1`) into an empty repository and opens it again with the working copy's options.
  - **vcs-commands:** a clone takes the remote's hash, as git's: an empty destination of another format is reopened with it (`CloneResult.workingCopy`, which `Git.clone()` adopts); a destination whose storage cannot be reopened refuses (`fatal: cannot clone a sha256 repository into this sha1 repository`). `fetch` and `push` report a format mismatch as git's `fatal:` line; their null ids (FETCH_HEAD, porcelain, pre-push stdin) follow the repository's format.

### Patch Changes

- d0db396: **SHA-256 transport follow-ups (#241).**
  
  - **clone:** a clone switching the destination's object format checks first that the destination holds no refs and no objects of its own (`reopenWithObjectFormat` no longer counts what its alternates hold), and only then removes `objects/info/alternates`: a refused destination keeps its alternates file.
  - **proc-receive:** the hook's `option old-oid`/`option new-oid` are read as git's `parse_oid_hex`, at the repository's hex length (`ProcReceiveRun.objectFormat`): in a SHA-1 repository a 64-digit id is its first 40 digits, in a SHA-256 repository a 40-digit id is no id and the option is ignored.
- Updated dependencies [a8726f7]
- Updated dependencies [a8726f7]
- Updated dependencies [a8726f7]
- Updated dependencies [a8726f7]
- Updated dependencies [f291133]
- Updated dependencies [d5813ff]
- Updated dependencies [1038d26]
- Updated dependencies [f91199d]
- Updated dependencies [ca9b22b]
  - @statewalker/vcs-core@0.7.0
  - @statewalker/vcs-utils@0.7.0

## 0.6.0

### Minor Changes

- 0135cdd: **Command-line config (`git -c`) on every config read; discovery's ceiling and file system boundary.**
  
  - **vcs-store-files:** `GitWorkingCopyConfig` reads `GitHostEnvironment.commandLineConfig` last, after `config.worktree`, in scope `command` (git's `do_git_config_sequence`): the working copy's config, submodules' and repositories opened for serving all see it, so `-c` overrides the repository's own settings for every command. Its `include.path` / `includeIf.*.path` are followed (scope `command`, `file:<path>`); a relative include is git's fatal `relative config includes must come from files`; a `gitdir:./` condition prints git's `error: relative config include conditionals must come from files` (`loadErrors`, `GitConfigOptions.onError`, once per read) and holds in 2.5x but not under `GitConfigOptions.compatibility: "2.43"`; a directory named by a command-line include is git's `warning: unable to access '<dir>': Is a directory` plus the fatal line, and an include loop throws `ConfigIncludeDepthError` (git's `fatal: exceeded maximum include depth` text, exit 128). `includeIf.hasconfig:remote.*.url:` now holds in a repository's chain too, matched against the URLs of the whole sequence (system, global, the repository's file, `config.worktree`, the command line with what its includes bring in), as git's `populate_remote_urls`; the protected config sees command-line includes' URLs. `commandLineConfigError` (and that include error) make `load()` throw `CommandLineConfigError` (exit 128) once the files are read, as git dies at its first config read. `GitConfigOptions.commandLine: false` leaves it out. `listWithOrigin()` gives command-line values without a file; `showOrigin(entry)` prints `--show-origin`'s `file:<file>` / `command line:`. `readProtectedConfig` takes the command line from the chain, so its includes count for `safe.directory` too.
  - **vcs-store-files:** `discoverRepository` honours `$GIT_CEILING_DIRECTORIES` (setup.c's `canonicalize_ceiling_entry` and `longest_ancestor_length`: relative entries ignored, `realPath` until an empty entry) and stops at a file system boundary where the FilesApi's `lstat` reports another `dev` unless `$GIT_DISCOVERY_ACROSS_FILESYSTEM` (`FilesystemBoundaryError`, git's two lines, exit 128).
  - **vcs-working-tree:** `GitHostEnvironment.ceilingDirectories` / `discoveryAcrossFilesystem`; `withoutCommandLineConfig(environment)` (git's `local_repo_env`); `OpenRepositoryOptions.commandLineConfig` (default true, a server's own `-c`; false for the remote side of a local transport).
  - **vcs-utils-node:** `createNodeGitHostEnvironment` fills `ceilingDirectories` and `discoveryAcrossFilesystem` from `$GIT_CEILING_DIRECTORIES` and `$GIT_DISCOVERY_ACROSS_FILESYSTEM`.
  - **vcs-commands:** local fetch, push, ls-remote and clone open the remote with `commandLineConfig: false`: its upload-pack / receive-pack never see the client's `-c`, as connect.c clears `local_repo_env`; clone's ownership check of the source's objects (in the cloning process) still does.
  - **vcs-store-files:** with an `environment`, `createGitFilesBackend` reads its own settings through git's whole sequence, the command line last: `core.logAllRefUpdates` / `core.bare` / the lock timeouts (ref store), `core.multiPackIndex` / `core.deltaBaseCacheLimit` (pack set), the alternates' config; so do the linked worktrees' reflog settings and `multiPackIndexWrite`/`Verify`'s `midx.version` and bitmap settings (`MultiPackIndexOptions.environment`, passed on by `repack`). The repository format stays the file alone. `discoverRepository` climbs the physical directory (`realPath` of `cwd`, mapped back into the FilesApi), so a symlinked `cwd` no longer bypasses `$GIT_CEILING_DIRECTORIES`.
  - **vcs-transport:** `createServedFetchHandler` answers 500 when the resolver throws `CommandLineConfigError` or `ConfigIncludeDepthError`, as http-backend dies.
- 7f697fd: **The served HTTP handler serves the dumb protocol as `git http-backend` does, checks the request's content type, and appends to the alternates a quarantined pre-receive is given.**
  
  - **Security note (default change):** `createServedHttpHandler` / `createServedFetchHandler` now answer the dumb protocol by default (`http.getanyfile`, as http-backend), where they refused it before. The object files are not filtered by hidden refs, so they fail closed: while any hidden-ref pattern applies (the operator's `settings.hideRefs` / `uploadPackHideRefs`, the repository's `transfer.hideRefs` / `uploadpack.hideRefs`, the resolver's settings), every `objects/...` path is refused (403) unless the operator passes `getAnyFile: true`, or the repository sets `http.getanyfile=true` explicitly while only its own config hides refs (a repository's opt-in never re-opens what the operator's `settings` or the resolver's settings hide); `HEAD` and `info/refs` (which leave hidden refs out) are still served. A server that relies on `uploadpack.allowAnySHA1InWant` staying off without hiding refs should pass `getAnyFile: false`.
  - The dumb protocol (`getAnyFile: false` or the repository's `http.getanyfile=false` turns it off): `objects/info/packs` generated from the repository's own packs (youngest first, no `update-server-info` needed), `objects/info/alternates`, `objects/info/http-alternates`, loose objects, packs and indexes, with http-backend's content types and caching (`no-cache`, or a year for objects and packs), `Content-Length` and `Last-Modified`; a missing file is a 404. A native client with `GIT_SMART_HTTP=0` clones and fetches from it. The dumb protocol is still served only where upload-pack is, and `info/refs` still leaves out hidden refs. A `HEAD` request for a file returns its headers without opening it, and a `GET` opens the file at the first read of its body.
  - The files come from the new `ServedRepository.files` (`servedGitFilesOf(files, gitDir)`; `servedRepositoryOf` sets it from the new `OpenedRepository.files`, which `Worktree.openRepository` fills). Only files of the object directory are served: a file whose links lead outside `<git dir>/objects` (an alternates file linked to `../config`) is not; an absolute link is followed only below the FilesApi's `rootDirectory`. A repository without files (key-value, SQL, memory stores) answers `HEAD` and `info/refs` only and every `objects/...` path 404.
  - A POST to `git-upload-pack` / `git-receive-pack` whose `Content-Type` is not exactly `application/x-git-<service>-request` is answered 415 with http-backend's message.
  - A quarantined pre-receive's `GIT_ALTERNATE_OBJECT_DIRECTORIES` is the host's (new `GitHostEnvironment.alternateObjectDirectories`, read from `GIT_ALTERNATE_OBJECT_DIRECTORIES` by `createNodeGitHostEnvironment`) with the repository's objects appended, as tmp-objdir.c's `env_append`.
  - A local push (`git push <path>`) runs the receiving repository's hooks without the pushing side's repository variables (git's `local_repo_env`: `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_OBJECT_DIRECTORY`, `GIT_DIR`, `GIT_INDEX_FILE`, `GIT_CONFIG_COUNT`, ...; new `LOCAL_REPO_ENV`, `remoteHookSession(..., { localPush: true })`, `HookHost.unsetEnv`), as connect.c starts receive-pack; the host's alternates are appended for served HTTP and git:// pushes only.
- 4e839be: **git's native protocol over MessagePorts, WebSockets and libp2p streams, with backpressure.**
  
  - MessagePort: `messagePortDuplex(port)` and `serveGitOverPort(port, options)` run one git session per port on webrun-rpc's stream tier (`duplexOverPort` / `serveDuplexOverPort`): one chunk in flight per direction, the end of the client's input a half-close. `serveGitOverPortMux` / `connectGitOverPortMux` carry many sessions over one port (webrun-rpc's `overPipe` multiplexer, a 1 MiB window per session); `createMessagePortConnector` registers the first with a `GitTransportRegistry`, `createWebrunConnector` the second. The sentinel-based `createMessagePortDuplex`, `messagePortFetch` and `messagePortServe` are deprecated; the unused, unexported socket handler (`createGitSocketClient`, `handleGitSocketConnection`) is removed.
  - WebSocket: `webSocketDuplex(socket)` (binary frames, one session per socket; an empty binary frame ends its sender's direction; writes wait while `bufferedAmount` is high; a `ws` socket pauses while its reader lags; writes leave in frames of at most 64 KiB, a received frame over `maxFrameSize` (1 MiB) closes the socket; an error or an abnormal close fails the read side instead of looking like the end, and writes to a socket that is not open fail), `serveGitOverWebSocket(socket, options)` and `createWebSocketConnector({ createWebSocket?, connectTimeout? })` for `ws://` / `wss://` URLs, git-daemon's request line first.
  - libp2p: `libp2pStreamDuplex(stream)` over libp2p 3's message streams (`send` / `onDrain`, `close`, `abort`) and libp2p 1/2's `{ source, sink, closeWrite?, close? }` streams (`end` ends the write side; `close` aborts a stream whose peer stopped reading after `closeTimeout`; a failing sink fails the writes), `serveGitOverLibp2pStream(stream, options)` for a `GIT_LIBP2P_PROTOCOL` (`/git/1.0.0`) handler and `createLibp2pConnector({ dial, connectTimeout? })` for `libp2p://<peer>/<path>` URLs. No libp2p dependency.
  - `webrunClientDuplex` no longer queues without bound: writes go through `createByteQueue` (1 MiB high water mark, small chunks coalesced to 64 KiB) and return a promise while it is full (a push after the end, or once the reader stopped, rejects); it gains `end` (a half-close). `webrunServerDuplex(run)` and `serveGitOverWebrun(options)` serve `serveGitConnection` on any webrun-streams `serve`.
  - `createDuplexConnector({ name, schemes, open, connectTimeout? })` turns any byte stream the host opens into a connector.
  - `serveGitOverPortMux` serves at most `DEFAULT_GIT_MAX_PORTS` (64) sessions at once unless `maxPorts` says otherwise.
- de6af72: **Fetch and clone check what they received, as git does.**
  
  - **vcs-transport:** `fetchFromConnection` runs git's `check_connected` before it writes any ref: every new ref tip must reach only objects that are here, down to the existing refs and the alternates' refs (`connectivityErrors`, receive-pack's walk, so a fetch on top of a branch reads only what it brought). A deepening fetch is checked against its new shallow commits before the shallow file changes; a clone checks the refs it writes, except those in a pack index-pack found self-contained. A failure throws `FetchCheckError` with rev-list's lines (`fatal: bad object`, `error: Could not read`, `fatal: bad tree object`, `fatal: missing blob object`). `FetchClientOptions.fsckObjects` runs index-pack's `--strict` over each received pack (imported into a quarantine, so a refused pack leaves nothing behind): fsck of every object and every named object received or present (`fatal: did not receive expected object`), as a clone's `--check-self-contained-and-connected` also does. `RepositoryFacade.loadObject` reads an object's content, `PackImportOptions.onObject` reports each received object, and commits and tags the typed stores refuse are walked as git parses them (`lenientCommitHeader`, `lenientTagTarget`).
  - **vcs-core:** pack imports report every received object with its place in the pack (`onObject` of `importPack`, `installPack` and `SerializationApi.importPack`: whole entries first, then deltas).
  - **vcs-commands:** `git fetch` fails with git's `error: <url> did not send all necessary objects` (exit 1) and `git clone` with `fatal: remote did not send all necessary objects` when a server leaves history out, writing no ref. `fetch.fsckObjects` / `transfer.fsckObjects` (or `FetchCommand.setCheckFetchedObjects`) check received objects with `fetch.fsck.<msg-id>` severities and `fetch.fsck.skipList` (`fetchFsckOf`), in git's words (`error: object <id>: <msg-id>: <message>`, `fatal: fsck error in packed object`, `fatal: index-pack failed`). `FetchCommand.setCompatibility` picks 2.43's or 2.5x's output.
  - **Received links read in memory:** pack imports report the content of every received commit, tree and tag while they hold it (`onContent` of `importPack`, `installPack`, `unpackObjects`, `SerializationApi.importPack` and `PackImportOptions`), and the fetch client checks index-pack's links from it (`ReceivedLinks`) instead of reading every object back: a clone's self-contained check of 219k objects takes 30 ms instead of 4 s. An import into a quarantine opens none for an empty stream, and a fetch discards its quarantine on any failure before the commit (a response error after the pack included). fsck reads only the blobs it checks (`ReceivedObjectsFsck.wantsBlob`). Lenient commit/tag reads ask the object's type first (`storedObjectType`) and are used by `VcsRepositoryFacade.getCommitInfo` with a commit-graph too; `VcsRepositoryFacade.getObjectType` reads the object header. `fetch.fsck.*` is read in config order where the config lists its variables (`RemoteConfigStore.entriesWithPrefix`): unknown ids give git's `warning: Skipping unknown msg id '<id>'`, the first demoted fatal id dies, and a `fetch.fsckObjects`/`transfer.fsckObjects` that is no boolean dies with `fatal: bad boolean config value`.
- 5863bf1: **git hooks run through a portable host interface, and `git reset` refreshes the index as git does.**
  
  - `GitHostEnvironment.hookRunner` (optional) executes hooks; the commands find them as git's `find_hook` does (`core.hooksPath`, relative to the worktree top, else `$GIT_DIR/hooks` of the common git directory) through the repository's FilesApi (`Worktree.getFiles`), and a hook that is not executable gets the `advice.ignoredHook` hint (worded as the runner's `compatibility` says, 2.43 or 2.5x). Without a runner no hook runs, as before. On Node, `createNodeHookRunner` (vcs-utils-node) spawns the script, its stdout joined to its stderr where git joins them; pass it as `createNodeGitHostEnvironment({ hookRunner })`.
  - Hooks wired: commit (`pre-commit`, `prepare-commit-msg`, `commit-msg`, `post-commit`, `post-rewrite` for `--amend`; `setNoVerify`), merge (`pre-merge-commit`, `prepare-commit-msg`, `commit-msg`, `post-merge`; a refusal leaves the merge for `git commit`), checkout, switch, restore, clone and worktree add (`post-checkout`, its exit code in the result), rebase (`pre-rebase`, the post-checkout of onto, the picks' `prepare-commit-msg` and `post-commit`, `post-rewrite` "rebase"), cherry-pick and revert (the sequencer's `prepare-commit-msg` and `post-commit`), am (`applypatch-msg`, `pre-applypatch`, `post-applypatch`), push (`pre-push`, which can stop the push: `HookFailedError`), the receive side of a local push (`pre-receive`, `update`, `post-receive`, `post-update`, `push-to-checkout` for `updateInstead`, their output relayed as "remote: " lines), and the files ref store's batches (`reference-transaction`: `preparing` in 2.5x, `prepared`, `committed`, `aborted`; a refusal throws `RefTransactionAbortedError`). Commands expose what hooks wrote with `getHookOutput()` / `getHookStdout()`.
  - A commit with a hook runner updates HEAD in one transaction expecting its parent, as git's `update_head_with_reflog`.
  - vcs-transport: `PushClientOptions.prePush` (and `PushRefusedByHookError`), `relayPostReceive` for receive-pack (post-receive awaited before the side-band closes, as git), and the push client reads the side-band to its end so messages after the report reach `onProgress`.
  - `git reset` (mixed, and with paths) refreshes the index's stat data and reports "Unstaged changes after reset:" with `M`/`D`/`T`/`A`/`U` lines (`ResetCommand.getOutput()`), as `refresh_index` does; `setQuiet` and `setNoRefresh` as `-q` and `--no-refresh`, with the slow-refresh hint (`advice.resetNoRefresh`).
  - What a hook changes is taken as git takes it: `commit -a` reads the index lock back after `pre-commit` (`StagingIndexLock.reread`, `IndexFileLock.reread`); a partial commit (`setOnly`) gives its hooks git's temporary index (`$GIT_DIR/next-index-<n>.lock`: HEAD with the named paths), reads it back after `pre-commit` and removes it once the commit is made or given up. A hook that is a symbolic link counts only when its target is executable (followed through the FilesApi, else the host's `statFile`), and the Node runner reports a spawn failure (EACCES) as git's "cannot run".
  - reference-transaction: `committed` and `aborted` run once the ref locks are released; a deletion runs git's nested transaction on the packed store, and `Refs.remove(name, { deleteRefs })` runs the hook for refs under `refs/` (branch -d and tag -d pass `deleteRefs`, git's `delete_refs`); the hook context says which git version makes a call (`RefTransactionContext`). The receive side of a local push runs the remote's hook (a refusal makes receive-pack die, as git: the push fails with git's "fatal:" line and no ref moves); a command puts back the store's previous hook when it ends, and a command without a hook runner leaves a hook someone else set (`FileRefStore.setTransactionHook`) in place. A deletion that finds a ref lock or `packed-refs.lock` held tells the hook what git does (`aborted` only for the packed store's transaction, packed-refs.lock being taken before `prepared`). vcs-transport: `batchNonAtomic` (2.5x's two batches, each phase's update hooks run before its transaction, the deletions' committed before the rest's update hooks), `interleaveUpdateHook` (2.43's update hook then ref per command), `publishBeforeUpdate` (objects migrated after pre-receive, as git) and `BatchOptions.emptyTransaction`; the push client sends its commands in git's order (the remote's refs as advertised, then new ones).
  - rebase -i: `reword` runs `git commit --amend -e`'s hooks (pre-commit, prepare-commit-msg `commit HEAD`, commit-msg, post-commit, post-rewrite `amend`); `--continue` with staged changes those of `git commit -n -e` (prepare-commit-msg, post-commit, post-rewrite `amend` for an amend), with `GIT_REFLOG_ACTION` as git sets it.
- 53ecad0: **`GIT_GRAFT_FILE` everywhere grafts count, git's diffstat widths, log decoration filters, `fetch -v` / `--porcelain`.**
  
  - **Grafts file:** `commitGraphCompatible` takes `readGraftFile` (the file `GIT_GRAFT_FILE` names, read in place of `info/grafts`); the files commit-graph provider and `writeCommitGraph` pass the environment's, so a graph is neither read nor written while that file has grafts. `git fsck` reads the grafts file the environment names too (its walk, its deprecation hint, its commit-graph checks). `fsck`'s `git commit-graph verify` now reads grafted commits as git does once the grafts file is read: the grafted parents from the object database, no parents from the graph (`VerifyGraphOptions.ungraphedParents`), and the grafts file's `bad graft data` errors repeated by that second process. A relative `GIT_GRAFT_FILE` is read from the worktree top (the git directory when bare), where git's setup has changed to before opening it, not from the process's current directory: `graftFileReader` takes a `GraftFileBase` (the repository's FilesApi and directory, or a host directory), and `graftFileBaseDir` gives that directory for a git directory.
  - **`diff --stat` widths:** names are measured with git 2.56's character widths (`gitStrWidth`, git's `utf8_strwidth`: byte count for invalid UTF-8) and shortened behind `...` as git 2.55+ does (`gitCharWidthAt`, diff.c's `utf8_ish_width`: whole characters, invalid bytes one column, control characters none). `blame`'s author column uses the same widths.
  - **Decorations:** `createRefDecorationFilter` is `git log`'s decoration filter (`--decorate-refs`, `--decorate-refs-exclude`, `--clear-decorations`, `log.excludeDecoration`, `log.initialDecorationSet=all`, the default set), and `loadRefDecorations` takes it as `logOptions` (with `decorate` / `log.decorate=full` for full ref names in `%d`, `%D`).
  - **Fetch:** `FetchCommand.setVerbose` (`-v`: ` = [up to date]` lines, the remote column measured over them) and `setPorcelain` (`--porcelain`: `<flag> <old> <new> <ref>` lines in `display`); `fetch.output=compact` is honoured. As in git, a refused ref update stops the fetch before tag backfill (no second round trip is made) and before the remote HEAD is followed. With `--atomic`, the stale refs of `--prune` are deleted in the fetch's one ref transaction (git's prune_refs queues them there): a refused update writes no ref, deletes no stale ref and writes no `FETCH_HEAD` line; a transaction the ref store refuses (a D/F conflict) leaves everything as it was, skips the remote HEAD, and is reported as git reports it: the lines the updates were accepted with, then git 2.5x's error (`FetchResult.errors`, `FetchClientResult.refTransactionError`; `FetchRefUpdate.accepted` and `aborted`). Without `--atomic` the prune stays a step of its own, first. The tags of objects already here are fetched with the tips (git's find_non_local_tags), not in a second round.
- bbf5ca1: **`git hook run` and `git hook list`, configured receive hooks, and the reference-transaction hook of pack-refs.**
  
  - `git.hookRun(name)` (`HookRunCommand`) is `git hook run`: the arguments after `--` (`setArgs`), `--to-stdin` (`setToStdin`, read only when a hook runs; "could not open" is fatal, exit 128), `--ignore-missing`, git's "cannot find a hook named" error (exit 1), git 2.5x's refusal of unknown hook names (`setAllowUnknownHookName`; 2.43 runs any name), the configured hooks before the hooks directory's script and their exit codes or'ed together. The result carries git's exit status and stderr; `getHookOutput()` gathers the same.
  - `git.hookList(name)` (`HookListCommand`) is git 2.5x's `git hook list` with `-z` and `--show-scope`: configured hooks by friendly name (`disabled` / `event-disabled` marked), the script as `hook from hookdir`, "no hooks found" (exit 1). git 2.43 has none: the command throws its usage error there.
  - The receive side of local and served pushes runs git 2.5x's configured hooks (`hook.<name>.*` of the receiving repository) for pre-receive, update, post-receive, post-update, push-to-checkout and reference-transaction, as receive-pack runs them through the hook API (`OpenedRepositoryConfig.listWithOrigin`).
  - `pack-refs` and `gc` run the reference-transaction hook as git's `files_optimize`: the packed store's transaction (`<zero> <id> <ref>` for each loose ref packed, also when there is none), then one transaction per pruned ref in reverse name order; a refusal throws `RefTransactionAbortedError` with nothing packed or the rest left loose. `pack-refs` without `--all` or refs packs the loose tags as git does (`Refs.packRefs` takes `prefixes`), and per-worktree refs (`refs/bisect/` ...) stay loose.
  - Config values carry their scope (`ConfigValueOrigin.scope`: system, global, local, worktree; an included file's is the including file's).
  - `Refs.packRefs` returns how many refs it packed (`PackRefsResult.refsPacked` counts those) and takes `auto` (git 2.5x's `pack-refs --auto`, `should_pack_refs`: nothing locked and no hook unless `max(16, log2(packed-refs size / 100) * 5)` loose refs wait; `PackRefsCommand.setAuto`, and 2.5x's `gc --auto`) and `onError`. A loose ref whose object is missing stays loose (`error: <ref> does not point to a valid object!`, `FilesRefBatchOptions.hasObject`), as does a loose name failing check_refname_format; a ref changed between its packing and its prune keeps its loose file (`error: cannot lock ref '<ref>': is at X but expected Y`, its transaction ending after `preparing`). The error lines go to the hook output and `errors` of `PackRefsResult` / `GCCommandResult`.
  - `git hook run --to-stdin=<path>`: a relative path climbing above the repository's files is read from the host (never the worktree's file of the clamped name); one that cannot be read is git's fatal "could not open".
  - A broken `hook.<name>.*` configuration of the receiving repository makes receive-pack die (`ReceivePackDiedError` from a receive hook): a local push fails with git's fatal line and "the remote end hung up unexpectedly", a served HTTP push's answer ends without a report; no ref moves.
  - Config include paths resolve `.` and `..` (`include.path=../inc` of a repository's config, read by `FileWorktree.openRepositoryAt` and the working copy alike); one above the repository's files is read from the host where the files have a root directory.
- c72622c: **httpeers connectors, a server side for `messagePortDuplex`, and a transports guide.**
  
  - `@statewalker/vcs-transport-httpeers`: `createHttpeersConnector(options)` registers mesh peers with a `GitTransportRegistry`, so vcs-commands' clone, fetch, pull, push and ls-remote reach them. `httpeers://<peer>/<repo>` (default `mode: "http"`) is smart HTTP over the mesh through `meshRemoteFetch`: a webrun caller to the peer (`call(peer)`, with the membership token, sent only to that peer's origin) or a `fetchImpl` that already reaches peers (`peerUrl`). `httpeers+git://<peer>/<repo>` (`mode: "native"`) is git's native protocol on a stream the host opens (`openStream`, e.g. httpeers-libp2p's `openDuplex`), the token in the stream's open frame. `meshGitDuplexHandler(options)` serves that side, mounted at `HTTPEERS_GIT_DUPLEX_PATH` (`/git`) of httpeers-libp2p's duplex mounts: the token is verified as `meshGitHandler` verifies a request's (a refusal is git's `ERR access denied: …`), then `serveGitConnection` serves the repository the request line names with the same capability rules (`git:read` to fetch; `git:write`, or `git:write-own` inside `refs/peers/<peerId>/*`, to push; receive-pack only with `enableReceivePack`; `daemon.*` never overrides). The stream's proven peer is its only identity (an `access.provenPeer` is ignored). Its `guard(serve, caller, context)` option wraps each authorized stream, e.g. with httpeers-access's `guardStream` to end a revoked member's stream; `MeshCaller.issuedAt` (the token's `iat`) lets a member re-admitted with a newer token through. The peer of an httpeers URL must be letters, digits, `-` or `_` (no `user@`, no `:port`); a `fetchImpl` needs `peerUrl`, which carries the case-sensitive peer id in the path, and a `call` connector addresses its requests to `HTTPEERS_CALL_ORIGIN`. `withMeshToken`/`meshRemoteFetch` take a `scope`: the token goes only to that base URL and below it, and a redirect out of it is refused; the connector pins the token to the repository's URL, as every peer behind one edge shares an origin.
  - `@statewalker/vcs-transport`: `serveOverPort(port, run, options?)` runs any server (`serveOverDuplex` for a fixed service, `serveGitService`) on one end of a port whose other end is `messagePortDuplex`: the non-deprecated replacement for the server side of `createMessagePortDuplex`. `serveOverPort` and `serveGitOverPort` close their port once the session is over (right away when the client took the whole answer, else `lingerTimeout`, default `DEFAULT_PORT_LINGER_TIMEOUT` = 1 s, after the server settled), which closes the other end of a `MessageChannel` too, so a session nobody closes keeps no worker or Node process alive; their teardown closes the port as well. `messagePortDuplex`'s `close` closes its port (idempotent), and a real `MessagePort`'s `close` event fails a session whose other end went away instead of leaving it waiting. `webrunServerDuplex` takes `onDrained` (the run settled and every byte it wrote was handed on). `createDuplexConnector` aborts a pending `open` when the request's `signal` aborts, as when `connectTimeout` passes. A user guide, `docs/transports.md`, covers choosing a transport, registering connectors with `Git.fromWorkingCopy(workingCopy, { transports })`, client and server examples for HTTP, git://, ssh, MessagePort, WebSocket, libp2p and HTTPeers, and the security notes for serving. `createMessagePortDuplex`, `messagePortFetch` and `messagePortServe` stay deprecated (the integration tests still use them).
  - `@statewalker/vcs-workspace`: the `duplexRemote` example uses `messagePortDuplex` / `serveOverPort`.
- bd31e0f: **git's native protocol over any byte stream: `git://` and ssh connectors on host hooks, and a git-daemon server.**
  
  - `Duplex.end?()` half-closes a stream's write side. The native clients end it where git closes its end (after a push's request, after the final flush of a fetch); a transport without it is left as it is. Node sockets that carry it need `allowHalfOpen: true` on both ends.
  - `serveGitConnection({ duplex, resolveRepository, enableReceivePack, ... })` serves a connection as git-daemon does: it reads the request line (`readGitDaemonRequest`, without losing the bytes after it), refuses as daemon.c does (`ERR access denied or repository not exported: <path>`, or the informative reasons; aliases such as `/../`, receive-pack unless enabled, a repository's `daemon.uploadpack` / `daemon.receivepack` override, upload-archive), and runs upload-pack (v0, v1, v2) or receive-pack with the repository's settings. `serveGitService` serves a session whose service, path and `GIT_PROTOCOL` arrived out of band (an ssh channel; `parseGitServiceCommand` reads `git-upload-pack '<path>'`).
  - `createGitDaemonConnector({ openSocket })` (`git://`, port 9418) and `createSshConnector({ exec })` (`ssh://`, `git+ssh://`, `ssh+git://`, `host:path`: git's `git-upload-pack '<path>'` with `sq_quote`, `GIT_PROTOCOL=version=<n>`), registered by `createDefaultTransports({ openSocket, exec })` only when the host gives the hook. `GitConnectRequest.program` carries `--upload-pack` / `--receive-pack` and `remote.<name>.uploadpack` / `receivepack`.
  - Served paths are client input: both modes refuse git-daemon's aliases (`daemon_avoid_alias`: `..`, `//`, `/./`, a trailing `/.` or `/..`), a NUL and a backslash before `resolveRepository` sees them (`isUnsafeServicePath`; an implicit session's relative and `~/` paths checked as if below `/`). `createBasePathResolver({ files, basePath, openRepository, exportAll, userPath, strictPaths, whitelist })` maps a path as git-daemon does: base-path join, `~user` only through `userPath` (an empty user, `~` or `~/x`, refused), an empty path refused, enter_repo's `.git` suffixes, the directory list, `git-daemon-export-ok` unless `exportAll`, and nothing outside the base (symbolic links followed where the FilesApi reads them).
  - Served settings layer as git's config files do: git's defaults, the operator's `settings`, what the repository's config sets explicitly (`explicitServerSettingsFromConfig`; `serverSettingsFromConfig` still gives every key), then the resolver's `settings`; hidden ref lists concatenate in layer order across `hideRefs` and the service lists (`layerServeSettings`), so a repository's `!pattern` never unhides a ref the resolver hides. An implicit session ignores `daemon.*` unless `allowOverride`, and refuses with one text unless `informativeErrors`. `serveGitConnection` takes `initTimeout` and `timeout` (git-daemon's `--init-timeout` / `--timeout`; `timeout` bounds reads and writes alike, so a client that stops reading is cut off).
  - ssh: a host or user starting with `-` is refused ("strange hostname '<user@host>' blocked"), and `sshArgs(target)` gives an ssh client's arguments with `--` before one `user@host` argument and a checked port. `parseGitServiceCommand` reads the command as git-shell's `sq_dequote` (nothing after the quoted argument, no `-` argument).
  - Smart-HTTP `info/refs` failures use git's words: "fatal: repository '<url>/' not found", "fatal: Authentication failed for '<url>/'", "fatal: unable to access '<url>/': The requested URL returned error: <code>", a `text/plain` body first as `remote:` lines.
  - `ls-remote` keeps the v2 symref and peeled data (`RemoteRef.symbolic`, `target`, `peeledObjectId`), takes the default branch from HEAD's symref, sends `ref-prefix` for `--heads` / `--tags` over v2 (with `ref-prefix HEAD`, so the default branch is still known), shows both kinds with both flags, and passes `setUploadPack` (else `remote.<name>.uploadpack`) to the connector. `fetch().setUploadPack()` and `clone().setUploadPack()` (git's `--upload-pack` / `-u`) too.
  - vcs-commands: `servedRepositoryOf(openedRepository, { hooks })` gives `serveGitConnection` a repository with the settings git's receive-pack reads from it (the `receive.*` and hidden ref ones through its `config`, so only what that sets overrides the operator's).
  - `IdleTimer` and `abortErrorOf` are no longer exported from the package root.
- d489ee7: **Local push respects every worktree and the target's config; clone refuses a non-empty destination.**
  
  - A push to a local repository refuses to update or delete a branch checked out in any worktree of the target, linked ones included, as git's `find_shared_symref` does (a worktree that is rebasing or bisecting a branch counts too). receive-pack takes these branches as `checkedOutBranches` (`serveOverDuplex` and the smart-HTTP server's `receivePack` options), so a server for a repository on disk can apply the same rule.
  - Local receive-pack and upload-pack read the target's configuration, as git's do: `receive.denyNonFastForwards` (unset, forced updates are accepted, as in git), `receive.denyDeletes`, `receive.denyCurrentBranch` (`refuse`/`true`, `false`/`ignore`, `warn`, `updateInstead`; unset, refused with git's advice), `receive.denyDeleteCurrent`, `receive.shallowUpdate`, and `transfer.hideRefs` with `uploadpack.hideRefs` or `receive.hideRefs` for fetch, ls-remote and push. `serverSettingsFromConfig` (vcs-transport) is that mapping, and `httpServerSettings` shapes it for the HTTP server. `ReceiveDenyAction` widens `denyCurrentBranch` and `denyDeleteCurrent`.
  - `receive.denyCurrentBranch=updateInstead` updates a clean worktree to the pushed commit (git's `push_to_deploy`, through `ReceivePackConfig.updateWorktree`) and refuses one with unstaged or staged changes in git's words. The push-to-checkout hook is not run.
  - A repository facade made by `createRepositoryFacade` records accepted shallow pushes (`updateShallow`) when its refs keep a shallow list.
  - `clone` refuses a destination that has refs, index entries or worktree files, or that the local source resolves to, with git's "destination path '<dir>' already exists and is not an empty directory." (exit 128), before anything is written, over smart HTTP too. `setDirectory` names the directory in that message.
  - A clone of an empty repository with `--single-branch` writes no fetch refspec, and `--branch` on it fails with git's "fatal: Remote branch <b> not found in upstream <remote>". A clone of a corrupt local source fails with git's "aborting due to possible repository corruption on the remote side" lines (exit 128). A fetch of a ref the remote does not have (a hidden one included) fails with "fatal: couldn't find remote ref <ref>".
  - `Worktree.openRepository` opens a linked worktree (a gitfile into a `commondir`) as a remote, with that worktree's own HEAD; a linked worktree's git directory is not bare. `OpenedRepository` carries `commonDir`, `config` and `worktrees`.
  - `rebase().setUpstream("")` fails with "fatal: invalid upstream ''".
  - An uppercase full object id names its object: `tag().setObjectId()` (which also takes any revision), `commit().setParentIds()` and the other setters taking ids store it lowercase, and `setHead` takes it as a commit. Loose refs, packed refs and nested HEADs holding an uppercase id read as git reads them (lowercased), so `branch -m`, `commit` and `pack-refs --all` work on such repositories.
- 2796b2d: **Pack reachability bitmaps (`.bitmap` v1), read, used and written as git does.**
  
  - **vcs-utils:** `EwahBitmap` (git's `ewah/`: 64-bit words held as two halves, run-length words, `ewah_set`/`ewah_add`/`ewah_xor` in git's exact buffer layout, JavaEWAH serialization) and `RawBitmap` (git's uncompressed `struct bitmap`, `bitmap_to_ewah`).
  - **vcs-working-tree:** the untracked cache and split index use the shared `EwahBitmap` (`Ewah` is now an alias of it).
  - **vcs-core:** `parsePackBitmap` reads a pack's bitmap (header and options, type bitmaps, XOR-compressed entries, lookup table, name-hash cache), checks its trailing SHA-1 and pack checksum, and refuses a damaged file with git's message (`PackBitmapError`); `PackSet.bitmap()` loads the first usable one (`bitmapErrors` holds git's error lines). `bitmapWalk` enumerates wants minus haves through it (unbitmapped tips walked down to bitmapped commits, objects outside the pack in an extended index, the `blob:none`, `tree:0` and `object:type` filters), and `listObjects({ bitmap })` and `exportPack` (`useBitmaps`, git's `pack.useBitmaps`) use it. `writePackBitmap` writes git's file byte for byte: `bitmap_writer_select_commits`' selection, the XOR choice of `compute_xor_offsets`, 2.5x's or 2.43's entry order, the lookup table and name-hash cache. `PackFile` gains `packOrder()`, `idAt()` and `indexOf()`; `PackObjectRef` and `ListedObject` take a `nameHash`.
  - **vcs-transport:** `createRepositoryFacade({ useBitmaps })`.
  - **vcs-store-files:** `repack({ writeBitmaps })` (`git repack -b`, `repack.writeBitmaps`, git's default of writing for `-a` in a bare repository, `pack.writeBitmapHashCache`, `pack.writeBitmapLookupTable`, `pack.preferBitmapTips`) writes the new pack's bitmap through a temporary file, drops a stale one, refuses `-b` without `-a` (`IncrementalBitmapError`) and warns as git when alternates keep objects out; `gc` writes one in a bare repository.
  - **vcs-commands:** fsck verifies bitmap checksums as each git version does (`verify_bitmap_files`); served repositories honour `pack.useBitmaps`; push passes `setUseBitmaps` on.
  - **Fixes after review:** name hashes are git's `pack_name_hash` over the path's bytes (non-ASCII and non-UTF-8 names, only git's isspace bytes skipped), trees and blobs named by refs are listed as git's pending objects (named "", before the commits' trees; `listObjects({ tipPaths })` names index entries and cache-tree nodes), the plain walk marks only edge trees uninteresting, `pack.preferBitmapTips` is matched as each version does (`isPreferredBitmapTip`), `repack.packKeptObjects` and `push.useBitmaps` are read and local transports pass the remote's `pack.useBitmaps`, a bitmap the new pack cannot close fails the repack before anything is replaced (`BitmapWriteError`), the bitmap is not used when no have is in its pack, and bitmaps claiming more objects than their pack are refused (stray bits ignored).
- 966768c: **Partial clones fetch absent objects lazily, as git does; gc, repack and fsck handle promisor objects.**
  
  - **vcs-core:** `GitObjects.promisor` (`ObjectPromisor`, `createObjectPromisor`, `withLazyFetch`): a read (`get`, `getNow`, `getRaw`) of an absent object asks the installed `PromisorFetcher` once and reads again; `has` never fetches. `prefetch(ids)` fetches the absent ones in one batch, `objects.withoutLazyFetch` is the store as git's `fetch_if_missing = 0` reads it, `isPromisorObject` / `promisedObjects` / `promisorPackObjects` follow packfile.c's `is_promisor_object`. A promisor remote that cannot send an object it promised throws `PromisorFetchError` (`could not fetch <id> from promisor remote`). `Blobs.prefetch` and `Blobs.mayFetch` let checkouts plan absent blobs and fetch them in one batch. `listObjects({ excludeObjects })` is `--exclude-promisor-objects`.
  - **vcs-transport:** `fetchPromisedObjects` is the lazy fetch git runs (`fetch --filter=blob:none --stdin` with the noop negotiator, no ref listing, no tags or refs written, a kept promisor pack); `FetchClientOptions.refetch` (`git fetch --refetch`); a deepening fetch under a filter checks connectivity as a partial clone's.
  - **vcs-store-files:** the files backend wraps its objects with the promisor (promisor packs known by their `.promisor` files). `gc()` and `repack()` run in a partial clone as git's: the promisor objects stay out of the walk and `repack -a` writes every object of the promisor packs into a promisor pack of its own with an empty `.promisor` file (`repack_promisor_objects`). `RepackOptions.filter` is `git repack --filter=<spec>` (the filtered-out objects in a pack beside the new one). `promisorExclusions`.
  - **vcs-commands:** every command installs a `PromisorFetcher` (`createPromisorFetcher`, `installPromisorFetcher`) that fetches from the promisor remotes in git's order (`promisorRemotes`: `remote.<name>.promisor`, `.partialclonefilter`, `extensions.partialClone` last), honouring `GIT_NO_LAZY_FETCH` (git 2.45+: "lazy fetching disabled; some objects may not be available"). Checkout, switch, reset, clone and the other unpack-trees writers prefetch the blobs they write in one batch (`check_updates`), diff prefetches its pairs for patch and stat outputs (`diff_queued_diff_prefetch`) and rename detection its candidates (`basename_prefetch`, `inexact_prefetch`), merge-ort the blobs of its content merges, so `log -p`, status and merges fetch as often as git. `FetchCommand.setFilter` (`--filter`, `--no-filter`, partial_clone_register) and `setRefetch`; a fetch from a promisor remote uses its `partialclonefilter`. Fetch, clone, fsck, gc and repack walk with lazy fetching off. `FsckCommand` treats promisor objects as git's fsck does (reachable without being walked, never missing).
  - **vcs-working-tree / vcs-utils-node:** `GitHostEnvironment.noLazyFetch` (`GIT_NO_LAZY_FETCH`).
  - **Review fixes:** promisor-pack imports (filtered fetch and clone, the lazy fetch) run git 2.48+'s `repack_local_links`, packing the local objects a received promisor pack links to into one more promisor pack (`ObjectPromisor.localLinkObjects`, `RepositoryFacade.repackLocalLinks`), and gc/repack walk the stored objects promisor objects link to as roots, so a pushed commit the server built on is never pruned; the lazy fetch checks that every wanted object arrived (git's `did not send all necessary objects`, then `PromisorFetchError`), runs `fetch.fsckObjects`/`transfer.fsckObjects`, and transport commands use their own transports and credentials for it (`installPromisorFetcher` for later commands); walks that must not fetch read through `objects.withoutLazyFetch` / `historyWithoutLazyFetch` instead of a store-wide switch (`ObjectPromisor.withoutLazyFetch` is gone), served and received packs included; fsck dies as git on an unreadable promisor pack object (`PromisorObjectReadError`, exit 128); a remote with only `partialclonefilter` counts as a promisor remote.
- 979230c: **git's proc-receive hook and report-status-v2.**
  
  - receive-pack hands the commands `receive.procReceiveRefs` matches (`[a][d][m][!]:<prefix>`, as git's `proc_receive_ref_matches`) to the proc-receive hook instead of updating them: after pre-receive and the publication of the pushed objects, over git's proc-receive protocol (`version=1` with the `atomic` and `push-options` features, the commands, the push options the hook asks for), reading its `ok`/`ng` report and its `option refname|old-oid|new-oid|forced-update|fall-through` lines with git's errors for a broken hook (`cannot find hook 'proc-receive'`, `proc-receive version 'N' is not supported`, `fail to negotiate version with proc-receive hook`, `proc-receive reported status on unknown ref`, `proc-receive failed to report status`, ...). Its commands skip the update hook and the ref transaction; an atomic push fails as git's does (`fail to run proc-receive hook`, the transaction's error given to the hook's commands too); post-receive is told each report. Wired on the local push, the served (HTTP, git://, duplex) receive path and `remoteHookSession` (found as `find_hook` finds it: no configured hook). `ReceivePackHooks.procReceive`, `ReceivePackConfig.procReceiveRefs`, `runProcReceive`, `parseProcReceiveRef`, `procReceiveRefMatches` are exported; `serverSettingsFromConfig` reads `receive.procReceiveRefs`.
  - **Behaviour change:** receive-pack advertises `report-status-v2`, as git does, and answers in it when the client asks (the hook's rewrites as `option` lines); report-status otherwise.
  - send-pack asks for `report-status-v2` when offered and keeps the server's rewrites (`PushRefUpdate.reports`, `RemoteRefUpdate.reports`): the push report prints one line per rewrite as git's `print_ref_status` (` * [new reference]   HEAD -> refs/pull/123/head`), the remote-tracking refs follow each, and `PushResult.porcelain` (`formatPushStatus(..., { porcelain: true })`) gives `git push --porcelain`'s stdout.
  - `HookRunner.start` (vcs-working-tree) starts a hook with its stdin and stdout piped while it runs; `createNodeHookRunner` implements it, and `HookSession.start` (vcs-commands) uses it.
- 979230c: **proc-receive: the review's fixes.**
  
  - `PushCommand` checks the remote-tracking refs a server's report names before writing them, as git's `update_one_tracking_ref` / `refs_update_ref`: an `option new-oid` of an object the client does not have, or an `option refname` no ref may have (`refs/heads/a..b`, `refs/heads/../../x`), is refused with git's error line (`error: update_ref failed for ref '<ref>': trying to write ref '<ref>' with nonexistent object <id>` (2.43: `cannot update ref '<ref>': ...`), `refusing to update ref with bad name '<ref>'`; a deletion `error: refusing to update ref with bad name '<ref>'`) in `PushResult.errors`; the push still succeeds, as git's exits 0.
  - **Behaviour change:** every ref store's `set` refuses a name git's ref transaction refuses (`check_refname_format` with one level allowed): the files store wrote such names as loose files (one outside the refs for `..` components), memory, KV and SQL stores kept them.
  - send-pack fails a push whose report has an `option` line without its `ok` (`error: 'option' without a matching 'ok/ng' directive`, `PushClientResult.reportFailed`, `PushResult.failed`, no porcelain `Done`) and warns of reports on refs it did not send (`warning: remote reported status on unknown|unexpected ref: <ref>`), as git's `receive_status`.
  - receive-pack's `hookTimeoutMs` covers the proc-receive hook: past it the hook is stopped (`ProcReceiveProcess.kill`, `HookProcess.kill`, the Node runner kills the child) and the commands it did not report fail `fail to run proc-receive hook` (every command of an atomic push). A proc-receive `ng <ref> ` keeps its empty reason, so the client shows `[remote rejected] ... ()` as with git.
  - proc-receive's stderr reaches the pushing user as the hook writes it (`HookRunner.start(invocation, { onStderr })`, git's `copy_to_sideband`) instead of being kept whole until it exits.
  - `receive.procReceiveRefs` without a value makes receive-pack die before its advertisement with git's lines (`error: missing value for 'receive.procreceiverefs'`, `fatal: bad config variable ... in file 'config' at line N`; `ServerConfigSettings.receivePackConfigError`, `ReceivePackConfig.configError`; HTTP answers 500).
- 68c571d: **Reflog lines as native git writes them, and `git worktree` from a bare repository.**
  
  - **vcs-commands:** every ref update of the porcelain writes git's reflog line, with the old and new ids, git's committer identity and git's message: `checkout: moving from main to feat` (HEAD only; a detached HEAD named by its full id), `commit: <subject>` / `commit (initial)` / `commit (amend)` / `commit (merge)` / `commit (cherry-pick)` (branch and HEAD), `reset: moving to <rev>`, `merge <names>: Fast-forward` / `Merge made by the 'ort' strategy.`, `rebase (start): checkout <onto>`, `rebase (pick)` / `(continue)`, `rebase (finish): <branch> onto <id>` and `returning to <branch>`, `rebase (abort): returning to <branch>`, `cherry-pick: <subject>`, `revert: <subject>`, `pull[ --rebase]: Fast-forward` (a `pull --rebase` that only fast-forwards merges `--ff-only --autostash`, as git; `--rebase` / `--autostash` are in the message only when given with `setRebase` / `setAutoStash`, not from the configuration), `clone: from <url>` (HEAD, the branch, `refs/remotes/<remote>/HEAD`; the remote's refs unlogged), `fetch[ --atomic][ <remote> <refspecs>]: fast-forward` / `forced-update` / `storing head` / `storing tag` / `storing ref` / `updating tag` (also under `fetch --atomic`, each ref its own message), `fetch` for `refs/remotes/<remote>/HEAD` set by `fetch.followRemoteHEAD`, `branch: Created from <start>` / `Reset to <start>`, `Branch: renamed a to b` (the log carried over), `update by push`, the `reset: moving to HEAD` of `stash push` and of `merge --abort`, `remote: renamed <old> to <new>` (a ref's log, the remote HEAD's included, carried over as git 2.5x does; a ref without a log gets none), and `tag: tagging <abbrev> (<subject>, <date>)` / `(tree object)` / `(blob object)` / `(other tag object)` (logged only with core.logAllRefUpdates=always). One command reads the clock once, so its lines share a time (a rebase's finish logs the branch and HEAD at one time, as git's single default date). The identity is git's `git_committer_info`: `GIT_COMMITTER_NAME/EMAIL/DATE` from the host environment, else `user.name` / `user.email` and the clock (a commit's committer for the commands that commit). The messages live in one place (`reflogMessages`, `committerIdent`, `parseGitDate`); `GitCommand.setReflogAction` is git's `GIT_REFLOG_ACTION`. `stash push` writes its index and untracked commits' messages with git's line end (the same stash ids as git). **`git pull` (changed):** without `setRebase`, `branch.<name>.rebase` and then `pull.rebase` decide whether a pull rebases, as in git (`isRebase()` reports only the option). A rebasing pull refuses a dirty tree before fetching with git's `cannot pull with rebase: You have unstaged changes.` (or `Your index contains uncommitted changes.`) unless it autostashes: `PullCommand.setAutoStash` is `--autostash` / `--no-autostash`, default `pull.autoStash`, then `rebase.autoStash`; the refusal is a result with `rebaseUsed: true`, `successful: false` and `rebaseResult.status` `UNCOMMITTED_CHANGES`, and `PullResult.fetchResult` is now optional (undefined then). A rebasing pull that fast-forwards still reports `rebaseUsed: true`, with `rebaseResult.status` `FAST_FORWARD` (and the merge's `mergeResult`). `RebaseCommand.checkCleanWorkTree(action)` is git's `require_clean_work_tree`. `FetchCommand.setAtomic` is `git fetch --atomic`. `Git.fromWorktreeAdmin` runs `worktree add/list/prune/lock/unlock/remove/move/repair` from a bare repository (`list` shows it `(bare)`); commands that need a working tree refuse there with git's `this operation must be run in a work tree`.
  - **vcs-core:** `Refs.set` and `Refs.setSymbolic` take an optional reflog line (`RefLogOptions`: `message`, `ident`); `setSymbolic` with a message logs as git's `create_symref` (old resolved id to the target's id, nothing for an unborn target); with `SymbolicRefLogOptions.reflog` it writes the lines given instead (a renamed symbolic ref's log). `RefCommand.message` gives one update of a batch its own reflog message. `symrefReflogWrites`. `BatchOptions.skipReflog` writes no reflog line (git's initial transaction). `symrefReflogLine`, `logsByDefault`, `defaultReflogIdent`. `MemoryRefs` logs both.
  - **vcs-store-kv, vcs-store-sql:** `set` and `setSymbolic` write the reflog lines they are given (`set` as a one-ref batch, `setSymbolic` as create_symref), so the porcelain logs on these backends too.
  - **vcs-store-files:** the files store and a linked worktree's refs honour those reflog lines; `worktree add` logs the new worktree's HEAD by the calling repository's `core.logAllRefUpdates` default, as git 2.5x writes it from the caller (from a bare repository nothing is logged); `GitLinkedWorktrees.openAdmin` gives a bare repository's history and configuration without a working copy.
  - **vcs-working-tree:** `WorktreeAdmin` and `LinkedWorktrees.openAdmin`; `GitHostEnvironment.committer` carries git's committer variables.
  - **vcs-transport:** fetch writes git's per-ref reflog messages (`reflogAction`, `reflogIdent`, `skipReflog`; `fetchReflogWhat`).
  - **vcs-utils-node:** `createNodeGitHostEnvironment` reads `GIT_COMMITTER_NAME`, `GIT_COMMITTER_EMAIL` and `GIT_COMMITTER_DATE`.
- 2523eff: **Repository ownership checks as git: `safe.directory`, "detected dubious ownership" and
  `safe.bareRepository`.**
  
  ```typescript
  const environment = createNodeGitHostEnvironment(); // effectiveUid: process.geteuid()
  const files = createNodeFilesApi({ rootDir: "/" });
  // git's setup discovery: refuses another user's repository unless safe.directory lists it,
  // and a bare repository found by walking up while safe.bareRepository=explicit
  const found = await discoverRepository({ files, cwd: process.cwd(), environment });
  ```
  
  `discoverRepository` (vcs-store-files) walks up from a directory as git's
  `setup_git_directory_gently` does and applies `ensure_valid_ownership` (gitfile, worktree and
  git directory owned by the current user, root's `$SUDO_UID`, `GIT_TEST_ASSUME_DIFFERENT_OWNER`)
  and `safe.bareRepository`; an explicit `gitDir` skips both, as `$GIT_DIR` does. The
  protection is opt-in: library callers get git's local checks only by calling
  `discoverRepository`; a `FileWorktree` or `createGitFilesBackend` constructed directly is
  unchecked. The owner checks need an environment with `effectiveUid`. The protected
  configuration is read only when an owner check fails or a bare repository is found.
  `safe.directory` and `safe.bareRepository` are read only from the protected configuration
  (`readProtectedConfig`: system, global, command line; read without a git directory, so
  `includeIf.gitdir:`, `gitdir/i:` and `onbranch:` never hold there, while
  `hasconfig:remote.*.url:` matches the remote URLs of those sources, as git), with git 2.5x's matching (`*`, real
  paths, `<path>/*`, `.`, `%(prefix)/`, `~/`, an empty value resetting, the "not absolute"
  warning) or 2.43's (`compatibility: "2.43"`: literal paths). Refusals carry git's text
  (`DubiousOwnershipError`, `UnsafeBareRepositoryError`, `ProtectedConfigError`, exit 128).
  
  `Worktree.openRepository` checks the repository as git's `enter_repo` (receive-pack,
  http-backend, git-daemon) before it reads its config or alternates, unless
  `checkOwnership: false`; served refusals answer as git's (HTTP 500 as http-backend's
  `die_webcgi`, a dropped git:// connection as git daemon's dying child); `OpenedRepository.checkOwnership()`
  checks later. A local push refuses another user's repository (receive-pack's lines plus
  "Could not read from remote repository"), a local clone refuses to copy one, while local
  fetch, ls-remote and `clone --no-local` read any owner's (git 2.48+'s upload-pack).
  
  `GitHostEnvironment` gains `effectiveUid`, `sudoUid`, `assumeDifferentOwner`,
  `commandLineConfig` and `prefix`; `createNodeGitHostEnvironment` fills them from the process
  (`effectiveUid: null` turns the checks off) and parses `$GIT_CONFIG_COUNT` /
  `$GIT_CONFIG_PARAMETERS` (`commandLineConfigOf`: what git cannot parse is git's fatal
  "unable to parse command-line config", kept as `commandLineConfigError`), and expands
  `~user/` through `expandUserHome` (`/etc/passwd` read through the FilesApi). Owners come from the FilesApi's `lstat`
  (`LinkStats.uid`); without an effective uid or owners (browser, memory, KV/SQL, Windows) the
  checks pass, as git's do without file owners.
- d676bf4: **upload-pack serves partial clone filters as git does.**
  
  - **vcs-core:** `parseObjectFilter` parses `--filter` specs as git's list-objects-filter-options.c (`blob:none`, `blob:limit=<n>[kmg]`, `tree:<depth>`, `sparse:oid=<blob-ish>`, `object:type=<type>`, percent-encoded `combine:`), refusing with git's messages (`ObjectFilterError`; 2.43's where they differ). `listObjects({ filter })` and `ExportOptions.filter` omit what the filter omits: through the bitmap for the filters git's bitmaps apply (`canFilterBitmap`: blob:none, blob:limit, tree:0, object:type, combine of those; `bitmapWalk({ objectFilter })`), else in a walk in git's order whose filters (`startObjectFilter`) answer as list-objects-filter.c's, the order-dependent `tree:<depth>`, `sparse:oid` and `combine:` included; the wants and what their tags peel to are always sent.
  - **vcs-transport:** `uploadpack.allowFilter` advertises `filter` (v0) and `fetch=... filter` (v2); `uploadpackfilter.allow`, `uploadpackfilter.<choice>.allow` and `uploadpackfilter.tree.maxDepth` refuse with git's `ERR` lines (`UploadPackFilterPolicy`, read by `explicitServerSettingsFromConfig`, `serveOverDuplex({ uploadPackFilter })`, the smart-HTTP servers). The facade resolves `sparse:oid` names (an id, a ref, `<rev>:<path>`) and fails the pack as pack-objects dies (`PackObjectsError`). The fetch client asks for the `filter` capability in v0 and, from a server that takes none, drops the filter with git's warning (`onWarning`) and checks the fetch as a full one. The v0 server no longer reads past the wants' flush for a filter.
  - **vcs-working-tree:** `sparseFilterMatcher` matches a `sparse:oid` blob's patterns as git's `path_matches_pattern_list` (non-cone).
  - **vcs-commands:** served repositories (`servedRepositoryOf`, the local transport) apply their filter configuration and parse `sparse:oid` patterns.
  - **Hardening and partial clones:** the filtered and plain object walks run on explicit stacks (linear at any depth) and enforce git's `core.maxTreeDepth` (default 2048; `TreeDepthError`, served as pack-objects' `fatal: exceeded maximum allowed tree depth`), `sparse:oid` blobs over 100 MiB are refused with git's warning, names resolve as get_oid does (abbreviated and upper-case ids, `~`/`^` suffixes), an unreadable `uploadpack.allowFilter`/`uploadpackfilter.*` value refuses to serve (`UploadPackFilterPolicy.configError`), and v0 checks the filter line as it reads it; on the client a filtered pack is kept with a `.promisor` file (`markPromisorPack`), the new tips are walked allowing only the objects the filter leaves out (`filterPromises`: a server that sends no trees for `blob:none` is refused with rev-list's `bad tree object`), and `CloneCommand.setFilter` records `remote.<name>.promisor`/`partialclonefilter` with repository format 1 as git's partial_clone_register (absent objects are not fetched lazily yet).
- 65e2515: **Server-side parity: a smart-HTTP server over served repositories, the quarantine path for hooks, and local remotes from bare repositories.**
  
  - **vcs-transport:** `createServedHttpHandler` / `createServedFetchHandler` serve smart HTTP from the same `ServedRepository` resolver `serveGitConnection` uses: the repository's hooks run for a push (through `servedRepositoryOf`: pre-receive, update, post-receive, post-update, push-to-checkout, and reference-transaction through `around`, which now lasts until the push has ended), settings are layered as `serveGitService` layers them (`resolveServeSettings`), and services are enabled as git's `http-backend` enables them (`http.uploadpack`, `http.receivepack` for authenticated users only by default via `remoteUser`, `http.getanyfile`; refusals are an empty 403, unknown paths 404, the wrong method 405). `createFetchHandler` is unchanged. `ReceivePackHookContext.quarantinePath` names the push's quarantine directory while its objects are quarantined; `RepositoryQuarantine.path` carries it. `ReceivePackServerOptions` takes `relayPostReceive`, `batchNonAtomic`, `interleaveUpdateHook`, `publishBeforeUpdate` and `preReceiveSeesRefused` (pre-receive given every command, refused ones included, as git's `run_receive_hook` with `skip_broken` 0), as `serveOverDuplex` does. `configBoolOf` reads a boolean of a served repository's config. The handlers' context takes `done`, the promise of the whole run.
  - **vcs-core:** `ObjectQuarantine.path`: the quarantine's directory, where the backend keeps one in files.
  - **vcs-store-files:** the files quarantine reports its `objects/tmp_objdir-incoming-<id>` directory; `openAdmin()` of a bare repository gives `bareRepository` (open other repositories by path from the git directory, `FETCH_HEAD`).
  - **vcs-working-tree:** `WorktreeAdmin.bareRepository`.
  - **vcs-commands:** receive hooks get `GIT_QUARANTINE_PATH`, `GIT_OBJECT_DIRECTORY` and `GIT_ALTERNATE_OBJECT_DIRECTORIES` (tmp-objdir.c's `tmp_objdir_env`) during pre-receive, in local, duplex-served and HTTP-served pushes, so a hook running native git reads the pushed objects; pre-receive sees commands refused before it (a hidden ref) as git's does. A bare repository's working copy (`Git.fromWorktreeAdmin`) fetches, pushes, lists and clones through local remotes (relative paths read from its git directory), writing `FETCH_HEAD` in its git directory. `remoteHookSession` (a served repository's hooks, for `servedRepositoryOf`) and `quarantineEnv` are exported.
  - **Served HTTP hardening (vcs-transport):** the dumb protocol (`getAnyFile`) is off by default (http-backend's is on; no object files are served here); turned on, `HEAD` and `info/refs` are refused where upload-pack is not served and `info/refs` leaves out the refs upload-pack hides. An operator's `enableUploadPack` / `enableReceivePack` / `getAnyFile` set to `false` wins over a repository's `http.*=true` (left unset, the config still decides, as in git). The repository path is percent-decoded segment by segment (an encoded `/`, `\` or NUL is a 404) before `isUnsafeServicePath`, so repositories named with spaces or non-ASCII letters are reachable. `remoteAddr` joins `remoteUser`; both reach receive-pack's hooks (`ReceivePackHookContext.remoteUser` / `remoteAddr`, `HttpHandlerContext`) and `ServedRepository.around` (a third argument, `ServedRequestContext`); `ReceivePackConfig.updateWorktree` is given the hook context. An `around` that returns without serving is a 500; a 500 the served handler answers for a thrown error, and `createHttpHandler`'s when a handler throws (a behaviour change: it carried the exception's message), has the fixed body `Internal server error`, the detail going to the logger; a throwing `remoteUser` is a 500. A delete of a ref that does not exist joins the push's ref transaction (git's `did_not_exist`), so the reference-transaction hook hears `<zero> <zero> <ref>`, still kept from post-receive and post-update (local, duplex-served and HTTP pushes).
  - **vcs-commands:** receive hooks of an HTTP push get `REMOTE_USER`, `REMOTE_ADDR` and, where the host sets no committer, `GIT_COMMITTER_NAME=<user>` / `GIT_COMMITTER_EMAIL=<user>@http.<addr>` (http-backend's `run_service`), the reference-transaction and push-to-checkout hooks included; `httpBackendEnv` exported, `HookSession.hostCommitter`.
- b31fadc: **Fetch and push summaries as git prints them, `rebase.instructionFormat`, grafts and replace refs in history walks.**
  
  - **vcs-transport:** the ids of fetch and push summaries (`a..b`, `+ a...b`) are abbreviated as git's find_unique_abbrev under `core.abbrev` (new `abbrev` option of fetch and push; `RepositoryFacade.abbrevLengths`, implemented by `createRepositoryFacade`), no longer cut to 7 digits. Fetch and push results carry `abbrevLengths` and `summaryWidth` (git's `transport_summary_width`). `formatPushStatus` renders git's push report (`To <url>`, ` * [new branch]  main -> main`, ` ! [rejected]  main -> main (fetch first)`, `Everything up-to-date`); `fetchUpdateDisplay`, `formatFetchDisplay` and `fetchRefcolWidth` render git's fetch lines (full and compact formats). A forced tag update's summary is now `[tag update]` (git's `t` line), and a new ref is named after the remote ref (`[new tag]` for a remote tag), as git does. `FetchClientResult.backfilledTags` lists the tags found in the fetched history.
  - **vcs-commands:** `FetchResult.display` and `PushResult.display` hold the stderr lines git prints for the refs. `rebase.instructionFormat` formats the todo lines (and the `Could not apply` line) through git's pretty format, `# ` put before a format that does not start with `#` (git 2.45+); the todo's text is kept as written when read back. `formatCommitPretty` is git's user format (`%H %h %T %t %P %p`, `%an %ae %al %ad %aD %ar %at %ai %aI %as` and the committer's, `%s %f %b %B %e`, `%n %% %x..`, colors, `%+ %- % ` magic). Log, rev-list, revision parents (`HEAD~2`) and merge bases apply replace refs (`refs/replace/<id>`, `GIT_REPLACE_REF_BASE`) and grafts (`info/grafts`), as git's parse_commit does; `setUseReplaceRefs(false)` is `--no-replace-objects`, and `core.useReplaceRefs=false` and `GIT_NO_REPLACE_OBJECTS` turn them off. `fsck` walks grafted parents (a parent grafted away is dangling; `bad graft data` and `bad graft parent` errors as git's).
  - **vcs-core:** `loadObjectReplacements`, `createReplacedCommits`, `parseGraftFile` and `replacementOf`; `Refs.readGrafts` (optional) reads `info/grafts`.
  - **vcs-store-files:** the file ref store and linked worktrees' refs read `info/grafts`.
  - **vcs-working-tree / vcs-utils-node:** `GitHostEnvironment.noReplaceObjects` and `replaceRefBase`, read from `GIT_NO_REPLACE_OBJECTS` and `GIT_REPLACE_REF_BASE`.
  - **Replace refs and grafts in every porcelain read:** commands read commits, trees, blobs and annotated tags through replace refs and grafts as git does (merge bases and fast-forward decisions of merge, rebase, cherry-pick, revert, pull; the trees checkout, switch, reset, status, diff and merge read; `branch --contains`/`--merged`; commit parent checks), while fsck and gc read the objects as stored (`GitCommand.readsReplacedObjects`). vcs-core adds `createReplacedTrees`, `createReplacedBlobs`, `createReplacedTags` and `overlayMethods`; a replace ref's object is the last component of its name (`refs/replace/foo/<id>`), an empty `GIT_REPLACE_REF_BASE` makes every ref a candidate, `GIT_GRAFT_FILE` names the grafts file (`GitHostEnvironment.graftFile`), and a shallow commit has no parents even when `info/grafts` gives it some. `replacementMessages()` returns what git prints while reading them (`bad replace ref name`, the grafts advice, `bad graft data`); rev-parse puts them in its warnings.
  - **gc keeps what grafts reach:** gc, repack and `GcOrchestrator` walk a grafted commit's grafted parents as well as its recorded ones (`listObjects` and `collectReachableObjects` take `grafts`; `readGraftParents`), as git's `repack --keep-true-parents` and prune together keep both; before, an old history reachable only through `info/grafts` was deleted.
  - **Fetch:** when a ref update is refused (non-fast-forward, a tag it would clobber) every line is printed with a summary width of 0, as git 2.5x does; a ref the store refuses to write keeps its summary with `!` and `(unable to update local ref)` (`FetchRefUpdate.storeError` holds the store's reason); a fetch into a branch a worktree has checked out dies before fetching (`FetchIntoCheckedOutBranchError`, `fatal: refusing to fetch into branch '<ref>' checked out at '<path>'`) unless `setUpdateHeadOk(true)` (which pull passes); a refspec destination outside `refs/` is a branch (`main:side` writes `refs/heads/side`).
  - **Push:** the report names the source as written (`HEAD~1 -> y`, `HEAD -> z`, an object id; `PushRefUpdate.source`).
  - **Pretty formats:** `%d`, `%D` and `%(decorate:…)` (`loadRefDecorations`, with git log's default filter or the sequencer's none), `%m`, `%ah`, `%G?` and the other `%G` parts, `%N`, `%gd %gs %gn…`, padding and truncation (`%<(N)`, `%>(N)`, `%><(N)`, `%>>(N)`, `|` columns, `trunc`/`ltrunc`/`mtrunc`), `%w(…)` wrapping, `%C(always,…)` and colors when asked; `%x80`–`%xff` write raw bytes (the byte strings' U+DC80–U+DCFF); git's ASCII-only isspace (a no-break space is never trimmed, in subjects and in `info/grafts`).
  - **Replaced objects in the remaining porcelain reads:** `worktree add` checks out a replaced HEAD's replacement tree and blobs (and prints its subject), so status agrees with native git; `log -- <path>` compares replaced trees; fetch and `clone --branch <tag>` peel tags through replace refs.
  - **gc and `GIT_GRAFT_FILE`:** gc, repack and `GcOrchestrator` keep what the grafts of `GIT_GRAFT_FILE` reach (new `readGraftFile` option of `gc()`, `repack()`, `GcRunOptions` and `ReachabilityRoots`; `gc()` takes it from its `environment`; `createGitFilesBackend({ environment })` makes `refs.readGrafts` read that file; vcs-core `graftFileReader(environment)`, and `readGraftParents` takes a reader). A shallow commit's graft is ignored (the shallow file overrides it), and a grafted parent that is missing aborts gc with nothing pruned, as native gc dies ("Could not read <id>").
  - **Fetch into a checked-out branch:** the check covers git's ref map only (the refs the refspecs took and their opportunistic updates): with `remote.origin.fetch=+refs/heads/*:refs/heads/*`, `fetch origin feature` on `main` updates `refs/heads/feature` instead of refusing for `main`. `FetchClientOptions.beforeFetch` (vcs-transport) receives the ref map.
  - **Pretty formats:** truncation keeps zero-width characters (combining marks) attached as git's strbuf_utf8_replace does, and widths follow git's unicode-width tables (vcs-utils `gitCharWidth`); `%w` counts a control character as -1 column as git does. `loadRefDecorations` reports `warning: invalid replace ref <name>` (`onWarning`) for a replace ref whose name is not an object id below the base; rebase prints it.
- 5558be8: **Pluggable transports: remote URLs resolved as git resolves them, and reached through a registry of connectors.**
  
  - New `connect/` module in vcs-transport: `parseGitUrl` reads a remote URL as git's `transport_get` and connect.c's `parse_connect_url` do (scp-like `host:path`, `[ipv6]:path`, `ssh://host:22/~user/x`, `file://`, `<helper>::<address>`), returning a `GitUrl`. A `GitTransportConnector` turns a `GitConnectRequest` into a `GitSession` (a native duplex, with or without git-daemon's request line, or a smart-HTTP endpoint behind a `fetch` function); `GitTransportRegistry` picks one per URL, `createDefaultTransports()` registers smart HTTP, and `openUploadPack` / `openReceivePack` open the pack protocol over a session.
  - Breaking: the JGit-style URL parser of `utils/` is now exported as `parseGitUri` (type `GitUri`); `parseGitUrl` and `GitUrl` name the new parser.
  - `encodeGitProtocolRequest` writes extra parameters after a second NUL, as git does.
  - vcs-commands: fetch, pull, push, clone, ls-remote and `remote set-head -a` reach non-local remotes through the registry: `TransportCommand.setTransports(registry)` or `Git.fromWorkingCopy(workingCopy, { transports })` (default: smart HTTP, as before). Paths and `file://` URLs stay git's local transport.
  - `url.<base>.insteadOf` and `url.<base>.pushInsteadOf` rewrite remote URLs as git's remote.c does (longest match, push rewrites only for remotes without `pushurl`, URLs given directly included); an empty `remote.<name>.url` clears the earlier ones (git 2.5x).
  - `protocol.allow`, `protocol.<name>.allow`, `GIT_PROTOCOL_FROM_USER` and `GIT_ALLOW_PROTOCOL` are honoured with git's defaults and errors ("fatal: transport 'ext' not allowed"); `protocol.version` is read (default 2), the local transport included.
  - A remote name is told from a URL as git's `remote_get` does (a configured remote wins), so a remote whose name holds `@` works.
  - New `git.remoteGetUrl()` (`git remote get-url [--push] [--all]`) and `LsRemoteCommand.callGetUrl()` (`git ls-remote --get-url`).
  - `GitHostEnvironment` gains `protocolFromUser` and `allowProtocol`, read by `createNodeGitHostEnvironment` from the environment.
  - Remote URLs that look like options are refused as git refuses them before running a command: "fatal: strange pathname '-r' blocked" (ssh and local paths), then, after `protocol.ssh.allow`, "fatal: strange hostname '-oProxyCommand=x' blocked" (ssh). `parseGitUrl` follows `get_host_and_port` (the first colon past the host starts the port, read as `strtol` reads it; `[user@host:22]:repo`; `host:/~user/x` asks for `~user/x`; `host:` names the empty path), keeps `%00` as written and stops at a NUL; `gitDaemonRequest` refuses a NUL in the host, path or extra parameters.
  - A connector is never asked for protocol v2 for receive-pack (`protocolVersionFor`, as git_connect); `protocol.version=1` is spoken: the client sends `version=1` (git-daemon parameter, `Git-Protocol` header on every smart-HTTP request) and reads the server's `version 1` line, and our servers answer it (`serveOverDuplex({ announceVersion1 })`, the smart-HTTP handler, the local transport).
  - `openDuplexConnection` takes `timeout` and `signal` (as `openDuplexReceivePackConnection`), passed from the request by `openUploadPack`; a native session's stream is closed once.
  - `createHttpConnector` serves `https::<url>` with the helper's address as its URL; `ls-remote` lists over the session as fetch does (ls-refs over v2).
  - `ls-remote` without a remote picks git's default remote (`branch.<current>.remote`, the only remote, else `origin`), else "fatal: No remote configured to list refs from.".
  - `clone` tells a path from a URL first, as clone.c: an existing repository path is recorded absolute (`remote.origin.url`, the reflog) and `insteadOf` applies to that absolute path; a name without a colon that is no repository path is "repository '<name>' does not exist", not rewritten.
  - `RemoteConfigStore.read()` (and `remoteList()`) report URLs as `git remote -v` does: `insteadOf`/`pushInsteadOf` applied, an empty `url` clearing the earlier ones.

### Patch Changes

- 05a5cae: **`git clone` writes its refs in git's initial transaction, and shallow repositories can be served.**
  
  - `CloneCommand` writes the cloned remote-tracking refs, tags and a bare or mirror clone's heads in one initial ref transaction (new `BatchOptions.initial`, `FetchClientOptions.initialTransaction`): the files store puts them straight into packed-refs, under git's header and peel lines, with no loose file and no reflog, and tells the reference-transaction hook as each git version does (2.43: `prepared`, `committed`; 2.5x: `preparing`, `prepared`, then the packed store's `preparing`, `prepared`). The followed tags of a single-branch clone are written loose one by one, then the remote HEAD, HEAD and the branch through HEAD, in git's order. Other stores apply an initial batch as a plain one.
  - The files store lists loose and packed refs merged in name order, as git iterates them (`git fetch --prune` reports the refs it deletes in git's order after a clone).
  - upload-pack serves a shallow repository as git does: the repository's shallow commits are advertised after its refs (v0), a v2 fetch that deepens nothing gets the shallow commits it reaches, depths and `--unshallow` stop at the repository's own boundary (git's depth-first walk, lines repeated as git repeats them), and every pack is cut there (`withServedShallow`, `prepareServedShallow`).
  - The fetch client reads a shallow server's commits (v0 advertisement, v2 `shallow-info`): a clone records them (`FetchClientOptions.cloning`), a fetch rejects each ref whose new history needs one, with git's "rejected … because shallow roots are not allowed to be updated" warning, unless `FetchCommand.setUpdateShallow(true)` (`git fetch --update-shallow`) records them: only those git's update_shallow keeps (reached from a fetched ref's new history short of the local refs, and, for commits already here, reached by no local ref), so a fetch into a complete repository records none. A v2 fetch from a shallow server that deepens nothing never unshallows the client's own shallow commits, wants below the server's boundary are refused, and a shallow repository whose facade has no commit graph is not served. A local clone of a shallow source fetches through upload-pack, with git's warnings.
- 1777896: **Commit-graph walks give a full walk's answers on graphs whose generations cannot be trusted.**
  
  - **vcs-core:** `CommitGraph.generationsTrusted` checks the whole graph once, on first use: generations cut and order walks only when the graph has generation numbers (`generationNumbersEnabled`), every record decodes, none is 0 and each is above its parents'. Otherwise every generation is Infinity (git reads a stored 0 as GENERATION_NUMBER_INFINITY), so `isAncestor`, `findMergeBase` and merge-ort's merge bases are right on graphs with zero levels (git before 2.18), a corrupt record, or corrected dates git 2.43 truncated past 2^32. `getHeader(id, { checkExists: true })` also looks the commit up in the object store (git's GIT_COMMIT_GRAPH_PARANOIA). A graph that fails to load is not loaded again until `invalidate()`. `listObjects` reads its wants, so a missing one throws even when a stale graph lists it. A split write gives the layers it merged away a new mtime, as git's `mark_commit_graphs`, and expires them with one clock read (the default expire time is that same now), so they are always expired as in git. `isAncestor` and `findMergeBase` read one graph for the whole walk: a graph written and loaded while they run is not mixed in (commits outside the walk's graph are read from the object store). `Commits.headerReader()` gives a header reader bound to the graph loaded now. `createGitFilesHistory` takes and exposes the `commitGraph` provider.
  - **vcs-store-files:** `gc` reports a failed commit-graph write in `commitGraphError` and keeps what it did before, as `git gc`. The backend, `gc` and `writeCommitGraph` take an `environment`: the commit-graph settings are then read from the system and global config too. `createGitFilesHistoryFromFiles` passes the backend's commit-graph on (`History.commitGraph`); `FileWorktree` takes an `environment` for the submodules `openGitlink` opens. The backend reloads the graph after its ref store changes the `shallow` file or a replace ref.
  - **vcs-commands:** the merge-base queue is ordered by generation only when the graph trusts them, and one merge-base computation reads one graph (`commitsBaseSource` takes a `headerReader` once). `InitCommand.setEnvironment` passes the host's environment to the repository it opens, so a global `core.commitGraph` is honoured.
  - **vcs-transport-adapters:** `getCommitInfo(oid, { checkExists: true })` does not report a commit that only a stale commit-graph lists; without it (upload-pack's walks) the graph is read unchecked, as git does by default.
  - **vcs-transport:** `RepositoryFacade.getCommitInfo` takes `{ checkExists }`; receive-pack asks for it for the type of a new tip and in its connectivity check.
- 257e9cf: **Clones are about three times faster: pack generation and pack import do less work.**
  
  On a 178 000-object repository (`node scripts/bench-clone.mjs <dir>`), a `clone().setLocal(false)` served by our upload-pack now takes 9.6 s instead of 27 s; the server's pack 3.7 s instead of 15 s, the import 4.1 s instead of 10.5 s.
  
  - `writePack` copies a stored entry from the pack's cached windows in one piece (new optional `PackedEntry.data()`, CRC-checked once), instead of reading the file twice per entry, and gathers its output into 64 KiB chunks hashed once each.
  - The delta search follows git's `try_delta` under reused deltas: a target stored whole in the pack its candidate base is in is not tried again (that pack's writer kept it whole), and contents are read only when a delta is tried. `PackSet.entry` reports the entry's `packId` for this. Packs written from one pack now match git's in size.
  - `listObjects` marks ids in a table over raw ids (`ObjectIdFlags`) and decodes a tree entry's name only when the entry is listed; it reads objects synchronously when the store has them at hand (`getNow`, `GitObject.bytes`).
  - `installPack` keeps the inflated deltas of the first pass for delta resolution (`deltaStashBytes`, default 32 MiB) and reads the others through sixteen 64 KiB windows (`windowBytes`, new `windowCount`) instead of one 1 MiB window refilled on every jump.
  - Pkt-lines decode their text only when asked, so the side-band packets of a pack are not decoded as UTF-8.
  - The Node FilesApi writes a file with synchronous open, write, close and rename where its content is small, as it already reads small files: a checkout writes thousands.
- 35239a9: **Small deviations from git fixed: empty config booleans, worktree pointer files, `addWorktree`'s admin directory.**
  
  - **vcs-utils:** `parseGitBool`, git's `git_config_bool`: a key with no `=` is true, an empty value (`key =`) is false, the spellings in any case, and integers as `git_parse_int` reads them (`0x10`, `010`, `1k`); anything else is undefined (git refuses it).
  - **Booleans everywhere read through it.** `core.ignorecase`, `core.filemode`, `core.symlinks`, `core.autocrlf`, `core.safecrlf`, `core.quotePath`, `filter.<driver>.required`, `merge.*`, `diff.*`, `blame.*`, `status.renames`, `status.showUntrackedFiles`, `extensions.worktreeConfig`, `core.bare` and the other boolean settings: an empty value used to read as true in several of them and now reads as false, as in git.
  - **vcs-store-files:** a `.git` file's `gitdir:` and `$GIT_DIR/commondir` are stripped of their trailing `\n`/`\r` only (`read_gitfile_gently`, `get_common_dir_noenv`), never trimmed; a `C:/…` commondir is absolute. New `parseGitfile`, `parseCommonDir`, `parseWorktreeGitdir`, `isAbsoluteGitPath`. `addWorktree` writes `worktrees/NAME/commondir` (`../..`), absolute host paths in the `.git` file and the `gitdir` back-pointer when the FilesApi's root is known, numbers the name when it is taken (`wt1`), and takes `lock` (`git worktree add --lock [--reason]`), so native git can use the worktree. `objects/info/alternates`, `FETCH_HEAD` and the merge/rebase state files are read and written as bytes (non-UTF-8 survives).
  - **vcs-working-tree:** `AddWorktreeOptions.lock`. With `core.ignoreCase` a directory's `.gitignore` applies to its path in any ASCII case (git's `fspathncmp`).
  - **vcs-commands:** `init` keeps non-UTF-8 bytes in the config when it sets `core.bare`/`core.ignorecase`.
  - **vcs-store-sql:** `findByNamePattern` returns entries in git's tree order (a subtree compares as `name/`).
  - **vcs-transport:** HTTP Basic auth sends the credentials' UTF-8 bytes (a lone surrogate as its byte); `btoa` threw on characters above U+00FF.
- df0147c: Hooks closer to git 2.5x: the reference-transaction hook hears symbolic-ref writes
  (`<zero> ref:<target> <ref>`: checkout, switch, `rebase --abort`, `remote set-head`), the old
  values git passes for HEAD and ORIG_HEAD in merge, am and rebase (with rebase's
  CHERRY_PICK_HEAD, REBASE_HEAD and AUTO_MERGE transactions), and pushes served through
  `serveGitConnection` (`servedRepositoryOf(..., { hooks })`); post-index-change runs after index
  writes (`<updated-workdir> <updated-skipworktree>`); configured hooks (`hook.<name>.event` /
  `.command` / `.enabled`) run before the hooks directory's script; `gc().setAuto(true)` decides
  as `git gc --auto` and asks pre-auto-gc first. packed-refs is written as git writes it: the
  `peeled fully-peeled sorted` header and a peel line for each annotated tag. A rewrite
  of a packed-refs whose traits leave entries unpeeled (an older `sorted`-only file, JGit's
  `peeled`) peels them again, as git 2.43 does, and never claims `fully-peeled` for entries it
  could not peel. vcs-utils adds `parseGitInt` (git's `git_parse_int`).
- 8329312: **Linked worktrees run the reference-transaction hook and peel packed-refs as git does; served repositories can confine their config includes.**
  
  - A linked worktree's ref store (`createWorktreeRefs`) now has `setTransactionHook`: commits (HEAD told as asked, then its branch), branch and tag creation and deletion (`removeAll`, one transaction as 2.5x or 2.43's legacy order), the worktree's own refs (`refs/bisect/`, `refs/worktree/`, ORIG_HEAD), its symbolic HEAD (2.5x's `ref:` line), `pack-refs` and gc run the repository's hook from the worktree, as native git 2.43 and 2.56 do. Hooks run in a worktree reached through a gitfile get `GIT_DIR` as git exports it (the real path, through the new `GitHostEnvironment.realPath`; Node: `realHostPath`), a bare repository's hooks `GIT_DIR=.` (they now run from `Git.fromWorktreeAdmin` too), and `worktree add`'s post-checkout runs without `GIT_DIR`/`GIT_WORK_TREE` (new `HookInvocation.unsetEnv`). Concurrent batches each tell the hook their own updates (`BatchOptions.transactionHook`); `removeAll` deletes none of the worktree's refs when the repository's transaction is refused (as 2.43, `legacy`, only when the packed store's transaction is: a refusal of one ref's own transaction leaves the others, the worktree's included, going; new `RefTransactionAbortedError.packed`). A sequencer's "cannot lock ref" message names the lock under the git directory's logical path, as git's `absolute_path` keeps `$PWD` (`HookSession.hostGitDir({ real: false })`).
  - A commit refused in `preparing` tells `aborted` HEAD as asked, not its branch (new `RefTransactionContext.asAsked`).
  - packed-refs written from a linked worktree is peeled as the main worktree writes it (`peeled fully-peeled sorted`, a `^` line per annotated tag); `peelTag` is exported.
  - New `Worktree.openRepository(location, { configIncludes })` (`OpenRepositoryOptions`) and `GitConfigOptions.includes: "files"`: a server can keep a repository's `include.path` / `includeIf.*.path` inside the repository's own git directory (`includeRoots`; no `~/` path, links followed and checked, files up to 1 MiB, read no further than that through `ConfigFilesApi.readPrefix`, none where the storage cannot tell links apart or give a file's size) or follow none, also for the settings `createGitFilesBackend({ configIncludes })` reads (`configFilesApiOf`). The repository format check follows no include whatever the rule, as git's `read_repository_format` (`readRepositoryFormat` lost its `includes` option). The default stays git's; see the security notes in `docs/transports.md`. A linked worktree's git directory opened this way reads its `config.worktree`, its own HEAD for `includeIf.onbranch:` and its host path for `includeIf.gitdir:`.
- 98be9b5: **Object alternates in the files store; `clone --shared`, `--reference`, `--reference-if-able` and `--dissociate`.**
  
  - `createGitFilesBackend` reads the repository's alternates as git does: `$GIT_ALTERNATE_OBJECT_DIRECTORIES` (`:`-separated, C-quoted entries) then `objects/info/alternates` (comments, relative entries from the objects directory), each followed by its own alternates down to git's depth limit, the objects directory itself and repeats skipped, with git's error lines (`objects.alternates.errors`, `onAlternatesError`). Paths are read through the FilesApi (absolute ones inside its `rootDirectory`). New `GitObjects.alternates` (`list`, `add`, `refresh`, `refs`, `dissociate`), options `alternates`, `alternatesFromEnvironment` and `workTree` (where relative variable entries are resolved: the worktree top, as git), and `OpenRepositoryOptions.alternates`; `openRepository` and submodules opened with `openGitlink` never apply the environment variable. `alternates.add()` writes the file under `alternates.lock`; `refs()` leaves out an alternate's refs to objects it lacks. A repository without alternates reads through its own store, no layer added.
  - Reads, `has`, listings, prefix lookups (abbreviations, disambiguation) and the approximate count include borrowed objects; writes skip an object an alternate holds and go to the repository's own objects only.
  - `repack()` copies borrowed objects unless the new `local` (`git repack -l`); `gc()` passes it (`repack -d -l`) and, like `GcOrchestrator`, prunes only the repository's own objects; `prunePacked` also removes loose copies an alternate's pack holds. gc, repack, prune and `notes prune` no longer refuse repositories with alternates (`assertNoAlternates` is removed). An alternate git cannot read either (gone, a path that cannot be normalized, nesting too deep) is reported in the new `GcResult.errors`/`RepackResult.errors` and they go on, as git; they refuse, deleting nothing, only where git reads alternates this store does not (`objects/info/alternates` under `alternates: false`, an absolute entry outside the FilesApi's root: `AlternatesUnreadableError`), and a ref, HEAD (a linked worktree's too) or index entry whose object is missing is fatal (`MissingRootError`: `bad object <ref>`, as git dies), where it used to be dropped from the roots.
  - `fsck` reads and checks the alternates' objects too, as git's default `--full`, in each version's order.
  - receive-pack advertises the alternates' refs as `.have` (`RepositoryFacade.alternateRefs`, `core.alternateRefsPrefixes`), and fetch offers them as negotiation tips and complete history, as fetch-pack does.
  - `CloneCommand.setShared`, `addReference`, `addReferenceIfAble` (messages in `CloneResult.messages`) and `setDissociate`, with git's alternates lines and errors (`computeAlternatePath`).
  - Dumb HTTP's `info/refs` now peels a tag only an alternate holds.
- 9234799: **receive-pack advertises as git, commands surface alternates errors, local clones copy objects, alternates' commit-graphs are read.**
  
  - receive-pack (over a duplex and smart HTTP's `info/refs?service=git-receive-pack`) advertises only the refs under `refs/` (git's `write_head_info`): no `HEAD`, which upload-pack still advertises; an empty repository, or one whose refs are all hidden, sends `capabilities^{}`. The connectivity check still counts HEAD's history as present (`--all`). New `receivePackRefs`.
  - `GitCommand.alternatesErrors()`: the `error: ...` lines git prints on stderr when it reads the repository's alternates (a missing directory, a path that cannot be normalized, nesting too deep), once per command; fsck folds them into `errorOutput`/`findings` and gc into `GcResult.errors`, first.
  - `git clone <path>` follows `clone_local`: the source's objects directory is copied through the FilesApi (loose objects, packs, `info/packs`, the commit-graph byte for byte; no hard links: the FilesApi has no link primitive), its `objects/info/alternates` entries carried over as absolute paths, the refs listed through the transport and written without fetching. `setLocal(false)` (`--no-local`) fetches; `setLocal(true)` warns for a URL ("--local is ignored") or a shallow source (clone.c's check of the source's own git directory: a linked worktree of a shallow repository is still copied, as git copies it); `setNoHardlinks` is accepted; `--depth`, `--shallow-since` and `--shallow-exclude` are ignored for local clones with git's warnings. Clones keep the received pack whatever its size (git's `TRANS_OPT_KEEP`; new `keepPack` fetch and `importPack` option). `beforeFetch` may return `completeTips`.
  - The commit-graph is the first one found among the repository's objects directory and its alternates' (git's `prepare_commit_graph`), and fsck verifies the graph of every object directory (`commit-graph verify --object-dir` per source). Each layer of a split chain is looked up in every object directory, the repository's own first (git's `load_commit_graph_chain_fd_st`): a chain written over an alternate's layers loads (`readCommitGraph(files, dir, settings, objectDirs)`, `verifyCommitGraph`'s `objectDirs`). `ObjectAlternates.onChange` reports every later `add()`/`refresh()`, and the files backend invalidates its commit-graph on each.
- Updated dependencies [a86d47a]
- Updated dependencies [d5158af]
- Updated dependencies [d84c354]
- Updated dependencies [d84c354]
- Updated dependencies [05a5cae]
- Updated dependencies [9517fc9]
- Updated dependencies [1777896]
- Updated dependencies [1777896]
- Updated dependencies [20c317e]
- Updated dependencies [21d6866]
- Updated dependencies [e1c44ca]
- Updated dependencies [457680a]
- Updated dependencies [257e9cf]
- Updated dependencies [de6af72]
- Updated dependencies [a8df903]
- Updated dependencies [0a39cdc]
- Updated dependencies [57846c3]
- Updated dependencies [f078ebd]
- Updated dependencies [5863bf1]
- Updated dependencies [35239a9]
- Updated dependencies [32f7288]
- Updated dependencies [53ecad0]
- Updated dependencies [bbf5ca1]
- Updated dependencies [df0147c]
- Updated dependencies [54f881d]
- Updated dependencies [7314646]
- Updated dependencies [8329312]
- Updated dependencies [2ce29f8]
- Updated dependencies [2ce29f8]
- Updated dependencies [2d0759a]
- Updated dependencies [c80355f]
- Updated dependencies [7314646]
- Updated dependencies [79b57ea]
- Updated dependencies [c3ee332]
- Updated dependencies [9e462a8]
- Updated dependencies [1efa875]
- Updated dependencies [98be9b5]
- Updated dependencies [87d6d55]
- Updated dependencies [af93342]
- Updated dependencies [d489ee7]
- Updated dependencies [2796b2d]
- Updated dependencies [7c63add]
- Updated dependencies [966768c]
- Updated dependencies [68ef504]
- Updated dependencies [bd2140b]
- Updated dependencies [7dc8308]
- Updated dependencies [979230c]
- Updated dependencies [9234799]
- Updated dependencies [32ab2c4]
- Updated dependencies [68c571d]
- Updated dependencies [f745816]
- Updated dependencies [b7426bc]
- Updated dependencies [d676bf4]
- Updated dependencies [65e2515]
- Updated dependencies [68cedb7]
- Updated dependencies [f0d8ddd]
- Updated dependencies [0b1ccae]
- Updated dependencies [eb5ad83]
- Updated dependencies [8a603c0]
- Updated dependencies [b31fadc]
- Updated dependencies [c80355f]
- Updated dependencies [35239a9]
- Updated dependencies [0798366]
  - @statewalker/vcs-core@0.6.0
  - @statewalker/vcs-utils@0.6.0

## 0.5.0

### Minor Changes

- 875db86: **Clone and fetch leave what git leaves: remote and upstream configuration, `refs/remotes/<name>/HEAD`, `FETCH_HEAD`; shallow clones on the KV store. Breaking: `CloneCommand.setBranch` no longer implies `--single-branch`.**
  
  - **vcs-commands, `CloneCommand`:** writes the configuration `git clone` writes: `remote.<name>.url`, `remote.<name>.tagOpt = --no-tags` for `setNoTags()` and for a mirror (as git 2.49+, whose `--mirror` implies `--no-tags`), the `remote.<name>.fetch` refspec of the clone (`+refs/heads/*:refs/remotes/<name>/*`; one branch or tag for a single-branch clone; none for a bare clone; `+refs/*:refs/*` with `remote.<name>.mirror = true` for a mirror), and `branch.<b>.remote` / `branch.<b>.merge` for the checked-out branch (an empty remote's unborn branch included). `refs/remotes/<name>/HEAD` becomes a symbolic ref to the tracking ref of the remote's default branch when the clone took it. `setRemote(name)` (`--origin`) names the remote in all of it. The configuration is saved through the working copy's config (`.git/config` for the files backend), and native git reads it: `git status` shows the upstream and `git pull` works in our clone.
  - **vcs-commands, breaking:** `CloneCommand.setBranch(b)` is git's `--branch`: every branch is still cloned and `b` (or a tag `b`, checked out detached) is set up. New `setSingleBranch(true)` (`--single-branch`) restricts the clone to it, as before; a shallow clone and `setBranchesToClone` (with `setCloneAllBranches(false)`) stay single-branch unless `setSingleBranch(false)`.
  - **vcs-commands, `FetchCommand`:** writes `FETCH_HEAD` in git's format through the checkout (`<oid>\t[not-for-merge]\t<description>`, `branch 'main' of <url>`, `tag 'v1' of <url>`, the URL without credentials or `.git`), the refs to merge first: every ref of explicit refspecs, or with configured refspecs the current branch's `branch.<b>.merge` refs (fetched for this alone when no refspec takes them), or, when the current branch has no upstream at all, the first ref of an exact first refspec; a ref named twice without destination is listed twice; tags (auto-followed ones by name) and the rest are `not-for-merge`. Byte-identical to native `git fetch` for the same fetch. New `setAppend(true)` (`--append`) and `setWriteFetchHead(false)` (`--no-write-fetch-head`); FETCH_HEAD is truncated when the fetch starts (a failed fetch leaves it empty); a dry run writes nothing. Without `setTagOpt`, a configured remote's `remote.<name>.tagOpt` decides; a configured remote without `fetch` lines fetches the current branch's merge refs when it is that branch's upstream, else its HEAD only, as git (the default refspec is no longer filled in).
  - **vcs-commands:** new `git.remoteSetHead()` (`RemoteSetHeadCommand`, `git remote set-head <name> <branch>` / `-d`). `fetch --prune` keeps `refs/remotes/<name>/HEAD` (a symbolic ref), as git.
  - **vcs-transport:** `FetchClientResult.fetched` lists every remote ref a fetch took, with or without a local ref, in git's FETCH_HEAD order (refspec matches, then auto-followed tags: those of fetched or present objects first, then those found in the fetched history), each with the index of the refspec that selected it (`PlannedRef.refspec`). New `formatFetchHead`, `parseFetchHead`, `fetchHeadUrl` and `anonymizeUrl` (git's transport_anonymize_url).
  - **vcs-working-tree:** `Checkout` has optional `readFetchHead()` / `writeFetchHead(content, { append })`; `MemoryCheckout` keeps it in memory.
  - **vcs-store-files:** `GitCheckout` reads and writes `.git/FETCH_HEAD`.
  - **vcs-store-kv:** `KVRefStore.getShallow()` / `setShallow(commits, expected)`, with the `expected` check of the other stores (one compare-and-swap of a `shallow:root` key), so shallow fetches and clones work on the KV store.
- 3818fee: **`git fetch` and `git remote` as git does them: the opportunistic remote-tracking update, `followRemoteHEAD`, prune configuration and `--prune-tags`, `remote set-head -a`, `remote remove` and the new `remote rename`.**
  
  - **vcs-commands, `FetchCommand`:** a fetch with explicit refspecs (`git fetch origin main`) also updates the remote-tracking refs the remote's `remote.<name>.fetch` maps the fetched refs to (git ≥ 1.8.4); FETCH_HEAD is unchanged. New `setRefmap(...refspecs)` (`--refmap`) maps them instead; an empty refmap turns the update off, and a refmap without explicit refspecs is refused with git's message. A configured fetch now creates `refs/remotes/<name>/HEAD` from the remote HEAD as git 2.48+ does, steered by `remote.<name>.followRemoteHEAD` / `fetch.followRemoteHEAD` (`create`, the default; `always`; `warn` and `warn-if-not-<branch>`, whose warning goes into `FetchResult.messages` in git's words; `never`); in a bare mirror the fetch moves HEAD itself. Pruning now follows `remote.<name>.prune` and `fetch.prune` when `setRemoveDeletedRefs` is not called, prunes before fetching (a remote branch `foo` that became `foo/bar` no longer conflicts), counts overlapping refspecs together and deletes in one ref batch (`fetch: prune`); a dry run reports what it would delete. New `setPruneTags(bool)` (`--prune-tags`, `remote.<name>.pruneTags`, `fetch.pruneTags`).
  - **vcs-commands, `RemoteRemoveCommand`:** as git: removes the refs the remote's fetch refspecs map under `refs/remotes/` (not those another remote maps too, `HEAD` included) with their reflogs in one batch, unsets `branch.<b>.remote` / `branch.<b>.merge` of its branches and `branch.<b>.pushRemote` naming it, and `remote.pushDefault` naming it.
  - **vcs-commands, new `git.remoteRename()` (`RemoteRenameCommand`, `git remote rename <old> <new>`):** renames the config section in place, rewrites the fetch refspecs writing under `refs/remotes/<old>/` (keeping the others, with git's warning in the result's `warnings`), updates `branch.<b>.remote` / `pushRemote` and `remote.pushDefault`, and moves `refs/remotes/<old>/*` in one batch with their reflogs and git's `remote: renamed …` line, re-pointing `refs/remotes/<new>/HEAD`. Errors in git's words.
  - **vcs-commands, `RemoteSetHeadCommand`:** new `setAuto(true)` (`git remote set-head <name> -a`) asks the remote for its HEAD branch (errors "Cannot determine remote HEAD", "Multiple remote HEAD branches. …", "Not a valid ref: …" as git); setting HEAD on a remote with `followRemoteHEAD = always` turns it into `warn`, as git 2.48+. It now extends `TransportCommand` (credentials, headers, timeout).
  - **vcs-transport:** `FetchClientOptions.opportunisticRefspecs` (refs the fetch took are also written through these, outside FETCH_HEAD) and `beforeFetch(remoteRefs)` (called after the listing, before any object or ref is written).
  - **vcs-core:** `RefCommand.reflog` (`OwnReflogLine[]`): the reflog lines a command writes in place of its default line (git's `ref_transaction_update_reflog`); implemented by every batch-capable store.
  - **vcs-store-files:** `GitWorkingCopyConfig.renameSection(old, new)` renames a section in place, as git's `rename_section`.
  - **Follow-ups.** `RemoteRemoveCommand` refuses a remote without a config section with git's "No such remote: '<name>'" and changes nothing (it no longer returns undefined; breaking for callers that relied on the lenient JGit-era behaviour), keeps a ref any of whose sources a negative refspec excludes, and reports git's note on kept local branches in `getMessages()`. `RemoteSetHeadCommand.getMessages()` gives `set-head -a`'s report ("'origin/HEAD' is now created and points to 'main'", …). The fetch's `followRemoteHEAD=warn` messages carry git's hint lines (off with `advice.fetchRemoteHEADWarn=false`), a prune names the symbolic refs it leaves dangling, a refused prune goes into the new `FetchResult.errors` instead of failing the fetch, and a failing `refs/remotes/<name>/HEAD` update is ignored, as in git. The one-by-one move for stores without multi-ref batches never overwrites or loses a ref; the rename fallback for configs without `renameSection` copies every `remote.<old>.*` variable. `RefCommand.reflog` lines are checked (object ids, identity shape) and their control characters collapsed.
- 3292f46: **upload-pack honours `include-tag` and negotiates over v0 as git does, both servers hide refs as git's `hideRefs`, upload-pack gets hooks, and the fetch client gzips large requests.**
  
  - **vcs-transport, v0 negotiation (fix):** upload-pack answers haves exactly as git's `get_common_commits`: `ACK <oid> common` / `continue` / `ready` while a batch is read (`ready` also without no-done, once every want reaches a common commit), NAK at the end of every batch in the multi_ack modes, the final `ACK <oid>` on `done`, and with no-done after `ready` NAK and the final ACK before the pack. Before, a batch that found a common commit was answered without NAK, and a later batch with nothing new got no answer: our fetch client failed with "Expected ACK/NAK, got a flush" and native git with "expected ACK/NAK, got '?PACK'" (a stale remote-tracking ref plus many local commits over v0). In single-ack mode the server now waits for `done` after its ACK, as git. `multi_ack` is advertised again (git advertises both `multi_ack` and `multi_ack_detailed`).
  
  - **vcs-core:** `listObjects` takes `includeTags` (candidate tag ids) and `ExportOptions.includeTags` passes it from `SerializationApi.exportPack`: as `git pack-objects --include-tag`, each annotated tag peeling to a packed object is added after the other objects, with every tag of its chain. Only tag objects are read: a listed target, a lightweight tag of a listed object and an object the walk met cost no read.
  - **vcs-transport, include-tag:** upload-pack (v0/v1 and v2) adds the annotated tags of packed objects when the client asks for `include-tag`, so a client no longer needs a second fetch to backfill them. The candidates are the visible `refs/tags/*` (a hidden tag is never sent; git's pack-objects ignores hideRefs). `ExportPackOptions.includeTags` carries them to the facade; `includeTag: true` without it uses the facade's own `refs/tags/*` (both `createRepositoryFacade` and vcs-transport-adapters' `VcsRepositoryFacade`).
  - **vcs-transport, hidden refs:** new `hideRefs` (git's `transfer.hideRefs`) on `serveOverDuplex`, `createHttpHandler`, `createGitHttpServer`, `createFetchHandler` and `messagePortServe`, plus upload-pack's (`uploadPack.hideRefs` / `uploadPackHideRefs`, git's `uploadpack.hideRefs`) and receive-pack's (`receivePack.hideRefs` / `receivePackHideRefs`, git's `receive.hideRefs`), with git's pattern rules (`isRefHidden`: component prefixes, `!` negation, `^` full names, last match wins). Hidden refs are left out of the v0 advertisements and v2 `ls-refs`; a want of a hidden tip is `not our ref` under the "ADVERTISED" policy ("TIP" and the reachable policies count hidden tips, as git's `allow*SHA1InWant`); a v2 `want-ref` of one is `unknown ref <name>`; receive-pack refuses changing one (`deny updating a hidden ref`, `deny deleting a hidden ref`) after the connectivity check, as git. `handleGitSocketConnection` passes the hidden refs and both services' hooks through. **Hiding refs is not access control**, as in git: hidden history stays fetchable by id under the "ANY" (v2's default), "TIP" and reachable policies, and HEAD naming a hidden branch is still advertised.
  - **vcs-transport, upload-pack hooks:** new `UploadPackHooks` (`uploadPack.hooks` on the HTTP handlers, `uploadPackHooks` on `serveOverDuplex`, `hooks` on `messagePortServe`): `authorize(request, ctx)` sees the wants, every ref whose tip they name (hidden ones included), the `want-ref`s, the haves of a v2 request, a copy of the capabilities and the shallow/deepen arguments (`depth`, `deepenSince`, `deepenNot`, `filter`) before any negotiation or pack byte, and may refuse with `ERR <message>`; it runs on every request, so once per round over stateless HTTP. A want need not be a tip (a parent under "ANY" or the reachable policies), so a hook guarding refs must check reachability or keep "ADVERTISED". `postUpload(result, ctx)` runs detached once a pack was sent.
  - **vcs-transport, v2:** `ls-refs peel` fully peels a chain of tags (was one level); an unknown `want-ref` reads git's `unknown ref <name>` (was `Unknown ref: <name>`).
  - **vcs-transport, fetch client:** upload-pack request bodies over 1024 bytes (large have-batches) are sent with `Content-Encoding: gzip`, as git's remote-curl, where `CompressionStream` exists. `gzipRequests: false` (`fetch`, `openHttpConnection`) turns it off, for browsers behind a CORS proxy that does not allow `Content-Encoding` (not a CORS-safelisted header).
  - **vcs-commands:** `TransportCommand.setGzipRequests(false)` passes that to the fetch and clone commands.
  - **vcs-workspace:** `createSyncServer` takes `hideRefs` and `uploadPackHooks`.
- f474fe0: **Runs on webrun-wire's current lines: `@statewalker/webrun-streams` ^0.6, `@statewalker/webrun-http-streams` ^0.8, and (for vcs-transport-xet) `@statewalker/webrun-content-transfer` ^0.4.**
  
  The dependency ranges cross breaking lines, so an application that also depends on webrun-streams or webrun-http-streams moves with them to keep one copy. The transport code is unchanged: it already used the current names (no misspelt aliases), and the `Duplex`, `fetchOverDuplex` / `serveFetchOverDuplex` and `FetchHandler` it uses keep their shape.

### Patch Changes

- Updated dependencies [7d77bf8]
- Updated dependencies [d45dfb0]
- Updated dependencies [d45dfb0]
- Updated dependencies [01d2219]
- Updated dependencies [3818fee]
- Updated dependencies [3292f46]
- Updated dependencies [d45dfb0]
- Updated dependencies [d45dfb0]
- Updated dependencies [d45dfb0]
  - @statewalker/vcs-utils@0.5.0
  - @statewalker/vcs-core@0.5.0

## 0.4.0

### Minor Changes

- 03b17ed: **Breaking defaults: upload-pack v2 serves any object it has, an atomic push applies the refs refused only before its transaction, and `object-info` is off unless asked for; each stricter behaviour stays available as an option.**
  
  - **vcs-transport, upload-pack:** over protocol v2 a `want <oid>` is now served for any object the repository has, as git's v2 upload-pack (its `parse_want` refuses only a missing object, whatever `uploadpack.allow*SHA1InWant` say); before, v2 defaulted to `"REACHABLE_COMMIT"`. v0/v1 keeps git's `"ADVERTISED"`. `requestPolicy: "REACHABLE_COMMIT"` (on `serveOverDuplex`, `createHttpHandler`, `createGitHttpServer`, `createFetchHandler`, `handleUploadPack(V2)`) refuses objects no branch or tag reaches over both versions, with git's `ERR upload-pack: not our ref <oid>`; no git setting does this over v2. The policy values are documented as the new exported type `UploadPackRequestPolicy`, mapped to git's `uploadpack.*` settings.
  - **vcs-transport, upload-pack v2 errors:** an `ERR` packet is written as git's `packet_writer_error` (no newline) and is no longer followed by a flush, as git dies right after it.
  - **vcs-transport, receive-pack:** an atomic push follows git's `execute_commands_atomic`. A command refused before the ref transaction (connectivity `missing necessary objects`, `shallow update not allowed`, `authorize`, as git's hidden refs) keeps its error and the others are applied together; before, they all got `atomic push failure`. A `preReceive` verdict refusing some refs by name (`rejectedRefs`; git's pre-receive refuses only whole pushes) counts as an `update` hook refusal: the others get `atomic push failure`. The first refusal of git's `update()` checks (ref name, checked-out branch, deletes, non-fast-forward, `bad ref`, the `update` hook) stops the checks, so later `update` hooks no longer run, and the others get `atomic push failure`; a stale old value now fails the transaction (`atomic transaction failed` for every ref in it), as git's ref transaction does when it commits. A branch pointing at a non-commit is refused in `update()` after the `update` hook, as git 2.55+'s `ref_transaction_update`, with its wording `invalid new value provided` (atomic or not; was `failed to update ref`). New `strictAtomic` (`ReceivePackServerOptions`, `serveOverDuplex`, `ReceivePackConfig`): an atomic push that refuses any ref refuses them all (`atomic push failure`), the previous behaviour.
  - **vcs-transport, object-info:** the v2 server no longer advertises `object-info` by default and refuses the command (`invalid command 'object-info'`), as git since 2.45 without `transfer.advertiseObjectInfo` (2.43 and 2.44 always advertise it). New `advertiseObjectInfo: true` (`serveOverDuplex`, the HTTP handlers, `ProcessConfiguration`) advertises `object-info=size type`, as git 2.56 (2.45 to 2.55 advertise a bare `object-info`), limited to the attributes the repository facade can answer (`size` needs `getObjectSize`, `type` `getObjectType`; neither: not advertised), and the command now also answers the `type` attribute (`<oid> <size> <type>`). Every requested object is looked up, attributes or not (`<oid> ` for a missing one), as current git. `SERVER_V2_CAPABILITIES` no longer lists `object-info`; new `OBJECT_INFO_CAPABILITY` and `serverV2Capabilities(capabilities, advertiseObjectInfo)`.
  - **vcs-transport-httpeers:** `meshGitHandler` takes `requestPolicy` and defaults it to `"REACHABLE_COMMIT"`, so a `git:read` caller fetches what the refs publish, not every object the repository holds; pass `"ANY"` for git's v2 behaviour.
  - **vcs-workspace:** `createSyncServer` takes `requestPolicy`, passed to its smart-HTTP and duplex servers (default git's: v2 serves any object; `"REACHABLE_COMMIT"` to refuse objects no ref reaches).
- 3b82e8b: **Breaking: big-file guards in diff, merge and blame; streamed index writes; smaller utilities that never read without limit.**
  
  - **vcs-core:** new `probeBlob(blobs, id, { bigFileThreshold })` returns `{ size, binary, big }`: the size from `Blobs.size`, and binary as git decides it (over the threshold, or a NUL byte in the first 8000 bytes), reading at most that prefix. `DEFAULT_BIG_FILE_THRESHOLD` (50 MiB, git's `core.bigFileThreshold`) moves from the pack writer to `history/blobs` and is still exported from the package root.
  - **vcs-commands:**
    - `DiffFormatter` takes a `bigFileThreshold` option. A side over it, or binary, makes the entry binary, and then neither side is loaded; `oldContent` and `newContent` are set for text files only. The binary line now reads as git's: `Binary files a/<path> and b/<path> differ`, with `/dev/null` for an added or deleted side.
    - `MergeCommand.setBigFileThreshold(n)`. A big or binary file is never content-merged: `ContentMergeStrategy.OURS` and `THEIRS` take that side's file whole (as `git merge -X ours`), `UNION` reports a conflict.
    - `BlameCommand.setBigFileThreshold(n)`. Blaming a file over it rejects; a parent version over it is not compared (its lines stay with the child commit) and is never a rename candidate.
  - **vcs-utils:**
    - `readHeader` and `readAhead` take a required `maxLength` (a positive integer; anything else throws `RangeError`), so a stream with no header end is never read without limit.
    - New `readPrefix(stream, maxBytes)` reads at most `maxBytes` and closes the source.
    - `RawText.isBinary` looks at the first 8000 bytes only (`RawText.BINARY_PROBE_LENGTH`), as git does.
    - `createPakoCompression()`'s `deflate` and `inflate` are push-based: each chunk goes through pako's `Deflate` / `Inflate` and the output is yielded as it comes. Before, they collected the whole input and produced one output buffer.
    - **Removed:** `IntermediateCache` (unused).
  - **vcs-working-tree:** new `encodeIndexFile(entries, version)` yields the index in chunks of about 64 KiB, the trailing SHA-1 computed as it goes, and validates paths before the first chunk. `GitStaging.write()` streams it into `FilesApi.write`. `serializeIndexFile` returns the same bytes joined.
  - **vcs-store-files:** the files staging store writes `.git/index` through `encodeIndexFile`.
  - **vcs-transport:** `pktLineReader` keeps received chunks in a queue and parses from the front, so many small packets, or a large packet in small chunks, decode in linear time (it re-copied its buffer on every packet). `parsePacket` returns `remaining` as a view of its input instead of a copy.
- 658066d: **Breaking: one fetch client, as git's fetch-pack and remote-curl.**
  
  The transport had three fetch paths (HTTP `fetch`, `httpFetch`, `fetchV2OverDuplex`, plus the v1 client FSM behind `fetchOverDuplex`); each sent every ref as a `have` and `done` in one round, and the v2 one walked only `localHead`. They are now one client (`fetch-client/`) with two I/O adapters:
  
  - **`fetch(options)`** (smart HTTP) asks for protocol v2 (`Git-Protocol: version=2`, `ls-refs` with `ref-prefix`/`symrefs`/`peel`/`unborn`, stateless `fetch` rounds) and falls back to v0 when the server answers the v0 advertisement (`protocolVersion: 0` forces v0). It now writes into a repository: `repository` (`importPack`, streamed) and `refStore` are required, and it returns a `FetchClientResult` (`protocolVersion`, `remoteRefs`, `defaultBranch`, `isEmpty`, `refUpdates`, `followedTags`, `shallow`, `imports`, `packObjects`, `packBytes`, `stats`). `onPack`, `packData`, `localHas`, `localCommits`, `onProgressMessage` and `bytesReceived` are gone (`onProgress` receives the server's messages).
  - **`fetchOverDuplex(options)`** runs the same client over a stateful duplex and speaks v2 or v0 as the server's first line says; it returns `FetchResult` with `report` (the `FetchClientResult`). A fetch with nothing to fetch ends the v0 session with a flush (git's fetch-pack), and a v2 session always ends with one, so the server is done before the caller reuses the channel. `localHead`, `maxHaves` and `filter`-only FSM options are gone; `messagePortFetch` takes the same options.
  - **Negotiation** is git's default negotiator (`Negotiator`): local ref tips walked by commit date, haves in batches of 16 then doubling (stateful v0: +32 past 32; stateless: ×1.1 past 16384), acknowledged commits and their ancestors common and never offered, remote tips already here offered once, `done` when exhausted or `ready` or after 256 haves without a new common commit (`MAX_IN_VAIN`), common commits re-sent in every stateless request. An incremental fetch downloads only the new objects.
  - **Shallow:** the shallow file is kept through new optional `RefStore.getShallow`/`setShallow` (and `Refs.getShallow`/`setShallow` in vcs-core: `MemoryRefs`, `FileRefStore` writes git's `shallow` file under `shallow.lock`, `SQLRefStore` a new `vcs_shallow` table, migration 7). Options `depth`, `deepenRelative`, `deepenSince`, `deepenNot`, `unshallow`.
  - **Tags:** `tags: "auto" | "all" | "none"`. `auto` sends `include-tag` and creates the tags whose objects are here; annotated tags of fetched objects whose tag objects did not come are fetched in a second request (git's backfill).
  - **Refs:** per-ref fast-forward checks; a non-fast-forward is `rejected` unless the refspec has `+` or `force` is set; tags never move unless forced; each ref in its own `refStore.batch` with its old value checked (`atomic`: one batch). Statuses and git's summaries (`[new branch]`, `a..b`, `+ a...b`, `[rejected]`) in `refUpdates`. Negative refspecs exclude refs now.
  - **Removed:** `httpFetch`/`HttpFetchOptions`, `fetchV2OverDuplex`/`FetchV2OverDuplexOptions`, `clone`/`CloneOptions`/`CloneResult` (a clone is a fetch into an empty repository), `RawFetchResult`, `HttpFetchResult`, `BaseFetchOptions`, and the client FSMs `clientFetchTransitions`/`clientFetchHandlers`, `clientV2Transitions`/`clientV2Handlers`.
  - **New exports:** `openHttpConnection`, `openDuplexConnection`, `UploadPackConnection`, `RemoteRef`, `fetchFromConnection`, `FetchClientOptions`, `FetchClientResult`, `fetchPack`, `Negotiator`, `lsRefs`, `mapRefs`, `refPrefixes`, `planRefUpdates`, `applyRefUpdates`, `isFastForward`, `FetchRefUpdate`, `PktStream`, `readSidebandPack`, `nextFlush` and git's flush constants, `ChunkQueue`, `peelFully`.
  - **Server:** the v0 advertisement (HTTP and duplex) lists the peeled line (`<oid> <tag>^{}`) of each annotated tag, as git's, so clients can follow tags. `createRepositoryFacade({ history })` accepts a plain `History` (a `DefaultSerializationApi` over it when it has none).
  
  **vcs-commands:** `FetchCommand` and `CloneCommand` run on the client: haves from the local refs, `setDepth`/`setShallowSince`/`addShallowExclude`/`setUnshallow` reach the server and the shallow file, `setTagOpt` is honoured, `setForceUpdate` and `+` refspecs allow non-fast-forwards (others are `REJECTED`, `LOCK_FAILURE` for a ref-store refusal), `--prune` deletes the refspec destinations whose source is gone. `TrackingRefUpdate` gains `summary` and `reason`. A fetch without refspecs fetches the remote HEAD (objects only), as git. `CloneCommand` writes `refs/remotes/<remote>/*` (bare: `refs/heads/*`, mirror: `refs/*`), all tags unless one branch is cloned (then tags follow), the local default branch and HEAD. The internal `importPackIntoHistory` is gone.
  
  **Review fixes:** wants and known-common tips are decided by completeness (reachable from the local refs, git's mark_complete), not object presence, so a fetch after an interrupted one transfers what is missing instead of writing a ref to a broken history (`Completeness`). Tags follow only when a refspec has a destination (git's autotags). A refspec source the remote lacks fails with `couldn't find remote ref <src>` (`missingRefsOk` for configured refspecs; `FetchCommand` passes it for `remote.<name>.fetch`). `refspecs` may be a `RefspecResolver`. v2 resets the in-vain count on every ACK, as git. `isFastForward` is exact under clock skew. `setShallow(commits, expected)` refuses when the shallow commits changed meanwhile (all three stores). `tagsNotFollowed` reports tags a stateful v0 fetch could not backfill. vcs-commands: `--prune` keeps refs a negative refspec excludes; `CloneCommand.setBranch` of a missing branch fails (`Remote branch X not found in upstream origin`) and of a tag checks out a detached HEAD; a shallow clone is single-branch (the remote HEAD's branch, tags following).
- bc7c6e2: **Breaking: the index is written through `index.lock` and keeps git's extensions; strict hex and object ids; `0002` is a `response-end` packet; linear pkt-line readers; text blobs read once.**
  
  - **vcs-working-tree:**
    - `GitStaging.write()` follows git's lock-file protocol: it creates `<index>.lock` (check-then-write: exclusive among writers sharing one FilesApi and against an existing lock file, not against a process racing the same instant), streams the index into it and renames it over the index. An existing lock fails the write with the new `IndexLockedError` (`Unable to create '.git/index.lock': File exists.`) and leaves both files alone; a failed write removes its lock. `createGitStaging(files, path, { lockTimeoutMs })` retries for a while instead of failing at once. New `writeIndexFile(files, path, entries, options)` does the same for direct writes. Once it holds the lock, `write()` checks that the index is still the one it last read (trailing checksum) and otherwise fails with the new `IndexChangedError` (`index changed on disk since it was read; re-read and retry`), removing the lock and leaving the index alone; `writeIndexFile` takes this check as `expectedChecksum` and returns the checksum it wrote. New `breakIndexLock(files, gitDir)` removes a lock left by a crashed writer (for OPFS and in-memory repositories). Known limitation: where `FilesApi.move` falls back to copy then delete (webrun-files-browser), a failed delete after the copy makes `write()` throw although the index was replaced.
    - Index extensions survive a rewrite (`carryIndexExtensions`): `TREE`, `UNTR` and `FSMN` are kept while the entries are unchanged and dropped otherwise; `REUC` (resolve-undo) is kept with every record, as git does (a corrupt one is dropped), and a full `readTree` clears it, as git's read-tree and reset do; `EOIE`, `IEOT` and unknown optional (uppercase) extensions are dropped, as git drops extensions it does not know. An index with a required (lowercase) extension we do not support, such as `link` (split index), is refused by `read()` and `write()` with `UnsupportedIndexExtensionError`. Before, every extension was dropped.
    - `ParsedIndex` gains `extensionData` (each extension's signature and payload); `encodeIndexFile` and `serializeIndexFile` take the extensions to write as a third argument. Entry paths of an index with a required extension are no longer validated by `parseIndexFile` (a split index has entries with empty paths).
    - `encodeIndexFile` throws `InvalidObjectIdError` for an entry whose object id is not exactly 40 lowercase hex characters, before writing anything.
  - **vcs-store-files:** `FileStagingStore` writes the index the same way (lock, changed-index check, extensions, resolve-undo cleared by `readTree`), and takes the same `{ lockTimeoutMs }` option.
  - **vcs-utils:** `hexToBytes` throws on odd length and on non-hex characters. Before, they became zero bytes.
  - **vcs-core:**
    - New `objectIdToBytes(id)`: the 20 bytes of an id, or `InvalidObjectIdError` unless it is exactly 40 lowercase hex characters. Tree encoding (`encodeTreeEntries`, `collectTreeBytes`, `serializeTree`) uses it, so a malformed entry id throws `InvalidObjectIdError` instead of a plain `Error` (or, for 40 non-hex characters, being written as zeros).
    - `probeBlob(blobs, id, { loadText: true })` reads a text blob once and returns it as `content`; a binary blob is still read only to its first 8000 bytes, and only those 8000 bytes are allocated.
  - **vcs-commands:** `DiffFormatter` and `MergeCommand` use the single read: a text blob is read once (one delta resolution for a packed blob), not once to probe and again to load.
  - **vcs-transport:**
    - `pktLineReader` and `parsePacket` return `0002` as `{ type: "response-end" }` (they threw). The packet type `"end"` is renamed `"response-end"` (`PacketType`, `endPacket()`, `pktLineWriter`). `demuxSideband` and `parseReportStatus` stop at it as at a flush; `TransportApi.readPktLine` rejects it with a clear `PacketLineError`.
    - An `ACK` with an object id that is not hex fails with `PackProtocolError`, as before.
    - `TransportApi.readPktLine` and `readGitProtocolRequest` keep received bytes in a chunk queue and copy each byte once; they copied the whole buffer for every chunk.
- 07ace72: **Breaking: one pack importer, byte for byte and streamed.**
  
  - **New in vcs-core:** `unpackObjects(objects, pack, options?)` is git's `unpack-objects`. It reads the stream once, writes every object as a loose object exactly as git frames it, resolves OFS and REF deltas (thin packs from the objects the store has), bounds memory (`baseCacheBytes`, `bigObjectThreshold`), refuses corrupt packs with `PackError` and an object stored under the same id with other bytes with the new `ObjectCollisionError`. `importPack(objects, pack, { packs, unpackLimit })` keeps a pack of at least `unpackLimit` objects (default 100, git's `transfer.unpackLimit`) through `packs.install` and unpacks smaller ones, deciding from the pack header only. Also new: `DEFAULT_UNPACK_LIMIT`, `UnpackTarget`, `UnpackObjectsOptions`, `UnpackResult`, `ImportPackOptions`, `ImportPackResult`, and `InstalledPack.types`.
  - **History:** `History.objects` (the object kernel) and `History.packs` (the files backend's `PackSet`), both optional; `createHistoryFromStores`, `createHistoryFromComponents`, `createGitFilesHistory` and `createGitFilesBackend` set them.
  - **Everything delegates:** `SerializationApi.importPack`, `VcsCore.readPack`, the commands' clone and fetch, and the transport's receive paths go through `importPack`, over the history's object kernel. Commits and tags keep headers the parsers do not model; `SerializationApi.importPack` used to drop them and store the object under another id. The server receive path (`createStorageRepositoryFacade` in vcs-transport-adapters, and the HTTP server demo) now passes its kernel as `objects`, so a pushed commit with a `mergetag` header is stored byte for byte. A history with typed stores only (the SQL native stores) is written through them: an object they would re-encode is refused with `ObjectIdMismatchError` before anything is stored. `PackImportResult.blobsWithDelta` is always 0 and `packId` names a kept pack.
  - **Removed:** `SerializationApi.parseLooseObject` (inflate and `objects.putRaw` instead), `SerializationApi.createPackReader`, `PackReaderApi`, `PackEntry`, `PackHeader`, `ParsedObjectMeta`, `SerializationApiConfig.blobDeltaApi`/`treeDeltaApi`/`commitDeltaApi`, `parsePackEntries`, `parsePackEntriesStream`, `parsePackEntriesFromStream`, `indexPackFromStream`; in vcs-utils `PackObjectCache` and `MemoryPackObjectCache`; in vcs-transport `BufferWriter` and `createHttpClientDuplex`.
  - **Streaming fetch (vcs-transport):** `fetch` and `clone` take `onPack(pack)`, which receives the pack demultiplexed from the response body as it arrives (`packData` is then empty). The new `sidebandPackStream(body, { onProgress })` is that demultiplexer (an `ERR` line or channel 3 throws `ServerError`); `httpFetch` and the fetch state machine stream the pack into `importPack` the same way instead of collecting it. A fetch that sent wants and received no pack now fails instead of reporting success, so no refs are written to missing objects; a failed import cancels the response body (`readableStreamToAsyncIterable` cancels a stream it stops reading early). `fetch`'s `timeout` now bounds each wait for the server rather than the whole fetch, so a slow store does not abort a large clone.
  - **vcs-commands:** `importPackIntoHistory` takes a stream; clone and fetch import the pack while it downloads.
- 8db23c6: **Breaking: one push client, like git's send-pack (P3.5).**
  
  `push` (smart HTTP), `pushOverDuplex` and vcs-commands' `PushCommand` now run one implementation (`push-client/`) of git's transport.c, remote.c and send-pack.c push logic, with I/O adapters for smart HTTP (`openHttpReceivePackConnection`) and duplex streams (`openDuplexReceivePackConnection`).
  
  - **Refspecs as `git push`** (`matchPushRefs`): `src:dst`, `+`, `:dst` deletes, `^src`, short names (`main`), `HEAD`, object ids, short destinations of refs the remote has, new short destinations typed from the source (a branch or a tag; otherwise git's "The destination you provided is not a full refname" error), patterns (`--all`, `--tags`), `:` (matching), `prune` (`--prune`; with `+refs/*:refs/*`, `--mirror`). Refspec errors throw `PushRefspecError` before anything is sent.
  - **Per-ref statuses as git's** (`setPushStatus`, `PushRefStatus`, `summary`): `up-to-date`, `[new branch]`/`[new tag]`, fast-forward, `rejected-fetch-first`, `rejected-nonfastforward`, `rejected-needs-force`, `rejected-already-exists` (tags), `rejected-stale` (`forceWithLease`), `rejected-nodelete`, `atomic-push-failed`, `remote-rejected` (`ng`), `remote-failure`. Refused refs are not sent; `atomic` sends nothing when one is refused.
  - **The request:** only advertised capabilities are asked for (`report-status`, `side-band-64k`, `quiet`, `atomic`, `push-options`, `object-format`, `agent`; `ofs-delta` is used, not asked, as git); `atomic`/`pushOptions` the server does not advertise throw. The pack is thin against every advertised tip that is here (and `.have` lines), unless `no-thin` or `thin: false`; deletes only send no pack; nothing to update sends no request. Over smart HTTP the body streams (`streamRequestBody: false` collects it, with a `Content-Length`), `timeout` is an idle timeout, the report is read as it arrives (keep-alives, progress), 401/403 are `AuthenticationError`s.
  - **API changes:** `push(options)` takes `repository` and `refStore` (was `getLocalRef` and `exportPack`) and returns `PushClientResult` (`updates: PushRefUpdate[]`, `unpack`, `packObjects`, `packBytes`, `bytesSent`, `capabilities`; was `HttpPushResult` with `updates: Map`, `unpackStatus`, `objectCount`); new options `forceWithLease`, `trackingValue`, `pushOptions`, `prune`, `thin`, `dryRun`, `quiet`, `onProgress` (was `onProgressMessage`). `pushOverDuplex` takes the same options plus `duplex`/`closeDuplex` (no `delete`); `RefPushStatus` gains `status`, `PushResult` gains `report`. Removed: `httpPush` (use `push`), `clientPushTransitions`/`clientPushHandlers` (the client push FSM), `HttpPushResult`, `RefUpdateResult`, `BasePushOptions`, `BaseDuplexOptions`, `ProcessConfiguration.pushRefspecs`. `readServerGreeting`, `ServerGreeting` and `withTimeout` are exported from the fetch client for the push connections.
  - **vcs-commands `PushCommand`:** runs the push client; `setForceWithLease(ref?, expect?)`, `setPrune`; `setPushAll`/`setPushTags` push `refs/heads/*`/`refs/tags/*`; without refspecs the remote's `push` refspecs, else the current branch; accepted refs move their remote-tracking refs (`refs/remotes/<remote>/…`). `PushStatus.REJECTED_REMOTE_CHANGED` (stale lease) and `RemoteRefUpdate.summary` are new; "fetch first" maps to `REJECTED_NONFASTFORWARD` (as JGit), `forceUpdate` is whether the update was allowed to force, `messages` holds the server's progress.
  - **vcs-transport-httpeers:** `meshGitPush` returns the push client's `PushClientResult` and takes `repository`/`refStore` (was `getLocalRef`/`exportPack`).
  - **Review fixes:** revision sources and lease values (`resolveRevision`, `RepositoryFacade.resolvePrefix` for abbreviated ids); `ForceWithLease.ref` optional (covers the rest); `--prune` with patterns without a colon and with `:`; a pattern wins over `:`; git's messages for duplicate destinations and detached HEADs; a missing or unreadable report keeps refs as `remote-failure`; shallow lines; the idle timeout times the server only, `pushOverDuplex` takes `timeout`/`signal`, an aborted signal sends nothing. `PushCommand`: `callOrThrow` throws on a stale lease, `setStreamRequestBody`, `push.default` (`simple` by default: without refspecs a branch without an upstream on its own remote, or with one of another name, is refused; a detached HEAD is refused), remote-tracking refs follow up-to-date refs too. `RemoteConfigStore` gains `value`/`setValue`.
- c9bfe06: **Receive-pack applies pushes through `Refs.batch`, as git's receive-pack applies them in a ref transaction.** This happens when the transport `RefStore` has the new optional `batch`.
  - **Atomic push:** it is one batch, so every ref changes or none does. Before, it was a sequence of writes with a best-effort rollback.
    - If the batch is refused, every ref gets `atomic transaction failed`.
    - If validation or a hook already rejected a ref, nothing is applied and the others get `atomic push failure` (previously the rest were applied).
    - A store whose batch answers `unsupported` for several refs (such as `kvStoreRefs`) keeps the one-by-one path.
  - **Plain push:** it is one batch per ref.
  - **Old values:** every update checks the old id the client sent. A ref moved since the advertisement is refused with `failed to update ref`, where before it was silently overwritten.
  - **Failures:** a store failure is reported per ref instead of ending the session without a report.
  
  **Changed:** receive-pack refuses ref names outside `refs/` (including `HEAD`) and invalid names with `funny refname`, as git does. It names refs directly and does not follow symbolic refs. The client maps `failed to update ref` to `LOCK_FAILURE`.
  
  **New:** `createTransportRefStore(refs)` adapts a vcs-core `Refs`, including `batch`; its `listAll` also lists symbolic refs, such as `HEAD`, by their resolved ids. vcs-transport-adapters' `createStorageRepositoryFacade` uses it, as do the demo apps and test helpers, which used to carry their own copies.
  
  **Fixed:** a push deleting a ref through these adapters no longer stores the zero id as the ref's value; the ref is removed.
- d04f62d: **Breaking: receive-pack behaves like git's receive-pack.c (P3.4).**
  
  - **Connectivity check** (git's `check_connected`): after the pack is imported, every object a new tip needs (commits, trees, blobs, tags) must be present, walking down to what the existing refs reach. A broken tip gets `ng <ref> missing necessary objects`; the other refs go on. One analysis per push (`PushConnectivity`): a walk from the new tips that stops at the ref tips, then, only when something is wrong or old history is reached, git's `limit_list` over a binary heap; every command's verdict comes from that one walk. New `checkConnectivity`, `findNewCommits`, `PushConnectivity` and `isAncestorOf` (the fast-forward check, cut off below the old tip's date with a full-walk fallback). The facade gains optional `getObjectType`, `getTreeEntries`, `getTagInfo`, `isBare` and `updateShallow`, and `CommitGraphInfo.tree`. `createRepositoryFacade` and `VcsRepositoryFacade` implement all but `updateShallow` (vcs-core has no shallow store), and take `bare` (default true) for `isBare`; without the walk methods only the tips' presence is checked.
  - **git's per-ref checks and texts:** `funny refname` (one level allowed for deletes), a branch must point at a commit (`failed to update ref`), `deletion of the current branch prohibited` (`receivePack.denyDeleteCurrent`), `branch is currently checked out` for a non-bare repository (`bare: false`), `deletion prohibited`, `bad ref`, stale old values `failed to update ref` (was `remote ref changed since fetch`), the same ref twice (`failed to update ref`, atomic: `atomic transaction failed`), deleting a missing ref is ok, shallow pushes `shallow update not allowed` unless `shallowUpdate`, a failed unpack is `unpacker error` for every command. With side-band, git's `error:` lines explain refusals on channel 2.
  - **Hooks** (`ReceivePackHooks`): `authorize(commands, ctx)` runs before the pack is read (smart HTTP answers 403 for a push refused as a whole, without reading the body), `preReceive(commands, ctx)` (`pre-receive hook declined`), per-ref `update(refName, oldOid, newOid, ctx)` (`hook declined`), and `postReceive(commands, ctx)`, now started after the report is written, detached (failures logged). Wired through `serveOverDuplex({ hooks })`, `createHttpHandler`/`createGitHttpServer`/`createFetchHandler({ receivePack: { hooks } })` and `handleReceivePack`. `preReceive`'s second argument is now the hook context (`ctx.pushOptions`), and `ServerPushHooks` is `ReceivePackHooks`.
  - **Streamed smart-HTTP answer:** POST /git-receive-pack answers with its head once the commands are read and authorized, sends side-band keep-alives while the push is checked (`keepAliveMs`, git's `receive.keepAlive`), then the report. Failures before the head are HTTP statuses (400 malformed / too many commands, 403, 413); after it, they are reported in band.
  - **Limits:** `maxCommands` (default 65536), the request body limit, an idle timeout (`idleTimeoutMs`; HTTP default 10 min, cancelling the body: `readStreamWithIdleTimeout`; no overall deadline), `shallow` lines parsed. `quiet` suppresses progress; no report unless the client asks `report-status`. report-status-v2 stays unadvertised. A pack refused after the HTTP head is drained (bounded by the body limit), so the client reads its report.
  - **Current branch:** `bare` option, else non-bare when the caller passes `currentBranch`, else the facade's `isBare()`, else bare. Deleting an existing ref with the zero id as old value deletes it (git: "allowing deletion of corrupt ref"). An accepted shallow push records only the shallow commits the refs did not reach already.
  - **Hook failures** stay on the server: a throwing `authorize` is a generic 500 over HTTP (`authorization failed` for every ref elsewhere), throwing `preReceive`/`update` hooks send only `pre-receive hook error` / `update hook error`; details go to the logger.
  - **Client fixes:** the duplex push client reads the side-band report as git frames it (and skips keep-alives); `pushOverDuplex` returns `refStatus` per ref and fails when a ref was refused. `mapRejectReason` understands git's deletion and checked-out-branch texts.
  - FSM: states `CHECK_DELETE_ALLOWED` and `REJECT_COMMANDS` are gone; new `AUTHORIZE`; the order is git's (connectivity, pre-receive, per-ref checks with the update hook, ref transaction, report, post-receive).
- 8c6e99c: **Breaking: receive-pack quarantines a pushed pack until the push is accepted (git's `tmp_objdir`).**
  
  A refused push (unpack error, missing objects, authorize, pre-receive or update refusal of every ref, an atomic push with a refused ref, an internal error, a client gone mid-pack) now leaves no object in the store; an accepted push publishes its objects before the refs move.
  
  - **vcs-core:**
    - `GitObjects.beginQuarantine?()` returns an `ObjectQuarantine` `{ objects, packs?, commit(), discard() }`: writes through `objects` stay invisible to the store until `commit()`, reads see the quarantine then the store, `discard()` removes everything. `createGitObjects` provides it when its `StagingBlobStore` has the new optional `beginQuarantine()` (`StagingQuarantine`).
    - `rawStorageStaging` quarantines under `incoming-<timestampedId>/` keys of the same raw store (memory, KV, SQL) and publishes with `RawStorage.moveAll` (new, optional, all or none) or `move`. `sweepStaleRawStaging` (gc) removes quarantines left by a crash. New export `RAW_QUARANTINE_PREFIX`.
    - `overlayObjects(top, base)`: the quarantine's view.
    - `importPack(objects, pack, { quarantine: true })` imports into a quarantine when `objects` can open one and returns it as `result.quarantine` (a failed import discards it); `SerializationApi.importPack(pack, { quarantine })` and `PackImportResult.quarantine` likewise. Stores without `beginQuarantine` (the SQL native stores) import directly and return no quarantine.
  - **vcs-store-files:** `createGitFilesBackend`'s objects quarantine in `objects/tmp_objdir-incoming-<id>/` (loose objects, kept packs in `pack/`); `commit` moves loose objects, then pack files (`.keep`, `.pack`, `.rev`, `.idx` last) and rescans the packs. `gc` removes stale quarantine directories (`GcResult.removedQuarantines`, new). New exports `beginFilesQuarantine`, `sweepQuarantines`, `QUARANTINE_DIR_PREFIX`.
  - **vcs-store-sql:** `SqlRawStore.moveAll` publishes a quarantine in one transaction.
  - **vcs-transport:**
    - `RepositoryFacade.importPack(stream, { quarantine })` returns `PackImportResult.quarantine: RepositoryQuarantine` `{ repository, commit(), discard() }`; transport's `PackImportResult` is now its own type (the core one without the core quarantine). New `repositoryQuarantine(quarantine, history)`.
    - receive-pack imports with `quarantine: true`, runs connectivity, git's `update()` checks and the hooks against the quarantine's view, commits before applying ref updates and discards otherwise. Hooks get `ctx.repository` (the push's view of the repository). Drivers call the new `releaseReceivePack(ctx)` once the FSM stops (done by `serveOverDuplex` and the HTTP handler).
  - **vcs-transport-adapters:** `VcsRepositoryFacade.importPack` passes the quarantine through.
  - **Freshening:** an object a push sends that the repository already has is written again through the store (`putRaw`), so an old loose object or pack is renewed as git's freshen does (a concurrent gc does not prune what the new ref names); the files quarantine's commit replaces a stale existing loose object or pack file by its quarantined copy.
  - **Abandoned quarantines:** an open quarantine unused for `QUARANTINE_MAX_IDLE_MS` (one hour, new export) or the sweep's expiry, if longer, is swept like a crash leftover.
  - **Bounded runs:** `writeTimeoutMs` (default `DEFAULT_RECEIVE_PACK_WRITE_TIMEOUT_MS`, 10 min) for `serveOverDuplex` receive-pack and the HTTP receive-pack: a client that stops reading ends the run (no ref is updated once a side-band write failed); `hookTimeoutMs` refuses the commands of a hook that does not answer (`HookTimeoutError`). New `withWriteTimeout` / `WriteTimeoutError`.
  - **No silent fallback:** `PackImportResult.quarantined` says whether a `quarantine: true` import was quarantined; receive-pack warns once per facade (`ReceivePackLogger.warn`, new, optional) when it cannot quarantine.
  - `MemoryGcStrategy.getStats` counts objects only (not temporaries or quarantines); the quarantine view of `createRepositoryFacade` keeps its `isBare`; the files quarantine refuses writes once closed.
  - **vcs-testing:** `createObjectQuarantineTests` and `rawQuarantineHelpers`.
- e77be2f: **Breaking: `RepositoryAccess` is removed.** Fetch, push and serve run on `RepositoryFacade`, whose `exportPack` and `importPack` stream; `RepositoryAccess` was on no live path and its implementations held whole objects in memory.
  
  - **vcs-transport removals:** the `RepositoryAccess` interface and its `ObjectInfo`, `RefInfo` and `HeadInfo` types, plus the `ObjectId` and `ObjectTypeCode` re-exports that came with them (import those from `@statewalker/vcs-core`).
  - **vcs-transport-adapters removals:**
    - `createVcsRepositoryAccess`, `VcsRepositoryAccess`, `VcsRepositoryAccessConfig`;
    - `createCoreRepositoryAccess`, `CoreRepositoryAccessOptions`, `GitNativeRepositoryAccess`, `DeltaAwareGitNativeRepositoryAccess`, `ObjectStoreAccess`, `DeltaAwareRepositoryAccess`, `DeltaAwareStore`, `RepositoryObjectInfo`, `ObjectData`;
    - `createStorageAdapter`, `MinimalStorage`;
    - `createObjectGraphWalker`, `ObjectGraphWalker`;
    - `createGitWireFormat`, `parseGitWireFormat`, `stringToObjectType`, `objectTypeToString`.
  - **Migration:** use `createVcsRepositoryFacade({ history, serialization })` (or `createStorageRepositoryFacade`) for objects and packs, `createTransportRefStore(refs)` from `@statewalker/vcs-transport` for refs, and the `History` API for per-object reads.
- 3a69a0f: **Smart-HTTP server speaks protocol v2.** `createFetchHandler`, `createHttpHandler` and `createGitHttpServer` answer `Git-Protocol: version=2` as git's http-backend does: `GET /info/refs?service=git-upload-pack` sends the v2 capability advertisement (`version 2` and the capabilities, without the `# service=` preamble git writes only for v0), and each `POST /git-upload-pack` runs one stateless v2 command (`ls-refs`, `fetch`, `object-info`) with the v2 server state machine, streaming the pack. gzip request bodies and `maxRequestBodyBytes` apply as in v0. Requests without the header, and receive-pack, stay v0. The `Git-Protocol` entries are split on `:` exactly, as git (no trimming: `foo : version=2` stays v0). New exports: `handleInfoRefsV2`, `handleUploadPackV2`, `requestsProtocolV2`, `isProtocolV2Request`, `NO_CACHE_HEADERS`, `SIDEBAND_64K_MAX_PAYLOAD`, `SIDEBAND_MAX_PAYLOAD`; new options `protocolV2` and `v2Capabilities`.
  
  The v2 server matches git (checked against `git http-backend`): it advertises `ls-refs=unborn` and lists an unborn HEAD as `unborn HEAD symref-target:<ref>` (with `symrefs` and `unborn`), so cloning an empty repository checks out the server's branch; `object-info` sends the `size` line and sizes only when the `size` attribute is requested, a line per requested oid in order (`<oid> ` for a missing object), written without newlines as git, and an `ERR` line for an argument that is not an oid; a request is parsed as git's `serve.c`: `command=` must name an advertised command exactly (`invalid command '…'`), capability lines may precede it, a command may have no arguments (flush right after it), an `object-format=` other than the server's is refused (`mismatched object format: server sha1; client sha256`, `unknown object format '…'`), capabilities without a command are refused (`no command requested`), and only the first command of a stateless (HTTP) request runs. Errors before the first byte stay a 500 with git's message (http-backend answers an empty 200).
  
  All info/refs and rpc responses, v0 and v2, upload-pack and receive-pack, carry git's no-cache headers (`Expires: Fri, 01 Jan 1980 00:00:00 GMT`, `Pragma: no-cache`, `Cache-Control: no-cache, max-age=0, must-revalidate`). A streamed upload-pack response never ends as a clean truncated 200: a failure after the first byte that the state machine did not report in band (an `ls-refs` or `object-info` failing half way) is written as an `ERR <message>` pkt-line, and the stream is aborted where no pkt-line can come (raw pack bytes out) or on a thrown error (`HandlerOutput.errorReported` tells which failures were already reported). In v0 over HTTP, a request that ends after a have batch is complete (git's `--stateless-rpc`), not an error. The pack is sent in full side-band frames (65515 payload bytes with side-band-64k, 995 with side-band), whatever the chunking of `exportPack`, holding at most one frame; a partial frame goes out when `exportPack` stalls for `keepAliveMs`.
  
  Also: the v0 HTTP handler advertises what upload-pack implements for the repository (`deepen-since`, `deepen-not`, `deepen-relative` with a commit graph); v0 upload-pack honours the `deepen-relative` capability (`git fetch --deepen`), which it ignored before; `object-info` reports the size of any object type, not only blobs. Real `git clone`/`fetch`/`ls-remote` over HTTP is tested with protocol v2 and v0 (shallow, deepen, unshallow, multi-round negotiation, an empty repository), and the v2 answers against `git http-backend`.
- 081386c: **upload-pack behaves as git's: "not our ref", ok_to_give_up, shallow fetches over protocol v2; smart-HTTP takes gzip bodies and limits their size.**
  
  - **Protocol v2 `fetch`:**
    - A want that is no tip and no commit reachable from one is refused with `ERR upload-pack: not our ref <oid>` (git's `uploadpack.allowReachableSHA1InWant`). Before, any object the repository held was served. `serveOverDuplex` takes `requestPolicy`; `"ANY"` serves any object, as git's own v2 does.
    - Negotiation follows `upload-pack.c`: `ready` only once every want reaches a common commit (`ok_to_give_up`), never with `wait-for-done`; `NAK` when nothing is common; no acknowledgments section after `done` or without haves (real git clients failed on it).
    - Shallow: `deepen`, `deepen-relative`, `deepen-since`, `deepen-not`, client `shallow` lines and unshallowing (`--deepen`, `--unshallow`) answer a `shallow-info` section, and the pack is cut at the boundary. `shallow-info` was always empty and depth ignored.
    - `filter` is no longer advertised (no partial clone), and a `filter` request is refused; with custom `capabilities` that advertise it, the filter is passed to `exportPack` as `filterSpec`.
    - `deepen-since` 0 or negative is refused (`Invalid deepen-since`), and a `deepen-not` matching no ref or several refs is refused as ambiguous, as git's `expand_ref`. `wanted-refs` lists only the current `fetch` command's `want-ref`s.
  - **Protocol v0/v1 upload-pack:** the refusal reads `upload-pack: not our ref <oid>`; the default advertisement drops `filter`, lists `allow-tip-sha1-in-want`/`allow-reachable-sha1-in-want` only when the request policy allows them, and `deepen-since`/`deepen-not`/`deepen-relative` when the repository facade implements `getCommitInfo`. Shallow requests go through `computeShallowUpdate`, as in v2: a shallow clone can be deepened (`fetch --depth`, `--unshallow`; real git failed with "remote did not send all necessary objects"), unshallowed commits are sent with their history, and a shallow client that does not deepen gets no shallow section (git reads none). `ok_to_give_up` is git's commit-graph walk here too. `computeShallowSince`/`computeShallowExclude` are no longer called; an invalid `deepen` line is answered with `ERR`.
  - **`ok_to_give_up`** walks each commit once for all wants (as git's `can_all_from_reach_with_flag`; it rewalked shared history per want), and always walks a want whose date is older than the oldest common commit.
  - **Without `getCommitInfo`**, deepening a shallow client is refused (it could not be unshallowed, leaving the client with missing objects).
  - **`RepositoryFacade`:** new optional `getCommitInfo(oid)` (parents and committer time) for these walks; `createRepositoryFacade` implements it and `computeShallowBoundaries`. New exports `findUnreachableWant`, `okToGiveUp`, `computeShallowUpdate`, `notOurRef`, `defaultUploadPackCapabilities`.
  - **Protocol v2 client:** each request resends the commits found common, and sends `done` once it has no new haves (it looped when the server was never ready).
  - **Smart-HTTP server:** `Content-Encoding: gzip` request bodies are inflated (`DecompressionStream`), other encodings get 415; `maxRequestBodyBytes` (default 10 MiB for upload-pack, 1 GiB for receive-pack, counted after inflating and, for gzip, on the compressed bytes too) answers 413; at the limit the body stream is cancelled. An upload-pack request is read whole before upload-pack runs (as git's http-backend), so an over-limit one is always a 413, never a cut-short 200. receive-pack no longer advertises `report-status-v2`, which it never wrote.
  - **vcs-transport-adapters:** `VcsRepositoryFacade.computeShallowBoundaries(wants, depth)` returns git's boundary (`depth` commits deep; it was one deeper), and the facade implements `getCommitInfo`.
- b124917: **webrun-wire dependencies move to their published lines:** `@statewalker/webrun-streams` ^0.4.0 (from ^0.2.0) and `@statewalker/webrun-http-streams` ^0.6.0 (from ^0.2.1). The demos also move to `@statewalker/webrun-streams-livekit` ^0.3.0 and `@statewalker/webrun-streams-signaling` ^0.3.0, and add `@statewalker/webrun-rpc` ^0.12.0 and `@statewalker/webrun-msgpack` ^0.11.0.
  
  - **vcs-transport-lfs, vcs-transport-xet:** `serveLfs` and `serveWebrunChunks` (then `serveXet`; renamed in the same release, see `hf-xet-read`) are now typed as returning `FetchHandler`, `(request: Request) => Response | Promise<Response>`, instead of the deprecated `HttpHandler`. The two are the same type (`HttpHandler` is now an alias), so callers need no change.
  - **vcs-transport:** no API change. `serveGitOverWebrunHttp` and `webrunHttpFetch` pick up webrun-http-streams' behaviour since 0.2.x: a 400 or 500 no longer sends the error's `stack` in `x-webrun-error`; a call ends however its exchange ends (a body read to its end no longer holds a port of a multiplexed link); an aborted request's signal ends its response body at once; and a served `Request` has a `signal` that aborts when the caller leaves.
  - **Peers must upgrade together.** webrun-streams 0.3 removed `emulateMux`; every webrun transport now runs `webrun-rpc`'s port stack (`messageTargetOver…` plus `overPipe` / `multiplexPort` with `msgpackCodec`, `connect` / `serve`), whose wire format differs. A peer running `webrunClientDuplex` or `serveRepoOverWebrun` over `emulateMux` cannot talk to one on the port stack. The webrtc and livekit demos are ported to the port stack, with a 1 MiB per-port window so transfers pipeline instead of waiting a round trip per chunk.
- b758bc0: **Breaking: one streaming pack writer, `writePack`, and `listObjects` to feed it.**
  
  - **New in vcs-core:** `listObjects(objects, { wants, haves, excludes, shallow, onBoundary })` is `git rev-list --objects`: commits by committer time with git's SLOP for clock skew, the trees under the boundary excluded, tags peeled, paths for trees and blobs, shallow commits as boundaries (no deepening). `writePack(objects, ids, options)` is `git pack-objects`, an `AsyncIterable<Uint8Array>` of a v2 pack whose SHA-1 is computed while it streams. It reuses stored entries from a `PackSet` without inflating them (`reuseObjects`, `reuseDeltas`), rewrites OFS offsets, writes a reused delta whole when its base is neither in the pack nor a have, runs git's windowed delta search when asked (`deltaSearch`: window 10, depth 50, bounded window memory), keeps reused delta chains within the depth too (a deeper stored chain is broken by writing an object whole, as git's `break_delta_chains`, and the base of reused deltas never becomes a delta that would push them past it), never searches blobs over `bigFileThreshold` (50 MiB), writes thin packs (`thin`, `haves`), defaults to OFS deltas (`ofsDelta`), and reports each entry (`onEntry`) for an idx. Also new: `MissingObjectError`, `DEFAULT_BIG_FILE_THRESHOLD`, `SerializationApi.exportPack(wants, haves, { thinPack, shallow, useDelta, ofsDelta })`.
  - **Removed from vcs-core:** the old whole-pack `writePack(objects)` and `PackWriterStream` (`pack-writer`), `StreamingPackWriter`, `PackWriterObject`, `PackWriterResult`, `SerializationApi.createPackBuilder`, `PackBuilder`, `PackBuildStats`, `PackOptions.thinPack`/`onProgress`, `SerializationApiConfig.deltaCompressor`, and `VcsCore.repack()` (a round trip that rewrote nothing). `SerializationApi.createPack` streams through `writePack` (deltas searched unless `useDelta: false`), `serializeLooseObject` deflates the raw object as it streams, `VcsCore.writePack(ids)` is `writePack`, and `PendingPack` flushes through it. vcs-testing's `CraftPackWriter` and `craftPackFile` lay out packs with chosen deltas for tests.
  - **Removed from vcs-transport:** `PushObject` and `PushOptions.getObjectsToPush`. `push` needs `exportPack(wants, exclude, { ofsDelta })` when it sends objects (`ofsDelta` is whether the remote advertised `ofs-delta`; the push state machine and `httpPush` follow it too). Outside browsers it streams the POST body (`ReadableStream`, `duplex: "half"`); browsers collect it unless `streamRequestBody: true`, since Chromium refuses streamed bodies over HTTP/1.1, and a streamed request rejected with a `TypeError` before any response is retried once with a collected body (the pack exported again). `httpPush` sends the same way. New: `requestBody`, `supportsRequestStreams`, `shouldStreamRequestBody`, `isBrowserContext`, `fetchWithRequestBody`, `toReadableStream`, `PushOptions.streamRequestBody`, `HttpPushOptions.streamRequestBody`, `ExportPackOptions.ofsDelta`.
  - **Streaming serve (vcs-transport):** `handleUploadPack` returns a `ReadableStream` body pulled by the client, so `HttpResponse.body` is `Uint8Array | ReadableStream<Uint8Array>`. `Duplex.write` may return a Promise and every writer awaits it (backpressure; `createGitSocketClient` passes its socket's). The upload-pack server writes a thin pack, OFS deltas and side-band only when the client's first `want` line asks for `thin-pack`, `ofs-delta` and `side-band-64k` (the advertised capabilities used to count as requested, also for a want line without any); later want lines' capabilities are ignored, and the advertised set is kept in `ProtocolState.advertisedCapabilities`. An error after the first pack byte goes out as `ERR` on sideband 3 (v0/v1 and v2); without side-band the response stream is aborted (`HandlerOutput.streamBroken`). While the pack is prepared, side-band sessions get git's keep-alive (`0005\x01`) every `keepAliveMs` (default 5 s) until the first pack byte; new `sendPackStream`, `HttpServerOptions.keepAliveMs`, `ProcessConfiguration.keepAliveMs`.
  - **Callers:** `RepositoryFacade.exportPack` (both facades), the `PushCommand` and the demos go through `exportPack`; `repack()` in vcs-store-files writes with `writePack`.

### Patch Changes

- 0335389: **Large objects stream: incremental SHA-256, streaming LFS and webrun-chunks.** No LFS or webrun-chunks path holds a whole object in memory any more.
  
  - **vcs-utils:** new `createSha256()`, an incremental `Hasher` like `createSha1()` (on `@noble/hashes`). The streaming request body helpers (`requestBody`, `fetchWithRequestBody`, `shouldStreamRequestBody`, `supportsRequestStreams`, `isBrowserContext`, `toReadableStream`) moved here from vcs-transport and are exported from `@statewalker/vcs-utils/streams`.
  - **vcs-transport:** re-exports those helpers from vcs-utils; its public API is unchanged.
  - **vcs-transport-lfs (breaking):** `lfsUpload` sends a streaming body (`duplex: "half"`, with `content-length` from the local object's manifest; browsers collect unless the new sixth argument `{ streamRequestBody: true }` is passed, and drop `content-length` from a streamed body). An object whose local size disagrees with the pointer or the batch response is reported as `size mismatch` and skipped, and any per-object failure, a rejected `fetch` included, is that object's `error` event instead of aborting the rest. `lfsDownload` and the server's `PUT` store the body as it arrives, hashing it on the way, and record no mapping when its SHA-256 does not match. A refused object is not removed (store ids come from content, so removing it could delete a concurrent honest upload of the same bytes); the store's `gc`, with the resolver's values as live roots, reclaims it. `lfsDownload` also checks the pointer size and reports the new reason `size mismatch`, and the server caps a `PUT` at its `content-length` (`422`); a body that runs past either is cut off and its stream cancelled. Unread responses (upload replies, failed downloads) are cancelled. The server's `GET` streams with `content-length`. `sha256Hex` now takes a buffer or a stream (`ByteSource`) and no longer uses Web Crypto. New: `createLfsPointer` (streamed oid and size, the hashing half of a clean filter), `formatLfsPointer`, `parseLfsPointer` (strict: `version` first, other keys in alphabetical order, size a safe integer), `LFS_POINTER_VERSION`, `storeVerified`, and the types `LfsTransferOptions`, `LfsStoreResult`, `ByteSource`.
  - **vcs-transport-xet (breaking):** a webrun-chunks download (then named `xet`; see the `hf-xet-read` changeset for the rename) verifies the assembled object by streaming it through SHA-256 and also checks its size (`size mismatch`). The server now verifies an uploaded object's whole-file SHA-256 against the oid while assembling it, and refuses it on a mismatch (`webrun-chunks upload refused: sha256 mismatch`). As with LFS, a refused object on either side is left for the store's `gc`, never removed. New `WebrunChunksOptions.streamRequestBody` for the basic fallback.
- Updated dependencies [3b82e8b]
- Updated dependencies [2d1e1c1]
- Updated dependencies [3b59cf9]
- Updated dependencies [44b3105]
- Updated dependencies [e509d97]
- Updated dependencies [658066d]
- Updated dependencies [bc7c6e2]
- Updated dependencies [c60d922]
- Updated dependencies [07ace72]
- Updated dependencies [f440ae3]
- Updated dependencies [b6a5d9c]
- Updated dependencies [08309ab]
- Updated dependencies [accab85]
- Updated dependencies [ee92812]
- Updated dependencies [c2c944f]
- Updated dependencies [8c6e99c]
- Updated dependencies [060fcd0]
- Updated dependencies [6a3a31d]
- Updated dependencies [33612d4]
- Updated dependencies [6964023]
- Updated dependencies [6343211]
- Updated dependencies [5684650]
- Updated dependencies [bb70139]
- Updated dependencies [0a580e3]
- Updated dependencies [0335389]
- Updated dependencies [7392d8e]
- Updated dependencies [60dd7da]
- Updated dependencies [c767140]
- Updated dependencies [46f2a01]
- Updated dependencies [b758bc0]
  - @statewalker/vcs-utils@0.4.0
  - @statewalker/vcs-core@0.4.0

## 0.3.3

### Patch Changes

- 6e13964: HTTP `push`, `fetch`, `clone` and `lsRemote` send `Credentials.token` as the Basic auth password, with the username defaulting to `x-access-token`. They sent `Basic` auth built from the missing username and password (`undefined:undefined`) instead.
- Updated dependencies
- Updated dependencies
  - @statewalker/vcs-core@0.3.4
  - @statewalker/vcs-utils@0.3.3

## 0.3.2

### Patch Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-core ^0.3.1 -> ^0.3.2
  - files changed: README.md, src/README.md
- Updated dependencies
- Updated dependencies
  - @statewalker/vcs-core@0.3.3
  - @statewalker/vcs-utils@0.3.2

## 0.1.1

### Patch Changes

- Initial public release from the statewalker multi-repo ecosystem.
- Updated dependencies
  - @statewalker/vcs-core@0.1.1
  - @statewalker/vcs-utils@0.1.1

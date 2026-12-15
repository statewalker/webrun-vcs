---
title: "Architecture"
description: "How StateWalker VCS is built: layered packages, web APIs only, host callbacks for what a browser lacks, small storage interfaces, one transport over HTTP, git://, ssh and MessagePorts, and served repositories."
---

StateWalker VCS implements git's object model, repository layout and protocols in TypeScript, with
the same object ids, pack format, refs, index and protocol messages as git, so native git and this
code read each other's repositories and talk to each other over the wire. It is a stack of small
packages; an application takes only the layers it needs. A server that only stores and serves
repositories needs a store (which brings `vcs-core` and `vcs-working-tree`) and `vcs-transport`;
serving with git's `uploadpack.*`/`receive.*` configuration and hooks (`servedRepositoryOf`) adds
`vcs-commands`.

<!-- The packages as layers, bottom last. Each box's "uses" is its package.json `dependencies` on workspace packages: keep it in sync when one changes (the same figure is on the home page and the architecture page). -->
<figure class="vcs-layers" aria-label="StateWalker VCS packages as layers">
<div class="vcs-layer"><div class="vcs-layer-name">API</div><div class="vcs-layer-items">
<a class="vcs-layer-item vcs-layer-item--top" href="/docs/packages/vcs-commands/"><span class="vcs-layer-pkg">vcs-commands</span><span class="vcs-layer-note">the Git API: add, commit, merge, rebase, stash, fetch, push, clone, gc…</span><span class="vcs-layer-uses">uses core, store-files, store-mem, transport, utils, working-tree</span></a>
<a class="vcs-layer-item vcs-layer-item--top" href="/docs/packages/vcs-workspace/"><span class="vcs-layer-pkg">vcs-workspace</span><span class="vcs-layer-note">file sync + versioning: publish, update, checkpoint, restore</span><span class="vcs-layer-uses">uses core, transport, utils, working-tree</span></a>
<a class="vcs-layer-item vcs-layer-item--top" href="/docs/packages/vcs-meta/"><span class="vcs-layer-pkg">vcs-meta</span><span class="vcs-layer-note">git-meta: metadata on commits, branches, paths, exchanged over refs/meta/*</span><span class="vcs-layer-uses">uses commands, core, utils, working-tree</span></a>
</div></div>
<div class="vcs-layer"><div class="vcs-layer-name">Transport</div><div class="vcs-layer-items">
<a class="vcs-layer-item" href="/docs/packages/vcs-transport/"><span class="vcs-layer-pkg">vcs-transport</span><span class="vcs-layer-note">wire protocol v0/v1/v2 over HTTP, git://, ssh, ext::, MessagePorts; serving</span><span class="vcs-layer-uses">uses core, utils</span></a>
<a class="vcs-layer-item" href="/docs/packages/vcs-transport-adapters/"><span class="vcs-layer-pkg">vcs-transport-adapters</span><span class="vcs-layer-note">History → RepositoryFacade, RefStore</span><span class="vcs-layer-uses">uses core, transport, utils</span></a>
<a class="vcs-layer-item" href="/docs/packages/vcs-transport-lfs/"><span class="vcs-layer-pkg">vcs-transport-lfs</span><span class="vcs-layer-note">Git LFS</span><span class="vcs-layer-uses">uses utils</span></a>
<a class="vcs-layer-item" href="/docs/packages/vcs-transport-xet/"><span class="vcs-layer-pkg">vcs-transport-xet</span><span class="vcs-layer-note">Hugging Face Xet, webrun-chunks</span><span class="vcs-layer-uses">uses transport-lfs</span></a>
<a class="vcs-layer-item" href="/docs/packages/vcs-transport-httpeers/"><span class="vcs-layer-pkg">vcs-transport-httpeers</span><span class="vcs-layer-note">git and LFS over an httpeers mesh</span><span class="vcs-layer-uses">uses core, transport, transport-lfs, utils</span></a>
</div></div>
<div class="vcs-layer"><div class="vcs-layer-name">Storage</div><div class="vcs-layer-items">
<a class="vcs-layer-item" href="/docs/packages/vcs-store-files/"><span class="vcs-layer-pkg">vcs-store-files</span><span class="vcs-layer-note">.git over a FilesApi</span><span class="vcs-layer-uses">uses core, utils, working-tree</span></a>
<a class="vcs-layer-item" href="/docs/packages/vcs-store-mem/"><span class="vcs-layer-pkg">vcs-store-mem</span><span class="vcs-layer-note">memory</span><span class="vcs-layer-uses">uses core, utils, working-tree</span></a>
<a class="vcs-layer-item" href="/docs/packages/vcs-store-sql/"><span class="vcs-layer-pkg">vcs-store-sql</span><span class="vcs-layer-note">SQL (sql.js)</span><span class="vcs-layer-uses">uses core, utils, working-tree</span></a>
<a class="vcs-layer-item" href="/docs/packages/vcs-store-kv/"><span class="vcs-layer-pkg">vcs-store-kv</span><span class="vcs-layer-note">key-value (IndexedDB…)</span><span class="vcs-layer-uses">uses core, utils, working-tree</span></a>
</div></div>
<div class="vcs-layer"><div class="vcs-layer-name">Working tree</div><div class="vcs-layer-items">
<a class="vcs-layer-item" href="/docs/packages/vcs-working-tree/"><span class="vcs-layer-pkg">vcs-working-tree</span><span class="vcs-layer-note">index, checkout, worktree, status, ignore, attributes, operation state</span><span class="vcs-layer-uses">uses core, utils</span></a>
</div></div>
<div class="vcs-layer"><div class="vcs-layer-name">Core</div><div class="vcs-layer-items">
<a class="vcs-layer-item" href="/docs/packages/vcs-core/"><span class="vcs-layer-pkg">vcs-core</span><span class="vcs-layer-note">objects, refs, packs, History</span><span class="vcs-layer-uses">uses utils</span></a>
<a class="vcs-layer-item" href="/docs/packages/vcs-utils/"><span class="vcs-layer-pkg">vcs-utils</span><span class="vcs-layer-note">SHA-1, SHA-256, CRC32, zlib, diff, delta, streams, FilesApi helpers</span><span class="vcs-layer-uses">no workspace dependencies</span></a>
<a class="vcs-layer-item" href="/docs/packages/vcs-utils-node/"><span class="vcs-layer-pkg">vcs-utils-node</span><span class="vcs-layer-note">Node adapters: FilesApi, socket ↔ MessagePort, hook runner, signer</span><span class="vcs-layer-uses">uses utils</span></a>
</div></div>
<figcaption>Each box lists the packages it depends on at run time (<code>vcs-</code> left out); every dependency is in the same layer or below. Files come in through <code>@statewalker/webrun-files</code> (a <code>FilesApi</code>) and byte streams through <code>MessagePort</code>s, so only <code>vcs-utils-node</code> imports <code>node:*</code>.</figcaption>
</figure>

## Web APIs only, Node behind one adapter

Library code uses only APIs that exist in browsers, workers and server runtimes alike (the WinterTC
common minimum): files through a `FilesApi` (`@statewalker/webrun-files`), Web Streams, Web Crypto,
`fetch` and `MessagePort`. Every file operation goes through the `FilesApi`, symbolic links and
modes included (its optional `lstat`, `readlink`, `symlink`, `chmod`), so a repository can live on a
disk, in OPFS, in memory or behind a composite of several. Every byte stream that is not HTTP
(git://, ssh, `ext::`, the fsmonitor daemon's IPC) is a `MessagePort` (or a `Duplex`) the host hands
over. Lint rejects `node:*` imports in library code; that is why the [live examples](/examples/) run
the packages in this page without shims.

Node appears in one package, `vcs-utils-node`, and in tests. Its adapters give a Node process what
the portable code asks of a host: `createNodeFilesApi` (a POSIX `FilesApi` over the disk),
`socketMessagePort`, `connectSocketPort` and `listenSocketPorts` (a TCP or Unix-domain socket as one
end of a `MessageChannel`, with backpressure and half-close), `createNodeHookRunner`,
`createNodeSigner` and `createNodeVerifier` (git's child processes), and
`createNodeGitHostEnvironment` (git's environment variables, home and system configuration).

## The host supplies what a browser does not have

git runs programs: hooks, gpg and ssh-keygen, filter and diff drivers, an fsmonitor daemon, the
operating system's scheduler. Here the host supplies each one as a callback on
`GitHostEnvironment` (`vcs-working-tree`), beside git's environment variables and configuration
files:

- `hookRunner`: every hook, plus credential helpers, the sequence editor, external diffs,
  configured `merge.<driver>.driver` commands and the other programs git starts;
- `signer` and `verifier`: signed commits, tags and pushes, and signature checks;
- `fsmonitor` and `openIpcPort`: a `core.fsmonitor` hook or daemon;
- `maintenanceScheduler`: `git maintenance start`.

Content filters (`filter=<driver>`) are given to the working copy (`filterDrivers`), merge drivers
and textconv programs through `installMergeDrivers` and `installTextconvRunner`.

Without a callback, nothing is started, and the command behaves as git does when it cannot run the
program: no hook runs, a request to sign fails with git's messages, a signature check reports what
git reports when gpg is missing. On Node, the adapters above provide them all:

```ts title="a repository on disk with hooks and signing"
import { Git } from "@statewalker/vcs-commands";
import { createGitFilesBackend, openGitLinkedWorktrees } from "@statewalker/vcs-store-files";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
  createNodeHookRunner,
  createNodeSigner,
  createNodeVerifier,
} from "@statewalker/vcs-utils-node/files";

const files = createNodeFilesApi({ rootDir: "/path/to/repo" });
const environment = createNodeGitHostEnvironment({
  hookRunner: createNodeHookRunner(), // .git/hooks and core.hooksPath, run as git runs them
  signer: createNodeSigner(),         // gpg, gpgsm or ssh-keygen for commit -S, tag -s
  verifier: createNodeVerifier(),     // verify-commit, log --show-signature
});
const { history } = await createGitFilesBackend({ files, gitDir: ".git", environment });
const worktrees = await openGitLinkedWorktrees({ files, gitDir: ".git", history, environment });
const git = Git.fromWorkingCopy(await worktrees.openCurrent());
```

## History, checkout and worktree are separate

`vcs-core` knows only immutable objects and refs. The index, the working files and the state of an
operation in progress change on every command and depend on a filesystem, so they live in
`vcs-working-tree`. Multi-step workflows (commit: resolve HEAD, write a tree from the index, store a
commit, move the branch) live in `vcs-commands`.

```text title="the three parts"
History (vcs-core)          immutable, content-addressed
  blobs · trees · commits · tags · refs
Checkout (vcs-working-tree) mutable local state
  staging (the index) · HEAD · merge/rebase/cherry-pick state · stash
Worktree (vcs-working-tree) the files
  read/write · walk · .gitignore · .gitattributes · checkoutTree

WorkingCopy = History + Checkout + Worktree  →  Git.fromWorkingCopy(workingCopy)
```

The split is what lets one history serve several worktrees (as `git worktree` does), sync
independently of any checkout, and run every command over memory in tests and over a real directory
in production. [Checkout](/docs/concepts/branches-and-merging/#checkout-moves-head-and-rewrites-the-worktree) is where the three meet.
The commands are git's own, ported one by one and checked against native git ("twin" tests run the
same steps through both and compare the bytes): porcelain and plumbing, from `add` and `commit` to
`rebase`, `fast-import`, `gc` and `maintenance`.

## Storage is a set of small interfaces

A backend implements object, ref and staging stores; pack formats, deltas and object serialization
are shared. So the same repository logic runs over memory, a `.git` directory, SQL and key-value
stores. Content flows as `AsyncIterable<Uint8Array>`, so a large file is never held whole. [Storage
and the .git layout](/docs/concepts/storage/) walks the stack from typed objects down to bytes.

```ts title="backends"
// Every backend gives the same History; only where the bytes go differs.
createMemoryHistory()                                    // vcs-core: tests, ephemeral repos
createGitFilesBackend({ files, gitDir: ".git" })         // vcs-store-files: git's own layout
createHistory("sql", { db: await SqlJsAdapter.create() }) // vcs-store-sql (after registerSqlHistoryFactory())
createKvObjectStores({ kv }) + new KVRefStore(kv)         // vcs-store-kv: object stores and refs on any key-value store
createHistoryFromComponents({ … })                        // your own raw storage + object store
```

- [`vcs-store-files`](/docs/packages/vcs-store-files/) is git's repository format through a
  `FilesApi`: loose objects and packs with their `.idx`, `.rev`, bitmaps, multi-pack-indexes and
  commit-graphs; loose and packed refs or reftable (`extensions.refStorage`); SHA-1 and SHA-256
  repositories (`extensions.objectFormat`, `extensions.compatObjectFormat`); alternates, linked
  worktrees, shared repositories, gc, repack and prune with git's locks, so native git and this code
  can work on one repository at the same time.
- `createMemoryHistory()` (vcs-core) and [`vcs-store-mem`](/docs/packages/vcs-store-mem/) keep
  everything in memory; the memory history takes SHA-256 too (`createMemoryHistory({ objectFormat
  })`).
- [`vcs-store-sql`](/docs/packages/vcs-store-sql/) and
  [`vcs-store-kv`](/docs/packages/vcs-store-kv/) use SHA-1 ids. The SQL history keeps commits and
  tags in columns, and a commit or tag stored from its bytes (a received pack) that the columns
  would rebuild differently (a `mergetag`, other extra headers) keeps those bytes in a `raw` column,
  so its id stays git's.

## One transport for servers and peers

`vcs-transport` implements git's wire protocol (v0, v1 and v2; push is v0/v1, as in git) for both
ends: the clients, git's `fetch-pack` and `send-pack`, and the servers, `upload-pack`,
`receive-pack` and `upload-archive`, written as state machines over a `Duplex`. A remote command
picks its transport by the URL:

- **smart HTTP**, built in, with git's `http.*` configuration, credential helpers, Basic and Digest
  authentication; and the **dumb HTTP** protocol for fetching (pushing to a dumb server, git's
  WebDAV `http-push`, is not supported);
- **git://**, **ssh** and **`ext::`**, once the host gives the byte stream (`openSocket`, `exec`,
  `extExec` of `createDefaultTransports`), as a `Duplex` or a `MessagePort`;
- **local paths** and `file://`, served in process (no child git), and **bundles**, a file or bytes;
- any scheme a registered connector serves: a `MessagePort` to a worker or another tab
  (`createDuplexConnector`), a WebSocket, libp2p or an
  [httpeers](/docs/packages/vcs-transport-httpeers/) mesh.

```ts title="git:// over a Node socket"
import { Git } from "@statewalker/vcs-commands";
import { createDefaultTransports } from "@statewalker/vcs-transport";
import { connectSocketPort } from "@statewalker/vcs-utils-node/files";

// HTTP is built in; git:// needs a byte stream, here a Node socket behind a MessagePort.
const transports = createDefaultTransports({
  openSocket: (host, port) => connectSocketPort({ host, port }),
});
const git = Git.fromWorkingCopy(workingCopy, { transports });
const remote = await git.lsRemote().setRemote("git://example.com/repo.git").call();
```

Because the machines only see a `Duplex`, a sync between two browser tabs runs the code path that
talks to a git server. `vcs-transport-adapters` connects any `History` to the transport's
`RepositoryFacade` and `RefStore`. The
[transports reference](/docs/packages/vcs-transport/transports/) has a client and a server example for each transport, and [the transport](/docs/concepts/transport/) explains the
protocol itself.

## Served repositories

The server side is the same machines behind a resolver that maps a request to a repository:

- **Open**: `Worktree.openRepository` opens it with git's ownership checks, optionally confined to
  its own directories (`openRepository(location, { configIncludes: "files" })`).
- **Configure**: `servedRepositoryOf` (vcs-commands) applies its configuration: `uploadpack.*`,
  `receive.*`, hidden refs, the receive-side hooks, push certificates.
- **Serve**: `createServedFetchHandler` answers smart and dumb HTTP as `git http-backend` does, in
  any runtime with a `Request`/`Response` handler; `createGitDaemon` serves git:// over the ports
  `listenSocketPorts` hands it; `serveOverDuplex` serves any other duplex.

Settings that name a program for the server to run (`uploadpack.packObjectsHook`) are read only
from the server's own configuration, as git reads them.

## Partial clones and bundle URIs

A clone or fetch with `setFilter("blob:none")` (or any git filter spec) records a promisor remote as
git does; a missing object is then fetched on first read (a lazy fetch, in batches where git
batches: checkout, diff, merge), and `backfill()` fetches the rest. Servers offer filters under
`uploadpack.allowFilter` and can advertise `promisor-remote` and packfile URIs.
`clone().setBundleUri()`, `transfer.bundleURI` and `fetch.bundleURI` seed a repository from bundles
before the fetch, as git's bundle URIs do.

## Large objects go around the object store

`vcs-transport-lfs` speaks the Git LFS batch protocol with `basic` whole-object transfer;
`vcs-transport-xet` reads Hugging Face Xet and moves only missing content-defined chunks between
content stores (the `webrun-chunks` transfer). Large objects travel through a chunked content store
with its own ids and stay out of packs; the LFS pointer still carries the standard whole-file
SHA-256.

## File sync and versioning stay independent

File synchronization (`@statewalker/webrun-files-sync`) knows nothing of git, and the git packages
know nothing of sync. Only `vcs-workspace` combines them: it runs `publish`, `update`, `checkpoint`
and `restore` over a working tree and records which commit matches which synced file state. Either
side works alone.

## What is deliberately left out

The aim is git's behaviour, byte for byte, and where this code differs the package READMEs and tests
name the difference. Some of git is not implemented: delayed checkout of long-running filters
(`can-delay`), pushing over WebDAV, `git maintenance run --detach` (the host runs the background
part), `fast-import --stats` and crash reports, and git's terminal prompts (credentials come from
helpers or the host).

## Further reading

- [Concepts](/docs/concepts/): the [object model](/docs/concepts/object-model/), [refs and
  merging](/docs/concepts/branches-and-merging/), [storage](/docs/concepts/storage/) and [the
  transport](/docs/concepts/transport/).
- [Package dependency
  diagram](https://github.com/statewalker/webrun-vcs/blob/HEAD/docs/package-dependencies.md) (every
  runtime edge, as Mermaid).
- The [vcs-core](/docs/packages/vcs-core/), [vcs-transport](/docs/packages/vcs-transport/),
  [vcs-store-files](/docs/packages/vcs-store-files/) and
  [vcs-utils-node](/docs/packages/vcs-utils-node/) references.
- [ARCHITECTURE.md](https://github.com/statewalker/webrun-vcs/blob/HEAD/ARCHITECTURE.md) and [the
  repository README](https://github.com/statewalker/webrun-vcs/blob/HEAD/README.md): what will
  surprise you when building from source.

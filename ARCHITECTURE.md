# StateWalker VCS Architecture

StateWalker VCS is git written in TypeScript against web APIs. The same code opens a `.git`
directory on a server, an in-memory repository in a browser tab, or a repository kept in
IndexedDB, and talks to other git implementations over the wire. This document describes how the
packages fit together today. The per-package READMEs hold the API detail, and
[`docs/package-dependencies.md`](docs/package-dependencies.md) holds the exact dependency graph.

## Two programs, one design

A browser keeps a repository in memory and commits to it:

```typescript
import { Git } from "@statewalker/vcs-commands";
import { createMemoryHistory } from "@statewalker/vcs-core";
import {
  createMemoryCheckout,
  createMemoryGitStaging,
  createMemoryWorkingCopy,
  createMemoryWorktree,
} from "@statewalker/vcs-working-tree";

const history = createMemoryHistory();
await history.initialize();
await history.refs.setSymbolic("HEAD", "refs/heads/main");

const checkout = createMemoryCheckout({ staging: createMemoryGitStaging() });
const worktree = createMemoryWorktree({ blobs: history.blobs, trees: history.trees });
const git = Git.fromWorkingCopy(createMemoryWorkingCopy({ history, checkout, worktree }));

await worktree.writeContent("README.md", new TextEncoder().encode("# Hello\n"));
await git.add().addFilepattern(".").call();
await git.commit().setMessage("Initial commit").call();
```

A Node.js tool opens the repository git would open from the current directory, with git's
discovery rules, its environment variables and its hooks:

```typescript
import { Git } from "@statewalker/vcs-commands";
import { openRepositoryFromEnvironment } from "@statewalker/vcs-store-files";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
  createNodeHookRunner,
} from "@statewalker/vcs-utils-node";
import type { WorkingCopy } from "@statewalker/vcs-working-tree";

const environment = { ...createNodeGitHostEnvironment(), hookRunner: createNodeHookRunner() };
const files = createNodeFilesApi({ rootDir: "/" });
const { admin } = await openRepositoryFromEnvironment({ files, cwd: process.cwd(), environment });
const git = Git.fromWorkingCopy(admin as WorkingCopy);
const status = await git.status().call();
console.log(status.isClean());
```

Everything after the first three lines of the second program is the same code that runs in the
browser. The difference is what the host hands in: a `FilesApi` rooted at the host's `/`, and a
`GitHostEnvironment` that knows the process's variables and can run hook programs. That split,
portable library code below and a thin host layer on top, is the architecture.

## Principles

**Web APIs only.** Library and application code (`packages/*/src`, `apps/*/*/src`) uses only APIs
that exist in browsers and on servers (WinterTC): Web Streams, Web Crypto, `fetch`,
`MessageChannel`/`MessagePort`, `TextEncoder`, `CompressionStream`. There are no `node:*`
imports, and Biome's `noNodejsModules` rule fails the lint if one appears. The exceptions are
listed by name in `biome.json`: the Node `FilesApi`, the socket adapter, the hook runner and the
signer in `vcs-utils-node`, which exist precisely to adapt Node to these interfaces. Tests may use
Node freely, mostly to drive native git.

**Every byte goes through a `FilesApi`.** Files, directories and symbolic links (`lstat`,
`readlink`, `symlink` in the `PosixFilesApi` contract) are read and written through the
`FilesApi` interface of `@statewalker/webrun-files`. On Node you get one from
`createNodeFilesApi`; in a browser, an in-memory one, or one over OPFS or any other storage. Because
nothing else touches storage, composite `FilesApi`s work everywhere: `createMountedFilesApi` and
`createSymlinkFilesApi` (vcs-utils) splice trees together, and `createTreeFilesApi` (vcs-core)
shows a commit or tree as a read-only file tree with no checkout at all.

**Byte streams go through `MessagePort`s.** Anything shaped like a stream between two parties
(a git protocol session, the fsmonitor daemon's IPC, `ext::` helpers) talks to a web-standard
`MessagePort`. A `MessageChannel` connects two parts of one program (the tests and the site's
live examples serve fetch and push this way), a worker or a WebSocket bridge connects two
programs, and on Node `socketMessagePort`, `connectSocketPort` and `listenSocketPorts`
(vcs-utils-node) turn TCP and Unix-domain sockets into ports. That adapter is the only socket
code in the repository.

**Real git compatibility.** Objects, packs, indexes, refs, reftables, commit-graphs, bitmaps and
protocol messages are byte-compatible with git, and commands reproduce git's output, exit
statuses and error lines. Behaviour is checked against native git, not against a reading of its
documentation: most command tests are "native twins" that run the same scenario with native git
and with this implementation and compare the results. Where git 2.43 and git 2.5x differ, commands
take a compatibility setting and follow either. Where this implementation deliberately differs
from git, the difference is documented (see [Deliberate differences](#deliberate-differences)).

## Layers

```
 vcs-workspace          file sync + versioning (publish, update, checkpoint, restore)
 vcs-meta               git-meta: metadata on commits, branches, paths, exchanged over refs/meta/*
      │
 vcs-commands           the Git facade: porcelain and plumbing commands, served repositories
      │
 ├── vcs-store-files    the .git layout over a FilesApi        ┐
 ├── vcs-store-mem      in memory                              │ backends
 │   (vcs-store-sql, vcs-store-kv: SQL and key-value)          ┘
 ├── vcs-transport      protocol clients and servers, connectors, MessagePort duplexes
 │        └── vcs-transport-adapters, -lfs, -xet, -httpeers
      │
 vcs-working-tree       index, checkout, worktree, conversion, status, events
      │
 vcs-core               objects, packs, refs, History, the tree FilesApi
      │
 vcs-utils              hashing (sha1dc, SHA-256), compression, diff, delta, regex, ports, FilesApi helpers
      ▲
 vcs-utils-node         Node adapters: FilesApi, sockets as MessagePorts, hooks, signing, host environment
```

Each layer depends only on the layers below it. `vcs-core` knows immutable objects and refs and
nothing about an index. `vcs-working-tree` adds mutable local state. `vcs-commands` holds the
multi-step workflows. A server that only stores and serves repositories needs a backend (which
brings `vcs-core` and `vcs-working-tree`) and `vcs-transport`; serving with git's configuration
and hooks (`servedRepositoryOf`) adds `vcs-commands`. The precise edges, including
which backends `vcs-commands` itself depends on, are in
[`docs/package-dependencies.md`](docs/package-dependencies.md).

## History: objects and refs

`History` (vcs-core) is the immutable side of a repository: `blobs`, `trees`, `commits`, `tags`
and `refs`, with optional access to the raw object kernel (`objects`, a `GitObjects`), the pack set
(`packs`) and the commit-graph. Typed stores parse and serialize git's object formats; the kernel
stores and reads objects by id, as loose objects or in packs.

The object format belongs to the store: a repository is SHA-1 or SHA-256 (`objectFormat`), and
every parser, encoder and file format (pack trailers, `.idx` v2, `.rev`, `.mtimes`, commit-graphs,
multi-pack-indexes, bitmaps, the index file) is told the width rather than guessing it. SHA-1
ids are computed with git's collision-detecting sha1dc. A SHA-256 repository can also keep SHA-1
compatibility ids for what it writes loose (`extensions.compatObjectFormat`), as git master does.

Packs are read through 64 KiB windows and large blobs stream out of them, so a blob of any size
is never held whole. Partial clones are first-class: a store wrapped with a promisor fetches an
absent object from its promisor remote on first read (`GitObjects.promisor`), and gc, repack and
fsck know which objects are promised rather than missing.

## Backends

A backend is a set of stores behind the `History` and working-tree interfaces. Pack formats,
deltas and object serialization are shared, so the same repository logic runs over any of them.

- **`vcs-store-files`** is git's own on-disk layout over a `FilesApi`, readable and writable by
  native git: loose objects and packs, files and reftable ref storage, alternates, split and sparse
  indexes, linked worktrees, shared repositories, config includes, and the maintenance that keeps
  such a repository healthy (gc with cruft packs, repack including geometric and incremental
  multi-pack-index modes, prune, commit-graphs, bitmaps, reflog expiry). It also opens
  repositories as git does: `discoverRepository` with git's ownership (`safe.directory`),
  `safe.bareRepository` and ceiling checks, and `openRepositoryFromEnvironment` for tools that run
  where git runs (a hook sees `GIT_INDEX_FILE` and a quarantined `GIT_OBJECT_DIRECTORY`).
- **`vcs-store-mem`** keeps everything in memory, for tests and short-lived repositories.
- **`vcs-store-sql`** keeps objects in SQL tables (an adapter for sql.js is included), commits
  and tags in queryable columns. A commit or tag stored from its bytes (a received pack) whose
  columns would rebuild other bytes keeps its bytes in a `raw` column, so ids stay exact. It is
  SHA-1 only.
- **`vcs-store-kv`** keeps objects in any key-value store (IndexedDB, LocalStorage and similar).

## The working tree

A `WorkingCopy` (vcs-working-tree) is what commands operate on. It bundles the `History`, a
`Checkout` (HEAD, the staging area and the state of a merge, rebase, cherry-pick or revert
in progress), a `Worktree` (the files), the stash, the configuration and, for file-backed
repositories, the list of linked worktrees.

The staging area reads and writes git's index file exactly, including the extensions git writes:
the cache-tree, resolve-undo, split and sparse indexes, the untracked cache, fsmonitor bits and the
offset tables. The worktree side runs git's content conversion (`text`/`eol`, `ident`,
`working-tree-encoding`, clean and smudge filters, including the long-running filter-process
protocol), attributes, ignore rules and git's path rules. Sparse checkouts follow git's
unpack-trees order. Listeners (`WorkingCopy.listeners`) report ref, index, config and worktree
changes, as JGit's listener list does.

## Commands

`vcs-commands` is the API applications use. `Git.fromWorkingCopy(workingCopy)` returns a facade
with one factory per git command: porcelain (`add`, `commit`, `merge`, `rebase`, `stash`,
`switch`, `fetch`, `push`, `pull`, `clone`, ...), history tools (`history`, `replay`,
`fast-export`/`fast-import`, `range-diff`, and `absorb` with its hunk dependency map, which git
lacks), maintenance (`gc`, `repack`, `prune`, `maintenance`,
`fsck`, `refs`), and plumbing (`cat-file`, `ls-tree`, `rev-list`, `update-index`, `merge-tree`,
...). Each factory returns a `GitCommand` with setters that mirror git's options and a `call()`.
Plumbing commands that git defines by their output return git's stdout, stderr and exit status,
so a caller can stand in for the `git` binary.
One mode has no git counterpart: `replay().setConflicts("keep")` writes a conflicting pick as a
conflicted commit in GitButler's format (`conflicted-commit.ts`) and goes on, `conflictResolve()`
resolves such a commit later without a checkout, and `push()` refuses to send one unless allowed.

Commands resolve identities, configuration, revisions, pathspecs and merges as git does, and
share engines for what git shares: one merge-ort, one diff pipeline (rename detection, word
diff, colors, pickaxe), one revision walk, one ref filter, one trailer engine, one rerere.

One feature has no git counterpart: the operations log (`oplogSnapshot`, `oplogRestore`,
`oplogList`). A snapshot is a commit on `refs/oplog` whose tree holds the refs, the index, the
worktree and the state of an operation in progress, so native git keeps and checks it as any
other history; a restore brings it back after snapshotting the state it replaces.

## The host: `GitHostEnvironment`

Everything that is not portable, and everything git asks of the operating system, comes in
through one object, `GitHostEnvironment` (vcs-working-tree). A working copy opened without one
behaves like git in a clean, empty environment. Its main members:

| Member | What git uses it for |
| --- | --- |
| `readFile`, `hostFilesOf`, `realPath`, `statFile` | Reading host files outside the repository: global and system config, `core.excludesFile`, `--add-file`, key files |
| `commandLineConfig`, `home`, `globalConfig`, `systemConfig`, variables such as `gitDir`, `workTree`, `indexFile`, `namespace`, `noLazyFetch` | git's `-c`, its configuration files and its environment variables |
| `hookRunner` | Running hooks and the programs git starts itself, such as the sequence editor, credential helpers, long-running filter processes (`filter.<d>.process`), `GIT_EXTERNAL_DIFF`, the fsmonitor hook, `gpg.ssh.defaultKeyCommand` |
| `signer`, `verifier` | Signing commits, tags and push certificates (`gpg.format` openpgp, x509 and ssh), and checking signatures |
| `fsmonitor`, `openIpcPort` | `core.fsmonitor`: a host callback, the configured hook program, or git's builtin daemon reached over a `MessagePort` |
| `maintenanceScheduler` | `git maintenance start`/`stop`: handing a schedule to the operating system |
| `effectiveUid`, `gcProcess`, `systemName` | Ownership checks, the gc lock, platform defaults such as `core.protectHFS` |

Clean/smudge filters, textconv and merge drivers are host callbacks registered on the working
copy, `FilterDriver` (vcs-working-tree, through `filterDrivers`/`installContentFilter`),
`TextconvRunner` (`installTextconvRunner`) and `MergeDriver` (`installMergeDrivers`, both
vcs-commands). Each receives the command git would have run, so a host can run it exactly as git
does or substitute an in-process implementation (`createLfsFilterDriver` in vcs-transport-lfs is
one for `filter=lfs`). Without a registered textconv runner no textconv applies. A merge driver
configured (`merge.<name>.*`) with no host driver dies as git does when it has no
`merge.<name>.driver` (`custom merge driver <name> lacks command line.`); with one, its command
runs through the hook runner as git's `ll_ext_merge` runs it (`merge-driver-command.ts`: the
three versions in `.merge_file_XXXXXX` files of the worktree top, `%O %A %B %L %P` and, from git
2.44, `%S %X %Y` expanded, `sh -c`, `%A` read back; exit 0 clean, 1 to 128 a conflict, a signal a
driver error). Without a hook runner the command cannot run: the path is a conflict keeping ours,
with a warning, never a `text` merge. `ext::` URLs run through the transports' `extExec`, below.

On Node, `createNodeGitHostEnvironment` (vcs-utils-node) fills the environment from the process,
and `createNodeHookRunner`, `createNodeSigner` and `createNodeVerifier` run programs as git
runs them (gpg, gpgsm, ssh-keygen). `createSshSigner` and `createSshVerifier` (vcs-commands) sign and check Ed25519 ssh
signatures in-process, so a browser can sign too.

## Transports

A remote command asks a `GitTransportRegistry` for a connector that matches the URL.
`createDefaultTransports` registers smart HTTP over the global `fetch`, and `git://`, ssh and
`ext::` when the host supplies a way to open a socket or run a command. Local paths and
`file://` URLs are served in process. Connectors hand back a session over an HTTP client or a
duplex byte stream, and that duplex is a `MessagePort` whenever the bytes cross a process
boundary:

```typescript
import { connectSocketPort } from "@statewalker/vcs-utils-node";
import { createDefaultTransports } from "@statewalker/vcs-transport";

// git:// over TCP on Node: the socket becomes a MessagePort, the protocol code never sees it.
const transports = createDefaultTransports({
  openSocket: (host, port) => connectSocketPort({ host, port }),
});
```

Over a session the client speaks protocol v0, v1 or v2 as the server offers, with git's
capabilities: shallow and deepen, partial clone filters, `ref-in-want`, `sideband-all`, packfile
URIs, `object-info`, bundle URIs, `promisor-remote`, push options, atomic pushes, push
certificates and `--force-with-lease`. Dumb HTTP is read too; pushing to a dumb server is not
supported. Bundles work as remotes, as files or as bytes.

`vcs-transport-adapters` connects stores to the transport's repository interfaces, and the
adapters in `vcs-transport` carry sessions over a `MessagePort`, a WebSocket, a libp2p stream or
webrun's RPC.

## Serving repositories

The server side is the same protocol code run the other way. `servedRepositoryOf` (vcs-commands)
opens a repository for serving with git's rules: ownership checks, confined config includes,
hidden refs, `receive.*` and `uploadpack.*` settings, receive hooks with a quarantine,
`proc-receive`, and lazy fetches only when opted in. It is then served by
`createServedFetchHandler` (smart and dumb HTTP, as git's http-backend), `serveOverDuplex` (any
duplex, such as a `MessagePort`), or `createGitDaemon` (git daemon, with `--max-connections`,
access hooks and `upload-archive`). Ref namespaces (`GIT_NAMESPACE`) are served as git serves
them.

## Large objects

Git LFS lives beside the object store, not in it. `vcs-transport-lfs` implements the LFS batch
API and the `basic` transfer, the `filter=lfs` driver and the locks API, client and server;
vcs-commands reads LFS's endpoint configuration (`lfs.url`, `.lfsconfig`) as git-lfs does. `vcs-transport-xet` adds content-defined chunking and the
`webrun-chunks` transfer, and reads Hugging Face Xet storage. Both move large files through a
chunked content store with its own ids, while the LFS pointer still carries the whole-file
SHA-256. `vcs-transport-httpeers` serves git and LFS between the peers of an httpeers mesh, with
membership tokens and per-ref push authorization.

## File sync and versioning

File synchronisation (`@statewalker/webrun-files-sync`, an rclone-style engine) knows nothing of
git, and the git packages know nothing of sync. `vcs-workspace` is the only place they meet:
`publish`, `update`, `checkpoint` and `restore` sequence a sync and a commit under an explicit
policy, so either side can be used alone.

## Metadata (git-meta)

`vcs-meta` keeps [git-meta](https://git-meta.com/) metadata (values on commits, change ids,
branches, paths and the project) beside a repository's history rather than in it: each value is
a blob in a tree committed on `refs/meta/local/main`, and a metadata remote holds the shared copy
at `refs/meta/main`. The format and the serialize/materialize workflow work over any `History`;
`gitMeta(git)` (`@statewalker/vcs-meta/commands`) adds the reference `git meta` CLI's commands on
the `Git` facade, exchanging the meta ref through the ordinary fetch and push, so every transport
carries it. It follows the reference CLI where the spec disagrees, and keeps no local index: the
tree on the local meta ref is the local state.

## Deliberate differences

Where this implementation does not do what git does, it says so in the code and in the package
docs. The notable gaps and choices:

- **Not implemented:** delayed checkout in the filter-process protocol (`can-delay`); `git
  maintenance run --detach` (the host runs background work); fast-import's `--stats` report and
  crash reports; pushing over WebDAV (git's `http-push`); git's interactive terminal prompts
  for credentials; starting the fsmonitor daemon (an already-running one is used).
- **Safer than git:** a submodule's static credentials go only to the origin they were given for;
  a served repository's config includes and skip lists stay inside its own directories; a
  `GIT_NAMESPACE` symref never escapes its namespace; a multi-pack-index naming a missing pack is
  refused rather than trusted; a ref store migration is crash-safe.
- **Different bytes, same meaning:** deflated data comes from pako rather than the system zlib,
  so compressed pack and archive bytes can differ while their contents are identical; repack's
  object order is not git's `compute_write_order`.

The full list, with the reasoning and the native-twin tests that pin each behaviour, is kept in
the contributor guide ([`CLAUDE.md`](CLAUDE.md), "Common Pitfalls").

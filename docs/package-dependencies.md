# Package Dependency Diagram

This diagram shows the runtime dependencies between the packages in this repository, as declared
in each `package.json` (`dependencies` and `peerDependencies`). Development-only dependencies are
not shown.

## Visual Diagram

```mermaid
graph TD
    subgraph "Orchestration"
        workspace["@statewalker/vcs-workspace<br/>Sync + versioning orchestration"]
        meta["@statewalker/vcs-meta<br/>git-meta: metadata trees and meta refs"]
    end

    subgraph "Command Layer"
        commands["@statewalker/vcs-commands<br/>High-level Git operations"]
    end

    subgraph "Transport"
        transport["@statewalker/vcs-transport<br/>Git protocols (fetch, push, clone)"]
        adapters["@statewalker/vcs-transport-adapters<br/>Core to transport bridges"]
        lfs["@statewalker/vcs-transport-lfs<br/>Git LFS batch + basic transfer"]
        xet["@statewalker/vcs-transport-xet<br/>HF Xet read + webrun-chunks LFS transfer"]
        httpeers["@statewalker/vcs-transport-httpeers<br/>git + LFS over an httpeers mesh"]
    end

    subgraph "Storage Backends"
        store-files["@statewalker/vcs-store-files<br/>Git layout over a FilesApi"]
        store-mem["@statewalker/vcs-store-mem<br/>In-memory storage"]
        store-sql["@statewalker/vcs-store-sql<br/>SQL storage"]
        store-kv["@statewalker/vcs-store-kv<br/>Key-value storage"]
    end

    subgraph "Images"
        images["@statewalker/vcs-images<br/>Layers and images as git commits"]
    end

    subgraph "Working Tree"
        working-tree["@statewalker/vcs-working-tree<br/>Index, checkout, worktree, status"]
    end

    subgraph "Core Layer"
        core["@statewalker/vcs-core<br/>Objects, refs, packs, history"]
    end

    subgraph "Foundation Layer"
        utils["@statewalker/vcs-utils<br/>Hash, compression, diff, streams"]
        utils-node["@statewalker/vcs-utils-node<br/>Node adapters: files, sockets, hooks, signing"]
    end

    subgraph "Development (private)"
        testing["@statewalker/vcs-testing<br/>Test suites"]
    end

    workspace --> working-tree
    workspace --> core
    workspace --> transport
    workspace --> utils

    images --> core
    images --> utils

    meta --> commands
    meta --> core
    meta --> working-tree
    meta --> utils

    commands --> core
    commands --> working-tree
    commands --> transport
    commands --> store-files
    commands --> store-mem
    commands --> utils

    transport --> core
    transport --> utils
    adapters --> core
    adapters --> transport
    adapters --> utils
    xet --> lfs
    httpeers --> core
    httpeers --> transport
    httpeers --> lfs
    httpeers --> utils
    lfs --> utils

    store-files --> core
    store-files --> working-tree
    store-files --> utils
    store-mem --> core
    store-mem --> working-tree
    store-mem --> utils
    store-sql --> core
    store-sql --> working-tree
    store-sql --> utils
    store-kv --> core
    store-kv --> working-tree
    store-kv --> utils

    working-tree --> core
    working-tree --> utils
    core --> utils
    utils-node --> utils

    testing --> core
    testing --> working-tree
    testing --> utils
```

## Dependency Table

| Package | Runtime dependencies in this repository | Other runtime dependencies |
|---------|------------------------------------------|----------------------------|
| `@statewalker/vcs-workspace` | core, working-tree, transport, utils | `@statewalker/webrun-files-sync`, `@statewalker/webrun-content-store`, `@statewalker/webrun-files` |
| `@statewalker/vcs-meta` | commands, core, working-tree, utils | |
| `@statewalker/vcs-commands` | core, working-tree, transport, store-files, store-mem, utils | `@statewalker/webrun-rpc` |
| `@statewalker/vcs-transport` | core, utils | `@statewalker/webrun-streams`, `@statewalker/webrun-http-streams`, `@statewalker/webrun-rpc` |
| `@statewalker/vcs-transport-adapters` | core, transport, utils | `@statewalker/webrun-storage` |
| `@statewalker/vcs-transport-lfs` | utils | `@statewalker/webrun-content-store`, `@statewalker/webrun-http-streams` |
| `@statewalker/vcs-transport-xet` | transport-lfs | `@noble/hashes`, `@statewalker/webrun-content-store`, `@statewalker/webrun-content-transfer`, `@statewalker/webrun-streams`, `@statewalker/webrun-http-streams` |
| `@statewalker/vcs-transport-httpeers` | core, transport, transport-lfs, utils | `@statewalker/httpeers-access`, `@statewalker/httpeers-core`, `@statewalker/webrun-streams`, `@statewalker/webrun-http-streams` |
| `@statewalker/vcs-images` | core, utils | `@statewalker/webrun-files-composite` |
| `@statewalker/vcs-store-files` | core, working-tree, utils | |
| `@statewalker/vcs-store-mem` | core, working-tree, utils | |
| `@statewalker/vcs-store-sql` | core, working-tree, utils | peer: `sql.js` |
| `@statewalker/vcs-store-kv` | core, working-tree, utils | |
| `@statewalker/vcs-working-tree` | core, utils | |
| `@statewalker/vcs-core` | utils | `@statewalker/webrun-storage` |
| `@statewalker/vcs-utils` | | `@noble/hashes`, `@statewalker/webrun-files`, `@statewalker/webrun-files-mem`, `pako` |
| `@statewalker/vcs-utils-node` | utils | `@statewalker/webrun-files`, `@statewalker/webrun-files-node`, `@statewalker/webrun-rpc` |
| `@statewalker/vcs-testing` (private) | core, utils, working-tree | peer: `vitest` |

Two private packages have no runtime dependencies and use the others only from their tests:
`@statewalker/vcs-integration-tests` (cross-package tests) and `@statewalker/vcs-testing-gitea`
(a pinned Gitea binary started as a test oracle for smart HTTP and LFS).

The graph has one rule that is easy to break: `vcs-utils` and `vcs-utils-node` must not depend
on `vcs-testing`, not even as a development dependency, because `vcs-testing` depends on
`vcs-core`, which depends on `vcs-utils`. pnpm then builds in the wrong order.

## Layer Descriptions

### Foundation Layer

**@statewalker/vcs-utils** - Algorithms with no VCS object model: hashing (SHA-1 with git's
collision detection, SHA-256, CRC32, rolling checksums), object formats, compression (zlib
through pako by default, replaceable), text and binary diff, delta encoding, POSIX regular
expressions, git's date and URL parsing, streams, `MessagePort` helpers, and `FilesApi`
composites (mounted, symlink, shared-permission and read-only views). Web APIs only.

**@statewalker/vcs-utils-node** - The Node adapters, and the only package code allowed `node:*`
imports: the Node `FilesApi` (`createNodeFilesApi`), sockets as `MessagePort`s
(`socketMessagePort`, `connectSocketPort`, `listenSocketPorts`), the hook runner, the gpg and
ssh-keygen signer and verifier, and `createNodeGitHostEnvironment`.

### Core Layer

**@statewalker/vcs-core** - The Git object model and history:

```
src/
├── common/        - Shared types (ids, persons, file helpers)
├── storage/       - Raw, binary, chunked and delta storage; webrun-storage adapters
├── pack/          - Pack file reading and writing
├── history/       - Blobs, trees, commits, tags, refs (the History interface), the tree FilesApi
├── serialization/ - Git object and pack serialization API
├── backend/       - Backend factories and registry
├── gc/            - Garbage collection and delta candidate selection
└── vcs-core/      - The VcsCore facade over @statewalker/webrun-storage
```

### Working Tree

**@statewalker/vcs-working-tree** - Index/staging (git's index file with its extensions), checkout
state, worktree access, content conversion and filter drivers, attributes and ignore rules,
status, repository events, and merge/rebase/cherry-pick/revert operation state, combined into a
`WorkingCopy`. It also defines `GitHostEnvironment`, the host callbacks (hooks, signer, verifier,
fsmonitor and the rest).

### Storage Backends

Backends implementing the core and working-tree storage interfaces:
- **store-files** - Git-compatible on-disk layout over a `FilesApi` (files and reftable refs,
  SHA-1 and SHA-256, alternates, linked worktrees, gc/repack/prune, repository discovery)
- **store-mem** - In-memory storage for tests and short-lived repositories
- **store-sql** - SQL storage (sql.js adapter included)
- **store-kv** - Generic key-value adapter (IndexedDB, LocalStorage and similar)

### Transport

**@statewalker/vcs-transport** - Git protocol v0/v1/v2 client and server state machines over
smart and dumb HTTP, `git://`, ssh, `ext::` and any duplex stream (a `MessagePort`, a WebSocket,
a libp2p stream); the connector registry, git daemon and the served HTTP handler.

**@statewalker/vcs-transport-adapters** - Adapters from core `History`/storage to the transport's
repository interfaces.

**@statewalker/vcs-transport-lfs** and **@statewalker/vcs-transport-xet** - Git LFS batch protocol
with whole-object (`basic`) and chunk-dedup (`webrun-chunks`) transfer over a content store;
`vcs-transport-xet` also reads Hugging Face Xet files (chunking, hashes, xorbs, shards, CAS).

**@statewalker/vcs-transport-httpeers** - git smart HTTP and Git LFS between the peers of an
httpeers mesh: Biscuit membership tokens, per-ref push authorization, multi-source LFS downloads.

### Command Layer

**@statewalker/vcs-commands** - The `Git` facade over a `WorkingCopy`: git's porcelain and
plumbing commands (from init, add, commit, merge, rebase, fetch and push to gc, repack, fsck,
fast-import, archive and maintenance), and `servedRepositoryOf` for serving repositories.

### Orchestration

**@statewalker/vcs-workspace** - Combines file synchronisation (`@statewalker/webrun-files-sync`)
with Git versioning: publish, update, checkpoint and restore.

**@statewalker/vcs-meta** - git-meta: structured metadata on commits, change ids, branches, paths
and the project, stored as Git trees on `refs/meta/*` and exchanged with a metadata remote; the
format over any `History`, and `gitMeta(git)` commands on the `Git` facade (`./commands`).

## Plain-text view

For environments that don't render Mermaid, the same graph as a list, from the top layer down
(`→` reads "depends on"):

```
workspace            → working-tree, core, transport, utils
meta                 → commands, working-tree, core, utils
commands             → store-files, store-mem, working-tree, transport, core, utils
store-files          → working-tree, core, utils
store-mem            → working-tree, core, utils
store-sql            → working-tree, core, utils
store-kv             → working-tree, core, utils
transport-httpeers   → transport, transport-lfs, core, utils
transport-adapters   → transport, core, utils
transport-xet        → transport-lfs
transport-lfs        → utils
transport            → core, utils
working-tree         → core, utils
core                 → utils
utils-node           → utils
utils                → (none)
```

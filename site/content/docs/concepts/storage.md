---
title: "Storage and the .git layout"
description: "How StateWalker VCS stores objects and refs: a stack of small interfaces, several backends, and a .git directory written through a FilesApi that native git can open."
---

[Concepts](/docs/concepts/) · run it: [.git directory example](/examples/git-directory/)

The repository logic does not know where bytes go. It talks to a `History`, and a backend decides
whether objects end up in memory, in a `.git` directory, in SQL rows or in a key-value store. The
[.git directory example](/examples/git-directory/) writes a real `.git` into an in-memory filesystem
in your tab and hands it to you as a zip that native git opens.

## Storage is a stack of small interfaces

```text title="from typed objects down to bytes"
History / HistoryWithOperations     typed objects + refs
  ├─ blobs, trees, commits, tags   parsed objects
  └─ refs                          get / resolve / set / setSymbolic / batch
        │
GitObjects                          "<type> <size>\0<content>", SHA-1 or SHA-256, zlib
        │
StagingBlobStore                    bytes by an id known only after the last byte
        │
RawStorage                          bytes by key: memory, compressed, chunked, KV, SQL…
```

Each typed store delegates to the `GitObjects` kernel, which owns the [object format and the
ids](/docs/concepts/object-model/#an-object-is-type-size0content-compressed-with-zlib). Below it a `StagingBlobStore` stores bytes under an
id known only after the last byte (git writes `objects/tmp_obj_*` and renames it), and
`rawStorageStaging()` adapts any `RawStorage`, which stores bytes by key and knows nothing about
git. A new backend can stop there: `createHistoryFromComponents` builds a full `History` from a raw
store and a ref store. Packs, deltas and serialization are shared, so every backend gets them.

## One History, several backends

```ts title="choosing where the bytes go"
import { createMemoryHistory } from "@statewalker/vcs-core";
import { createGitFilesBackend } from "@statewalker/vcs-store-files";

const memory = createMemoryHistory();                                           // tests, ephemeral repos
const { history } = await createGitFilesBackend({ files, gitDir: ".git", create: true }); // git's own layout
```

- [`vcs-store-mem`](/docs/packages/vcs-store-mem/) and `createMemoryHistory()` in vcs-core: memory,
  for tests and short-lived repositories.
- [`vcs-store-files`](/docs/packages/vcs-store-files/): git's own `.git` layout, byte for byte,
  through a `FilesApi` (below).
- [`vcs-store-sql`](/docs/packages/vcs-store-sql/): rows and columns. Commits and tags are kept in
  queryable columns; one stored from its bytes (a received pack) that the columns would rebuild
  differently (a `mergetag`, other extra headers) keeps those bytes in a `raw` column, so its id
  stays git's. Objects stored as parsed models are rebuilt from the columns.
- [`vcs-store-kv`](/docs/packages/vcs-store-kv/): any key-value store, with git-compatible SHA-1
  ids; long values are chunked.

Every backend applies [ref batches](/docs/concepts/branches-and-merging/#ref-updates-are-atomic-and-logged) atomically,
and every one computes git's ids, so objects move between them, and over [the
transport](/docs/concepts/transport/), without changing ids. Every staging store (the index) tells
its writes with the paths they changed (`Staging.addWriteListener`), so a working copy's
`index-changed` events, like its `refs-changed` events with each ref's old and new id, work over
any backend (see the [vcs-working-tree reference](/docs/packages/vcs-working-tree/)). SHA-1 is the default; `vcs-store-files`
and the memory history also hold SHA-256 repositories, the SQL and KV stores SHA-1 only.

## Files go through a FilesApi

`vcs-store-files` never imports `node:fs`. It reads and writes through a `FilesApi`
(`@statewalker/webrun-files`): the Node filesystem (`createNodeFilesApi` from
`@statewalker/vcs-utils-node/files`), memory (`createInMemoryFilesApi` from
`@statewalker/vcs-utils/files`, the one the example uses), OPFS, S3 or SQLite. The same code that opens a repository on disk opens one in a browser tab.

## The .git directory is the one git writes

```text title="what vcs-store-files reads and writes"
.git/
  HEAD                         ref: refs/heads/main
  config
  objects/ce/013625…           loose objects (zlib of "type size\0content")
  objects/pack/pack-<id>.pack  packs, with their .idx
  refs/heads/main              loose refs (one id per file)
  refs/tags/v1.0
  packed-refs                  many refs in one file
  logs/HEAD, logs/refs/…       reflogs
  reftable/                    refs and reflogs instead, with extensions.refStorage=reftable
  index                        the staging area (binary index file)
  MERGE_HEAD, rebase-merge/…   state of an operation in progress
```

A repository written by `vcs-store-files` is one `git log`, `git status` and `git fsck` work on, and
it reads what `git init`, `git commit`, `git pack-refs` and `git repack` produce. Reads try the
[packs](/docs/concepts/object-model/#packs-hold-many-objects-some-as-deltas) first, then loose objects, as git does. Objects a
command creates are written loose, a received pack is kept or exploded as git's `unpackLimit`
decides, and `repack()` and `gc()` pack them as git does (with `.rev` files, bitmaps,
multi-pack-indexes and commit-graphs). Code that writes many objects at once can write them as one
pack instead (`beginBulkCheckIn`), and code that writes through a `History` alone can run git's
`gc --auto` when git would (`maybeAutoGc`); see the
[vcs-store-files reference](/docs/packages/vcs-store-files/). Ref updates take git's `.lock` files and rename, and reftable
repositories (`git init --ref-format=reftable`) are read and written as git's reftable backend
writes them, so this code and native git can share one repository.

Known limits: ref locks are exclusive across processes only when the FilesApi has `createExclusive`;
deltas exist only in packs, so `history.delta.blobs.deltifyBlob()` throws on a git-files history.

## Where to go next

- The [vcs-store-files reference](/docs/packages/vcs-store-files/): the storage stack, repack, gc,
  compatibility limits and errors.
- [Architecture](/docs/architecture/): where storage sits among the packages.

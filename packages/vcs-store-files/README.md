# @statewalker/vcs-store-files

StateWalker VCS storage that reads and writes a standard `.git` directory: zlib-compressed loose
objects, pack files with their `.idx`, `.rev`, `.mtimes` and `.bitmap`, multi-pack-indexes and
commit-graphs, loose and packed refs or reftables, reflogs, alternates, the binary index file, and
the state files of merge, rebase, cherry-pick, revert and stash, in SHA-1 and SHA-256 repositories
(with `extensions.compatObjectFormat` too). It also holds the maintenance git runs on such a
directory (gc, repack, prune, reflog expire, multi-pack-index, `refs migrate`/`verify`) and git's
repository setup (discovery, `$GIT_DIR` and friends, `safe.directory`, `safe.bareRepository`). All
I/O goes through a `FilesApi`, so the same code runs against the Node filesystem, a browser file
system or any other `FilesApi` implementation; no source file imports `node:*`.

## Why it exists

A repository written by this package is a repository `git` can open, and the reverse: `git log`,
`git status` and `git fsck` work on it, and it can read what `git init`, `git commit`,
`git pack-refs` and `git repack` produce. That is the point of a file backend. It lets an
application keep its data where other Git tools already look, and move between StateWalker code
and the `git` binary without import or export. The other backends (`@statewalker/vcs-store-mem`,
`-kv`, `-sql`) are for places with no filesystem.

## How to use

```bash
pnpm add @statewalker/vcs-store-files
```

No peer dependencies. You need a `FilesApi`: in Node, `createNodeFilesApi({ rootDir })` from
`@statewalker/vcs-utils-node/files`; in tests, `createInMemoryFilesApi()` from
`@statewalker/vcs-core`.

| Entry point | Gives |
| --- | --- |
| `@statewalker/vcs-store-files` | Everything listed below |

Main exports:

| Export | What it is |
| --- | --- |
| `createGitFilesBackend({ files, gitDir?, create?, defaultBranch?, objectFormat?, refFormat?, environment?, configIncludes?, alternates?, ... })` | `{ history, objects, packs, looseStorage, files, gitDir }` over a `.git` directory: `objects` reads packs first, then loose objects, then alternates; `packs` is the `PackSet` it reads from. The repository's format is checked first (`core.repositoryformatversion`, `extensions.*`: `objectFormat`, `refStorage`, `compatObjectFormat`, `partialClone`, ...), and the ref store is a `FileRefStore` or, under `extensions.refStorage = reftable`, a `ReftableRefStore`. `create: true` writes `HEAD`, `config`, `objects/`, `refs/heads`, `refs/tags` (SHA-256 with `objectFormat`, a reftable with `refFormat: "reftable"`). With `environment` (a `GitHostEnvironment`) its own settings are read through the whole config chain, `git -c` last. The result is what `repack()` and `FileGcStrategy` take. |
| `createGitFilesHistoryFromFiles(options)` | Same options, returns a `HistoryWithOperations` (adds `serialization`, and `delta`: a read-only view of which packed objects are deltas). |
| `FileStagingStore(files, indexPath)` | `Staging` stored in Git's binary index format (`.git/index`). `readTree(trees, treeId, { prefix, stage, keepExisting })` reads a tree under a directory or at a merge stage, as the other stagings do; `addWriteListener` tells each index write once it is in place, with the paths it changed (`IndexWrite`). |
| `createFileWorktree({ files, rootPath, blobs, trees, gitDir?, newHasher? })` / `FileWorktree` | `Worktree` over the working directory, with `.gitignore` support and `checkoutTree`. `computeHash` streams the file through `newHasher` (SHA-1 by default) with its size from stat; `checkoutTree` streams each blob into `FilesApi.write`. Neither holds a whole file in memory. |
| `gc({ history, files, gitDir?, dryRun?, pruneExpireMs?, cruftPacks?, expireReflogs?, packRefs?, repack?, writeCommitGraph?, aggressive?, auto?, environment?, ... })` | `git gc`: under `gc.pid` (taken as git's `lock_repo_for_gc`), packs refs, expires reflogs (`gc.reflogExpire*`), repacks everything reachable into one pack (`repack -d -l`; unreachable objects into a cruft pack, `gc.cruftPacks` default true, or loosened with `cruftPacks: false`), runs `update-server-info`, prunes unreachable loose objects older than `gc.pruneExpire` (two weeks), sweeps stale temporaries and orphaned `.pack` files, then writes the commit-graph (`gc.writeCommitGraph`, default true; a failure is reported in `commitGraphError`, as git's gc goes on). `auto: true` is `gc --auto`. |
| `needsAutoGc(backend)` / `maybeAutoGc(backend)` | git's `need_to_gc` and `gc --auto`: `needsAutoGc` says whether there are more packs than `gc.autoPackLimit` (50) or more loose objects than `gc.auto` (6700, estimated from `objects/17`); `maybeAutoGc` takes `gc()`'s options and runs `gc({ ...options, auto: true })` when it says so (undefined otherwise). For code that writes through `history` alone and never runs a git command that would trigger it. |
| `beginBulkCheckIn(backend, { geometric? })` | A batch of new objects written as one pack: objects stored through the batch's `history` or `objects` stay in memory (reads see them) until `commit()` writes them as one pack with its `.idx` and `.rev`, instead of one loose file each; `geometric` then runs `geometricRepack` (`git repack --geometric=<factor> -d`) so the pack count stays logarithmic. `discard()` drops the batch. Refused in an `extensions.compatObjectFormat` repository. |
| `writeCommitGraph({ files, objects, refs, commitGraph?, reachable?, commits?, append?, split?, ... })` | `git commit-graph write --reachable` (or from given commits; `--append`, `--split[=no-merge\|replace]`, `--changed-paths`): files byte-identical to git's. The backend's `history.commitGraph` reads the graph on first use (settings from the global and system config too with the backend's `environment`), and again after this process changes the `shallow` file or a replace ref; walks take parents, trees, dates and generations from it. |
| `repack({ ...backend, all?, deleteRedundant?, unpackUnreachable?, cruft?, keepUnreachable?, filter?, local?, maxPackSize?, writeBitmaps?, writeMidx?, deltaIslands?, deltaSearch?, dryRun?, ... })` | `git repack` and its options: `-a -d` (default), `-A -d` (`unpackUnreachable`), `--cruft`, `-k`, `--filter`, `-l`, `--max-pack-size`, `-b`, `--write-midx[=incremental]`, `-i`; with `all: false`, `git repack -d`. One streamed pack (or several, split), `.keep` packs honoured, replaced packs and loose copies removed after the install; only packs present before the walk are replaced. `geometricRepack` is `--geometric`, `writeIncrementalMidx` the incremental multi-pack-index steps. |
| `prune({ ... })` | `git prune` without the rest of gc (`--expire`, `-n`, prune-packed, shallow commits nothing reaches). |
| `expireReflogs`, `dropReflogs`, `writeReflogEntry` | `git reflog expire` / `delete` / `drop` / `write`, the engine gc uses. |
| `multiPackIndexWrite`, `multiPackIndexVerify`, `multiPackIndexExpire`, `multiPackIndexCompact`, ... | `git multi-pack-index write` / `verify` / `expire` / `repack` / `compact`, bitmaps and incremental chains included. |
| `FileGcStrategy(backend)` | `GcStrategy` for `@statewalker/vcs-core`: `prune`, `compact` (= `repack` with `all: false`), `getStats`. |
| `listReachableObjects` / `collectReachabilityRoots` | What repack and gc keep: objects reachable from every ref, HEAD, the reflogs, the index and every linked worktree's HEAD, index and reflogs. Refs are read strictly: an unreadable or malformed ref throws. |

Lower-level building blocks, also exported:

| Area | Exports |
| --- | --- |
| Object kernel store | `filesStagingStore(files, objectsDir, { freshenMaxAgeMs? })`: git's loose layout as a `StagingBlobStore` for `createGitObjects`, written through `tmp_obj_*` and a rename (a write over a loose file older than an hour renews it); `spool(content)` writes content of unknown size to a `tmp_obj_*` file so `putUnsized` can hash it in a second pass without holding it; `isFresh(id)` says whether a loose object exists and needs no freshening; `sweepStaged(olderThanMs)` removes stale temporaries as `git prune` does; `withPacks(objects, packs)`: a `GitObjects` that reads the packs of a `PackSet` (`openPackSet` from `@statewalker/vcs-core`) first, then loose objects; `skipPacked(store, packs)`: a staging store that does not write objects already packed (in a pack still on storage, in a copy not found corrupt) |
| Loose objects | `FileRawStorage` (`compress` option, default `true`); `prunePacked(looseStorage, packs)` removes loose copies of packed objects (`git prune-packed`) |
| Refs | `FileRefStore` / `createFileRefStore(files, gitDir, { atomicFiles?, refLockTimeoutMs?, packedLockTimeoutMs?, logAllRefUpdates?, reflogIdentity? })` with atomic `batch` and locked `packRefs`; `createFilesRefBatch(atomicFiles)`, `createFilesRefOps(atomicFiles)` (`batch`, `packRefs`, `updatePackedRefs`, `writeLoose`, `removeRef`, `deleteReflogEntry`, `sweepTemporaries`), `PackedRefsLockedError`, `RefUpdateRejectedError`; functions `readRef`, `resolveRef`, `readAllRefs`, `getRefsByPrefix`, `readPackedRefs`, `writePackedRefs`, `packRefs`, `createReflogReader`, `hasReflog`, and the parsers `parseRefContent`, `parsePackedRefs`, `parseReflogLine` |
| Reftable | `ReftableRefStore`, `createReftableStackReader`, `createReftableStackWriter`, `openReftable`, `writeReftable` (git's `reftable/` byte for byte, except the deflate of log blocks: pako picks other back references than the system zlib), geometric auto-compaction |
| Alternates | `openObjectAlternates`, `withAlternates`, `parseAlternates`: `objects/info/alternates` and `$GIT_ALTERNATE_OBJECT_DIRECTORIES` read in odb.c's order through the FilesApi, git's error lines kept |
| Compatibility object format | `withCompatWrites` and the `loose-object-idx` map of `extensions.compatObjectFormat`: every object written loose gets its id in the other format |
| Repository setup and safety | `setupGitDirectory` and `discoverRepository` (setup.c: `$GIT_DIR`, `$GIT_WORK_TREE`, `core.worktree`, `core.bare`, `$GIT_CEILING_DIRECTORIES`, filesystem boundaries, symbolic links followed as git's `stat` follows them), `openRepositoryFromEnvironment` (the repository a hook's environment names, `$GIT_INDEX_FILE` and `$GIT_OBJECT_DIRECTORY` included), `readRepositoryFormat`/`checkRepositoryFormat`, `ensureValidOwnership` (`safe.directory`), `allowedBareRepository` (`safe.bareRepository`), `readProtectedConfig` (system, global and command-line config only) |
| Quarantine | `beginFilesQuarantine` (`objects/tmp_objdir-incoming-*`, as receive-pack's), `sweepQuarantines` |
| Ref storage migration and checks | `migrateRefStorage({ files, gitDir, to, dryRun?, skipReflog?, reftable? })`: `git refs migrate` between files and reftable, the new storage written beside the old one and the config renamed over as the commit point (a run killed at any step leaves one complete format); `verifyRefStorage({ files, gitDir, refStorage, worktrees, report, verbose? })`: the checks of `git refs verify` (loose refs, root refs, packed-refs, reftable names and values); `editConfigFile(location, edits)`: several config sets under one lock |
| Working copy | `GitWorkingCopy`, `GitWorkingCopyFactory` / `createGitWorkingCopyFactory`, `GitWorkingCopyConfig` / `createWorkingCopyConfig` (reads and writes `.git/config`; includes, `includeIf`, `git -c` and the system and global files in git's order), `setConfigMultivarInFile` / `renameConfigSectionInFile` (config.c's byte-offset edits under `<file>.lock`), `GitCheckout` / `createGitCheckout`, `GitStashStore` / `createGitStashStore` (`refs/stash` and its reflog, through `history.refs`, as `git stash` keeps them), `GitLinkedWorktrees` / `openGitLinkedWorktrees` (`git worktree`'s administrative files, per-worktree refs and config) |
| Operation state | `GitTransformationStore` / `createTransformationStore(files, gitDir)`, the merge/rebase/cherry-pick/revert/sequencer stores, `GitResolutionStore`, `detectRepositoryState(files, gitDir, hasConflicts)` and `readMergeState` / `readRebaseState` / `readCherryPickState` / `readRevertState` |

## Examples

### Create a repository `git` can read

```ts
import { FileMode } from "@statewalker/vcs-core";
import { createFileWorktree, createGitFilesBackend, FileStagingStore } from "@statewalker/vcs-store-files";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";

const files = createNodeFilesApi({ rootDir: "/tmp/demo" });
const { history } = await createGitFilesBackend({ files, create: true }); // HEAD -> refs/heads/main
await history.initialize();

const blobId = await history.blobs.store([new TextEncoder().encode("hello\n")]);

const staging = new FileStagingStore(files, ".git/index");
await staging.read();
await staging.setEntry({ path: "README.md", mode: FileMode.REGULAR_FILE, objectId: blobId, size: 6 });
const treeId = await staging.writeTree(history.trees);
await staging.write(); // writes .git/index

const who = { name: "Ada", email: "ada@example.com", timestamp: 1700000000, tzOffset: "+0000" };
const commitId = await history.commits.store({
  tree: treeId,
  parents: [],
  author: who,
  committer: who,
  message: "init\n",
});
await history.refs.set("refs/heads/main", commitId);

// Write README.md into the working directory
const worktree = createFileWorktree({
  files,
  rootPath: "",
  blobs: history.blobs,
  trees: history.trees,
  gitDir: ".git",
});
await worktree.checkoutTree(treeId); // { updated: ["README.md"], removed: [], conflicts: [], failed: [] }
```

```console
$ cd /tmp/demo && git log --oneline && git status --short && git fsck
8b459a2 init
```

### Open an existing repository

```ts
import { createGitFilesHistoryFromFiles } from "@statewalker/vcs-store-files";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";

const history = await createGitFilesHistoryFromFiles({
  files: createNodeFilesApi({ rootDir: "/path/to/repo" }),
}); // gitDir defaults to ".git"; loose objects and existing packs are both readable
await history.initialize();

const head = await history.refs.resolve("HEAD");
const commit = head?.objectId ? await history.commits.load(head.objectId) : undefined;
```

For a bare repository pass `gitDir: "."` with `rootDir` pointing at the repository directory.

### Garbage-collect and pack

```ts
import { createGitFilesBackend, FileGcStrategy, gc, repack } from "@statewalker/vcs-store-files";

const backend = await createGitFilesBackend({ files });

const packed = await repack(backend); // git repack -a -d
// { packName: "pack-<sha1>", objectCount: 42, looseObjectsRemoved: 3,
//   packsRemoved: ["pack-<old>"], keptPacks: [], unpackedObjects: 0 }, or null if nothing is reachable

await repack({ ...backend, all: false }); // git repack -d: only the reachable loose objects
await repack({ ...backend, unpackUnreachable: true }); // git repack -A -d

const { history } = backend;
await gc({ history, files, dryRun: true }); // what would be pruned; nothing changes
await gc({ history, files });
// { removedObjects, keptRecentObjects, reachableObjects, totalLooseObjects, removedTemporaries,
//   removedOrphanPacks, refsPacked: true, repack: { packName, ... }, skipped: false }
await gc({ history, files, pruneExpireMs: 0 }); // git gc --prune=now
// another gc holding .git/gc.pid: { skipped: true, ... } and nothing is done

await new FileGcStrategy(backend).getStats();
// { looseObjectCount: 0, packedObjectCount: 42, totalSize: 0, packCount: 1 }
```

### Write many small objects as one pack

```ts
import { beginBulkCheckIn, createGitFilesBackend, maybeAutoGc } from "@statewalker/vcs-store-files";

const backend = await createGitFilesBackend({ files });
const bulk = beginBulkCheckIn(backend, { geometric: 2 });
const blobId = await bulk.history.blobs.store([new TextEncoder().encode("hello\n")]);
const treeId = await bulk.history.trees.store([{ name: "a.txt", mode: 0o100644, id: blobId }]);
const commitId = await bulk.history.commits.store({ tree: treeId, parents: [], author: who, committer: who, message: "add a.txt\n" });
await bulk.commit(); // { count: 3, pack }: one pack, then git repack --geometric=2 -d
await backend.history.refs.set("refs/heads/main", commitId); // move refs only after commit()

await maybeAutoGc(backend); // git gc --auto: undefined unless gc.auto or gc.autoPackLimit is passed
```

A batch is meant for what one step adds (a few blobs, their trees, a commit): it is held in
memory, so a large blob belongs in `backend.history.blobs`, which streams it into a loose object.

After a commit and two abandoned blobs, one three weeks old and one an hour old, `gc` reports
`removedObjects: 1, keptRecentObjects: 1`: the old blob is pruned, the young one stays because it
might belong to a write still in progress.

### Refs at the file level

```ts
import { createFileRefStore, readAllRefs } from "@statewalker/vcs-store-files";

const refs = createFileRefStore(files, ".git");
await refs.setSymbolic("HEAD", "refs/heads/main");
await refs.resolve("HEAD"); // follows HEAD to refs/heads/main, loose or packed

for (const ref of await readAllRefs(files, ".git")) console.log(ref.name); // refs/ by default
```

### Update several refs at once

```ts
import { createFileRefStore } from "@statewalker/vcs-store-files";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";

const files = createNodeFilesApi({ rootDir: "/path/to/repo" });
const refs = createFileRefStore(files, ".git");
const r = await refs.batch(
  [
    { name: "refs/heads/main", old: oldMain, new: newMain },
    { name: "refs/tags/v1", old: null, new: tagId },
  ],
  { ident: "A U Thor <a@example.com> 1700000000 +0000", message: "release v1" },
);
// r.ok, or r.rejected: [{ name, reason: "mismatch" | "locked" | ... }]; nothing changed then
```

`batch` uses git's lock-file protocol. One ref: create `<ref>.lock` exclusively, re-check under
the lock, write the new id into the lock and rename it over the ref. Several refs: lock them all,
then `packed-refs.lock`, and commit as JGit's `PackedBatchRefUpdate` does, first moving the
involved loose refs into `packed-refs` and then landing the whole batch in `packed-refs` with one
rename. A crash at any file operation leaves every ref at its old or its new value once stale
locks are removed; native `git` reads the result, refuses to update a ref we hold locked, and makes
us report `locked` while it holds its own (a lock created in the same instant by both is
excluded only when the FilesApi has `createExclusive`, see below). Reflog lines are written to `logs/` in git's format (HEAD's too when it
points at an updated branch). `compareAndSwap` is a one-command batch.

The lock-file primitives (`AtomicFiles`) default to `atomicFilesOver(files, gitDir)`. When the
FilesApi has `createExclusive` (an O_CREAT|O_EXCL create: `open "wx"` in `@statewalker/webrun-files-node`
0.11, Web Locks in the browser, a transaction in sqlite, a synchronous reservation in memory), every lock is created with
it, and the exclusion is cross-process: other processes such as native `git`, other tabs and other
FilesApi instances are excluded. Without it, a lock is atomic only among users of the same FilesApi
instance: two FilesApi instances over one directory, even in one process, do not exclude each
other, nor does another process; share one FilesApi per repository then. `createGitFilesBackend`
takes the same `atomicFiles` option, and the lock timeouts.

Reflogs follow git's `core.logAllRefUpdates`, which `createGitFilesBackend` reads from the
repository's config (or takes as the `logAllRefUpdates` option; `FileRefStore` defaults to `true`):

```ini
[core]
	logAllRefUpdates = always   # true: HEAD and branches; always: every ref; false: none
```

With `true` (git's default for a non-bare repository) a log is created for `HEAD`, `refs/heads/`,
`refs/remotes/` and `refs/notes/`; with `always`, for every ref; with `false` (the default when
`core.bare` is true), for none. A reflog that already exists is appended to whatever the setting.
Lines carry `user.name` and `user.email` from the config (the `reflogIdentity` option), else
`webrun-vcs <vcs@localhost>`, unless the batch passes its own `ident`. A no-op update logs HEAD but
not the branch, and deleting a branch removes its log while HEAD's log records the delete. One
difference from git remains: a multi-ref batch that replaces a symbolic ref (`noDeref`) is refused
as `unsupported` (its loose file would shadow the packed commit). Readers skip `*.lock` files and re-read loose refs
around `packed-refs`, so a listing never combines states of a batch committing meanwhile.

Every other rewrite of `packed-refs` follows the same protocol. `packRefs` (and `optimize`, and
gc, which calls it) works as git's `pack-refs` and JGit's `RefDirectory.pack`:

```typescript
await refs.packRefs([], { all: true }); // git pack-refs --all
```

It takes `packed-refs.lock` (retrying for `packedLockTimeoutMs`, git's `core.packedRefsTimeout`,
1000 ms, then throwing `PackedRefsLockedError` without changing anything), re-reads `packed-refs`
and the loose refs under the lock, writes the complete new content into `packed-refs.new` and
renames that over `packed-refs` while still holding the lock, as git's `refs/packed-backend.c`
does: a reader sees the old file or the new one, never a partial one, and native `git` sees the
lock until the writer is done. Only then does it remove the loose refs it packed, each under its own `.lock` and
only if it still holds the packed value: a ref updated in between stays loose with its new value.
Symbolic and broken loose refs are left alone. `packed-refs.new` is written only under the lock, so
one left by a crash is stale: the next rewrite overwrites it, and gc removes it once
`packed-refs.lock` is free (whatever the temporary's age). A crash leaves `packed-refs.lock` behind
too; as with git's own stale locks, nothing removes it automatically, so remove it by hand once no
writer is running. A stale `packed-refs.new` matters: native `git` creates `packed-refs.new`
exclusively and fails while one is there.

Deleting a ref in a batch goes through `packed-refs.lock` even when the ref is only loose, as git
queues every delete in its packed-refs transaction: a `pack-refs` holding the lock may be copying
that loose ref right now. Under the lock the batch re-reads `packed-refs`, rewrites it only if the
fresh copy still names the ref, and removes the loose file before it lets the lock go, all in one
pass (the `packed-refs` commit does not release the lock), so a deleted ref cannot come back from
`packed-refs` and a stream of `pack-refs` cannot starve the delete. A briefly held lock is waited for
(`packedLockTimeoutMs`); one held past that fails the delete as `locked`, and the ref keeps its value.

`writePackedRefs`, `addPackedRef` and `removePackedRef` rewrite `packed-refs` under the same lock
(`createFilesRefOps` exposes it as `updatePackedRefs`), so they never write back content read
before a concurrent batch, or a native `git pack-refs` / `git update-ref -d`, committed. They keep
the `^` peel lines of annotated tags whatever the header says, as git's reader accepts them after
any ref line.

`FileRefStore.set`, `setSymbolic` and `remove` use git's `lock_ref` / `commit_ref` too:

```typescript
await refs.set("refs/heads/main", id); // a one-command batch, no old-value check
await refs.setSymbolic("HEAD", "refs/heads/main"); // "ref: ..." into HEAD.lock, renamed over HEAD
await refs.remove("refs/heads/topic"); // under topic.lock, then packed-refs.lock, in one pass
```

`set` is a batch with `noDeref` (it replaces a symbolic ref, and `set("HEAD", id)` detaches HEAD),
so it gets the batch's D/F checks and reflog lines; names outside `refs/` other than HEAD
(`ORIG_HEAD`) are written under their lock without a reflog. `remove` deletes like a batch delete
and removes the ref's reflog, as git. When `<ref>.lock` stays held past `refLockTimeoutMs`
(git's `core.filesRefLockTimeout`, 100 ms) they throw `RefUpdateRejectedError` with `code`
"ELOCKED" and the ref unchanged (a D/F conflict throws it with "EREJECTED"); `remove` throws
`PackedRefsLockedError` when `packed-refs.lock` stays held. Native `git` sees our locks and waits
or fails in turn, and we wait for and fail on its locks.

## Internals

### The storage stack

```
History (blobs / trees / commits / tags / refs)
  └─ withLazyFetch           a partial clone's promisor fetch (vcs-core)
       └─ withAlternates     then objects/info/alternates
            └─ withPacks     packs first, then loose objects
                 ├─ withCompatWrites   extensions.compatObjectFormat's loose-object-idx (when set)
                 │    └─ GitObjects    adds and strips the "type size\0" header, computes the id
                 │         └─ skipPacked   drops a write whose object is already packed
                 │              └─ filesStagingStore   .git/objects/ab/cdef...   (zlib)
                 └─ PackSet (vcs-core)  .git/objects/pack/*.pack + .idx (.rev, .bitmap, midx)
  └─ FileRefStore            .git/HEAD, .git/refs/**, .git/packed-refs, .git/logs/**
     or ReftableRefStore     .git/reftable/tables.list + *.ref
```

Below all of it the FilesApi is wrapped once: `withReadOnlyObjectFiles` writes loose objects and
pack-family files mode 0444, as git does, and in a repository with `core.sharedRepository`
`withSharedPerm` gives every file and directory git's shared mode instead.

Reads try the packs first, then the loose objects, as git and JGit do: a packed object is
streamed from its pack (a large blob arrives in many chunks), and `getRaw` is its header followed
by that stream; a caller that stops after the header releases the pack read. A pack miss, and
every `list()`, rescans the pack directory at most once per second (git's
`reprepare_packed_git`, rate-limited; the first rescan after open always runs), so a pack native
git writes meanwhile is found within that interval, and a run of misses (fetch negotiation probing
absent ids) does not list the directory each time. `list()` takes one snapshot of the packs for
both the packed ids and for skipping loose ids that are already packed. A pack `repack()`
installs is read by `packs` at once, and a reader whose pack was removed by a repack (another
backend over the same directory, or native git) rescans at once, whatever the rate limit, and
finds the replacement.

A packed copy that fails before `get` returns (a corrupt entry header, a missing delta base, a
zlib stream broken from its start: the first chunk is read before `get` returns) gives way to a
loose copy; its error is raised only when there is none. A stream that breaks later fails while
it is read, with nothing to fall back to at that point, but the copy is marked bad and the next
`get` reads the loose copy. A corrupt pack is skipped when the backend opens (`packs.skipped`
says which and why) and the rest of the repository stays readable.

Writing an object that is already packed (`put` or `putRaw`) writes nothing, as git and JGit do,
unless its pack file has been deleted behind the backend's back (by `git repack -a -d` or gc) or
its packed copy was found corrupt: then it is written loose, so a repairing write lands. A pack
whose file was checked less than a second ago is trusted without another check, so writes made
within that second after the pack was deleted are skipped and not retried. An object whose pack
file is older than an hour (`freshenMaxAgeMs` of `openPackSet`, git's freshen window) is written
loose again: git would touch the pack's mtime so a concurrent gc does not expire the object with
it, FilesApi cannot set mtimes, and the fresh loose copy does that job instead. An object
skipped because its pack is younger is safe too: gc keeps the unreachable objects of young
packs (in a cruft pack, or loose) instead of dropping them.

Writing an object that is already loose keeps the existing file, unless it was last modified
more than an hour ago (`freshenMaxAgeMs` of `filesStagingStore` and `createGitFilesBackend`):
then the new temporary is moved over it, so the rename renews its mtime at once and a concurrent
gc keeps the object for its grace period, as git's `freshen_loose_object` does by touching the
file. A loose file whose mtime the FilesApi does not report is kept as it is, as `PackSet`
trusts a pack of unknown age.
`gc()` and `repack()` work on the `packs` and `looseStorage` the backend returns, and ignore
files in `objects/` that are not objects (such as git's `objects/ab/tmp_obj_*` while it writes).

Objects written one by one (commits, `git add`, fast-import) are always written loose. Packs come
from received data (fetch, clone and push install a pack of 100 objects or more as git's
`transfer.unpackLimit` decides, with its `.idx` and `.rev`), from a bulk check-in
(`beginBulkCheckIn`, git's `odb transaction`) and from `repack()`/`gc()`. This keeps
writes simple (one file per object, no pack index to rewrite) and matches how `git` itself behaves
between `git gc` runs.

### How `repack` works

`repack()` is one stream from end to end:

```
snapshot packs ─► listObjects (refs, HEAD, reflogs, index, worktrees) ─► writePack (reuse + delta search) ─► PackSet.install
```

`listObjects` keeps only ids, types and paths; `writePack` reads one object at a time, copies
stored entries (whole objects and deltas) from the existing packs and searches deltas for the
rest; `PackSet.install` (index-pack) stores the stream in a temporary file as it arrives, checks
and indexes it, and renames `pack-<id>.pack`, then `pack-<id>.rev`, then `pack-<id>.idx`, into place. No pack is ever
held in memory: a 60 MiB blob goes through with no write larger than the stream's chunks.

Only then are things deleted, so a concurrent reader always finds each object somewhere: the
packs the new one replaces go first (`.idx` before `.pack`), then the loose objects a pack now
holds (`git prune-packed`). Packs with a `.keep` file are never removed, and their objects are
not copied into the new pack (git's `--honor-pack-keep`). Unreachable objects inside the
replaced packs are dropped, exactly as `git repack -a -d` drops them, unless
`unpackUnreachable` is set (`git repack -A -d`, what `gc({ cruftPacks: false })` uses) or `cruft` is (`git repack --cruft`, what `gc()` uses by default: they go into a cruft pack instead). With `unpackUnreachable` each of them is then streamed
from its pack into a loose object (temporary file and rename) before the pack is removed, unless
the pack was last modified more than `unpackUnreachableExpireMs` ago (two weeks); a pack whose
mtime is unknown is always loosened. An object that is already loose is rewritten if its loose
file is older than an hour, which renews its mtime: an old loose copy of an object that a push
also brought in a young pack would otherwise expire once that pack is gone.

Only packs that were installed before the walk started are replaced: the pack set is refreshed
and snapshotted first, then the reachable objects are listed. A pack installed by someone else
during the walk or the write (a push whose ref is not yet updated) is left alone, and so is any
snapshot pack whose file was modified after the walk started. A ref that cannot be read or is
malformed makes the repack throw before it writes or deletes anything.

With `all: false` (`git repack -d`), the reachable objects no pack holds go into a new pack and
their loose copies are removed; existing packs are untouched. Unreachable loose objects are never
packed: they stay loose for `gc()` to prune when they are old enough.

### What `gc` keeps

`gc()` treats as reachable every object reachable from a ref, HEAD, any reflog entry (old and new
ids), an index entry (a split index read with its shared index, a sparse index's directories as
their trees), and, for each linked worktree (`.git/worktrees/<name>/`), its HEAD (detached or
symbolic), per-worktree refs, index and reflogs, as `git gc` does; under git 2.44+ also what
`rebase-apply/` and `rebase-merge/` name (`autostash`, `orig-head`). Pseudo-refs (`ORIG_HEAD`,
`FETCH_HEAD`, `MERGE_HEAD`, ...) are no roots, as `rev-list --all` lists none. Refs are listed
strictly (`GIT_REF_PARANOIA` on, git's default): a ref file that cannot be read, a malformed ref,
a ref name git refuses or a broken `packed-refs` makes gc throw before anything is changed, as
`git gc` refuses to run.

Before it walks, gc expires reflog entries as `git reflog expire --all` does (`gc.reflogExpire`,
90 days, and `gc.reflogExpireUnreachable`, 30 days, also per ref pattern), unless both are `never`
or `expireReflogs: false`. Then it repacks with `repack -d -l`: unreachable objects of the
replaced packs, and unreachable loose objects, go into a cruft pack with their times in its
`.mtimes` (`gc.cruftPacks`, default true), dropped once older than `pruneExpireMs` (git's
`gc.pruneExpire`, two weeks) unless a younger unreachable object reaches them; `--prune=now`
(`pruneExpireMs: 0`) keeps none. With `cruftPacks: false` they are written loose instead
(`repack -A`), unless their pack is older than `pruneExpireMs`; FilesApi cannot set mtimes, so
these loose copies get the current time and live up to `pruneExpireMs` longer than under git.
Then gc removes each remaining unreachable loose object older than `pruneExpireMs` that no younger
unreachable object reaches. Younger ones are kept, because another process may be writing a commit
that will reference them; an object whose age is unknown is kept too unless `pruneExpireMs` is 0.
In a partial clone the promisor objects are left out of the walk and kept in a promisor pack of
their own.

gc reads each loose object at most once per run (the reachability walk, the repack's delta
search and pack writes, the cruft pack and the prune share one cache) and takes loose objects'
sizes and times from the directory listings rather than one `stats` call each, which matters on a
FilesApi where every call is slow (OPFS). The loose objects directory is listed once per run, too:
gc works over `FileRawStorage.withCachedListing()`, whose 256 fan-out directories are read on first
use and kept for the run, updated by the run's own stores and removes (`noteStored` records the
objects `--unpack-unreachable` writes beside it). The counts before and after, the repack, the
cruft pack, prune-packed, the prune and `--auto`'s `objects/17` estimate all read that one listing.
An object another process writes during the run is not listed, so the run never removes it, as a
gc that started before the write would not. Emptied fan-out directories are removed through the
FilesApi's `rmdir` where it has one (never recursive, so a file written meanwhile keeps its
directory), without listing or stat'ing them first; without `rmdir` each is listed again before
it is removed. Pack entries of at most 64 KiB are deflated in one synchronous call rather than
through a `CompressionStream` each. On Node, `gc()` and `repack()` run over the FilesApi's
`withLstatCache()` view (an optional method, so other FilesApis are unaffected), which checks each
path component for links once per run instead of on every call. On 7850 loose objects this took gc
from about 17.8k FilesApi calls and 3.4 s to 16.5k calls and 1.8 s locally (native git: 0.75 s).

Temporaries left by a crashed write (`objects/**/tmp_obj_*`, `objects/pack/tmp_*` and receive-pack
quarantines) are removed once older than `tmpExpiryMs` (two weeks). `.pack` files whose `.idx` is
gone (a crash while a pack was removed) are removed once older than `orphanPackExpiryMs`, which
defaults to `tmpExpiryMs` but never less than an hour: a pack being installed is moved into place
before its `.idx`, with its temporary's mtime, so a young one may still be arriving. git never
removes such files; this is a deliberate divergence.

gc locks as git's `lock_repo_for_gc`: it creates `gc.pid.lock` exclusively, reads `gc.pid`, and
unless another gc holds it (a file younger than 12 hours reading `<pid> <host>` of another host or
of a running process, from `GitHostEnvironment.gcProcess`; `0 unknown` without one) writes its own
`<pid> <host>` and renames the lock over `gc.pid`. While another gc holds it, gc returns
`skipped: true` with `lockHolder` and does nothing; `force` takes `gc.pid` whoever holds it. A held
`gc.pid.lock` is never taken over (git dies on it). Native gc and ours therefore refuse each other
with git's messages. The lock excludes gcs in other processes when the FilesApi has
`createExclusive`, and otherwise only gcs over the same FilesApi instance. A dry run takes no lock
and changes nothing: it does not pack refs, repack or sweep, and reports what it would prune.

### Compatibility limits

- A new index is written as `index.version` says (version 2 by default, 4 under
  `feature.manyFiles`); an existing index keeps the version it was read with.
- `.git/config` is read by `GitWorkingCopyConfig` with git's includes and `includeIf`
  conditions (`gitdir:`, `onbranch:`, `hasconfig:remote.*.url:`), the system and global files
  and `git -c`; servers of other people's repositories pass `configIncludes: "files"` (only files
  inside the repository's own git directories) or `false`. A malformed section header is kept but
  ignored where `git` would reject the file. `save()` rewrites the whole file without a
  `config.lock`; `git config` edits (`ConfigCommand` in `@statewalker/vcs-commands`) go through
  `setConfigMultivarInFile` instead, under `<file>.lock` as config.c does.
- Ref batches and `compareAndSwap` use `.lock` files and rename, exclusive across processes when
  the FilesApi has `createExclusive`, and otherwise only among writers sharing one FilesApi.
  Every rewrite of `packed-refs` (batches, `packRefs` / `optimize` and so gc, `remove`, and the
  functions `writePackedRefs`, `addPackedRef`, `removePackedRef`, `packRefs`) takes
  `packed-refs.lock` the same way and decides on a copy re-read under it, so none of them writes
  back a `packed-refs` that drops a concurrent batch or a native `git pack-refs` /
  `git update-ref -d`. Batches, `packRefs`, `set`, `setSymbolic` and `remove` also lock every
  loose ref they change or prune, so between themselves (and native `git`) they lose nothing and
  a deleted ref stays deleted. There is no unlocked ref writer: reflog lines are appended while
  the ref's lock is held (and the locks of HEAD and the symbolic refs that log the update),
  `deleteReflogEntry` rewrites a log under `<ref>.lock` and `logs/<ref>.lock` as `git reflog
  delete` does, and HEAD at init, ORIG_HEAD, MERGE_HEAD, CHERRY_PICK_HEAD, REVERT_HEAD and
  `refs/stash` (the stash) are all written through the store. Only a new linked worktree's
  `worktrees/NAME/HEAD` is written plainly at creation, as `git worktree add` does.

### What will surprise you

- `history.delta.blobs.deltifyBlob()` throws on a git files history: git stores deltas only in
  packs, and `repack()` computes them. `undeltifyBlob()` does nothing (reads resolve deltas).
- `FileGcStrategy.getStats().totalSize` counts loose objects only; pack sizes are not included.
  `FileGcStrategy.deltify()` always returns `0`.
- `FileRawStorage` stores the full `type size\0` header plus content, compressed. Do not wrap it
  in `rawStorageStaging()` for `createGitObjects` (that would compress twice); use
  `filesStagingStore(files, objectsDir)` instead. It is not a general-purpose blob store either,
  unless you pass `compress: false` and your own keys.

### Errors

| Situation | Error |
| --- | --- |
| `FileRawStorage.load()` of a loose object that does not exist (`objects.get()` returns `undefined` instead) | `Key not found: <id>` |
| A pack with a bad header, or a delta whose base is missing | `PackError` |
| `repack()` or `gc()` when a reachable object is missing (a broken repository) | `MissingObjectError`; nothing is deleted |
| `objects.get()` of a packed object whose only copy is corrupt (bad zlib, a delta cycle, a missing base) | `PackError` (a `CorruptObjectError`); with `verify`, content hashing to another id raises `ObjectIdMismatchError` |
| A broken `packed-refs` file | `PackedRefsUnterminatedLineError` / `PackedRefsUnexpectedLineError` (git's `unterminated line in <path>: <line>` / `unexpected line in ...`), `Invalid packed-refs line: <line>`, `Peeled line before ref in packed-refs` |
| A truncated ref file | `Invalid ref content in <name>: too short` |
| `repack()` or `gc()` when a ref cannot be read, is empty or is not an object id | the read error, `Invalid ref <name>: empty file` or `Invalid ref content in <name>: not an object id`; nothing is deleted |
| A symbolic ref loop | `Symbolic ref depth exceeded for <name>` |
| `staging.writeTree()` with conflict stages | `Cannot write tree with unresolved conflicts` |
| Index builder: duplicate entry / stage 0 next to stages 1-3 | `Duplicate entry: <path> stage <n>` / `Invalid stages for <path>: stage 0 cannot coexist with other stages` |

### Dependencies

- `@statewalker/vcs-core`: the store interfaces, `FilesApi`, `GitObjects`,
  `CompositeRawStorage`, packs (`openPackSet`, `listObjects`, `writePack`, `installPack`), and
  `createHistoryFromComponents` / `createGitFilesHistory`.
- `@statewalker/vcs-utils`: zlib `deflate`/`inflate`, object formats and hashing, git path
  encoding, the shared-permission and read-only FilesApi wrappers, URL matching for config
  conditions.
- `@statewalker/vcs-working-tree`: the `Staging`, `Worktree`, `Checkout`, `WorkingCopy`
  interfaces and ignore-rule handling.

## License

MIT

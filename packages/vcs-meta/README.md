# @statewalker/vcs-meta

Structured metadata on commits, change ids, branches, paths and the whole project, stored as ordinary Git trees and commits and exchanged over metadata refs. This is [git-meta](https://git-meta.com/) ([spec v0.1](https://git-meta.com/spec/), [reference CLI](https://github.com/git-meta/git-meta)) on webrun-vcs: what one writes here, the Rust `git meta` CLI reads, and the other way round.

git-meta keeps notes about a repository's history (which model wrote a commit, review comments on a branch, the owners of a directory) outside that history. Each value is a blob in a tree under `refs/meta/local/main`; a metadata remote holds the shared copy at `refs/meta/main`, and clones exchange it with fetch and push like any other ref. Nothing in the project's own commits changes.

```bash
pnpm add @statewalker/vcs-meta
```

Two entry points: `@statewalker/vcs-meta` is the format and exchange workflow over any `History` (vcs-core); `@statewalker/vcs-meta/commands` puts the reference CLI's commands on a vcs-commands `Git` facade. Both are ESM with type declarations and use only portable APIs (no `node:*` imports), so they run in browsers and on servers over any webrun-vcs store.

## The format API

Read the local metadata ref into a `MetaState`, edit it, and commit it back:

```typescript
import { createMemoryHistory } from "@statewalker/vcs-core";
import {
  getMetaValues,
  metaRefNames,
  parseMetaTarget,
  pushMetaList,
  readMetaRef,
  serializeMeta,
  setMetaString,
} from "@statewalker/vcs-meta";

const history = createMemoryHistory();
const { local } = metaRefNames(); // "refs/meta/local/main"
const commitTarget = "commit:13a7d29cde8f8557b54fd6474f547a56822180ae";

const { commit, state } = await readMetaRef(history, local);
setMetaString(state, parseMetaTarget(commitTarget), "agent:model", "claude-4.6");
pushMetaList(state, parseMetaTarget("branch:main"), "review:comments", "looks good", {
  email: "ann@example.com",
  now: Date.now(),
});
await serializeMeta(history, {
  ref: local,
  state,
  expected: commit, // compared and swapped: MetaRefConflictError if the ref moved
  changes: [
    { op: "A", target: commitTarget, key: "agent:model" },
    { op: "A", target: "branch:main", key: "review:comments" },
  ],
  who: { name: "Ann", email: "ann@example.com" },
  now: Date.now(),
});

const reread = await readMetaRef(history, local);
getMetaValues(reread.state, parseMetaTarget("branch:main"));
// [{ key: "review:comments", value: { type: "list", entries: [{ name: "<ms>-39d27", value: "looks good" }] } }]
```

`changes` becomes the commit message's `A`/`M`/`D` lines, which the reference CLI's `pull` reads to index history, so list every key the commit adds, changes or removes.

## The model

Every piece of metadata is a tuple `(target, key, value)`.

- **Targets**: `commit:<sha>`, `change-id:<id>`, `branch:<name>`, `path:<dir/file>`, `project`. `parseMetaTarget` takes the reference CLI's syntax (only the first colon splits, values of fewer than three bytes are refused); resolving an abbreviated commit id is the caller's job.
- **Keys** are colon-namespaced (`agent:claude:session-id`). `validateMetaKey` refuses empty segments, `.`, `..`, `/`, NUL, and segments starting with `__`.
- **Values** are a `string`, an ordered `list` of entries (named `<timestamp-ms>-<5 hex of SHA-1(value)>`), or an unordered `set` of members (named by the member's git blob id).
- **Tombstones** record deletions explicitly: a whole-key tombstone, a set member tombstone, a list entry tombstone. A missing entry never means deleted.

`MetaState` holds the values and tombstones an exchange tree describes. The edit functions change a state as the reference CLI's commands do: `setMetaString(state, target, key, value)`, `removeMetaKey(state, target, key, ctx)` (false for a key not set), `pushMetaList(state, target, key, value | values, ctx)` (a string becomes a list), `popMetaList(state, target, key, value)`, `removeMetaListEntry(state, target, key, index, ctx)`, `addMetaSetMember(state, target, key, member)` and `removeMetaSetMember(state, target, key, member)`, where `ctx` is a `MetaEditContext` (`{ email, now }`, milliseconds). `getMetaValues(state, target, key?)` selects keys as `git meta get` does and `plainMetaValue` turns a value into a string or an array of strings. A malformed target or key throws `MetaFormatError`, an edit of a key of another type (or a missing list) `MetaEditError`.

## Trees and refs

`readMetaTree` parses a tree into a `MetaState`; `writeMetaTree` writes a whole tree from one; `updateMetaTree` rewrites only the subtrees of the targets that changed and keeps everything else (the reference CLI's incremental serialize, which keeps a starter `README.md` too).

| Function | What it does |
|---|---|
| `readMetaRef(history, ref)` | The ref's `commit`, `tree` and `state` (an empty state when the ref is absent) |
| `metaRefNames(ns = "meta")` | `refs/<ns>/local/main`, `refs/<ns>/main` (exchanged), `refs/<ns>/remotes/main` (tracking) |
| `serializeMeta` | Commits a state onto a ref: `git-meta: serialize (<n> changes)` with `A`/`M`/`D` lines, nothing when the tree is unchanged |
| `materializeMeta` | Takes a fetched head: fast-forward, or a three-way (two-way without a common ancestor) merge committed as `materialize` with parents local and remote |
| `rebaseMetaOnRemote` | Rewrites the local commit as one commit on top of the remote head before a push |
| `threeWayMergeMeta`, `twoWayMergeMeta` | The merge rules on states |

There is no local index (the reference CLI keeps `.git/git-meta.sqlite`): the tree on `refs/<ns>/local/main` is the local state.

## Commands

`@statewalker/vcs-meta/commands` puts the reference CLI's commands on a webrun-vcs `Git` facade. Each edit reads `refs/<ns>/local/main`, applies the change and commits it at once; `push`, `pull` and `sync` exchange `refs/<ns>/main` with a metadata remote through the facade's fetch and push, so any transport webrun-vcs speaks works (smart HTTP, git://, local paths, MessagePort duplexes).

On Node, open the repository with `@statewalker/vcs-store-files` and `@statewalker/vcs-utils-node` (as vcs-commands' README shows), then hand its `Git` to `gitMeta`:

```typescript
import { Git } from "@statewalker/vcs-commands";
import { gitMeta } from "@statewalker/vcs-meta/commands";
import { openRepositoryFromEnvironment } from "@statewalker/vcs-store-files";
import { createNodeFilesApi, createNodeGitHostEnvironment } from "@statewalker/vcs-utils-node/files";

const files = createNodeFilesApi({ rootDir: "/" });
const environment = createNodeGitHostEnvironment();
const { worktrees } = await openRepositoryFromEnvironment({ files, cwd: process.cwd(), environment });
const git = Git.fromWorkingCopy(await worktrees.openCurrent());

const meta = gitMeta(git); // identity from user.name/user.email, namespace from meta.namespace
await meta.remoteAdd("https://example.com/project-meta.git"); // remote "meta"
await meta.set("commit:HEAD", "agent:model", "claude-4.6");
await meta.listPush("path:src/metrics", "review:comments", "needs a test");
await meta.setAdd("project", "owners", "alice@example.com");
await meta.push(); // the first exchange with an empty metadata remote
await meta.sync(); // later: pull, then push
console.log(await meta.get("commit:HEAD")); // [{ key: "agent:model", value: "claude-4.6" }]
```

`pull` and `sync` fetch `refs/<ns>/main`, so while the remote has none they refuse with a `MetaCommandError` carrying the reference CLI's message (`git command failed: git fetch failed: fatal: couldn't find remote ref refs/meta/main`), as `git meta pull` and `git meta sync` do: the first clone to publish metadata pushes. `gitMeta(git, options)` takes `MetaCommandsOptions`: `namespace` (else `meta.namespace`, else `meta`), `who` (a `MetaIdentity`, else `user.name`/`user.email`), `now` (a clock in milliseconds) and `maxPushAttempts` (5).

| Method | `git meta` |
|---|---|
| `set(target, key, value)`, `get(target, key?)`, `rm(target, key)` | `set`, `get`, `rm` (`get` answers `[{ key, value }]`, lists in order and sets sorted as `string[]`; `rm` answers false for a key not set) |
| `listPush(target, key, value \| values)`, `listPop(target, key, value)`, `listRemove(target, key, index)` | `list:push`, `list:pop`, removal by index |
| `setAdd(target, key, member)`, `setRm(target, key, member)` | `set:add`, `set:rm` |
| `remoteAdd(url, name = "meta")`, `remoteRemove(name)`, `remotes()` | `remote add`, `remote remove`, `remote list` (`remoteRemove` keeps `refs/<ns>/local/*`, which the CLI deletes: here that ref is the local metadata) |
| `pull(remote?)`, `push(remote?)`, `sync(remote?)` | `pull`, `push`, `sync` (`MetaPullResult`, `MetaPushResult`, both for `sync`; the first metadata remote by default) |
| `batch(async (m) => ...)` | the changes one `git meta serialize` commits together |
| `state()`, `resolveTarget(target)`, `namespace()`, `refNames()` | the local `MetaState`, a parsed target with `commit:` revisions resolved, the namespace and its `MetaRefNames` |

Targets are strings in the CLI's syntax or `MetaTarget` objects. A `commit:` target shorter than a full id is resolved as a revision (`commit:HEAD`). Every edit returns the new local commit, or undefined when nothing changed (or inside a `batch`, which commits once at its end):

```typescript
await meta.batch(async (m) => {
  await m.set("project", "owner", "alice");
  await m.rm("project", "old-owner");
});
```

`push` follows the CLI's loop: it rewrites the local commit on the last fetched head, pushes, and on a non-fast-forward rejection fetches, merges and tries again (five attempts). Refusals (no metadata remote, nothing to push, a failed push, a pull from a remote without `refs/<ns>/main`) throw `MetaCommandError`.

Not in this first pass: pruning, `deepen`, side remotes and multi-remote routing, auto-sync and hooks, `setup` from `.git-meta`, and the CLI's blobless promisor fetch (`remoteAdd` configures a plain remote; the metadata is fetched whole).

## The reference `git meta` CLI

The two share the metadata refs, the tree layout and the commit messages, so one metadata remote serves both: what `gitMeta(git)` pushes, `git meta pull` shows, and what `git meta push` publishes, `gitMeta(git).pull()` takes. What the two do not share is the CLI's local SQLite index (`.git/git-meta.sqlite`), which this package has no counterpart of; exchange through a metadata remote rather than by running both on one clone. `tests/reference-cli-compat.test.ts` checks exactly this round trip (below).

## Compatibility tests

`tests/reference-cli-compat.test.ts` drives the reference `git meta` CLI and these commands against one shared bare remote: our writes read by the CLI, the CLI's writes read by ours, and concurrent edits converging whichever side pushes first. It runs when `$GIT_META` names the CLI binary; CI's `git-meta oracle` workflow builds the CLI at a pinned commit and runs it.

## Where the reference CLI and the spec disagree

This package follows what the reference CLI (git-meta-lib at `4cdd98c`) does, since that is what interoperates. The spec text says otherwise in these places:

- **Overlapping keys.** The spec's materialization page says "remote wins" for overlapping keys and value-against-tombstone conflicts; its strings page says the default is "ours". The CLI keeps **local**: on a three-way merge a string both sides changed is local's, lists and sets are unions; on a two-way merge (no common ancestor) local's state of a key wins whole, lists and sets included.
- **Whole-key tombstone content.** The spec stores the deleted value (the `__value` blob, or the `__set` tree) at `__tombstones/<key>/__deleted`. The CLI writes a JSON blob `{"timestamp":<ms>,"email":"..."}` and reads only that.
- **List entry tombstones.** The spec writes `<key>/__tombstones/<entry-id>/__deleted` holding the entry. The CLI writes and reads `<key>/__list/__tombstones/<entry-id>` holding the JSON tombstone. `list:pop` writes no tombstone at all (only removing an entry by index does), so a popped entry comes back from a remote that still has it.
- **History shape.** The spec asks for linear history. The CLI's materialize writes a local merge commit with two parents; the push then rewrites it as one commit on the remote head, so the pushed history stays linear.
- **Removals across commits.** The CLI's `pull` indexes history: every key a non-tip commit's message adds (`A`/`M` lines) is recorded as recoverable ("promised") unless the local store already has it, and `D` lines are skipped. So a key set in one serialize commit and removed in a later one shows again in a fresh clone of the CLI, whoever wrote the commits. Each command here commits on its own, so group a set and its removal with `batch` when the CLI will read them.
- **Tracking ref.** The primary metadata remote is fetched into `refs/<ns>/remotes/main`; only "side" remotes get `refs/<ns>/remotes/<name>/main`.

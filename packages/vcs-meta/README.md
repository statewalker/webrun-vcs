# @statewalker/vcs-meta

Structured metadata on commits, change ids, branches, paths and the whole project, stored as ordinary Git trees and commits and exchanged over metadata refs. This is [git-meta](https://git-meta.com/) ([spec v0.1](https://git-meta.com/spec/), [reference CLI](https://github.com/git-meta/git-meta)) on webrun-vcs: what one writes here, the Rust `git meta` CLI reads, and the other way round.

```typescript
import { createMemoryHistory } from "@statewalker/vcs-core";
import {
  metaRefNames,
  parseMetaTarget,
  pushMetaList,
  readMetaRef,
  serializeMeta,
  setMetaString,
} from "@statewalker/vcs-meta";

const history = createMemoryHistory();
const { local } = metaRefNames(); // "refs/meta/local/main"

const { commit, state } = await readMetaRef(history, local);
setMetaString(state, parseMetaTarget("commit:13a7d29cde8f8557b54fd6474f547a56822180ae"), "agent:model", "claude-4.6");
pushMetaList(state, parseMetaTarget("branch:main"), "review:comments", "looks good", {
  email: "ann@example.com",
  now: Date.now(),
});
await serializeMeta(history, {
  ref: local,
  state,
  expected: commit,
  changes: [{ op: "A", target: "branch:main", key: "review:comments" }],
  who: { name: "Ann", email: "ann@example.com" },
  now: Date.now(),
});
```

The package uses only portable APIs (no `node:*` imports), so it runs in browsers and on servers over any webrun-vcs store.

## The model

Every piece of metadata is a tuple `(target, key, value)`.

- **Targets**: `commit:<sha>`, `change-id:<id>`, `branch:<name>`, `path:<dir/file>`, `project`. `parseMetaTarget` takes the reference CLI's syntax (only the first colon splits, values of fewer than three bytes are refused); resolving an abbreviated commit id is the caller's job.
- **Keys** are colon-namespaced (`agent:claude:session-id`). `validateMetaKey` refuses empty segments, `.`, `..`, `/`, NUL, and segments starting with `__`.
- **Values** are a `string`, an ordered `list` of entries (named `<timestamp-ms>-<5 hex of SHA-1(value)>`), or an unordered `set` of members (named by the member's git blob id).
- **Tombstones** record deletions explicitly: a whole-key tombstone, a set member tombstone, a list entry tombstone. A missing entry never means deleted.

`MetaState` holds the values and tombstones an exchange tree describes. The edit functions (`setMetaString`, `removeMetaKey`, `pushMetaList`, `popMetaList`, `removeMetaListEntry`, `addMetaSetMember`, `removeMetaSetMember`) change a state as the reference CLI's commands do; `getMetaValues` selects keys as `git meta get` does.

## Trees and refs

`readMetaTree` parses a tree into a `MetaState`; `writeMetaTree` writes a whole tree from one; `updateMetaTree` rewrites only the subtrees of the targets that changed and keeps everything else (the reference CLI's incremental serialize, which keeps a starter `README.md` too).

| Function | What it does |
|---|---|
| `metaRefNames(ns)` | `refs/<ns>/local/main`, `refs/<ns>/main` (exchanged), `refs/<ns>/remotes/main` (tracking) |
| `serializeMeta` | Commits a state onto a ref: `git-meta: serialize (<n> changes)` with `A`/`M`/`D` lines, nothing when the tree is unchanged |
| `materializeMeta` | Takes a fetched head: fast-forward, or a three-way (two-way without a common ancestor) merge committed as `materialize` with parents local and remote |
| `rebaseMetaOnRemote` | Rewrites the local commit as one commit on top of the remote head before a push |
| `threeWayMergeMeta`, `twoWayMergeMeta` | The merge rules on states |

There is no local index (the reference CLI keeps `.git/git-meta.sqlite`): the tree on `refs/<ns>/local/main` is the local state.

## Commands

`@statewalker/vcs-meta/commands` puts the reference CLI's commands on a webrun-vcs `Git` facade. Each edit reads `refs/<ns>/local/main`, applies the change and commits it at once; `push`, `pull` and `sync` exchange `refs/<ns>/main` with a metadata remote through the facade's fetch and push, so any transport webrun-vcs speaks works (smart HTTP, git://, local paths, MessagePort duplexes).

```typescript
import { Git } from "@statewalker/vcs-commands";
import { gitMeta } from "@statewalker/vcs-meta/commands";

const meta = gitMeta(git); // identity from user.name/user.email, namespace from meta.namespace
await meta.remoteAdd("https://example.com/project-meta.git"); // remote "meta"
await meta.set("commit:HEAD", "agent:model", "claude-4.6");
await meta.listPush("path:src/metrics", "review:comments", "needs a test");
await meta.setAdd("project", "owners", "alice@example.com");
await meta.sync(); // pull, then push
console.log(await meta.get("commit:HEAD")); // [{ key: "agent:model", value: "claude-4.6" }]
```

| Method | `git meta` |
|---|---|
| `set`, `get`, `rm` | `set`, `get`, `rm` |
| `listPush`, `listPop`, `listRemove` | `list:push`, `list:pop`, removal by index |
| `setAdd`, `setRm` | `set:add`, `set:rm` |
| `remoteAdd`, `remoteRemove`, `remotes` | `remote add`, `remote remove`, `remote list` (`remoteRemove` keeps `refs/<ns>/local/*`, which the CLI deletes: here that ref is the local metadata) |
| `pull`, `push`, `sync` | `pull`, `push`, `sync` |
| `batch(async (m) => ...)` | the changes one `git meta serialize` commits together |

`push` follows the CLI's loop: it rewrites the local commit on the last fetched head, pushes, and on a non-fast-forward rejection fetches, merges and tries again (five attempts). A `commit:` target shorter than a full id is resolved as a revision (`commit:HEAD`).

Not in this first pass: pruning, `deepen`, side remotes and multi-remote routing, auto-sync and hooks, `setup` from `.git-meta`, and the CLI's blobless promisor fetch (`remoteAdd` configures a plain remote; the metadata is fetched whole).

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

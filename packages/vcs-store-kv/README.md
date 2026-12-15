# @statewalker/vcs-store-kv

StateWalker VCS stores (Git objects, refs, staging area, raw and delta binary storage) on top of
any key-value store. You supply a small `KVStore` adapter for your backend; this package does the
key layout and serialization. A `Map`-backed `MemoryKVAdapter` is included.

## Why it exists

Many places where a repository has to live offer only a key-value API: IndexedDB in the browser,
LevelDB or Redis on a server, an embedded KV in a worker. Writing a full set of VCS stores for each
of them would repeat the same Git logic many times. Here the Git side is written once against an
eight-method `KVStore` interface, and each backend only has to implement that interface.

## How to use

```bash
pnpm add @statewalker/vcs-store-kv
```

No peer dependencies. Runs in the browser, Node and workers; the environment is whatever your
adapter needs.

| Entry point | Gives |
| --- | --- |
| `@statewalker/vcs-store-kv` | Everything listed below |

| Export | What it is |
| --- | --- |
| `KVStore` (type) | The adapter contract: `get`, `set`, `delete`, `has`, `list(prefix)`, `getMany`, `setMany`, `compareAndSwap`, optional `close`. |
| `MemoryKVAdapter` | `Map`-backed `KVStore`. Copies values in and out. `close()` clears it. |
| `createKvObjectStores({ kv, prefix? })` | `{ objects, blobs, trees, commits, tags }` with **Git-compatible SHA-1 ids**, stored through a `KvRawStore`. |
| `KVRefStore` | `Refs` on a `KVStore`: direct and symbolic refs, atomic batches. All refs live in one root value, so every write is one `compareAndSwap`. Reflogs under `reflog:<name>`. |
| `CorruptRefRootError` | Thrown when the refs root is not a JSON object of strings. |
| `KVStaging` | `Staging` (the index) on a `KVStore`; an edit writes only the entries that change, and `writeTree` stores only the trees on paths edited since its last call. `addWriteListener` tells each `write()` with the paths changed since the last one (`IndexWrite`), which a working copy's `index-changed` events use. |
| `KvGcStrategy(kv, { prefix?, staging? })` | `GcStrategy` for objects stored by `createKvObjectStores` (same `prefix`, default `objects:`): `prune()` removes each unreachable object's keys, chunks included; `getStats()` counts objects and their sizes; `compact()`/`deltify()` do nothing. The entries of `staging` are gc roots, so a staged blob no commit holds yet survives gc. |
| `KvRawStore`, `createKvRawStore(kv, prefix?)` | `RawStorage` (key to bytes) on a `KVStore`. |
| `KvDeltaStore`, `createKvDeltaStore(kv, prefix?)` | `DeltaStore` on a `KVStore`. |
| `KvBinStore`, `createKvBinStore(kv, rawPrefix?, deltaPrefix?)` | `BinStore` combining the two above. |
| `uint8ArrayEquals(a, b)` | Byte comparison helper for adapters implementing `compareAndSwap`. |
| `createGitObjects`, `GitObjects`, `createBlobs`, `createTrees`, `createCommits`, `createTags` | Re-exported from `@statewalker/vcs-core`. |

## Examples

### A repository in a key-value store

```ts
import { FileMode } from "@statewalker/vcs-core";
import {
  createKvObjectStores,
  KVRefStore,
  KVStaging,
  MemoryKVAdapter,
} from "@statewalker/vcs-store-kv";

const kv = new MemoryKVAdapter();
const stores = createKvObjectStores({ kv });
const staging = new KVStaging(kv);
const refs = new KVRefStore(kv);

const blobId = await stores.blobs.store([new TextEncoder().encode("hello\n")]);
await staging.setEntry({ path: "README.md", mode: FileMode.REGULAR_FILE, objectId: blobId });
const treeId = await staging.writeTree(stores.trees);

const who = { name: "Ada", email: "ada@example.com", timestamp: 1700000000, tzOffset: "+0000" };
const commitId = await stores.commits.store({
  tree: treeId,
  parents: [],
  author: who,
  committer: who,
  message: "init\n",
});

await refs.set("refs/heads/main", commitId);
await refs.setSymbolic("HEAD", "refs/heads/main");
await refs.resolve("HEAD"); // { name: "refs/heads/main", objectId: commitId, ... }

// Optimistic update of a branch
const result = await refs.compareAndSwap("refs/heads/main", commitId, commitId);
// { success: true, previousValue: commitId }
```

After this the adapter holds keys like:

```
objects::raw:ce013625...      objects::size:ce013625...   (blob)
objects::raw:853694aa...      objects::size:853694aa...   (tree)
objects::raw:8b459a2e...      objects::size:8b459a2e...   (commit)
staging:README.md<NUL>0
ref:root
```

`ref:root` holds every ref as one JSON object in git's name order, `{ "HEAD": "ref: refs/heads/main", "refs/heads/main": "<id>", ":seq": "2" }`. `:seq` counts the root's writes (git ref names cannot contain `:`, so it never names a ref). A KV store offers compare-and-swap on one key only, so this is how a batch of ref updates (`refs.batch([...])`) applies all-or-nothing: the store reads the root, checks the batch against it, and writes it back only if the root still holds the bytes it read, re-reading and re-checking after a lost race. The cost is one rewrite of the root per write, and one parse of it per read when it has changed since the last read (the decoded root is cached while its bytes stay the same): 10,000 refs take about 760 KB, about 18 ms per write and 8 ms per read after a change. A root that is not a JSON object of strings is refused with `CorruptRefRootError` and never overwritten. A store written in the earlier layout (one `ref:<name>` key per ref) is refused with an error rather than shown empty.

Reflogs live outside the root, one key per ref under `reflog:<name>`: `{ "dropped": 0, "lines": [{ "seq": 1, "oldId": "...", "newId": "...", "ident": "...", "message": "..." }] }`. Each log is written after the batch commits, with its own compare-and-swap, so a log can briefly lag its ref; a failed or broken log write is skipped and never fails the committed batch. Every line carries the `:seq` its batch committed with and is kept in that order, so two batches that write their lines in the opposite order still log in commit order. Deleting a ref marks its log as dropped at that `seq`: lines of earlier batches go, a late line from one of them is ignored, and a ref recreated afterwards logs anew. Each line rewrites the ref's whole log.

### Garbage collection

```ts
import { createHistoryFromComponents, GcOrchestrator } from "@statewalker/vcs-core";
import { KvGcStrategy } from "@statewalker/vcs-store-kv";

const history = createHistoryFromComponents({ objects: stores.objects, refs });
const strategy = new KvGcStrategy(kv, { staging });
await new GcOrchestrator(history, strategy).run();
// { prunedObjects, reachableObjects, removedTemporaries, ... }
```

Every ref, HEAD, the reflogs and the staging's entries (all stages) are roots; the other objects
under the `objects:` prefix are removed. Chunks of interrupted writes are swept on the way
(`history.objects.sweepStale`).

### Writing an adapter

Implement `KVStore`. `compareAndSwap` must be atomic in your backend; `KVRefStore` relies on it for every ref write.
A sketch for IndexedDB, with one object store whose keys are the strings above:

```ts
import { type KVStore, uint8ArrayEquals } from "@statewalker/vcs-store-kv";

const req = <T>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

export class IdbKVAdapter implements KVStore {
  constructor(private db: IDBDatabase, private name = "vcs") {}

  private os(mode: IDBTransactionMode) {
    return this.db.transaction(this.name, mode).objectStore(this.name);
  }
  async get(key: string) {
    return (await req(this.os("readonly").get(key))) as Uint8Array | undefined;
  }
  async set(key: string, value: Uint8Array) {
    await req(this.os("readwrite").put(value, key));
  }
  async delete(key: string) {
    const os = this.os("readwrite");
    const existed = (await req(os.count(key))) > 0;
    await req(os.delete(key));
    return existed;
  }
  async has(key: string) {
    return (await req(this.os("readonly").count(key))) > 0;
  }
  async *list(prefix: string) {
    const range = IDBKeyRange.bound(prefix, `${prefix}￿`);
    for (const key of await req(this.os("readonly").getAllKeys(range))) yield key as string;
  }
  async getMany(keys: string[]) {
    const out = new Map<string, Uint8Array>();
    for (const k of keys) {
      const v = await this.get(k);
      if (v) out.set(k, v);
    }
    return out;
  }
  async setMany(entries: Map<string, Uint8Array>) {
    const os = this.os("readwrite");
    await Promise.all([...entries].map(([k, v]) => req(os.put(v, k))));
  }
  async compareAndSwap(key: string, expected: Uint8Array | undefined, next: Uint8Array) {
    const os = this.os("readwrite"); // get + put in one transaction
    const current = (await req(os.get(key))) as Uint8Array | undefined;
    if (!uint8ArrayEquals(current, expected)) return false;
    await req(os.put(next, key));
    return true;
  }
}
```

### Binary storage with deltas

```ts
import { createKvBinStore, MemoryKVAdapter } from "@statewalker/vcs-store-kv";

const bin = createKvBinStore(new MemoryKVAdapter());
await bin.raw.store("base", (async function* () {
  yield new TextEncoder().encode("hello world");
})());
await bin.raw.size("base"); // 11

const update = bin.delta.startUpdate();
await update.storeDelta({ baseKey: "base", targetKey: "target" }, [
  { type: "start", targetLen: 5 },
  { type: "copy", start: 0, len: 5 },
  { type: "finish", checksum: 0 },
]);
await update.close();
await bin.delta.isDelta("target"); // true
```

## Internals

### Why the adapter contract has eight methods

`get`/`set`/`delete`/`has`/`list(prefix)` are the minimum to store and enumerate objects.
`getMany`/`setMany` let `KvRawStore` write an object's bytes and its size record in one call, so
a backend with batch writes can make that a single operation. `compareAndSwap` is what makes
`KVRefStore.compareAndSwap` safe when two writers move the same branch. Every method is async so
synchronous backends (a `Map`) and asynchronous ones (IndexedDB) fit the same interface.

### Key layout

All stores can share one `KVStore` because each writes under its own prefix:

| Store | Keys |
| --- | --- |
| `createKvObjectStores` (prefix `objects:`) / `KvRawStore` (prefix `raw`) | values up to one chunk: `<prefix>:raw:<key>` (bytes), `<prefix>:size:<key>` (4-byte little-endian length); longer values: `<prefix>:chunk:<token>:<seq>` (chunks) and `<prefix>:manifest:<key>` (JSON `{ size, chunkSize, count, token }`) |
| `KvDeltaStore` (prefix `delta`) | `<prefix>:delta:<targetKey>` (JSON) |
| `KVRefStore` | `ref:root` (every ref, see above), `reflog:<name>`, and `shallow:root` (git's `shallow` file: `getShallow`) |
| `KVStaging` | `staging:<path><NUL><stage>`, plus `staging:__meta__` |

The default `objects:` prefix plus the `:` separator yields a double colon (`objects::raw:…`).
`list(prefix)` must be a real prefix scan; `KVStaging`, the raw and delta stores' `keys()` and the old-layout check of `KVRefStore` depend on it.

### Object ids are git's

`createKvObjectStores` serializes objects in Git format and hashes them with SHA-1 through the
same `@statewalker/vcs-core` codecs as the other backends, so its ids match native Git. Paths that
are not UTF-8 (`decodeGitPath`'s escapes) and ref names holding such bytes are written by
`JSON.stringify` as `\udcXX` escapes and read back unchanged.

### Large values are chunked

```typescript
const raw = new KvRawStore(kv, "objects", { chunkSize: 256 * 1024 });
await raw.store(id, stream); // writes each 256 KiB chunk as soon as it is full
for await (const chunk of raw.load(id, { start: 1_000_000 })) send(chunk); // one chunk at a time
```

A value up to one chunk (256 KiB by default) is one entry, as before. A longer one is written
chunk by chunk while it streams in, under a fresh token, and published by writing its manifest
last; a stream that fails removes the chunks it wrote. A process that dies mid-write, or two
concurrent stores of the same key (the manifest written first is replaced and its chunks are never
dropped), leaves chunks that no manifest references. `sweepStale({ olderThanMs })` removes those
once older than `olderThanMs` (the token records when its write started), never the chunks of a
write running in this process; `GcOrchestrator` calls it through `rawStorageStaging`.

Overwrites are last writer wins, and a reader streaming a value while it is overwritten or removed
may fail with `Missing chunk`. Git objects never meet this: `rawStorageStaging` keeps an id that is
already stored instead of writing it again. `load()` reads only the chunks a range touches,
one at a time, so neither a write nor a read holds a whole object. `move(from, to)` renames a
value by moving its manifest (its chunks stay where they are), which is what lets
`rawStorageStaging` stream a git object into a temporary key and rename it to its id. Values
written by older versions, always one entry, read unchanged.

### What breaks

| Situation | Symptom |
| --- | --- |
| `KvRawStore.load()` of a missing key | throws `Key not found: <key>` |
| `KvRawStore.size()` of a missing key | returns `-1` |
| A symbolic ref chain deeper than 100 | `Symbolic ref chain too deep (> 100)` |
| A nested annotated tag chain deeper than 100 with `getTarget(id, true)` | `Tag chain too deep (> 100)` |
| `refs.compareAndSwap(name, expected, next)` | a one-command `batch`: on a symbolic ref such as `HEAD` it checks and moves the branch the ref points to |
| `refs.compareAndSwap` with a stale `expected` | `{ success: false, previousValue: <current>, errorMessage: "<name>: mismatch" }` |
| `KVStaging.writeTree()` with conflict stages | `Cannot write tree with unresolved conflicts` |
| `KVStaging.resolveConflict()` with no entry at the chosen stage | `No entry at stage <n> for path: <path>` |
| Index builder `add()` without a mode / duplicate entry / stage 0 next to stages 1-3 | `FileMode not set for path <path>` / `Duplicate entry: <path> stage <n>` / `Invalid stages for <path>: stage 0 cannot coexist with other stages` |
| `storeDelta()` on an update after its `close()` | `Update already closed` |

### Dependencies

- `@statewalker/vcs-core`: store interfaces, Git object codecs and the Git object stores behind
  `createKvObjectStores`.
- `@statewalker/vcs-working-tree`: the `Staging` interface and merge-stage constants.
- `@statewalker/vcs-utils`: the `Delta` type.

## License

MIT

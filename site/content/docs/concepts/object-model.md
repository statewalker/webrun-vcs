---
title: "The object model"
description: "Git's four object types, the loose object format, why an object's id is the SHA-1 of its bytes, and how packs hold many objects with deltas, as StateWalker VCS implements them."
---

[Concepts](/docs/concepts/) · run it: [Object model example](/examples/object-model/)

A repository's history is a set of immutable objects, each named by a hash of its bytes. `vcs-core`
stores and reads them exactly as git does, so the ids it computes are the ids git computes and the
bytes it writes are bytes git can read. The [object model example](/examples/object-model/) stores a
blob, a tree and a commit in your tab and checks each id against the bytes.

## Four kinds of object, linked by id

- **blob**: the content of one file, nothing else (no name, no mode).
- **tree**: a directory: entries of a mode, a name and an id. The modes are `FileMode.TREE` (a
  subdirectory), `REGULAR_FILE`, `EXECUTABLE_FILE`, `SYMLINK` and `GITLINK` (a submodule's commit).
- **commit**: a tree id, the parent commit ids (none for the first commit, two or more for a merge),
  author, committer and a message.
- **tag**: an annotated tag: the id and type of the object it names, a tag name, a tagger and a
  message.

```ts title="a blob, a tree, a commit"
import { createMemoryHistory, FileMode } from "@statewalker/vcs-core";

const history = createMemoryHistory();
await history.initialize();

const blob = await history.blobs.store([new TextEncoder().encode("hello\n")]);
const tree = await history.trees.store([{ mode: FileMode.REGULAR_FILE, name: "hello.txt", id: blob }]);
const who = { name: "Ada", email: "ada@example.com", timestamp: 1700000000, tzOffset: "+0000" };
const commit = await history.commits.store({ tree, parents: [], author: who, committer: who, message: "Say hello\n" });
```

Because a commit names its tree and its parents by id, the id of the newest commit fixes the whole
history below it: change one byte of an old file and every id above it changes. `history.blobs`,
`trees`, `commits` and `tags` are the typed stores; `load` returns `undefined` both for a missing id and
for an id of another type (asking `commits` for a blob's id, say;
[vcs-core reference](/docs/packages/vcs-core/)).

## Trees can be changed and compared without a checkout

Because a tree names its subtrees by id, a change to one file stores new trees only along that
file's path, and two trees with the same id are equal without being read. vcs-core builds on that
for code that works on stored trees directly, with no index and no worktree:

```ts title="edit a tree, then list what changed"
import { diffTrees, editTree, FileMode } from "@statewalker/vcs-core";

const readme = await history.blobs.store([new TextEncoder().encode("# Hello\n")]);
const next = await editTree(history.trees, tree, [
  { path: "docs/README.md", mode: FileMode.REGULAR_FILE, id: readme },
  { path: "hello.txt", remove: true },
]);

for await (const change of diffTrees(history.trees, tree, next)) {
  console.log(change.old ? (change.new ? "M" : "D") : "A", change.path); // A docs/README.md, D hello.txt
}
```

- `editTree(trees, base, edits)` gives the tree native git writes after the same edits through an
  index (`read-tree`, `update-index --index-info`, `write-tree`): later edits win, a directory left
  empty goes, and a removal with `recursive: true` takes a whole directory (`git rm -r --cached`).
- `diffTrees(trees, a, b)` yields the pairs `git diff-tree -r a b` prints, in its order, lazily: it
  skips equal subtrees by id, and stopping the loop stops the reads.
- `createOverlayTreeFilesApi(history, { tree })` is a `FilesApi` over a tree whose writes, moves and
  removals stay in memory until `commit()` stores them with `editTree` and returns the new tree id
  (the tree `git add -A && git write-tree` gives after the same changes in a checkout).
- `history.blobs.read(id, { start, length })` reads a byte range of a blob, packed or loose, without
  inflating the rest (`readBlobRange` falls back to a whole read for a store without `read`).

## An object is "type size\0content", compressed with zlib

Every object is stored as one byte string: the type, a space, the content's length in decimal, a NUL
byte, then the content. That string, compressed with zlib, is a git loose object, the file under
`.git/objects/<2 hex>/<38 hex>`.

```text title="a loose object"
"blob 6\0hello\n"                      the bytes that are hashed and stored
SHA-1 of those bytes = ce013625030ba8dba906f756967f9e9ca394464a   (the id)
zlib(those bytes)    → .git/objects/ce/013625030ba8dba906f756967f9e9ca394464a
```

All the typed stores go through one kernel, `GitObjects`, which adds the header, computes the id and
compresses; it never parses commits or trees, so bytes git produced keep their id even when they
carry headers the commit parser does not model.

```text title="where the format lives"
History            blobs · trees · commits · tags · refs   (typed, parsed)
  └─ GitObjects    "<type> <size>\0<content>", SHA-1 (or SHA-256) over the whole, zlib
       └─ store    bytes by id (loose files, packs, rows, keys…)
```

The size comes first in the hashed bytes, so a write needs it before the content. When a caller does
not know it (a download of unknown length), the kernel keeps up to 1 MiB in memory and spools
anything longer to the store's temporary storage, then reads it again. Content always flows as
`AsyncIterable<Uint8Array>`, so a large file is never held whole.

## An id is the SHA-1 of those bytes

The id is the SHA-1 of the uncompressed header-and-content string, as 40 lowercase hex digits. That
is why `printf 'hello\n' | git hash-object --stdin` prints `ce013625…` and why the example can check
its work with nothing but the browser's `DecompressionStream` and Web Crypto: inflate the stored
bytes, hash them, compare with the id. An object received with its id (`putRaw`) is refused unless
its bytes hash to that id (an id already stored is not written again). SHA-1 ids are computed with
git's collision detection (sha1dc), so a SHAttered-style object is refused as git refuses it.

A SHA-256 repository (`git init --object-format=sha256`) works the same way with 64-digit ids:
`createMemoryHistory({ objectFormat: SHA256_OBJECT_FORMAT })` (the format from
`@statewalker/vcs-utils`) or a SHA-256 `.git` directory opened by `vcs-store-files`, which also
keeps git's SHA-1/SHA-256 translation table (`extensions.compatObjectFormat`).

## Packs hold many objects, some as deltas

Loose objects are one file each. For transfer and for compact storage, git puts many objects in one
**pack**: a 12-byte header with the object count, the entries, and a SHA-1 trailer, with an `.idx`
beside it to find an entry by id. An entry is a whole object or a **delta** against another object:
an OFS delta names its base by its offset in the same pack, a REF delta by id.

- `listObjects` + `writePack` are git's `rev-list --objects` piped into `pack-objects`: what the
  receiver lacks, streamed as a pack, reusing stored entries and, optionally, searching for deltas
  in git's window.
- `importPack` keeps a received pack of 100 objects or more as a pack (git's `transfer.unpackLimit`)
  and unpacks smaller ones into loose objects; stores without packs (memory, KV, SQL) unpack
  everything.
- `installPack` is `git index-pack --stdin --fix-thin`: it completes a thin pack from the
  repository's objects and writes an `.idx` byte-identical to git's.
- `openPackSet` reads a pack directory, validating every `.idx` and skipping a corrupt pack instead
  of failing the repository.

Packs are how objects travel over [the transport](/docs/concepts/transport/#a-fetch-negotiates-then-receives-one-pack), and the
`.git` backend reads them before loose objects ([storage](/docs/concepts/storage/#the-git-directory-is-the-one-git-writes)), with
the files git keeps beside them: `.rev` reverse indexes, bitmaps, multi-pack-indexes and
commit-graphs.

## Where to go next

- [Branches, refs and merging](/docs/concepts/branches-and-merging/): names for commits, and how two
  lines of history join.
- [Storage and the .git layout](/docs/concepts/storage/): where these bytes go.
- The [vcs-core reference](/docs/packages/vcs-core/): the kernel, packs, GC and the error messages.

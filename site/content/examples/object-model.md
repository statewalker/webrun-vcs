---
title: Git's bytes, checked by the browser
description: A blob, a tree and a commit, inflated and hashed by the browser itself.
---

A blob, a tree holding it, and a commit of that tree: git's object model. Each object is
serialized as git keeps it in `.git/objects`, the zlib of `<type> <size>\0<content>`. This page
undoes the zlib with the browser's own `DecompressionStream` and hashes the result with Web
Crypto: when the SHA-1 equals the object's id, the bytes are git's bytes. The checks use the
browser's zlib and SHA-1, not the library's.

```js cell hidden
import { createMemoryHistoryWithOperations, FileMode } from "@statewalker/vcs-core";
import { checkLooseObjects } from "@site/lib/objects.ts";
```

```js cell echo run
const history = createMemoryHistoryWithOperations();
await history.initialize();

const blob = await history.blobs.store([new TextEncoder().encode("hello\n")]);
const tree = await history.trees.store([
  { mode: FileMode.REGULAR_FILE, name: "hello.txt", id: blob },
]);
const who = { name: "Ada", email: "ada@example.com", timestamp: 1700000000, tzOffset: "+0000" };
const commit = await history.commits.store({
  tree,
  parents: [],
  author: who,
  committer: who,
  message: "Say hello\n",
});
display(Inputs.table([
  { object: "blob", id: blob },
  { object: "tree", id: tree },
  { object: "commit", id: commit },
], { select: false }));
```

Each id is the SHA-1 of the object's bytes. The browser checks them below: it inflates each
loose object and hashes it again.

```js cell echo run
const checks = await checkLooseObjects(history, [
  ["blob", blob],
  ["tree", tree],
  ["commit", commit],
]);
display(Inputs.table(checks, {
  columns: ["label", "path", "stored", "inflated", "ok"],
  header: { stored: "zlib bytes", inflated: "inflated bytes", ok: "SHA-1 = id" },
  format: { ok: (ok) => (ok ? "✓" : "✗") },
  select: false,
}));
```

`printf 'hello\n' | git hash-object --stdin` prints the blob's id too:

```js cell echo run
const gitHashObject = "ce013625030ba8dba906f756967f9e9ca394464a";
const sameAsGit = blob === gitHashObject;
display(html`<p><code>${blob}</code> ${sameAsGit ? "=" : "≠"} <code>${gitHashObject}</code></p>`);
```

The blob's id here is ${blob}: equal to git hash-object's, ${sameAsGit}. The fixed author time
makes the tree and commit ids the same on every run.

The repository's own tutorial covers the object model in more depth:
[apps/examples/03-object-model](../../../apps/examples/03-object-model).

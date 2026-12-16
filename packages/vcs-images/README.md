# @statewalker/vcs-images

App images as git commits. A layer is a root commit whose tree holds the layer's files. An image
is a commit whose parents are its layers and whose tree holds `image.json`. An image composes into
one read-only `PosixFilesApi`, or flattens into one tree. Everything is plain git: native `git`
reads, checks, garbage-collects, bundles and clones it.

```typescript
import { composeImage, writeImage, writeLayer } from "@statewalker/vcs-images";

const me = { name: "Builder", email: "builder@example.com", timestamp: 1700000000, tzOffset: "+0000" };

// the files of each layer, from any FilesApi (whiteouts are empty `.wh.<name>` files)
const runtime = await writeLayer(history, {
  files: runtimeFiles,
  subject: "install the runtime",
  inputsRecord: "command install runtime\nengine lifo 1.4.0",
  engine: "lifo@1.4.0",
  author: me,
});
const app = await writeLayer(history, {
  files: appFiles,
  subject: "copy the app",
  inputsRecord: "command copy app\ninput server.js 77aa",
  engine: "lifo@1.4.0",
  author: me,
});

const image = await writeImage(history, {
  name: "app",
  tag: "1.0",
  layers: [runtime.commit, app.commit], // bottom-up
  config: { entrypoint: ["node", "server.js"], workdir: "/app" },
  author: me,
});

// mount by commit id: the image is checked, then its layers are stacked
const files = await composeImage(history, image.commit);
for await (const chunk of files.read("/server.js")) process(chunk);
```

This is the webrun-vcs part of the ADR
[App images: layers as git commits, composed as read-only FilesApis](https://github.com/statewalker/statewalker-root/blob/main/subjects/ai-harness/adr/2026-12-16-app-images-as-git-layers.md)
(statewalker/statewalker-root#413, #816).

## Layers

`writeLayer(history, options)` stores the files of a FilesApi as a tree, a root commit of that
tree, and the ref `refs/layers/sha256-<hex>`. The tree is the one `git add -A && git write-tree`
gives for the same files. A FilesApi with `lstat` and `readlink` (a `PosixFilesApi`) also gives
executables (100755) and symbolic links (120000). Empty directories are left out, as git stores
none.

The commit message has three paragraphs:

```text
copy the app

command copy app
input server.js 77aa

Layer-Inputs: sha256-<hex>
Layer-Engine: lifo@1.4.0
Layer-Base: <base image commit id>
```

The middle paragraph is the canonical inputs record: the exact text whose SHA-256 is `<hex>`. The
hash covers the record only, never the subject or the trailers, so anyone can check a layer's name
against its record. The record must stay one paragraph that git's trailer parser leaves alone, so
blank lines, a final newline, carriage returns and lines starting with `---` or `#` are refused
(`LayerError`, reason `bad-inputs-record`). `git interpret-trailers --parse` lists the trailers.
`Layer-Engine` and `Layer-Base` are written only when given.

Names starting with `.wh.` are reserved for OCI whiteouts. Each must be an empty regular file, or
the layer is refused (`bad-whiteout`):

- `.wh.<name>` hides `<name>` in the layers below.
- `.wh..wh..opq` hides everything the layers below have in its directory.

When the ref already named another commit (the same inputs built again), `writeLayer` moves it and
returns the old commit as `previous`. A different tree means the build did not reproduce. It is
reported, not refused, because tools such as `npm install` are not always deterministic.

`readLayer(history, id)` reads a layer commit back. It refuses a commit with parents, a message
that is not a layer message, and a record that no longer hashes to its `Layer-Inputs` trailer
(`inputs-mismatch`).

## Images

`writeImage(history, options)` stores `image.json`, a tree holding it alone, a commit whose parents
are the layer commits in order, and the ref `refs/images/<name>/<tag>`. Because the layers are
parents, native git keeps them reachable from the image's ref. `git gc`, `git push` and
`git bundle create` carry the whole image.

```json
{
  "schemaVersion": 1,
  "layers": [{ "commit": "<id>", "tree": "<id>", "inputs": "sha256-<hex>" }],
  "config": {
    "entrypoint": ["node", "server.js"],
    "cmd": [],
    "env": { "NODE_ENV": "production" },
    "workdir": "/app",
    "packages": ["wasmer/python@3.12"],
    "mountPath": "/app"
  }
}
```

The bytes are two-space indented JSON with a final newline and the keys in this order, so an
image's tree id depends only on its content.

`readImage(history, id)` takes a commit id (or a ref name, resolved once) and refuses an image
that is not what it says (`ImageError`):

| Reason | When |
|---|---|
| `unknown-schema-version` | `schemaVersion` is not 1 |
| `bad-manifest` | a field of the wrong type, or an unknown field |
| `layers-mismatch` | the manifest's layers are not the commit's parents in order, or a layer records other inputs |
| `tree-mismatch` | a layer commit's tree is not the manifest's |
| `not-an-image` | the tree holds anything besides `image.json` |

Every object is addressed by its hash, so a mounted image cannot change under its commit id.
`mountPath` defaults to `/app`.

## Composing and flattening

`composeImage(history, id)` checks the image with `readImage`, opens `createTreeFilesApi` (vcs-core)
on each layer, and stacks them with webrun-files' `overlay`, which applies OCI's rules:

- an upper layer's file wins;
- `.wh.<name>` hides `<name>` below, and `.wh..wh..opq` hides everything below in its directory;
- a non-directory hides what lower layers hold beneath its path;
- markers never show.

The result is a read-only `PosixFilesApi`. `lstat` and `readlink` answer from the layer that shows
the path, a path beneath a symbolic link is refused with `BeyondSymlinkError`, and every write
rejects with `ReadOnlyFilesError` (`EROFS`). A path reads only the trees on its way, in each layer.

`flattenImage(history, id)` gives one tree: the layers applied bottom-up with the same rules, the
markers dropped, and directories left empty removed. It equals what native git gives for a
worktree where each layer is checked out in turn and each whiteout applied with `rm -rf`, then
`git add -A && git write-tree`. `storeFilesAsTree(history, files)` stores any FilesApi as a tree,
so storing a composed image gives the same tree.

What git trees cannot hold is lost: empty directories, owners, setuid and other mode bits beyond
100644, 100755 and 120000, and extended attributes. A gitlink in a layer shows as an empty
directory in the composed view.

## Stores and object formats

Everything takes the stores of a `History` (`blobs`, `trees`, `commits`, `tags`, `refs`), so it
runs on the files, memory, KV and SQL stores, in SHA-1 and SHA-256 repositories. The inputs hash is
SHA-256 in both. Only Web APIs are used, so it runs in browsers and on servers.

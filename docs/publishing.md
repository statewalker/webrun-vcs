# Installing from npm, Deno and CDNs

## npm

All public `@statewalker/vcs-*` packages are published to npm from CI with
[Changesets](https://github.com/changesets/changesets) and npm provenance. See
[releasing.md](releasing.md) for the flow.

Each package ships built ESM and `.d.ts` files in `dist/` (what `exports` points at) and its
TypeScript sources in `src/`.

### Installing from npm

```bash
pnpm add @statewalker/vcs-core
```

```typescript
import { createMemoryHistory } from "@statewalker/vcs-core";

const history = createMemoryHistory();
await history.initialize();
```

## Deno

Deno can use the npm packages directly:

```typescript
import { createMemoryHistory } from "npm:@statewalker/vcs-core@^0.18";
```

`@statewalker/vcs-utils-node` holds the Node adapters (the Node `FilesApi` from `createNodeFilesApi`,
sockets as `MessagePort`s, the hook runner, the gpg/ssh-keygen signer and verifier, the host
environment built from the process) and needs Node's built-in modules; Deno runs it only with its
Node compatibility layer. Every other package uses web APIs only and runs in Deno, browsers and
workers as it is.

### JSR

Eight packages (`commands`, `core`, `store-kv`, `store-mem`, `store-sql`, `transport`,
`transport-adapters`, `utils`) contain a `jsr.json`. These files are not kept in sync with
`package.json`: they declare version `0.1.0` and some subpaths that do not exist. Nothing
publishes to JSR from this repository.

## CDNs (JSPM, esm.sh)

Packages published to npm are available from npm-backed CDNs without extra steps.

### Import map (JSPM)

The packages import each other, and their own dependencies, by bare name, so an import map must
list all of them. Generate it with JSPM's generator rather than by hand:

```bash
npx jspm install @statewalker/vcs-core
```

It writes `importmap.json` with every package `@statewalker/vcs-core` needs. Put it in a
`<script type="importmap">` before your module:

```html
<script type="module">
  import { createMemoryHistory } from "@statewalker/vcs-core";
</script>
```

### esm.sh

```html
<script type="module">
  import { createMemoryHistory } from "https://esm.sh/@statewalker/vcs-core@0.18";
</script>
```

## Package Overview

| Package | Description | Platforms |
|---------|-------------|-----------|
| `@statewalker/vcs-core` | Git object model, refs, packs, history | npm, CDN |
| `@statewalker/vcs-utils` | Hashing (sha1dc, SHA-256), compression, diff, streams, ports | npm, CDN |
| `@statewalker/vcs-utils-node` | Node.js adapters: files, sockets as MessagePorts, hooks, signing | npm (Node.js only) |
| `@statewalker/vcs-working-tree` | Index, checkout, worktree, status | npm, CDN |
| `@statewalker/vcs-commands` | High-level Git operations | npm, CDN |
| `@statewalker/vcs-transport` | Git protocols (fetch, push, clone) | npm, CDN |
| `@statewalker/vcs-transport-adapters` | Core to transport adapters | npm, CDN |
| `@statewalker/vcs-transport-lfs` | Git LFS batch protocol, basic transfer | npm, CDN |
| `@statewalker/vcs-transport-xet` | Hugging Face Xet reads, webrun-chunks LFS transfer | npm, CDN |
| `@statewalker/vcs-transport-httpeers` | git and Git LFS over an httpeers mesh | npm, CDN |
| `@statewalker/vcs-store-files` | File-backed storage backend | npm, CDN |
| `@statewalker/vcs-store-mem` | In-memory storage backend | npm, CDN |
| `@statewalker/vcs-store-kv` | Key-value storage backend | npm, CDN |
| `@statewalker/vcs-store-sql` | SQL storage backend (peer: `sql.js`) | npm, CDN |
| `@statewalker/vcs-workspace` | File sync and versioning orchestration | npm, CDN |
| `@statewalker/vcs-meta` | git-meta: metadata on commits, branches, paths, exchanged over meta refs | npm, CDN |

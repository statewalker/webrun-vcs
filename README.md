# StateWalker VCS

**Website and documentation: <https://vcs.statewalker.com>**: the guides, the packages' references,
the concepts and live examples that run the packages in the browser.

Git, written in TypeScript against web APIs. It reads and writes git's objects, packs, indexes and
refs byte for byte (SHA-1 and SHA-256, files and reftable ref storage), runs git's porcelain and
plumbing commands with git's output, speaks the fetch and push protocols (v0, v1 and v2 over smart
and dumb HTTP, `git://`, ssh, `ext::` and any `MessagePort`) as a client and as a server, and
handles Git LFS, all without a native `git` binary. The same code runs in browsers, workers and
Node.js: library code uses only web (WinterTC) APIs, and Node appears only in the adapters of
`vcs-utils-node`. Storage is pluggable: memory, a `.git` directory over any `FilesApi`, SQL, or a
key-value store. A separate orchestration package combines it with rclone-style file
synchronisation. [ARCHITECTURE.md](ARCHITECTURE.md) explains how the pieces fit together.

This repository is a pnpm workspace: the library packages under `packages/`, runnable examples,
demos and benchmarks under `apps/`, a documentation site under `docs/`, and the project website
under `site/`, published from `main` to <https://vcs.statewalker.com>.

## Used by the platform

The demos and examples under `apps/` each show one part of the library. To see the whole of it at
work, run the [statewalker-platform](https://github.com/statewalker/statewalker-platform) apps
that use it:

| Platform app | Fragments using webrun-vcs | What it shows |
| --- | --- | --- |
| [Code studio](https://github.com/statewalker/statewalker-platform/tree/main/apps/code-studio) | [`org.statewalker.git`](https://github.com/statewalker/statewalker-platform/tree/main/fragments/org.statewalker.git), [`org.statewalker.file-sync`](https://github.com/statewalker/statewalker-platform/tree/main/fragments/org.statewalker.file-sync) | A project kept in git in the browser (status, diff, commit, log, branches, push and pull on a real `.git`), checkpoints taken before every agent run, and projects synced with peers. |
| [File sync](https://github.com/statewalker/statewalker-platform/tree/main/apps/file-sync) | [`org.statewalker.git`](https://github.com/statewalker/statewalker-platform/tree/main/fragments/org.statewalker.git), [`org.statewalker.file-sync`](https://github.com/statewalker/statewalker-platform/tree/main/fragments/org.statewalker.file-sync) | A folder shared with another peer of an HTTPeers mesh, both copies kept in sync by git push, pull and merge over `vcs-transport-httpeers`. |

The [`org.statewalker.doc-versions`](https://github.com/statewalker/statewalker-platform/tree/main/fragments/org.statewalker.doc-versions)
fragment also uses webrun-vcs, to keep versions of `.docx` and `.odt` documents in a hidden
repository; no platform app includes it yet.

## The shape

```
 vcs-workspace        file sync + versioning, via @statewalker/webrun-files-sync
 vcs-meta             git-meta: metadata trees exchanged over refs/meta/*
      |
 vcs-commands         the Git API
      |
 vcs-store-files / -mem / -sql / -kv          vcs-transport (+ -adapters, -lfs, -xet, -httpeers)
      |                                            |
 vcs-working-tree     index, checkout, worktree, conversion, status
      |
 vcs-core             objects, refs, packs, History; storage over @statewalker/webrun-storage
      |
 vcs-utils            hashing, compression, diff, regex, MessagePort and FilesApi helpers
      ^
 vcs-utils-node       Node adapters: FilesApi, sockets as MessagePorts, hooks, signing
```

The exact edges are in [docs/package-dependencies.md](docs/package-dependencies.md).

### Packages

| Package | What it does | npm |
| --- | --- | --- |
| [`@statewalker/vcs-core`](packages/vcs-core) | Git object model (blobs, trees, commits, tags), refs, pack files, `History`. | [npm](https://www.npmjs.com/package/@statewalker/vcs-core) |
| [`@statewalker/vcs-working-tree`](packages/vcs-working-tree) | Index/staging, checkout, worktree, status, ignore rules, merge/rebase state, `WorkingCopy`. | [npm](https://www.npmjs.com/package/@statewalker/vcs-working-tree) |
| [`@statewalker/vcs-commands`](packages/vcs-commands) | Porcelain `Git` API: add, commit, branch, merge, rebase, stash, fetch, push, clone, ... | [npm](https://www.npmjs.com/package/@statewalker/vcs-commands) |
| [`@statewalker/vcs-transport`](packages/vcs-transport) | Git protocol client and server: smart and dumb HTTP, `git://`, ssh, `ext::`, any duplex or `MessagePort`; git daemon and the served HTTP handler. | [npm](https://www.npmjs.com/package/@statewalker/vcs-transport) |
| [`@statewalker/vcs-transport-adapters`](packages/vcs-transport-adapters) | Connects `History` and storage to the transport's repository interfaces. | [npm](https://www.npmjs.com/package/@statewalker/vcs-transport-adapters) |
| [`@statewalker/vcs-transport-lfs`](packages/vcs-transport-lfs) | Git LFS batch protocol with `basic` whole-object transfer, the `filter=lfs` driver, locks. | [npm](https://www.npmjs.com/package/@statewalker/vcs-transport-lfs) |
| [`@statewalker/vcs-transport-xet`](packages/vcs-transport-xet) | Hugging Face Xet read client (CDC, BLAKE3 hashes, xorbs, shards, reconstruction); `webrun-chunks` LFS transfer at `/webrun-chunks`. | [npm](https://www.npmjs.com/package/@statewalker/vcs-transport-xet) |
| [`@statewalker/vcs-transport-httpeers`](packages/vcs-transport-httpeers) | git smart HTTP and Git LFS between the peers of an httpeers mesh. | [npm](https://www.npmjs.com/package/@statewalker/vcs-transport-httpeers) |
| [`@statewalker/vcs-store-files`](packages/vcs-store-files) | Git `.git` layout over a `FilesApi`: files and reftable refs, SHA-256, alternates, linked worktrees, gc and repack. | [npm](https://www.npmjs.com/package/@statewalker/vcs-store-files) |
| [`@statewalker/vcs-store-mem`](packages/vcs-store-mem) | In-memory storage. | [npm](https://www.npmjs.com/package/@statewalker/vcs-store-mem) |
| [`@statewalker/vcs-store-sql`](packages/vcs-store-sql) | SQL storage; sql.js adapter included (peer: `sql.js`). | [npm](https://www.npmjs.com/package/@statewalker/vcs-store-sql) |
| [`@statewalker/vcs-store-kv`](packages/vcs-store-kv) | Storage over a key-value store (IndexedDB, LocalStorage and similar). | [npm](https://www.npmjs.com/package/@statewalker/vcs-store-kv) |
| [`@statewalker/vcs-workspace`](packages/vcs-workspace) | Publish, update, checkpoint and restore: file sync combined with Git history. | [npm](https://www.npmjs.com/package/@statewalker/vcs-workspace) |
| [`@statewalker/vcs-meta`](packages/vcs-meta) | [git-meta](https://git-meta.com/): metadata on commits, change ids, branches, paths and the project, stored as Git trees and exchanged over `refs/meta/*`; `gitMeta(git)` commands interoperate with the reference `git meta` CLI. | [npm](https://www.npmjs.com/package/@statewalker/vcs-meta) |
| [`@statewalker/vcs-utils`](packages/vcs-utils) | SHA-1 (sha1dc) and SHA-256, CRC32, compression, text/binary diff, delta encoding, POSIX regex, streams, `MessagePort` and `FilesApi` helpers. | [npm](https://www.npmjs.com/package/@statewalker/vcs-utils) |
| [`@statewalker/vcs-utils-node`](packages/vcs-utils-node) | Node.js adapters: the Node `FilesApi`, sockets as `MessagePort`s, hook runner, gpg/ssh signer and verifier, host environment. | [npm](https://www.npmjs.com/package/@statewalker/vcs-utils-node) |
| [`@statewalker/vcs-testing`](packages/vcs-testing) | Shared test suites for storage backends. Private. | |
| [`@statewalker/vcs-testing-gitea`](packages/vcs-testing-gitea) | A pinned Gitea started as a test oracle for smart HTTP and LFS. Private. | |
| [`@statewalker/vcs-integration-tests`](packages/vcs-integration-tests) | Cross-package tests built from the example apps. Private. | |

Public packages ship built ESM and `.d.ts` files in `dist/` (what `exports` points at) and their
TypeScript sources in `src/`. Other `@statewalker/*` dependencies (`webrun-files*`,
`webrun-storage`, `webrun-content-store`, `webrun-content-transfer`, `webrun-files-sync`,
`webrun-streams`, `webrun-http-streams`, `webrun-rpc`, `httpeers-*`) come from npm.

### Apps (all private)

| Folder | Contents | Run |
| --- | --- | --- |
| [`apps/examples/`](apps/examples) | Eleven numbered Node.js tutorials, from the object model to delta strategies. | `pnpm --filter @statewalker/vcs-example-01-quick-start start` |
| [`apps/demos/`](apps/demos) | Node.js and browser demos: HTTP server, P2P sync over WebRTC/LiveKit, offline PWA, LFS/xet against HuggingFace. | Node: `start`; browser: `dev` (Vite) |
| [`apps/benchmarks/`](apps/benchmarks) | Delta compression, pack operations, realistic repository workloads. | `pnpm --filter @statewalker/vcs-benchmark-<name> start` |
| [`docs/`](docs) | Repository guides as Markdown (example applications, dependency diagram, publishing, releasing), published through the website. | `pnpm --filter @statewalker/vcs-site dev` |
| [`site/`](site) | The project website: docs, architecture, live examples and a playground running the packages in the browser ([site/README.md](site/README.md)). | `pnpm --filter @statewalker/vcs-site dev` |

See [docs/example-applications.md](docs/example-applications.md) for each app.

Document versioning (DOCX/ODF parts as commits) now lives in statewalker-platform's doc-versions fragment: [statewalker-platform/fragments](https://github.com/statewalker/statewalker-platform/tree/main/fragments).

## How to run it

1. Use Node.js 24 and enable corepack: `corepack enable`. pnpm 10.16.1 is pinned in
   `packageManager`.
2. `pnpm install`
3. `pnpm build`. This builds every workspace member that has a `build` script: the packages
   (rolldown, then `tsc` for declarations), the browser demos (Vite) and the docs site.
4. `pnpm test`: vitest in every package and app that has a `test` script.
5. Run something:
   ```sh
   pnpm --filter @statewalker/vcs-example-01-quick-start start
   ```
   It creates an in-memory repository, makes two commits and prints the log.

A minimal program with the porcelain API:

```typescript
import { Git } from "@statewalker/vcs-commands";
import { createMemoryHistory } from "@statewalker/vcs-core";
import {
  createMemoryCheckout,
  createMemoryGitStaging,
  createMemoryWorkingCopy,
  createMemoryWorktree,
} from "@statewalker/vcs-working-tree";

const history = createMemoryHistory();
await history.initialize();
await history.refs.setSymbolic("HEAD", "refs/heads/main");

const staging = createMemoryGitStaging();
const checkout = createMemoryCheckout({ staging });
const worktree = createMemoryWorktree({ blobs: history.blobs, trees: history.trees });
const git = Git.fromWorkingCopy(createMemoryWorkingCopy({ history, checkout, worktree }));

await worktree.writeContent("README.md", new TextEncoder().encode("# Hello\n"));
await git.add().addFilepattern(".").call();
const commit = await git.commit().setMessage("Initial commit").call();
console.log(commit.id);
```

## Why it is the way it is

- **Git compatibility without Git.** Objects, packs and protocol messages are byte-compatible with
  Git, so repositories written here work with standard Git tools and the other way round. Being
  pure TypeScript is what lets the same code run in a browser tab, a worker and Node.js.
- **History, working tree and commands are separate packages.** `vcs-core` only knows immutable
  objects and refs. Mutable local state (index, checkout, worktree) lives in `vcs-working-tree`.
  Multi-step workflows live in `vcs-commands`. A server that only stores and serves repositories
  needs a backend and `vcs-transport`, not `vcs-commands` (unless it wants git's `uploadpack.*`,
  `receive.*` and hook handling, which `servedRepositoryOf` provides).
- **File sync and versioning do not depend on each other.** File synchronisation
  (`@statewalker/webrun-files-sync`) knows nothing of Git, and the Git packages know nothing of
  sync. Only `vcs-workspace` combines them, so either can be used alone.
- **Storage is a set of small interfaces.** Backends implement object, ref and staging stores;
  pack formats, deltas and object serialization are shared. That is why the same repository logic runs over memory, files,
  SQL and key-value stores.
- **Large files go around the object store.** LFS and xet move large objects through a chunked
  content store with its own ids, keeping them out of packs; the LFS pointer still carries the
  standard whole-file SHA-256.
- **Tests run against sources, consumers against builds.** Each package's `vitest.config.ts`
  aliases sibling packages to their `src/`, so tests never see a stale build. Package `exports`
  point at `dist/`, the same thing npm consumers get.
- Internal dependencies use `workspace:^`. External ones come from the pnpm catalog in
  `pnpm-workspace.yaml` (`catalog:`; peer ranges from the `peers` catalog), so each dependency has
  one version across the workspace.

## What will surprise you

- **Apps and `pnpm typecheck` need a build first.** Package `exports` point at `dist/`. Starting an
  app before `pnpm build` fails with `ERR_MODULE_NOT_FOUND` for a package's `dist/index.js` (Node
  apps) or an unresolved import at dev-server start (browser demos). `tsc` reports
  `TS2307: Cannot find module '@statewalker/vcs-core' or its corresponding type declarations`.
  After changing a package, rebuild it before running apps against it.
- **`pnpm test` does not run the browser end-to-end tests.** `pnpm test:app` runs them (Playwright,
  through turbo, which builds first). Install the browsers once with
  `pnpm --filter @statewalker/vcs-demo-browser-app exec playwright install`.
- **The SQL history keeps commits and tags in columns.** A commit or tag stored from its bytes
  (a received pack) that the columns would rebuild differently (`mergetag`, other extra headers,
  text that is not UTF-8) keeps its bytes in a `raw` column (migration 10); objects stored as
  parsed models, and rows written before migration 10, are rebuilt from the columns. The SQL and
  KV stores are SHA-1 only; use `vcs-store-files` or `vcs-store-mem` for SHA-256.
- **The HuggingFace demos need network access** to `huggingface.co`.
- **`pnpm lint` and `pnpm format` rewrite files.** Use `lint:check` and `format:check` to only
  report.
- **`notes/` is not part of the workspace.** It is a separate Observable Framework app
  (`@statewalker/vcs-notes`), not listed in `pnpm-workspace.yaml`.

## Reference

### Commands

| Command | What it runs |
| --- | --- |
| `pnpm build` | `pnpm -r run build` |
| `pnpm test` | `pnpm -r run test` |
| `pnpm test:changed` / `pnpm test:status` | Test only the packages whose inputs changed since they last passed / show which those are (`scripts/tested.mjs`, records in `.tested/`) |
| `pnpm test:app` | `turbo run test:app` (Playwright app tests) |
| `pnpm t-coverage` | Count the tests ported from git's `t/` per script and family (`scripts/t-coverage.mjs`) |
| `pnpm typecheck` / `pnpm typecheck:tests` | `pnpm -r run typecheck` / the same for each package's tests |
| `pnpm lint` / `pnpm lint:check` / `pnpm lint:fix` | `biome check --write .` / `biome check .` plus the changeset and pack-contents checks / with `--unsafe` fixes |
| `pnpm format` / `pnpm format:check` / `pnpm format:fix` | `biome format --write .` / `biome format .` / `biome check --write --unsafe .` |
| `pnpm deps:check` | List outdated dependencies (`scripts/update-deps.sh --check-only`) |
| `pnpm deps:update` (`:safe`, `:interactive`) | Update the catalog and dependencies; `:safe` also runs tests and build |
| `pnpm changeset` | Add a changeset to choose a package's bump type or changelog text |

One package: `pnpm --filter @statewalker/vcs-core test`.

### CI and releases

CI runs on every pull request and on `main`: frozen install, dependency-reference checks, lint,
format, build, typecheck, tests, and checks that every export target exists, that `dist/` imports
only declared dependencies and that packed manifests contain no `workspace:` or `catalog:`
specifiers. Public packages are published to npm from CI with changesets and npm provenance; see
[docs/releasing.md](docs/releasing.md).

A package is tested only when its inputs changed since it last passed (`scripts/tested.mjs`, records
in `.tested/`). `@statewalker/vcs-commands` runs in four shard jobs of its own, in tiers chosen by the
`commands-select` job: nothing when the change reaches none of its inputs, the related test files on
pull requests and pushes to `main`, and the whole suite on the version pull request, nightly and on a
new git or Node version. To see which of its tests a change reaches:

```sh
node scripts/affected-tests.mjs --package=packages/vcs-commands --changed=packages/vcs-commands/src/commands/request-pull-command.ts
```

Each shard also reports its slowest test files (`scripts/test-durations.mjs`); the `test-durations`
job merges them into one table in the run's summary and a `durations` artifact.

### Files

| Path | Contents |
| --- | --- |
| `packages/*` | Library packages. |
| `apps/{examples,demos,benchmarks}/*` | Runnable apps. |
| `docs/` | Documentation site sources and [`docs/package-dependencies.md`](docs/package-dependencies.md). |
| `ARCHITECTURE.md` | How the packages fit together: layers, FilesApi, MessagePorts, the host environment, transports, serving. |
| `scripts/` | The dependency update script, CI helpers (`tested.mjs`, `affected-tests.mjs`, `test-durations.mjs`, `t-coverage.mjs`, `git3-twins.mjs`, the changeset and pack-contents checks), benchmarks (`bench-*.mjs`) and debugging scripts for packs and GC. |
| `pnpm-workspace.yaml` | Workspace globs and dependency catalogs. |
| `turbo.json` | Task graph for `test:app`. |
| `biome.json` | Lint and format configuration. |
| `LICENSE` | MIT. |

---
title: "Apps & demos"
description: "The tutorials and demos in the StateWalker VCS repository: what each one shows, how to run it, and which live example covers the same ground."
---

The repository's `apps/` folder holds runnable programs beside the packages. Build the workspace
first (`pnpm install && pnpm build`: the packages' `exports` point at `dist/`), then run one with
`pnpm --filter <package name> <script>`. Where a [live example](/examples/) covers the same
ground, it is linked: run that one here, without cloning anything.

## Tutorials: apps/examples

Eleven numbered Node programs, from the object model up to transport and custom storage. Each
package is named `@statewalker/vcs-example-<folder>` and runs with `start`:
`pnpm --filter @statewalker/vcs-example-01-quick-start start`. Multi-step tutorials also have
`step:NN` scripts that run one step:
`pnpm --filter @statewalker/vcs-example-02-porcelain-commands step:02`.

| App | Runs in | What it shows | Live |
|---|---|---|---|
| [`01-quick-start`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/examples/01-quick-start) | node | The object-model loop in one file: a blob, a tree, two commits, a ref, the ancestry walk. | [Git's bytes, checked by the browser](/examples/object-model/) |
| [`02-porcelain-commands`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/examples/02-porcelain-commands) | node | The whole workflow through the Git facade: commit, branch, checkout, merge, log, diff, status, tag, stash. | [A repository in memory](/examples/quick-start/) |
| [`03-object-model`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/examples/03-object-model) | node | Blobs, trees, commits and tags in depth, and content-addressed deduplication. | [Git's bytes, checked by the browser](/examples/object-model/) |
| [`04-branching-merging`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/examples/04-branching-merging) | node | Branches, HEAD, fast-forward and three-way merges, strategies, conflicts, rebase. | [Branch, diverge, merge](/examples/branching-merging/) |
| [`05-history-operations`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/examples/05-history-operations) | node | Log traversal, ancestry, diffs between commits, blame, per-file history. | — |
| [`06-internal-storage`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/examples/06-internal-storage) | node | Loose objects, pack files, garbage collection, deltas. | — |
| [`07-staging-checkout`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/examples/07-staging-checkout) | node | The index: staging and unstaging, status, checking out files and branches, clean and reset. | — |
| [`08-transport-basics`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/examples/08-transport-basics) | node | ls-remote, clone and fetch over smart HTTP against a public GitHub repository. | — |
| [`09-repository-facade`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/examples/09-repository-facade) | node | A History behind a RepositoryFacade: packs round-tripped, served and fetched over a duplex. | [Clone, push, fetch](/examples/fetch-push/) |
| [`10-custom-storage`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/examples/10-custom-storage) | node | Histories built from components: raw storage, object stores, explicit stores. | — |
| [`11-delta-strategies`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/examples/11-delta-strategies) | node | Storage optimization with the DeltaApi: delta chains, batch repacking, delta primitives. | — |

## Demos: apps/demos

Real-world scenarios. Node demos run with `start`, browser demos with `dev` (Vite). Their package
names do not always follow the folder's, so each row gives the command. The Hugging Face demos
need network access to huggingface.co.

| App | Runs in | What it shows | Run |
|---|---|---|---|
| [`browser-vcs-app`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/demos/browser-vcs-app) | browser | A VCS application in a page with swappable storage: memory, or a folder through the File System Access API. | `pnpm --filter @statewalker/vcs-demo-browser-app dev` |
| [`offline-first-pwa`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/demos/offline-first-pwa) | browser | A Progressive Web App doing git operations entirely in the browser, offline. | `pnpm --filter @statewalker/vcs-demo-offline-pwa dev` |
| [`versioned-documents`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/demos/versioned-documents) | browser | DOCX and ODF files decomposed so their parts version and diff meaningfully. | `pnpm --filter @statewalker/vcs-demo-versioned-documents dev` |
| [`webrtc-p2p-sync`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/demos/webrtc-p2p-sync) | browser | Peer-to-peer git sync over WebRTC data channels; PeerJS signaling, the session id shared as text, a URL or a QR code. | `pnpm --filter @statewalker/vcs-demo-webrtc-p2p-sync dev` |
| [`vcs-webrtc-sync`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/demos/vcs-webrtc-sync) | browser | A repository in a folder (File System Access API) or in memory, synced between two browser windows over WebRTC, signaling by copy-paste. Each window serves the other: fetch brings the peer's branches, push updates the peer's `main` and its files (`receive.denyCurrentBranch=updateInstead`). | `pnpm --filter @statewalker/vcs-demo-webrtc-sync dev` |
| [`livekit-p2p-sync`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/demos/livekit-p2p-sync) | browser | Peer-to-peer synchronization between clients through LiveKit. | `pnpm --filter @statewalker/vcs-demo-livekit-p2p-sync dev` |
| [`http-server-scratch`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/demos/http-server-scratch) | node | A git HTTP server from scratch: serve, clone, push, each step verified by reading the repositories back through the library, no native git. | `pnpm --filter @statewalker/vcs-demo-http-server-scratch start` |
| [`git-workflow-complete`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/demos/git-workflow-complete) | node | An end-to-end workflow with porcelain commands only: init, add, commit, checkout, merge, log, diff, gc. | `pnpm --filter @statewalker/vcs-demo-git-workflow-complete start` |
| [`git-cli-sandbox`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/demos/git-cli-sandbox) | node | A git CLI over the porcelain API and a file-backed store, fetch/pull/push over HTTP included. Stale: not kept up to date with the current APIs. | `pnpm --filter @statewalker/vcs-demo-git-cli-sandbox start` |
| [`lfs-download-huggingface`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/demos/lfs-download-huggingface) | node | A real Hugging Face model file over standard Git LFS, SHA-256 verified. | `pnpm --filter @statewalker/vcs-demo-lfs-huggingface start` |
| [`xet-transfer-huggingface`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/demos/xet-transfer-huggingface) | node | The webrun-chunks transfer: only missing content-defined chunks move between content stores. | `pnpm --filter @statewalker/vcs-demo-xet-huggingface start` |

The long descriptions, with every step, are in [Example applications](/docs/example-applications/).
Benchmarks (delta compression, pack operations, realistic workloads) are under
[`apps/benchmarks`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/benchmarks).

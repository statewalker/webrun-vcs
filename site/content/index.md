---
title: Version control that runs wherever your code does
description: "A Git-compatible version control system written in TypeScript: objects, packs, refs, the fetch/push protocol and Git LFS, with no native git. It runs in browsers, Node.js and workers over pluggable storage."
kind: landing
tagline: "StateWalker VCS is a Git-compatible version control system written in TypeScript. It reads and writes git objects, packs and refs, speaks git's fetch/push protocol and Git LFS, with no native <code>git</code>, in browsers, Node.js and workers, over storage you plug in."
cta: { text: Run it in this tab, link: /examples/ }
links:
  - { text: Get started, link: /docs/ }
  - { text: GitHub, link: "https://github.com/statewalker/webrun-vcs" }
---

```ts title="a repository git can read, from any runtime"
import { Git } from "@statewalker/vcs-commands";
import { createGitFilesBackend, openGitLinkedWorktrees } from "@statewalker/vcs-store-files";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";

// Any FilesApi: Node's disk, OPFS, S3, SQLite, memory.
const files = createNodeFilesApi({ rootDir: "/path/to/repo" });
const { history } = await createGitFilesBackend({ files, gitDir: ".git", create: true });
const worktrees = await openGitLinkedWorktrees({ files, gitDir: ".git", history });
const git = Git.fromWorkingCopy(await worktrees.openCurrent());

await files.write("README.md", [new TextEncoder().encode("# Hello\n")]);
await git.add().addFilepattern(".").call();
await git.commit().setMessage("Initial commit").call();
// $ git log --oneline   ← native git reads the same .git directory
```

<p class="vcs-eyebrow">What it is</p>

## Git, rebuilt as a library

Applications that need history, branches and sync usually shell out to git or reach for a server.
Browsers and workers can do neither. These packages give such code git itself: byte-compatible,
protocol-compatible, and small enough to take only the layers you need.

<div class="vcs-cards">
<div class="vcs-card"><span class="vcs-card-icon"><svg class="vcs-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg></span><p class="vcs-card-title">Git's bytes, not a look-alike</p><p>Same object ids, pack files, refs, index and protocol messages as git. Repositories written here open in git, and the other way round.</p></div>
<div class="vcs-card"><span class="vcs-card-icon"><svg class="vcs-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg></span><p class="vcs-card-title">Runs where JavaScript runs</p><p>Pure TypeScript on web APIs only: Web Streams, Web Crypto, fetch, MessagePorts. A browser tab, a worker, Node.js. No native git; hooks, signing and sockets are host callbacks, with Node adapters included.</p></div>
<div class="vcs-card"><span class="vcs-card-icon"><svg class="vcs-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5V19A9 3 0 0 0 21 19V5"/><path d="M3 12A9 3 0 0 0 21 12"/></svg></span><p class="vcs-card-title">Storage you choose</p><p>Memory, a real .git directory over any FilesApi, SQL or a key-value store such as IndexedDB, behind one History interface.</p></div>
<div class="vcs-card"><span class="vcs-card-icon"><svg class="vcs-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/></svg></span><p class="vcs-card-title">Fetch, push and serve, v0 to v2</p><p>git's wire protocol both ways, over smart and dumb HTTP, git://, ssh or any MessagePort or duplex stream: a worker, a WebRTC data channel, a mesh of peers.</p></div>
<div class="vcs-card"><span class="vcs-card-icon"><svg class="vcs-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/></svg></span><p class="vcs-card-title">Large files, properly</p><p>Git LFS batch transfers and chunked large-object transfer keep big files out of packs, verified by their SHA-256.</p></div>
<div class="vcs-card"><span class="vcs-card-icon"><svg class="vcs-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="6" x2="6" y1="3" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg></span><p class="vcs-card-title">The whole porcelain</p><p>add, commit, branch, checkout, merge, rebase, cherry-pick, stash, tag, blame, bisect, gc: JGit-style commands with git's behaviour.</p></div>
</div>

<p class="vcs-eyebrow">The architecture</p>

## Layers you can take apart

`vcs-core` holds the immutable objects and refs. The index, checkout and files are
`vcs-working-tree`. Storage backends implement a few small interfaces; the transport speaks git's
protocol over any byte stream; the commands compose them into git's workflows.

A server that only stores and serves repositories needs a store and the transport. A web editor
adds the commands.

<!-- The packages as layers, bottom last. Each box's "uses" is its package.json `dependencies` on workspace packages: keep it in sync when one changes (the same figure is on the home page and the architecture page). -->
<figure class="vcs-layers" aria-label="StateWalker VCS packages as layers">
<div class="vcs-layer"><div class="vcs-layer-name">API</div><div class="vcs-layer-items">
<a class="vcs-layer-item vcs-layer-item--top" href="/docs/packages/vcs-commands/"><span class="vcs-layer-pkg">vcs-commands</span><span class="vcs-layer-note">the Git API: add, commit, merge, rebase, stash, fetch, push, clone, gc…</span><span class="vcs-layer-uses">uses core, store-files, store-mem, transport, utils, working-tree</span></a>
<a class="vcs-layer-item vcs-layer-item--top" href="/docs/packages/vcs-workspace/"><span class="vcs-layer-pkg">vcs-workspace</span><span class="vcs-layer-note">file sync + versioning: publish, update, checkpoint, restore</span><span class="vcs-layer-uses">uses core, transport, utils, working-tree</span></a>
<a class="vcs-layer-item vcs-layer-item--top" href="/docs/packages/vcs-meta/"><span class="vcs-layer-pkg">vcs-meta</span><span class="vcs-layer-note">git-meta: metadata on commits, branches, paths, exchanged over refs/meta/*</span><span class="vcs-layer-uses">uses commands, core, utils, working-tree</span></a>
</div></div>
<div class="vcs-layer"><div class="vcs-layer-name">Transport</div><div class="vcs-layer-items">
<a class="vcs-layer-item" href="/docs/packages/vcs-transport/"><span class="vcs-layer-pkg">vcs-transport</span><span class="vcs-layer-note">wire protocol v0/v1/v2 over HTTP, git://, ssh, ext::, MessagePorts; serving</span><span class="vcs-layer-uses">uses core, utils</span></a>
<a class="vcs-layer-item" href="/docs/packages/vcs-transport-adapters/"><span class="vcs-layer-pkg">vcs-transport-adapters</span><span class="vcs-layer-note">History → RepositoryFacade, RefStore</span><span class="vcs-layer-uses">uses core, transport, utils</span></a>
<a class="vcs-layer-item" href="/docs/packages/vcs-transport-lfs/"><span class="vcs-layer-pkg">vcs-transport-lfs</span><span class="vcs-layer-note">Git LFS</span><span class="vcs-layer-uses">uses utils</span></a>
<a class="vcs-layer-item" href="/docs/packages/vcs-transport-xet/"><span class="vcs-layer-pkg">vcs-transport-xet</span><span class="vcs-layer-note">Hugging Face Xet, webrun-chunks</span><span class="vcs-layer-uses">uses transport-lfs</span></a>
<a class="vcs-layer-item" href="/docs/packages/vcs-transport-httpeers/"><span class="vcs-layer-pkg">vcs-transport-httpeers</span><span class="vcs-layer-note">git and LFS over an httpeers mesh</span><span class="vcs-layer-uses">uses core, transport, transport-lfs, utils</span></a>
</div></div>
<div class="vcs-layer"><div class="vcs-layer-name">Storage</div><div class="vcs-layer-items">
<a class="vcs-layer-item" href="/docs/packages/vcs-store-files/"><span class="vcs-layer-pkg">vcs-store-files</span><span class="vcs-layer-note">.git over a FilesApi</span><span class="vcs-layer-uses">uses core, utils, working-tree</span></a>
<a class="vcs-layer-item" href="/docs/packages/vcs-store-mem/"><span class="vcs-layer-pkg">vcs-store-mem</span><span class="vcs-layer-note">memory</span><span class="vcs-layer-uses">uses core, utils, working-tree</span></a>
<a class="vcs-layer-item" href="/docs/packages/vcs-store-sql/"><span class="vcs-layer-pkg">vcs-store-sql</span><span class="vcs-layer-note">SQL (sql.js)</span><span class="vcs-layer-uses">uses core, utils, working-tree</span></a>
<a class="vcs-layer-item" href="/docs/packages/vcs-store-kv/"><span class="vcs-layer-pkg">vcs-store-kv</span><span class="vcs-layer-note">key-value (IndexedDB…)</span><span class="vcs-layer-uses">uses core, utils, working-tree</span></a>
</div></div>
<div class="vcs-layer"><div class="vcs-layer-name">Working tree</div><div class="vcs-layer-items">
<a class="vcs-layer-item" href="/docs/packages/vcs-working-tree/"><span class="vcs-layer-pkg">vcs-working-tree</span><span class="vcs-layer-note">index, checkout, worktree, status, ignore, attributes, operation state</span><span class="vcs-layer-uses">uses core, utils</span></a>
</div></div>
<div class="vcs-layer"><div class="vcs-layer-name">Core</div><div class="vcs-layer-items">
<a class="vcs-layer-item" href="/docs/packages/vcs-core/"><span class="vcs-layer-pkg">vcs-core</span><span class="vcs-layer-note">objects, refs, packs, History</span><span class="vcs-layer-uses">uses utils</span></a>
<a class="vcs-layer-item" href="/docs/packages/vcs-utils/"><span class="vcs-layer-pkg">vcs-utils</span><span class="vcs-layer-note">SHA-1, SHA-256, CRC32, zlib, diff, delta, streams, FilesApi helpers</span><span class="vcs-layer-uses">no workspace dependencies</span></a>
<a class="vcs-layer-item" href="/docs/packages/vcs-utils-node/"><span class="vcs-layer-pkg">vcs-utils-node</span><span class="vcs-layer-note">Node adapters: FilesApi, socket ↔ MessagePort, hook runner, signer</span><span class="vcs-layer-uses">uses utils</span></a>
</div></div>
<figcaption>Each box lists the packages it depends on at run time (<code>vcs-</code> left out); every dependency is in the same layer or below. Files come in through <code>@statewalker/webrun-files</code> (a <code>FilesApi</code>) and byte streams through <code>MessagePort</code>s, so only <code>vcs-utils-node</code> imports <code>node:*</code>.</figcaption>
</figure>

[Read the architecture](/docs/architecture/) · [Learn the concepts](/docs/concepts/)

<p class="vcs-eyebrow">Use cases</p>

<h2 id="use-cases">What people build with it</h2>

Each one has a working demo in the repository.

<div class="vcs-cards">
<div class="vcs-card"><span class="vcs-card-icon vcs-card-icon--accent"><svg class="vcs-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/></svg></span><p class="vcs-card-title">Editors and IDEs in the browser</p><p>Give a web editor real version control over the files it already has: status, diffs, branches, commits, without a backend.</p><a class="vcs-card-link" href="https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/demos/browser-vcs-app">apps/demos/browser-vcs-app</a></div>
<div class="vcs-card"><span class="vcs-card-icon vcs-card-icon--accent"><svg class="vcs-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h.01"/><path d="M8.5 16.429a5 5 0 0 1 7 0"/><path d="M5 12.859a10 10 0 0 1 5.17-2.69"/><path d="M19 12.859a10 10 0 0 0-2.007-1.523"/><path d="M2 8.82a15 15 0 0 1 4.177-2.643"/><path d="M22 8.82a15 15 0 0 0-11.288-3.764"/><path d="m2 2 20 20"/></svg></span><p class="vcs-card-title">Offline-first apps</p><p>Commit locally while offline and sync with git's protocol when the network returns, as the offline-first PWA demo does.</p><a class="vcs-card-link" href="https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/demos/offline-first-pwa">apps/demos/offline-first-pwa</a></div>
<div class="vcs-card"><span class="vcs-card-icon vcs-card-icon--accent"><svg class="vcs-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20"/></svg></span><p class="vcs-card-title">Versioned documents</p><p>History, diffs and merges for documents, not only code: the demo decomposes DOCX and ODF so their parts version meaningfully.</p><a class="vcs-card-link" href="https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/demos/versioned-documents">apps/demos/versioned-documents</a></div>
<div class="vcs-card"><span class="vcs-card-icon vcs-card-icon--accent"><svg class="vcs-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg></span><p class="vcs-card-title">Peer-to-peer sync</p><p>Two browsers exchange history directly, over WebRTC or LiveKit, with the same client and server machines a git host speaks.</p><a class="vcs-card-link" href="https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/demos/webrtc-p2p-sync">apps/demos/webrtc-p2p-sync</a></div>
<div class="vcs-card"><span class="vcs-card-icon vcs-card-icon--accent"><svg class="vcs-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="20" height="8" x="2" y="2" rx="2" ry="2"/><rect width="20" height="8" x="2" y="14" rx="2" ry="2"/><line x1="6" x2="6.01" y1="6" y2="6"/><line x1="6" x2="6.01" y1="18" y2="18"/></svg></span><p class="vcs-card-title">Git servers in TypeScript</p><p>Serve repositories over smart HTTP from any JavaScript runtime and push to them with native git: no git http-backend.</p><a class="vcs-card-link" href="https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/demos/http-server-scratch">apps/demos/http-server-scratch</a></div>
<div class="vcs-card"><span class="vcs-card-icon vcs-card-icon--accent"><svg class="vcs-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg></span><p class="vcs-card-title">Datasets and model files</p><p>Fetch large objects from Git LFS hosts such as Hugging Face, streamed into a content store and verified as they arrive.</p><a class="vcs-card-link" href="https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/demos/lfs-download-huggingface">apps/demos/lfs-download-huggingface</a></div>
</div>

<p class="vcs-eyebrow">Live examples</p>

## Try it without installing anything

These run this repository's packages in your browser. Each page shows the exact code it runs.

<div class="vcs-cards vcs-cards--examples">
<a class="vcs-card vcs-card--link" href="/examples/quick-start/"><span class="vcs-card-eyebrow">01 · live</span><span class="vcs-card-title">A repository in memory</span><span>add, commit, status, diff, log: the porcelain API end to end.</span></a>
<a class="vcs-card vcs-card--link" href="/examples/object-model/"><span class="vcs-card-eyebrow">02 · live</span><span class="vcs-card-title">Git's bytes, checked by the browser</span><span>A blob, a tree and a commit, inflated and hashed by the browser itself.</span></a>
<a class="vcs-card vcs-card--link" href="/examples/branching-merging/"><span class="vcs-card-eyebrow">03 · live</span><span class="vcs-card-title">Branch, diverge, merge</span><span>A three-way merge, then a conflict and its resolution.</span></a>
<a class="vcs-card vcs-card--link" href="/examples/git-directory/"><span class="vcs-card-eyebrow">04 · live</span><span class="vcs-card-title">A real .git directory</span><span>git's own layout over a FilesApi, offered as a zip native git can read.</span></a>
<a class="vcs-card vcs-card--link" href="/examples/fetch-push/"><span class="vcs-card-eyebrow">05 · live</span><span class="vcs-card-title">Clone, push, fetch</span><span>Two repositories in the tab, then the same over smart HTTP.</span></a>
<a class="vcs-card vcs-card--link vcs-card--primary" href="/examples/playground/"><span class="vcs-card-eyebrow">playground</span><span class="vcs-card-title">Drive a repository yourself</span><span>Edit, commit, branch, switch, merge.</span></a>
</div>

## Start with one package

```sh
pnpm add @statewalker/vcs-commands @statewalker/vcs-core @statewalker/vcs-working-tree
```

[Getting started](/docs/) · [Package reference](/docs/packages/vcs-commands/)

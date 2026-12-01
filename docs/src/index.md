# StateWalker VCS

A TypeScript implementation of Git-compatible version control for browsers and Node.js.

## About

StateWalker VCS is git written in TypeScript against web APIs. It needs no native git binary, and
the same code runs in browsers, workers and Node.js. Storage backends include in-memory,
file-backed (git's on-disk layout over a `FilesApi`), SQL (sql.js) and key-value stores
(IndexedDB, LocalStorage and similar).

## Features

- git's object model and file formats, byte for byte: objects, packs, indexes, commit-graphs,
  bitmaps, files and reftable refs, SHA-1 and SHA-256
- git's porcelain and plumbing commands with git's output: add, commit, merge, rebase, stash,
  log, diff, gc, repack, fsck, fast-import, archive and many more
- Fetch, push and clone as client and server: protocol v0/v1/v2 over smart and dumb HTTP,
  `git://`, ssh, `ext::` and any `MessagePort` (WebSocket, WebRTC, workers)
- Git LFS batch protocol with whole-object and chunk-dedup (xet) transfer
- Multiple storage backends

## Links

- [Website, with live examples](https://vcs.statewalker.com)
- [GitHub Repository](https://github.com/statewalker/webrun-vcs)
- [Architecture](https://github.com/statewalker/webrun-vcs/blob/main/ARCHITECTURE.md)

## Quick Start

```bash
pnpm add @statewalker/vcs-commands @statewalker/vcs-core @statewalker/vcs-working-tree
```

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

---
title: "Getting started"
description: "Install StateWalker VCS, write a first commit with the porcelain API, open a repository on disk, and fetch over HTTP."
---

StateWalker VCS is a set of npm packages. You compose a repository from three parts, a **history**
(objects and refs), a **checkout** (index, HEAD, operation state) and a **worktree** (the files),
and drive it with the `Git` facade, whose commands mirror git's and JGit's. Every package is ESM
with type declarations and runs in browsers, Node.js and workers, except
`@statewalker/vcs-utils-node`, the Node adapters (the disk, sockets, hooks, signing).

## Install

```sh title="terminal"
pnpm add @statewalker/vcs-commands @statewalker/vcs-core @statewalker/vcs-working-tree
```

Add a storage backend when the repository must outlive the process: `@statewalker/vcs-store-files`
(a real `.git` directory over a `FilesApi`), `@statewalker/vcs-store-sql` (with `sql.js`) or
`@statewalker/vcs-store-kv` (IndexedDB and similar), and `@statewalker/vcs-transport` to fetch
and push. Deno, import maps and CDNs: [Installing](/docs/installing/).

## A first commit

The minimal program, in memory. The [first live example](/examples/quick-start/) does the same
through `Git.init()` over an in-memory FilesApi; run it in this tab.

```ts title="first-commit.ts"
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

Commands are objects: configure them with chainable setters, then `call()` once. `git.add()`,
`commit()`, `status()`, `log()`, `branchCreate()`, `checkout()`, `merge()`, `rebase()`, `stash*()`,
`oplog*()` (undo for whole operations), `fetch()`, `push()`, `clone()` and more are listed in the
[vcs-commands reference](/docs/packages/vcs-commands/).

## A repository git can open

`@statewalker/vcs-store-files` reads and writes git's own layout: loose objects, packs and their
indexes, loose and packed refs, reflogs, the binary index. A repository written here is one `git
log`, `git status` and `git fsck` accept, and the reverse. Hooks, gpg or ssh signing and the user's
global configuration come from a host environment ([architecture](/docs/architecture/#the-host-supplies-what-a-browser-does-not-have)). In a
browser, pass any other `FilesApi` (memory, OPFS); the [.git directory
example](/examples/git-directory/) builds one in a tab and lets you download it.

```ts title="open-on-disk.ts"
import { Git } from "@statewalker/vcs-commands";
import { createGitFilesBackend, openGitLinkedWorktrees } from "@statewalker/vcs-store-files";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";

// An existing repository (or create: true for git init): native git and this code share it.
const files = createNodeFilesApi({ rootDir: "/path/to/repo" });
const { history } = await createGitFilesBackend({ files, gitDir: ".git" });
const worktrees = await openGitLinkedWorktrees({ files, gitDir: ".git", history });
const git = Git.fromWorkingCopy(await worktrees.openCurrent());

for await (const c of await git.log().setMaxCount(5).call()) {
  console.log(c.id.slice(0, 7), c.message.split("\n")[0]);
}
```

## Fetch and push

`@statewalker/vcs-transport` speaks git's wire protocol (v0, v1 and v2) over smart and dumb HTTP,
git://, ssh, `ext::` or any duplex byte stream: a `MessagePort`, a WebRTC data channel. The `Git`
facade's `fetch()`, `push()` and `clone()` use it with git's remotes and refspecs; below, the
transport alone. The [fetch & push example](/examples/fetch-push/) runs both directions between two
repositories in a tab.

```ts title="fetch.ts"
import { createMemoryHistoryWithOperations } from "@statewalker/vcs-core";
import { createRepositoryFacade, createTransportRefStore, fetch, lsRemote } from "@statewalker/vcs-transport";

const history = createMemoryHistoryWithOperations();
await history.initialize();

const refs = await lsRemote("https://example.com/some/repo.git"); // Map<ref name, id>

// Smart HTTP, protocol v2 when the server speaks it (in a browser the server must allow CORS).
const result = await fetch({
  url: "https://example.com/some/repo.git",
  repository: createRepositoryFacade({ history }),
  refStore: createTransportRefStore(history.refs),
  refspecs: ["+refs/heads/*:refs/remotes/origin/*"],
});
for (const u of result.refUpdates) console.log(u.summary, u.localRef); // [new branch] refs/remotes/origin/main
```

## From the sources

The repository is a pnpm workspace: packages under `packages/`, eleven numbered Node tutorials under
[`apps/examples`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/examples), demos under
[`apps/demos`](https://github.com/statewalker/webrun-vcs/tree/HEAD/apps/demos), benchmarks under
`apps/benchmarks`, and this site under `site/`.

```sh title="terminal"
corepack enable          # Node.js 24, pnpm 10.16.1 (pinned in packageManager)
pnpm install
pnpm build               # packages' exports point at dist/: build before running apps
pnpm test
pnpm --filter @statewalker/vcs-example-01-quick-start start
```

The package references on this site are the packages' own `README.md` files, rendered as they are in
the repository, and the guides on this site are the Markdown files in
[`docs/`](https://github.com/statewalker/webrun-vcs/tree/HEAD/docs).

## Next

- [Live examples](/examples/) and the [playground](/examples/playground/).
- [Concepts](/docs/concepts/): objects, refs and merging, storage and the wire protocol, explained.
- [Architecture](/docs/architecture/): the layers and why they are separate.
- [vcs-commands](/docs/packages/vcs-commands/): the `Git` facade's reference.

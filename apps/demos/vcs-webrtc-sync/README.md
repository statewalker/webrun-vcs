# VCS WebRTC Sync Demo

## Used by the platform

The [File sync](https://github.com/statewalker/statewalker-platform/tree/main/apps/file-sync) app of statewalker-platform shows peer sync end to end, over an HTTPeers mesh rather than WebRTC or LiveKit: its [`org.statewalker.file-sync`](https://github.com/statewalker/statewalker-platform/tree/main/fragments/org.statewalker.file-sync) fragment shares a folder with another peer of an HTTPeers mesh and keeps both copies in sync through [`org.statewalker.git`](https://github.com/statewalker/statewalker-platform/tree/main/fragments/org.statewalker.git)'s push and pull.

## What it is

A Vite single-page app for syncing a Git repository between two browser windows over a WebRTC data channel, with signaling done by copy-paste. Each window keeps a repository over a folder picked with the File System Access API or over in-memory storage, and can stage, commit, restore, and push to or fetch from the connected peer using the Git wire protocol from `@statewalker/vcs-transport`. No application server is involved; the connection uses public STUN servers for address discovery.

## Layout

```
index.html
src/
  main.ts                    creates the context, models, controllers and views
  models/                    observable state (RepositoryModel, FileListModel, StagingModel,
                             CommitHistoryModel, CommitFormModel, ConnectionModel,
                             SharingFormModel, ActivityLogModel, UserActionsModel)
  controllers/
    storage-controller.ts    folder (BrowserFilesApi) or memory (MemFilesApi)
    repository-controller.ts Git.init(), status, stage/unstage, commit, history, restore, sample files
    webrtc-controller.ts     PeerConnection, offer/answer, compressed signal strings
    sync-controller.ts       push / fetch over the peer connection
    main-controller.ts       dispatches UserActionsModel actions to controllers
  views/                     DOM rendering per panel
  utils/                     adapter/registry helpers, BaseClass, transport-helpers.ts
tests/models.test.ts         Vitest tests for the models
tests/peer-mux.test.ts       the multiplexer calling and serving over one pipe
tests/peer-sync.test.ts      push and fetch between two peers over a MessageChannel
docs/ARCHITECTURE.md         the MVC structure in detail
```

```
View ──action──> UserActionsModel ──> main-controller ──> controllers ──> FilesApi / Git / WebRTC
  ^                                                            |
  └───────────── onUpdate() ◄─────── models ◄──── update ──────┘

RTCDataChannel ─ byteChannelFromDataChannel ─ messageTargetOverByteChannel ─ createPeerMux (webrun-rpc port stack)
   ├─ calls:  webrunClientDuplex + git-daemon request line ─ fetchOverDuplex / pushOverDuplex
   └─ serves: serveGitOverWebrun (upload-pack, receive-pack) ─ this window's repository
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the patterns (context adapters, registries, user actions).

## How to run it

1. `pnpm install && pnpm build` at the repository root (Node 24); the `@statewalker/vcs-*` packages resolve to their built `dist/`.
2. Start the dev server and open its URL (`http://localhost:5173` by default) in two windows:

   ```bash
   pnpm --filter @statewalker/vcs-demo-webrtc-sync dev
   ```

3. In each window choose **Open Folder** (Chrome, Edge) or **Memory Storage** (any browser), then **Initialize Repository**. **Create Sample Files** adds a few markdown files.
4. Stage files with **+** (unstage with **-**), type a message and **Commit**.
5. Connect the windows:
   1. Window A: **Share**, then **Copy to Clipboard** and paste the offer into window B.
   2. Window B: **Connect**, paste the offer, **Accept Offer**, copy the answer back to window A.
   3. Window A: paste the answer, **Accept Answer**. The indicator changes from **Not Connected** when the data channel opens.
6. Use **Push** and **Fetch**. Push sends this window's `main` to the peer's `main`; Fetch brings the peer's branches into `refs/remotes/peer/*`.

## How syncing works

```typescript
// webrtc-controller.ts: when the data channel opens, on both sides
const mux = createPeerMux(channel, side); // "initiator" | "responder"
// answer the peer's fetches and pushes; with the working copy, a push of the checked-out
// branch updates this window's files too (receive.denyCurrentBranch=updateInstead)
servePeer(mux, () => ({ history: getHistory(ctx), workingCopy: getWorkingCopy(ctx) }), {
  onPush: (commands) => handlePeerPush(ctx, commands), // log it, reload files and history
});
// inside: messageTargetOverByteChannel(byteChannelFromDataChannel(channel)) gives
// { target, signal, maxMessageSize }, and utils/peer-mux.ts runs one webrun-rpc
// multiplexPort (msgpackCodec) over it for both calling and serving

// sync-controller.ts / utils/transport-helpers.ts
// Fetch: peer branches land in refs/remotes/peer/*
await fetchOverDuplex({
  duplex: await openPeerSession(mux, "git-upload-pack"), // a call, then git-daemon's request line
  repository: createVcsRepositoryFacade({ history, serialization: new DefaultSerializationApi({ history }) }),
  refStore,                       // adapter over history.refs
  refspecs: ["+refs/heads/*:refs/remotes/peer/*"],
});

// Push: local main updates the peer's main
await pushOverDuplex({ duplex: await openPeerSession(mux, "git-receive-pack"), repository, refStore,
  refspecs: ["refs/heads/main:refs/heads/main"] });
```

The two sides take opposite `side` values so their port ids do not collide. Each `mux.call` opens one port of `webrun-rpc`'s port stack; when the data channel closes, the mux closes and every call in flight fails. Every call starts as a `git://` connection does, with git-daemon's request line (`git-upload-pack /repo.git\0host=peer\0`), so the one handler `servePeer()` registers (`serveGitOverWebrun()` with receive-pack enabled, the window's current repository for the path `/repo.git`) answers fetches with upload-pack and pushes with receive-pack. The repository is served as git's non-bare one under `receive.denyCurrentBranch=updateInstead`: receive-pack hands the pushed commit of the checked-out branch to `pushToDeployWorkingCopy` (`@statewalker/vcs-commands`, receive-pack.c's `push_to_deploy`), which refuses it while the working tree has changes and otherwise brings the working tree and index to it before the ref moves; post-receive then tells the window (`onPush`). `tests/peer-sync.test.ts` runs push and fetch between two repositories over a `MessageChannel` standing in for the data channel.

## Why it is the way it is

- **Views talk only to models.** Views enqueue actions on `UserActionsModel` and re-render on model updates; only controllers touch the file system, Git and WebRTC. This keeps the views free of side effects and lets the models be unit-tested without a browser (`tests/models.test.ts`).
- **Real Git protocol over the data channel.** The data channel is wrapped as a byte channel and multiplexed with `webrun-rpc`'s port stack (one port per call), and each push or fetch is a normal upload-pack/receive-pack exchange, so the same transport code would work over HTTP.
- **Manual signaling.** Offers and answers are compressed, encoded strings that the user copies between windows, so no signaling server is needed.
- **Polling the folder.** With a real folder the app re-reads the working directory every 3 seconds, so edits made in an editor show up without a file-watcher API.

## What will surprise you

- **A push updates the peer's files, as `receive.denyCurrentBranch=updateInstead` does in git.** The receiving window's `main` is checked out, so a push of it brings its working directory and index to the pushed commit, and the window logs `Peer pushed main: <old>..<new>, working tree updated` and reloads its file list and history. While that window has uncommitted changes (edited, deleted or staged files; untracked ones do not count) the push is refused with git's reason, `Push of main refused: Working directory has unstaged changes` (or `staged changes`), and nothing on that side moves. A push that is not a fast-forward of the peer's `main` is refused (`Push failed`), as git refuses it; **Fetch** first and restore from there.
- **A window with no repository answers nothing.** Until **Initialize Repository** (or **Memory Storage**) the window tells its peer there is no repository, and the peer's push or fetch fails.
- **With Open Folder the folder holds a real Git repository.** `Git.init().setFilesApi(files)` writes `.git` (objects, refs, config, index) through the folder's FilesApi and reopens an existing one, so after a reload the folder's history is back (`Opened existing repository`) and native git reads it. **Memory Storage** keeps everything in a `MemFilesApi`, gone on reload.
- **Restore moves `main`.** **Restore** writes the commit's tree into the working directory and sets `refs/heads/main` to that commit, so later commits drop out of the history list. It is refused with `Cannot restore: uncommitted changes exist` while there are changes.
- **Push updates the peer's `main`** (and its files), not a remote-tracking ref. Fetch writes `refs/remotes/peer/*` and leaves your branch and files alone.
- **No conflict handling in the UI.** `detectConflicts()` and `resolveConflict()` exist in the sync controller but nothing calls them; `resolveConflict()` only logs.
- **Open Folder needs the File System Access API** (Chrome, Edge). Elsewhere use **Memory Storage**.
- **NAT traversal uses STUN only** (`stun.l.google.com`). Without a TURN server, peers behind restrictive NATs may not connect; two windows on one machine work.

## Reference

### Commands

| Command | What it does |
|---|---|
| `pnpm --filter @statewalker/vcs-demo-webrtc-sync dev` | Vite dev server |
| `pnpm --filter @statewalker/vcs-demo-webrtc-sync build` | Production build to `dist/` |
| `pnpm --filter @statewalker/vcs-demo-webrtc-sync preview` | Serve the production build |
| `pnpm --filter @statewalker/vcs-demo-webrtc-sync test` | Vitest tests: models, the peer mux, push and fetch between two peers |
| `pnpm --filter @statewalker/vcs-demo-webrtc-sync test:watch` | Vitest in watch mode |
| `pnpm --filter @statewalker/vcs-demo-webrtc-sync typecheck` | `tsc --noEmit` |

### Dependencies

| Package | Used for |
|---|---|
| `@statewalker/vcs-commands` | `Git.init()`, add, commit; `pushToDeployWorkingCopy` for a pushed checked-out branch |
| `@statewalker/vcs-core` | History types, `DefaultSerializationApi` |
| `@statewalker/vcs-store-files` | `FileStagingStore` for `.git/index` in a real folder |
| `@statewalker/vcs-working-tree` | `WorkingCopy` type |
| `@statewalker/vcs-transport` | `fetchOverDuplex`, `pushOverDuplex`, `webrunClientDuplex`, `encodeGitProtocolRequest`, `serveGitOverWebrun` |
| `@statewalker/vcs-transport-adapters` | `createVcsRepositoryFacade` |
| `@statewalker/webrun-streams` | the `Duplex` type |
| `@statewalker/webrun-rpc`, `@statewalker/webrun-msgpack` | `multiplexPort`, `connect`, `serve`, `msgpackCodec`: the port stack behind `createPeerMux` |
| `@statewalker/webrun-streams-signaling` | `PeerConnection`, signal encoding, `byteChannelFromDataChannel`, `messageTargetOverByteChannel` |
| `@statewalker/webrun-files`, `-files-browser`, `-files-mem` | `FilesApi`, `BrowserFilesApi`, `MemFilesApi` |

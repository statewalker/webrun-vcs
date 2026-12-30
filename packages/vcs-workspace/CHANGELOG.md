# @statewalker/vcs-workspace

## 0.25.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-working-tree crosses a breaking line

### Patch Changes

- Updated dependencies [db95ceb]
  - @statewalker/vcs-working-tree@0.22.0

## 0.24.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-working-tree crosses a breaking line
  - @statewalker/vcs-core crosses a breaking line
  - @statewalker/vcs-transport crosses a breaking line

### Patch Changes

- Updated dependencies [fefbd24]
- Updated dependencies [4a35635]
  - @statewalker/vcs-core@0.20.0
  - @statewalker/vcs-working-tree@0.21.0
  - @statewalker/vcs-transport@0.23.0

## 0.23.4

### Patch Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-transport ^0.22.3 -> ^0.22.4

## 0.23.3

### Patch Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-transport ^0.22.2 -> ^0.22.3

## 0.23.2

### Patch Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-core ^0.19.1 -> ^0.19.2
  - @statewalker/vcs-transport ^0.22.1 -> ^0.22.2
- Updated dependencies
  - @statewalker/vcs-working-tree@0.20.2

## 0.23.1

### Patch Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-core ^0.19.0 -> ^0.19.1
- Updated dependencies
- Updated dependencies
  - @statewalker/vcs-transport@0.22.1
  - @statewalker/vcs-working-tree@0.20.1

## 0.23.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-working-tree crosses a breaking line
  - @statewalker/vcs-core crosses a breaking line
  - @statewalker/vcs-transport crosses a breaking line
  - @statewalker/vcs-utils crosses a breaking line

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies [44de5aa]
- Updated dependencies [2cd07f9]
- Updated dependencies [da81b72]
  - @statewalker/vcs-transport@0.22.0
  - @statewalker/vcs-working-tree@0.20.0
  - @statewalker/vcs-core@0.19.0
  - @statewalker/vcs-utils@0.15.0

## 0.22.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-transport crosses a breaking line

### Patch Changes

- Updated dependencies [db62012]
  - @statewalker/vcs-transport@0.21.0

## 0.21.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-working-tree crosses a breaking line

### Patch Changes

- Updated dependencies [2f455c8]
- Updated dependencies [8738b0e]
- Updated dependencies [4b69216]
- Updated dependencies [3637657]
- Updated dependencies [83b2718]
- Updated dependencies [1c97470]
  - @statewalker/vcs-working-tree@0.19.0
  - @statewalker/vcs-core@0.18.1
  - @statewalker/vcs-transport@0.20.1
  - @statewalker/vcs-utils@0.14.1

## 0.20.0

### Minor Changes

- Release of the changes since the last published version:
  
  - files changed: README.md
  - @statewalker/vcs-working-tree crosses a breaking line
  - @statewalker/vcs-core crosses a breaking line
  - @statewalker/vcs-transport crosses a breaking line

### Patch Changes

- Updated dependencies
- Updated dependencies [ee7d97d]
- Updated dependencies [4fd6294]
- Updated dependencies [7a506f2]
- Updated dependencies [89fce3f]
- Updated dependencies [f268a23]
- Updated dependencies [5e8f50c]
  - @statewalker/vcs-transport@0.20.0
  - @statewalker/vcs-core@0.18.0
  - @statewalker/vcs-working-tree@0.18.0

## 0.19.0

### Minor Changes

- Release of the changes since the last published version:
  
  - files changed: README.md
  - @statewalker/vcs-working-tree crosses a breaking line
  - @statewalker/vcs-core crosses a breaking line
  - @statewalker/vcs-transport crosses a breaking line
  - @statewalker/vcs-utils crosses a breaking line

### Patch Changes

- Updated dependencies [9a41021]
- Updated dependencies [2d95729]
- Updated dependencies [360acda]
- Updated dependencies [918865d]
- Updated dependencies [f38963f]
- Updated dependencies [8286f93]
- Updated dependencies [d32e6d7]
- Updated dependencies [a575eab]
- Updated dependencies [754425c]
- Updated dependencies [5c6fcdb]
- Updated dependencies [2612cb0]
- Updated dependencies [37c1514]
- Updated dependencies [7f0f6ae]
- Updated dependencies [3f19842]
- Updated dependencies [0cda87d]
- Updated dependencies [8c94270]
  - @statewalker/vcs-core@0.17.0
  - @statewalker/vcs-transport@0.19.0
  - @statewalker/vcs-working-tree@0.17.0
  - @statewalker/vcs-utils@0.14.0

## 0.18.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-working-tree crosses a breaking line
  - @statewalker/vcs-core crosses a breaking line
  - @statewalker/vcs-transport crosses a breaking line
  - @statewalker/vcs-utils crosses a breaking line

### Patch Changes

- Updated dependencies
- Updated dependencies [172cbe0]
- Updated dependencies [28ee742]
- Updated dependencies [b3b9899]
- Updated dependencies [40821f6]
  - @statewalker/vcs-working-tree@0.16.0
  - @statewalker/vcs-transport@0.18.0
  - @statewalker/vcs-core@0.16.0
  - @statewalker/vcs-utils@0.13.0

## 0.17.0

### Minor Changes

- c0dfcf7: `commitFilesApi(history, commitId)` (`@statewalker/vcs-workspace/net`) reads a commit of any history, a bare clone included, as a read-only `PosixFilesApi`: listing, stats, ranged reads, symbolic links as links (`lstat`, `readlink`), git modes in `lstat().mode` (executables visible), every write method refused with `EROFS`. It refuses an id that names no commit (statewalker-root#494).

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies [678e2d9]
- Updated dependencies [703f7a0]
- Updated dependencies [8a3ef54]
  - @statewalker/vcs-core@0.15.1
  - @statewalker/vcs-utils@0.12.2
  - @statewalker/vcs-working-tree@0.15.1
  - @statewalker/vcs-transport@0.17.0

## 0.16.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-working-tree crosses a breaking line
  - @statewalker/vcs-core crosses a breaking line
  - @statewalker/vcs-transport crosses a breaking line

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies [953b50d]
- Updated dependencies [f207675]
- Updated dependencies [faed455]
- Updated dependencies [14a30ca]
- Updated dependencies [1a80819]
- Updated dependencies [692f262]
- Updated dependencies [003dedd]
- Updated dependencies [951ffc2]
- Updated dependencies [6fa8486]
- Updated dependencies [4e143be]
- Updated dependencies [62f3296]
- Updated dependencies [efaf86d]
- Updated dependencies [da98aad]
- Updated dependencies [93ddd89]
  - @statewalker/vcs-transport@0.16.0
  - @statewalker/vcs-working-tree@0.15.0
  - @statewalker/vcs-utils@0.12.1
  - @statewalker/vcs-core@0.15.0

## 0.15.1

### Patch Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-working-tree ^0.14.0 -> ^0.14.1
  - @statewalker/vcs-core ^0.14.0 -> ^0.14.1
  - @statewalker/vcs-transport ^0.15.0 -> ^0.15.1

## 0.15.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-working-tree crosses a breaking line
  - @statewalker/vcs-core crosses a breaking line
  - @statewalker/vcs-transport crosses a breaking line
  - @statewalker/vcs-utils crosses a breaking line

### Patch Changes

- Updated dependencies [f728b38]
- Updated dependencies [4540502]
- Updated dependencies [dd50ecc]
- Updated dependencies [18c3cd9]
- Updated dependencies [bc2f3e3]
- Updated dependencies [94ae591]
- Updated dependencies [a01e449]
- Updated dependencies [a5a278f]
- Updated dependencies [8f797af]
- Updated dependencies [2ad185f]
- Updated dependencies [1c69bdd]
- Updated dependencies [069d7a4]
- Updated dependencies [9425ab7]
- Updated dependencies [89366e2]
- Updated dependencies [70d389e]
- Updated dependencies [971454b]
- Updated dependencies [7855008]
- Updated dependencies [c15ea53]
- Updated dependencies [d331e47]
- Updated dependencies [9b9c962]
- Updated dependencies [41aac9c]
- Updated dependencies [51cb7c8]
- Updated dependencies [c880b92]
  - @statewalker/vcs-utils@0.12.0
  - @statewalker/vcs-working-tree@0.14.0
  - @statewalker/vcs-transport@0.15.0
  - @statewalker/vcs-core@0.14.0

## 0.14.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-working-tree crosses a breaking line
  - @statewalker/vcs-core crosses a breaking line
  - @statewalker/vcs-transport crosses a breaking line

### Patch Changes

- Updated dependencies [6e40444]
- Updated dependencies
- Updated dependencies [c79e1ee]
- Updated dependencies [b331c80]
- Updated dependencies [dc9561d]
- Updated dependencies [aafe7f9]
- Updated dependencies [57efd2e]
- Updated dependencies [66c658b]
- Updated dependencies [4abd851]
- Updated dependencies [34b4e5b]
- Updated dependencies [4f3c613]
- Updated dependencies [e11042a]
- Updated dependencies [74d81a7]
- Updated dependencies [61e5a77]
- Updated dependencies [d8b179e]
- Updated dependencies [cbf125e]
  - @statewalker/vcs-utils@0.11.1
  - @statewalker/vcs-working-tree@0.13.0
  - @statewalker/vcs-core@0.13.0
  - @statewalker/vcs-transport@0.14.0

## 0.13.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-transport crosses a breaking line

### Patch Changes

- Updated dependencies [b4d6c72]
- Updated dependencies [2bd8d77]
- Updated dependencies [55072b7]
  - @statewalker/vcs-transport@0.13.0
  - @statewalker/vcs-core@0.12.1

## 0.12.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-working-tree crosses a breaking line
  - @statewalker/vcs-core crosses a breaking line
  - @statewalker/vcs-transport crosses a breaking line
  - @statewalker/vcs-utils crosses a breaking line

### Patch Changes

- Updated dependencies [d156c9c]
- Updated dependencies [8029d7f]
- Updated dependencies [d038d8e]
- Updated dependencies [b3cea1d]
  - @statewalker/vcs-working-tree@0.12.0
  - @statewalker/vcs-utils@0.11.0
  - @statewalker/vcs-transport@0.12.0
  - @statewalker/vcs-core@0.12.0

## 0.11.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-working-tree crosses a breaking line
  - @statewalker/vcs-core crosses a breaking line
  - @statewalker/vcs-transport crosses a breaking line

### Patch Changes

- Updated dependencies [9ad5c69]
- Updated dependencies [a0c4c58]
- Updated dependencies [aac8a7d]
- Updated dependencies [bdb1463]
- Updated dependencies [869ff58]
- Updated dependencies [7b5ef59]
  - @statewalker/vcs-core@0.11.0
  - @statewalker/vcs-working-tree@0.11.0
  - @statewalker/vcs-transport@0.11.0

## 0.10.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-working-tree crosses a breaking line
  - @statewalker/vcs-core crosses a breaking line
  - @statewalker/vcs-transport crosses a breaking line
  - @statewalker/vcs-utils crosses a breaking line

### Patch Changes

- Updated dependencies [24e477e]
- Updated dependencies [ad2a431]
- Updated dependencies [aa43a3f]
- Updated dependencies [7267bdd]
- Updated dependencies [08ea74f]
- Updated dependencies [f335e72]
- Updated dependencies [9a6cdca]
- Updated dependencies [1856e79]
- Updated dependencies [be4c424]
- Updated dependencies [c9cf20b]
- Updated dependencies [b6fc2b1]
- Updated dependencies [95046a3]
- Updated dependencies [54fbfb9]
- Updated dependencies [dd251cb]
- Updated dependencies [98cc0e3]
- Updated dependencies [6caa960]
- Updated dependencies [b7949e2]
- Updated dependencies [a4bc3b5]
- Updated dependencies [0478000]
- Updated dependencies [3b2522d]
- Updated dependencies [192a7cc]
  - @statewalker/vcs-transport@0.10.0
  - @statewalker/vcs-working-tree@0.10.0
  - @statewalker/vcs-core@0.10.0
  - @statewalker/vcs-utils@0.10.0

## 0.9.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-working-tree crosses a breaking line
  - @statewalker/vcs-core crosses a breaking line
  - @statewalker/vcs-transport crosses a breaking line
  - @statewalker/vcs-utils crosses a breaking line

### Patch Changes

- Updated dependencies [563818b]
- Updated dependencies
- Updated dependencies [bef150f]
- Updated dependencies [4f01ece]
- Updated dependencies [dcc865f]
- Updated dependencies [906ce19]
- Updated dependencies [fa1b0c4]
  - @statewalker/vcs-working-tree@0.9.0
  - @statewalker/vcs-core@0.9.0
  - @statewalker/vcs-transport@0.9.0
  - @statewalker/vcs-utils@0.9.0

## 0.8.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-working-tree crosses a breaking line
  - @statewalker/vcs-core crosses a breaking line
  - @statewalker/vcs-transport crosses a breaking line
  - @statewalker/vcs-utils crosses a breaking line

### Patch Changes

- Updated dependencies
- Updated dependencies [99fa82a]
- Updated dependencies [8b49aa7]
- Updated dependencies [1feb9c3]
- Updated dependencies [3bdea1f]
- Updated dependencies [26fba0e]
- Updated dependencies [e4e1a0f]
- Updated dependencies [92d0fd5]
- Updated dependencies [0215d69]
- Updated dependencies [b28bc6f]
- Updated dependencies [112c5ce]
- Updated dependencies [23af095]
- Updated dependencies [be8d9ef]
- Updated dependencies [7fc3415]
- Updated dependencies [ffc1814]
- Updated dependencies [97746b8]
- Updated dependencies [fce4dfb]
- Updated dependencies [7f8b7d4]
- Updated dependencies [8bbc62f]
- Updated dependencies [e38cea5]
- Updated dependencies [3df714c]
- Updated dependencies [8d4bcd5]
  - @statewalker/vcs-core@0.8.0
  - @statewalker/vcs-utils@0.8.0
  - @statewalker/vcs-working-tree@0.8.0
  - @statewalker/vcs-transport@0.8.0

## 0.7.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-working-tree crosses a breaking line
  - @statewalker/vcs-core crosses a breaking line
  - @statewalker/vcs-transport crosses a breaking line
  - @statewalker/vcs-utils crosses a breaking line

### Patch Changes

- Updated dependencies [a8726f7]
- Updated dependencies [a8726f7]
- Updated dependencies [e215caf]
- Updated dependencies [990a2f7]
- Updated dependencies [a8726f7]
- Updated dependencies [a8726f7]
- Updated dependencies [f291133]
- Updated dependencies [d5813ff]
- Updated dependencies [1038d26]
- Updated dependencies [f91199d]
- Updated dependencies [ca9b22b]
- Updated dependencies [d0db396]
- Updated dependencies [48b5a7e]
  - @statewalker/vcs-core@0.7.0
  - @statewalker/vcs-utils@0.7.0
  - @statewalker/vcs-working-tree@0.7.0
  - @statewalker/vcs-transport@0.7.0

## 0.6.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-working-tree crosses a breaking line
  - @statewalker/vcs-core crosses a breaking line
  - @statewalker/vcs-transport crosses a breaking line
  - @statewalker/vcs-utils crosses a breaking line

### Patch Changes

- c72622c: **httpeers connectors, a server side for `messagePortDuplex`, and a transports guide.**
  
  - `@statewalker/vcs-transport-httpeers`: `createHttpeersConnector(options)` registers mesh peers with a `GitTransportRegistry`, so vcs-commands' clone, fetch, pull, push and ls-remote reach them. `httpeers://<peer>/<repo>` (default `mode: "http"`) is smart HTTP over the mesh through `meshRemoteFetch`: a webrun caller to the peer (`call(peer)`, with the membership token, sent only to that peer's origin) or a `fetchImpl` that already reaches peers (`peerUrl`). `httpeers+git://<peer>/<repo>` (`mode: "native"`) is git's native protocol on a stream the host opens (`openStream`, e.g. httpeers-libp2p's `openDuplex`), the token in the stream's open frame. `meshGitDuplexHandler(options)` serves that side, mounted at `HTTPEERS_GIT_DUPLEX_PATH` (`/git`) of httpeers-libp2p's duplex mounts: the token is verified as `meshGitHandler` verifies a request's (a refusal is git's `ERR access denied: …`), then `serveGitConnection` serves the repository the request line names with the same capability rules (`git:read` to fetch; `git:write`, or `git:write-own` inside `refs/peers/<peerId>/*`, to push; receive-pack only with `enableReceivePack`; `daemon.*` never overrides). The stream's proven peer is its only identity (an `access.provenPeer` is ignored). Its `guard(serve, caller, context)` option wraps each authorized stream, e.g. with httpeers-access's `guardStream` to end a revoked member's stream; `MeshCaller.issuedAt` (the token's `iat`) lets a member re-admitted with a newer token through. The peer of an httpeers URL must be letters, digits, `-` or `_` (no `user@`, no `:port`); a `fetchImpl` needs `peerUrl`, which carries the case-sensitive peer id in the path, and a `call` connector addresses its requests to `HTTPEERS_CALL_ORIGIN`. `withMeshToken`/`meshRemoteFetch` take a `scope`: the token goes only to that base URL and below it, and a redirect out of it is refused; the connector pins the token to the repository's URL, as every peer behind one edge shares an origin.
  - `@statewalker/vcs-transport`: `serveOverPort(port, run, options?)` runs any server (`serveOverDuplex` for a fixed service, `serveGitService`) on one end of a port whose other end is `messagePortDuplex`: the non-deprecated replacement for the server side of `createMessagePortDuplex`. `serveOverPort` and `serveGitOverPort` close their port once the session is over (right away when the client took the whole answer, else `lingerTimeout`, default `DEFAULT_PORT_LINGER_TIMEOUT` = 1 s, after the server settled), which closes the other end of a `MessageChannel` too, so a session nobody closes keeps no worker or Node process alive; their teardown closes the port as well. `messagePortDuplex`'s `close` closes its port (idempotent), and a real `MessagePort`'s `close` event fails a session whose other end went away instead of leaving it waiting. `webrunServerDuplex` takes `onDrained` (the run settled and every byte it wrote was handed on). `createDuplexConnector` aborts a pending `open` when the request's `signal` aborts, as when `connectTimeout` passes. A user guide, `docs/transports.md`, covers choosing a transport, registering connectors with `Git.fromWorkingCopy(workingCopy, { transports })`, client and server examples for HTTP, git://, ssh, MessagePort, WebSocket, libp2p and HTTPeers, and the security notes for serving. `createMessagePortDuplex`, `messagePortFetch` and `messagePortServe` stay deprecated (the integration tests still use them).
  - `@statewalker/vcs-workspace`: the `duplexRemote` example uses `messagePortDuplex` / `serveOverPort`.
- Updated dependencies [a8277da]
- Updated dependencies [a8277da]
- Updated dependencies [a8277da]
- Updated dependencies [d333a4d]
- Updated dependencies [09aa062]
- Updated dependencies [a86d47a]
- Updated dependencies [8681320]
- Updated dependencies [d5158af]
- Updated dependencies [d84c354]
- Updated dependencies [d84c354]
- Updated dependencies [f1cab9d]
- Updated dependencies [8a603c0]
- Updated dependencies [8a603c0]
- Updated dependencies [05a5cae]
- Updated dependencies [9517fc9]
- Updated dependencies [0135cdd]
- Updated dependencies [1777896]
- Updated dependencies [1777896]
- Updated dependencies [e306a5e]
- Updated dependencies [d489ee7]
- Updated dependencies [20c317e]
- Updated dependencies [eadd78c]
- Updated dependencies [21d6866]
- Updated dependencies [e1c44ca]
- Updated dependencies [457680a]
- Updated dependencies [7f697fd]
- Updated dependencies [4e839be]
- Updated dependencies [257e9cf]
- Updated dependencies [de6af72]
- Updated dependencies [a8df903]
- Updated dependencies [0a39cdc]
- Updated dependencies [57846c3]
- Updated dependencies [f078ebd]
- Updated dependencies [5863bf1]
- Updated dependencies [35239a9]
- Updated dependencies [65474c5]
- Updated dependencies [32f7288]
- Updated dependencies [53ecad0]
- Updated dependencies [bbf5ca1]
- Updated dependencies [df0147c]
- Updated dependencies [c72622c]
- Updated dependencies [8a603c0]
- Updated dependencies [eadd78c]
- Updated dependencies [eadd78c]
- Updated dependencies [eadd78c]
- Updated dependencies [5a488ed]
- Updated dependencies [54f881d]
- Updated dependencies [9cf798e]
- Updated dependencies [7314646]
- Updated dependencies [8329312]
- Updated dependencies [2ce29f8]
- Updated dependencies [2ce29f8]
- Updated dependencies [2d0759a]
- Updated dependencies [c80355f]
- Updated dependencies [422447b]
- Updated dependencies [7314646]
- Updated dependencies [79b57ea]
- Updated dependencies [c3ee332]
- Updated dependencies [bd31e0f]
- Updated dependencies [9e462a8]
- Updated dependencies [1efa875]
- Updated dependencies [98be9b5]
- Updated dependencies [87d6d55]
- Updated dependencies [af93342]
- Updated dependencies [d489ee7]
- Updated dependencies [d489ee7]
- Updated dependencies [2796b2d]
- Updated dependencies [7c63add]
- Updated dependencies [966768c]
- Updated dependencies [68ef504]
- Updated dependencies [bd2140b]
- Updated dependencies [7dc8308]
- Updated dependencies [979230c]
- Updated dependencies [979230c]
- Updated dependencies [9234799]
- Updated dependencies [32ab2c4]
- Updated dependencies [68c571d]
- Updated dependencies [f745816]
- Updated dependencies [2523eff]
- Updated dependencies [b7426bc]
- Updated dependencies [d676bf4]
- Updated dependencies [65e2515]
- Updated dependencies [68cedb7]
- Updated dependencies [e8828f6]
- Updated dependencies [f62ca9b]
- Updated dependencies [479fa64]
- Updated dependencies [f0d8ddd]
- Updated dependencies [8a603c0]
- Updated dependencies [0b1ccae]
- Updated dependencies [0b1ccae]
- Updated dependencies [eb5ad83]
- Updated dependencies [8a603c0]
- Updated dependencies [7a834b2]
- Updated dependencies [21b0bd6]
- Updated dependencies [b31fadc]
- Updated dependencies [5558be8]
- Updated dependencies [c80355f]
- Updated dependencies [7dc8308]
- Updated dependencies [190f0e1]
- Updated dependencies [35239a9]
- Updated dependencies [819e88c]
- Updated dependencies [0798366]
  - @statewalker/vcs-working-tree@0.6.0
  - @statewalker/vcs-core@0.6.0
  - @statewalker/vcs-utils@0.6.0
  - @statewalker/vcs-transport@0.6.0

## 0.5.0

### Minor Changes

- d45dfb0: **Links only through the FilesApi contract; checkout keeps local changes as git; workspace sync records links as 120000 entries.**
  
  - **vcs-utils:** the `PosixFilesApi` contract is spelled out (links, beneath-link refusal, modes, `pathSeparators`, case folding) and gains `refusesBeyondLinks` and `openLinkTarget`. New portable `createSymlinkFilesApi(base, { pathSeparators, ignoreCase, precomposeUnicode, defaultFileMode })`: simulated links and permission bits over any FilesApi, kept in a side table in the reserved hidden file `/.webrun-symlinks.json` (`SYMLINK_TABLE_PATH`), with simulated case and Unicode folding for tests. New `createMountedFilesApi(base, mounts)` and `createSubtreeFilesApi(base, root)`, passing the link operations through. All re-exported by vcs-core.
  - **vcs-utils-node:** `PosixNodeFilesApi.write` replaces files with webrun-files' `replaceFile` semantics (Windows retry on EPERM/EACCES/EBUSY; in-place copy over a mount point or across devices, never through a link) and `writeBatched` (short writes repeated, small chunks batched); `createExclusive` too. `chmod` masks with `0o777` (no setuid/setgid/sticky) and works on a descriptor opened without following links. `read` opens with `O_NOFOLLOW | O_NONBLOCK` and checks the descriptor is a regular file (a FIFO is never read). New `openLinkTarget` (a FilesApi at a link's target, for a `.git` linked elsewhere). Directories verified as not-links are cached per instance (cleared on its own removes and moves), and `list` streams in path order (`listInPathOrder`) instead of buffering the tree. New dependency on `@statewalker/webrun-files`.
  - **vcs-store-files:** a `.git` or `.git/objects` that is a symbolic link is followed as git follows it: `resolveLinkedGitDir(files, gitDir)` resolves it through the FilesApi (`openLinkTarget`, or `readlink` within it) and mounts the target; `createGitFilesBackend` uses it. Ref, packed-refs and reflog readers rethrow `BeyondSymlinkError` instead of reading "no ref" (an empty repository). `FileWorktree` skips its own leading-component checks over a FilesApi with `refusesBeyondLinks`, and a forced write (`replaceInTheWay`) also removes an untracked directory where a file must go.
  - **vcs-commands:**
    - **Breaking (behaviour):** a branch checkout without `setForced` is git's two-way merge: a path HEAD and the target agree on keeps its index entry and worktree file (unstaged edits survive); a path they differ on is switched only when index and worktree hold HEAD's version; otherwise the checkout is refused (`status` CONFLICTS, new `CheckoutResult.message` with git's text: "Your local changes to the following files would be overwritten by checkout", "The following untracked working tree files would be overwritten by checkout", "you need to resolve your current index first"). A plain checkout between identical trees no longer rewrites the worktree; `setForced(true)` does, as `git checkout -f`.
    - With `core.ignorecase`, files differing only in case are both checked out (the last wins) and reported in the new `CloneResult.collidedPaths`, as git's "the following paths have collided" warning; only a path beneath a file, link or submodule of another case is refused.
    - `stash apply` writes with `replaceInTheWay`, as `reset --hard` does.
    - `InitCommand` resolves a linked `.git` as clone does.
  - **vcs-workspace (behaviour change):** a symbolic link in a synced folder is recorded as a mode 120000 entry whose content is its target (never followed), as git records it, instead of being skipped (which made peers delete it); written back as a link where the folder's FilesApi can make one, else as a file holding the target (git's `core.symlinks=false`). An `lstat` error fails the walk instead of dropping the file. Special files stay skipped (`special-file`). `FolderFile.link`, `WalkedFile.link`, `folderHasSymlinks`; the `symbolic-link` skip reason is gone.
- d45dfb0: **Breaking: no operation follows a symbolic link; git's Windows path rules on Windows worktrees; the core CheckoutCommand is gone.**
  
  - **vcs-core:** `isValidWorktreePath(path, mode?, { windows? })` / `assertValidWorktreePath`: with `windows: true` (a worktree on Windows) git's Windows rules apply too, as its `verify_path` built for Windows: `\` refused (CVE-2019-1354, `d\post-checkout` would land inside `d`), and `is_valid_win32_path` (drive prefix, control characters and `<>:"|?*`, components ending in a space or a dot, reserved device names `CON`, `NUL`, `COM1`, `LPT1`, `CONIN$`...). Without it `a\b.txt` is an ordinary file name, as git on Linux and macOS; `.git` behind a backslash (`.git\x`) is still refused everywhere (git's `is_ntfs_dotgit`). New `WorktreePathOptions`. New `isGitWorktreeFile(component, "gitmodules" | "gitattributes" | "gitignore" | "mailmap")` (git's `is_hfs_dot*` / `is_ntfs_dot*`, with the NTFS fallback short names `gi7eba~N`, `gi7d29~N`, `gi250a~N`, `maba30~N`); a symlinked `.gitmodules` is refused under all of them.
  - **vcs-utils:** new `BeyondSymlinkError` / `isBeyondSymlinkError`; `PosixFilesApi.lstat` throws it for a path beneath a link (never "absent"). New optional `PosixFilesApi.pathSeparators` (`"/\\"` on Windows).
  - **vcs-utils-node:** `PosixNodeFilesApi` (from `createNodeFilesApi`) never follows a link in any operation: read, write, createExclusive, mkdir, list (recursive too), stats, exists, remove, move, copy, chmod, symlink, lstat, readlink all refuse a path beneath a link (`BeyondSymlinkError`; `exists` answers false). A link at the path is a link: listed and stat'ed with its own size, read as nothing, never listed into, replaced by a write (new file written beside it and renamed over the link itself; a regular file it replaces passes on its permission bits, so a new file gets a new inode), unlinked by remove, copied and moved as a link. Directories are created without following a linked component. On Windows (`platform` option, default `process.platform`) a `\` in a path is refused and `pathSeparators` is `"/\\"` (`"/"` elsewhere).
  - **vcs-store-files:**
    - `FileWorktree` no longer chmods to fixed bits: an executable gets x where r is set (`mode | ((mode & 0o444) >> 2)`) and a regular file loses x, from the file's own mode, so the umask holds.
    - `readContent` / `computeHash` refuse a path beneath a link; `getEntry` / `exists` report it absent; `remove` of it returns false (git's `has_symlink_or_noent_leading_path`).
    - New `WorktreeWriteOptions.replaceInTheWay` (forced checkout: a file or link where a parent directory must go is unlinked, as git's `create_directories` with force).
    - FIFOs, sockets and devices are skipped by `walk` and are no `getEntry`.
    - New `probeCaseFolding(files, gitDir)` / `FileWorktree.probeCaseFolding()` (git init's `CoNfIg` and NFC/NFD probes; only over a FilesApi with `lstat`).
    - `GitResolutionStore` reads and writes worktree files through a `FileWorktree` (new optional `worktree` constructor argument): a link is staged as a link by `markAllResolved` and replaced, not written through, by `acceptOurs` / `acceptTheirs` / `applyRecordedResolution`.
  - **vcs-working-tree:** `Worktree.probeCaseFolding?()`; `WorktreeWriteOptions.replaceInTheWay`; `WorktreeCapabilities.windowsPaths?` (set by `FileWorktree` from its FilesApi's `pathSeparators`: checkout and the restore plans, via `planTreeRestore`'s new `windows` option, then apply git's Windows path rules).
  - **vcs-commands:**
    - Removed the unexported core `CheckoutCommand` (`core-commands/checkout.command*.ts`), which wrote and deleted through raw FilesApi calls; nothing used it.
    - The porcelain `CheckoutCommand` writes a branch checkout through the restore plan, worktree first: paths verified and collisions refused before writing, tracked files the target drops removed, links written as links (or files holding the target), executables, an empty directory per submodule; then HEAD and the index.
    - `reset --hard` and `stash apply` restore symbolic links (as links, or as files holding the target where the worktree or `core.symlinks` cannot have them) instead of refusing them; deletions go first; `reset --hard` unlinks a file or link where a directory must go.
    - `writeTreeRestorePlan` takes `{ symlinks, replaceInTheWay, gitlinks }`.
    - `CloneCommand` and `InitCommand` write `core.ignorecase = true` / `core.precomposeunicode = true` when the probe finds the filesystem folds case or Unicode composition (git writes each only then on Linux; on macOS it also writes `precomposeunicode = false`, which we do not).
  - **vcs-workspace:** `walkFolder` / `snapshotFolder` never read or descend a symbolic link or a special file (over a FilesApi with `lstat`, e.g. `createNodeFilesApi`): they are listed in the new `FolderWalk.special` and reported as skipped with the new reasons `symbolic-link` / `special-file`.
- 3292f46: **upload-pack honours `include-tag` and negotiates over v0 as git does, both servers hide refs as git's `hideRefs`, upload-pack gets hooks, and the fetch client gzips large requests.**
  
  - **vcs-transport, v0 negotiation (fix):** upload-pack answers haves exactly as git's `get_common_commits`: `ACK <oid> common` / `continue` / `ready` while a batch is read (`ready` also without no-done, once every want reaches a common commit), NAK at the end of every batch in the multi_ack modes, the final `ACK <oid>` on `done`, and with no-done after `ready` NAK and the final ACK before the pack. Before, a batch that found a common commit was answered without NAK, and a later batch with nothing new got no answer: our fetch client failed with "Expected ACK/NAK, got a flush" and native git with "expected ACK/NAK, got '?PACK'" (a stale remote-tracking ref plus many local commits over v0). In single-ack mode the server now waits for `done` after its ACK, as git. `multi_ack` is advertised again (git advertises both `multi_ack` and `multi_ack_detailed`).
  
  - **vcs-core:** `listObjects` takes `includeTags` (candidate tag ids) and `ExportOptions.includeTags` passes it from `SerializationApi.exportPack`: as `git pack-objects --include-tag`, each annotated tag peeling to a packed object is added after the other objects, with every tag of its chain. Only tag objects are read: a listed target, a lightweight tag of a listed object and an object the walk met cost no read.
  - **vcs-transport, include-tag:** upload-pack (v0/v1 and v2) adds the annotated tags of packed objects when the client asks for `include-tag`, so a client no longer needs a second fetch to backfill them. The candidates are the visible `refs/tags/*` (a hidden tag is never sent; git's pack-objects ignores hideRefs). `ExportPackOptions.includeTags` carries them to the facade; `includeTag: true` without it uses the facade's own `refs/tags/*` (both `createRepositoryFacade` and vcs-transport-adapters' `VcsRepositoryFacade`).
  - **vcs-transport, hidden refs:** new `hideRefs` (git's `transfer.hideRefs`) on `serveOverDuplex`, `createHttpHandler`, `createGitHttpServer`, `createFetchHandler` and `messagePortServe`, plus upload-pack's (`uploadPack.hideRefs` / `uploadPackHideRefs`, git's `uploadpack.hideRefs`) and receive-pack's (`receivePack.hideRefs` / `receivePackHideRefs`, git's `receive.hideRefs`), with git's pattern rules (`isRefHidden`: component prefixes, `!` negation, `^` full names, last match wins). Hidden refs are left out of the v0 advertisements and v2 `ls-refs`; a want of a hidden tip is `not our ref` under the "ADVERTISED" policy ("TIP" and the reachable policies count hidden tips, as git's `allow*SHA1InWant`); a v2 `want-ref` of one is `unknown ref <name>`; receive-pack refuses changing one (`deny updating a hidden ref`, `deny deleting a hidden ref`) after the connectivity check, as git. `handleGitSocketConnection` passes the hidden refs and both services' hooks through. **Hiding refs is not access control**, as in git: hidden history stays fetchable by id under the "ANY" (v2's default), "TIP" and reachable policies, and HEAD naming a hidden branch is still advertised.
  - **vcs-transport, upload-pack hooks:** new `UploadPackHooks` (`uploadPack.hooks` on the HTTP handlers, `uploadPackHooks` on `serveOverDuplex`, `hooks` on `messagePortServe`): `authorize(request, ctx)` sees the wants, every ref whose tip they name (hidden ones included), the `want-ref`s, the haves of a v2 request, a copy of the capabilities and the shallow/deepen arguments (`depth`, `deepenSince`, `deepenNot`, `filter`) before any negotiation or pack byte, and may refuse with `ERR <message>`; it runs on every request, so once per round over stateless HTTP. A want need not be a tip (a parent under "ANY" or the reachable policies), so a hook guarding refs must check reachability or keep "ADVERTISED". `postUpload(result, ctx)` runs detached once a pack was sent.
  - **vcs-transport, v2:** `ls-refs peel` fully peels a chain of tags (was one level); an unknown `want-ref` reads git's `unknown ref <name>` (was `Unknown ref: <name>`).
  - **vcs-transport, fetch client:** upload-pack request bodies over 1024 bytes (large have-batches) are sent with `Content-Encoding: gzip`, as git's remote-curl, where `CompressionStream` exists. `gzipRequests: false` (`fetch`, `openHttpConnection`) turns it off, for browsers behind a CORS proxy that does not allow `Content-Encoding` (not a CORS-safelisted header).
  - **vcs-commands:** `TransportCommand.setGzipRequests(false)` passes that to the fetch and clone commands.
  - **vcs-workspace:** `createSyncServer` takes `hideRefs` and `uploadPackHooks`.

### Patch Changes

- Updated dependencies [7d77bf8]
- Updated dependencies [7d77bf8]
- Updated dependencies [7d77bf8]
- Updated dependencies [875db86]
- Updated dependencies [d45dfb0]
- Updated dependencies [d45dfb0]
- Updated dependencies [d45dfb0]
- Updated dependencies [01d2219]
- Updated dependencies [3818fee]
- Updated dependencies [3292f46]
- Updated dependencies [d45dfb0]
- Updated dependencies [d45dfb0]
- Updated dependencies [d45dfb0]
- Updated dependencies [7d77bf8]
- Updated dependencies [7d77bf8]
- Updated dependencies [7d77bf8]
- Updated dependencies [7d77bf8]
- Updated dependencies [f474fe0]
- Updated dependencies [d45dfb0]
  - @statewalker/vcs-working-tree@0.5.0
  - @statewalker/vcs-utils@0.5.0
  - @statewalker/vcs-transport@0.5.0
  - @statewalker/vcs-core@0.5.0

## 0.4.0

### Minor Changes

- 03b17ed: **Breaking defaults: upload-pack v2 serves any object it has, an atomic push applies the refs refused only before its transaction, and `object-info` is off unless asked for; each stricter behaviour stays available as an option.**
  
  - **vcs-transport, upload-pack:** over protocol v2 a `want <oid>` is now served for any object the repository has, as git's v2 upload-pack (its `parse_want` refuses only a missing object, whatever `uploadpack.allow*SHA1InWant` say); before, v2 defaulted to `"REACHABLE_COMMIT"`. v0/v1 keeps git's `"ADVERTISED"`. `requestPolicy: "REACHABLE_COMMIT"` (on `serveOverDuplex`, `createHttpHandler`, `createGitHttpServer`, `createFetchHandler`, `handleUploadPack(V2)`) refuses objects no branch or tag reaches over both versions, with git's `ERR upload-pack: not our ref <oid>`; no git setting does this over v2. The policy values are documented as the new exported type `UploadPackRequestPolicy`, mapped to git's `uploadpack.*` settings.
  - **vcs-transport, upload-pack v2 errors:** an `ERR` packet is written as git's `packet_writer_error` (no newline) and is no longer followed by a flush, as git dies right after it.
  - **vcs-transport, receive-pack:** an atomic push follows git's `execute_commands_atomic`. A command refused before the ref transaction (connectivity `missing necessary objects`, `shallow update not allowed`, `authorize`, as git's hidden refs) keeps its error and the others are applied together; before, they all got `atomic push failure`. A `preReceive` verdict refusing some refs by name (`rejectedRefs`; git's pre-receive refuses only whole pushes) counts as an `update` hook refusal: the others get `atomic push failure`. The first refusal of git's `update()` checks (ref name, checked-out branch, deletes, non-fast-forward, `bad ref`, the `update` hook) stops the checks, so later `update` hooks no longer run, and the others get `atomic push failure`; a stale old value now fails the transaction (`atomic transaction failed` for every ref in it), as git's ref transaction does when it commits. A branch pointing at a non-commit is refused in `update()` after the `update` hook, as git 2.55+'s `ref_transaction_update`, with its wording `invalid new value provided` (atomic or not; was `failed to update ref`). New `strictAtomic` (`ReceivePackServerOptions`, `serveOverDuplex`, `ReceivePackConfig`): an atomic push that refuses any ref refuses them all (`atomic push failure`), the previous behaviour.
  - **vcs-transport, object-info:** the v2 server no longer advertises `object-info` by default and refuses the command (`invalid command 'object-info'`), as git since 2.45 without `transfer.advertiseObjectInfo` (2.43 and 2.44 always advertise it). New `advertiseObjectInfo: true` (`serveOverDuplex`, the HTTP handlers, `ProcessConfiguration`) advertises `object-info=size type`, as git 2.56 (2.45 to 2.55 advertise a bare `object-info`), limited to the attributes the repository facade can answer (`size` needs `getObjectSize`, `type` `getObjectType`; neither: not advertised), and the command now also answers the `type` attribute (`<oid> <size> <type>`). Every requested object is looked up, attributes or not (`<oid> ` for a missing one), as current git. `SERVER_V2_CAPABILITIES` no longer lists `object-info`; new `OBJECT_INFO_CAPABILITY` and `serverV2Capabilities(capabilities, advertiseObjectInfo)`.
  - **vcs-transport-httpeers:** `meshGitHandler` takes `requestPolicy` and defaults it to `"REACHABLE_COMMIT"`, so a `git:read` caller fetches what the refs publish, not every object the repository holds; pass `"ANY"` for git's v2 behaviour.
  - **vcs-workspace:** `createSyncServer` takes `requestPolicy`, passed to its smart-HTTP and duplex servers (default git's: v2 serves any object; `"REACHABLE_COMMIT"` to refuse objects no ref reaches).
- 46f2a01: **Move to `@statewalker/webrun-files` 0.12 and webrun-sync 0.3.** webrun-files, -browser, -mem and -node go from ^0.11.0 to ^0.12.0. webrun-storage, -content-store, -content-transfer and -files-sync go from ^0.2.0 to ^0.3.0, which are their releases on webrun-files 0.12. Both are breaking lines. webrun-files 0.12 resolves `..` segments before any filter, guard or mount sees a path, and throws `Path climbs above the root` for a path above the root. Consumers must move to webrun-files 0.12 too, so a single copy of the core is installed.
  
  - **vcs-store-files:** `GitResolutionStore` without an explicit `worktreePath` now defaults it to `dirname(gitDir)`, not the literal path `<gitDir>/..`. That literal path left the resolution to the store, and with `gitDir` at the root it now throws.
  - **vcs-core:** `decodeTreeEntries` now refuses entry names that git fsck rejects: empty, `.`, `..`, or containing `/`. Such names come only from crafted trees, for example fetched from a remote. Checkout turns entry names into worktree paths, and webrun-files 0.12 resolves `..`, so a tree `sub/` → `..` → `.git/config` would otherwise write into the repository's own `.git`.
- fa05852: **`@statewalker/vcs-workspace/net`: a merge with conflicts stops as git stops, un-ignored files are held, one folder listing per step.**
  
  Behaviour change: by default, `syncWorkspace` no longer commits and pushes a merge with conflict markers. Pass `onConflict: "commit"` (on `openGitWorkspace`, `syncWorkspace` or `integrateCommit`) to keep the former behaviour.
  
  - A merge with conflicts (`onConflict: "stop"`, the default) does what `git merge` does:
    - the merge result is written into the folder: markers for text, the other side beside binary files as `<path>.theirs-<id>`;
    - nothing is committed or pushed, and the branch stays where it was;
    - the merge stays in progress under `refs/workspace/merge/<branch>` (git's `MERGE_HEAD`), never pushed;
    - the sync returns `integration: "conflicted"`, `pushed: false`, `conflicts` and `merge`, with a `conflicted` event.
  - While a merge is in progress, `syncWorkspace` fetches, merges and pushes nothing: it reports the conflicts again (`conflicted` event, `started: false`). `commitWorkspaceChanges` makes no commit and returns `merge`. `integrateCommit` refuses.
  - New: `concludeMerge(ws, { message? })` makes the merge commit with both parents, and the next sync pushes it. It refuses with `UnresolvedConflictsError` (`paths`) while a conflicted text file still has a `<<<<<<<` or `>>>>>>>` marker line, this workspace's stand-in for git's unmerged index entries. Binary conflicts take the folder as it is.
  - New: `abortMerge(ws)` does what `git merge --abort` does: the paths the merge changed get the branch tip's version back, and other edits stay. `readMergeState(ws)`, `hasConflictMarkers(bytes)`, `NoMergeInProgressError`.
  - A merge write cut short is recorded first and finished from the checkout plan by the next commit, sync or conclude, after a restart too. No file gets its markers twice, and a hand resolution made meanwhile is kept.
  - Files back from being ignored are held: when the folder holds content there that history never had (a local-only `.env`, say), it is not committed or written over. It is reported in `skipped` as `unignored-local` until it is named in `commitWorkspaceChanges(ws, { include })` (or `syncWorkspace`'s `include`), or the workspace is opened with `commitUnignored: true` (the former three-way rejoin). `commitWorkspaceChanges` now also takes an options object, and a message string still works.
  - Each step of a sync round lists the folder once. The commit's single `walkFolder` listing gives the snapshot, the nested repositories and the ignored paths, and a checkout's listing gives its check. That is 2 listings for a pulling round instead of 4, and 1 for a pushing one instead of 2. `snapshotFolder` takes a `walk`, and always leaves out the nested repositories its listing shows, besides any it is given: files under a `.git` found during the round are never committed as ordinary files.
  - A rejoin is written ahead: the decision (with its merged result) is recorded before the folder is written. A crash in between never merges the path twice.
  - What was left out when a merge stopped (ignored paths, nested repositories, held files) is frozen in the merge record. `concludeMerge` carries it over from the merge result and `abortMerge` never writes or removes it, even if `ignore` changed or a nested repository was removed during the merge.
  - A conclude cut short after the branch moved never wedges the workspace: the record is dropped once the merge commit is the branch tip. `concludeMerge(ws, { force: true })` skips the marker check.
  - A held file holding the branch's content again is released. Including a held file the branch changed since it was held merges it three ways. Skip records from an earlier version keep their three-way rejoin. An abort of a half-written merge follows its plan. Blobs that records name only in messages stay reachable.
  - `concludeMerge` refuses a conflicted path that was left out of the folder when the merge stopped, if the merge result it would carry over holds markers (`UnresolvedConflictsError.leftOut`), unless `force`. The frozen paths are stored topmost only and matched by set lookups (`pathMatcher`).
- 2d1e1c1: **Network sync of a workspace with a remote repository: `@statewalker/vcs-workspace/net`.**
  
  A new entry point keeps a folder (any `FilesApi`) as commits on one branch and syncs it with a served repository over git's own wire protocol. The root entry is unchanged and still engine-free.
  
  - `openGitWorkspace({ folder, history, branch?, identity?, now?, ignore?, caseInsensitive? })` opens a folder over any vcs-core history; `commitWorkspaceChanges(ws, message?)` commits what changed.
  - `syncWorkspace(ws, remote, { message?, maxAttempts?, signal?, onEvent? })` does four things, never forcing:
    - commits the folder;
    - fetches the remote branch into `refs/remotes/<name>/<branch>`;
    - integrates it: a fast-forward, or a merge commit against the best common ancestor, with git's recursive strategy for several bases;
    - pushes.
  - Text both sides changed is merged byte for byte with `mergeLines`, so CRLF, a missing final newline and non-UTF-8 text are kept.
  - Conflicts are kept in the files and reported in `result.conflicts`, never resolved silently:
    - text gets git's markers, labelled with branch and commit;
    - a binary file keeps ours, with theirs beside it under a unique `<path>.theirs-<id>`;
    - a change against a deletion keeps the change;
    - a file against a directory moves the file aside.
  - Only a lost race is retried: non-fast-forward, fetch first, or a compare-and-swap loss in receive-pack. A declined hook fails at once. Retries stop at `maxAttempts` (default 5).
  - Fetched trees are checked against git's `verify_path` rules before anything is written: a `.git` component in any case, `..`, an absolute path, a backslash or a NUL fails the sync.
  - What a folder cannot hold stays in history: ignored paths, submodule entries, executable modes and symbolic links.
  - On case-insensitive folders, paths differing only in case are moved aside. Case sensitivity is probed when the workspace opens, or set with `caseInsensitive`.
  - Each file is checked again just before a checkout replaces it. New content is staged in a temporary file; an existing file is rewritten in place so it keeps its permissions.
  - A checkout cut short is recorded (`refs/workspace/pending/<branch>`) and finished by the next commit or sync, from a plan stored on the first attempt under `refs/workspace/plan/<branch>`, so retries never merge a merged file twice. Nothing the finish refuses is dropped:
    - an edit made later is merged or moved aside and reported;
    - a path it cannot bring to the plan stops it with the branch unmoved.
  - When a directory becomes a file, ignored files in it are removed. Any other content is kept, such as new files or a submodule's checkout with its `.git`; the target's file goes aside and the path is reported. Nested repositories (a `.git` directory or a `gitdir:` file) are left alone like ignored paths: the branch keeps what it had there. They are reported, with other left-out paths, in `result.skipped` and a `skipped` event. When a path stops being left out (a nested repository removed, `ignore` changed), it comes back by a three-way merge against the version the folder last held (recorded in `refs/workspace/skip/<branch>`). It is reported in `result.rejoined` and a `rejoined` event.
  - `rehashAll` reads every file on every snapshot, for folders whose times can be set back.
  - Folder snapshots skip unchanged files by size and modification time. Racily clean entries (a time within `racyWindowMs`, default 3 s, of the last read) are hashed again.
  - Merge bases are found with git's paint-down-to-common walk.
  - `.git` is refused in its NTFS and HFS+ spellings too. The `.vcs-sync-tmp-` prefix is reserved, and stale temporary files are swept.
  - Failures reject with a `SyncError`. A folder that keeps changing fails with its own message.
  - Remotes:
    - `httpRemote({ url, auth?, fetchImpl? })`: the transport's fetch and push clients over smart HTTP. An httpeers peer connection plugs in as `fetchImpl: meshRemoteFetch(...)`.
    - `duplexRemote({ connect })`: `fetchOverDuplex` / `pushOverDuplex`, one connection per operation.
  - `createSyncServer({ repository, refStore, hooks? })` serves the repository over smart HTTP (`fetch`) and over duplex streams (`serve`).
    - Its `subscribe` listeners are called from receive-pack's detached post-receive hook with the refs each push moved, so other workspaces can pull.
    - `server.hooks` plugs the same notification into `meshGitHandler`.
  - New dependency: `@statewalker/vcs-utils`. `@statewalker/vcs-working-tree` (already listed) is now used for streamed blob hashing.
- 87992fd: **`@statewalker/vcs-workspace/net`: conflicts found while recovering stop like a merge conflict.**
  
  Behaviour change: with `onConflict: "stop"` (the default), two recovery steps no longer commit and push the conflicts they find. One is finishing a checkout that was cut short, when it meets a folder edit. The other is bringing back paths that were left out, when they were changed both in the folder and on the branch. Pass `onConflict: "commit"` (on `openGitWorkspace`, `syncWorkspace` or `commitWorkspaceChanges`) to keep the former behaviour.
  
  - The result is written into the folder as before (markers, the other side beside binary files), but nothing of it is committed or pushed. A merge is in progress under `refs/workspace/merge/<branch>`: the sync returns `integration: "conflicted"`, later syncs do nothing more, commits are refused, and `concludeMerge` or `abortMerge` ends it. The marker check covers frozen left-out paths, and `force` skips it.
  - New: `MergeInProgress.kept`, the conflicts where a directory (a nested repository, a submodule's checkout, files of your own) is kept in place of the other side's file. They are still named in `conflicts`, and marked `(directory kept)` in the merge message. When all conflicts are of that kind, `MergeInProgress.hint` says how to get out (conclude keeping the `.theirs-` copy, move the directory, or `onConflict: "commit"`), since an abort brings the same stop back.
  - New: `MergeInProgress.kind` (`"merge" | "recovery" | "rejoin"`, type `MergeKind`), and `CommitOptions.onConflict`.
  - Recovery: the folder's edits become a commit of their own on the commit the checkout started from (`merge.head`; the branch moves there). The checkout's target is `merge.theirs`, and concluding merges the two. Aborting gives every path its version from the edits' commit: your version of each conflicted path, and the start's version elsewhere, so the checkout is undone. An edit made to a file the checkout had already written is in that commit too, so it is kept. The target is not taken, and the next sync merges the remote's commits again.
  - Rejoin: the branch stays (`merge.head`). The folder's copies of the conflicted paths become a commit on it (`merge.theirs`), and concluding merges the two. Aborting gives the folder's copies back and keeps the paths in the skip record, so the next commit brings them back again.
  - Crash safety:
    - The recovery stop is recorded (`writing`) before the first folder write after a conflict, and takes over from the pending checkout. It is finished from the stored plan by the next commit, sync, conclude or abort, then stopped. The branch move to the edits' commit is finished if it was cut short.
    - A rejoin step stopped on is marked written. It counts only while the folder still holds its result and the path is not left out again, so a decision stale since a crash is never replayed over newer work.
    - A conclude cut short after the branch moved also clears the rejoin's records.
  - A first checkout cut short (nothing committed before it) does not commit the edits as a history of their own. The branch takes the target (`merge.head`), the edits are a commit on it (`merge.theirs`), and concluding commits on the target with one parent. Aborting gives the edits back, as edits on top of the target.
  - Files back from being ignored are held before a cut-short checkout is finished, even where the target adds the same path. They are never written over, never taken for edits, and frozen as left out by a stop, so concluding never commits them.
  - New: `abortMerge(ws, { force })` and `MergeAbortRefusedError`. For every kind of merge, as `git reset --merge` does, an abort is refused when it would discard edits made since the stop to a file that merged cleanly. Edits to conflicted files are still discarded. `force: true` discards both.

### Patch Changes

- Updated dependencies [03b17ed]
- Updated dependencies [3b82e8b]
- Updated dependencies [2d1e1c1]
- Updated dependencies [3b59cf9]
- Updated dependencies [44b3105]
- Updated dependencies [e509d97]
- Updated dependencies [658066d]
- Updated dependencies [bc7c6e2]
- Updated dependencies [c60d922]
- Updated dependencies [07ace72]
- Updated dependencies [f440ae3]
- Updated dependencies [b6a5d9c]
- Updated dependencies [08309ab]
- Updated dependencies [accab85]
- Updated dependencies [ee92812]
- Updated dependencies [8db23c6]
- Updated dependencies [c2c944f]
- Updated dependencies [c9bfe06]
- Updated dependencies [d04f62d]
- Updated dependencies [8c6e99c]
- Updated dependencies [060fcd0]
- Updated dependencies [6a3a31d]
- Updated dependencies [33612d4]
- Updated dependencies [6964023]
- Updated dependencies [6343211]
- Updated dependencies [5684650]
- Updated dependencies [e77be2f]
- Updated dependencies [bb70139]
- Updated dependencies [0a580e3]
- Updated dependencies [3a69a0f]
- Updated dependencies [0335389]
- Updated dependencies [7392d8e]
- Updated dependencies [60dd7da]
- Updated dependencies [081386c]
- Updated dependencies [c767140]
- Updated dependencies [46f2a01]
- Updated dependencies [b124917]
- Updated dependencies [b758bc0]
  - @statewalker/vcs-transport@0.4.0
  - @statewalker/vcs-utils@0.4.0
  - @statewalker/vcs-core@0.4.0
  - @statewalker/vcs-working-tree@0.4.0

## 0.3.2

### Patch Changes

- Release of the changes since the last published version:
  
  - files changed: README.md
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @statewalker/vcs-core@0.3.3
  - @statewalker/vcs-transport@0.3.2
  - @statewalker/vcs-working-tree@0.3.2

## 0.1.1

### Patch Changes

- Initial public release from the statewalker multi-repo ecosystem.
- Updated dependencies
  - @statewalker/content-store@0.1.1
  - @statewalker/vcs-core@0.1.1
  - @statewalker/files-sync@0.1.1
  - @statewalker/vcs-transport@0.1.1
  - @statewalker/vcs-working-tree@0.1.1

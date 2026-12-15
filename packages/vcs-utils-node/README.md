# @statewalker/vcs-utils-node

## What it is

The Node.js adapters of the VCS packages: the Node `FilesApi` (`createNodeFilesApi`), the `GitHostEnvironment` of a Node process (`createNodeGitHostEnvironment`: git's environment variables, configuration files, the user id, the clock of a real `gc.pid`), and the host callbacks that need a process or a socket: a hook runner (`createNodeHookRunner`), a signer and a verifier that run `gpg`/`gpgsm`/`ssh-keygen` as git does (`createNodeSigner`, `createNodeVerifier`), and the socket adapter that turns a `net.Socket` into a web `MessagePort` (`socketMessagePort`, `connectSocketPort`, `listenSocketPorts`).

## Why it exists

The VCS packages use only portable (WinterTC) APIs: files go through `FilesApi`, compression through the Web `CompressionStream` API, hashing through portable code, byte transports through `MessagePort`s. The same code runs in browsers, Node.js and workers, and no library imports a `node:*` module (Biome's `noNodejsModules` is an error there). What a library cannot do itself it asks the host for, through `GitHostEnvironment` callbacks and the `FilesApi` it is given. This package is the Node.js host: apart from the Gitea test harness (`vcs-testing-gitea`), it is the only place in `packages/*/src` that imports `node:*`.

## How to use it

```bash
pnpm add @statewalker/vcs-utils-node
```

| Import path | Contents |
|-------------|----------|
| `@statewalker/vcs-utils-node` | Everything below |
| `@statewalker/vcs-utils-node/files` | `createNodeFilesApi()`, `PosixNodeFilesApi`, `NodeFilesApi`, `openRepositoryFiles()`; `createNodeGitHostEnvironment()`, `commandLineConfigOf`, `CommandLineConfigError`; `createNodeHookRunner()`; `createNodeSigner()`, `createNodeVerifier()`; `socketMessagePort()`, `connectSocketPort()`, `listenSocketPorts()` |

### Files

```typescript
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { readText } from "@statewalker/vcs-utils/files";

const files = createNodeFilesApi({ rootDir: "/path/to/project" });
const head = await readText(files, ".git/HEAD"); // "ref: refs/heads/main\n"
```

Paths are resolved against `rootDir`; a path whose `..` would leave it is refused. The result is a `PosixFilesApi`: besides the `FilesApi` calls it has `lstat`, `lstatMany`, `listKinds`, `readlink`, `symlink`, `chmod`, `touch`, so a worktree over it writes executables and symbolic links as git does. It never follows a symbolic link out of the root, and never acts through one: `read` of a link reads nothing, `lstat` describes the link itself. To open a Git repository on disk, pass it to a storage backend such as `createGitFilesBackend()` from `@statewalker/vcs-store-files`. `openRepositoryFiles(rootDir)` is the same `FilesApi` except that a `.git` (or `.git/objects`) the user linked to a directory elsewhere is mounted from its target, as git follows it.

### The host environment

```typescript
import {
  createNodeGitHostEnvironment,
  createNodeHookRunner,
  createNodeSigner,
  createNodeVerifier,
} from "@statewalker/vcs-utils-node/files";

const environment = createNodeGitHostEnvironment({
  hookRunner: createNodeHookRunner(),
  signer: createNodeSigner(),
  verifier: createNodeVerifier(),
});
```

`createNodeGitHostEnvironment()` reads what git reads from its process: `HOME`, `XDG_CONFIG_HOME`, `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM`/`GIT_CONFIG_NOSYSTEM`, the command-line configuration (`GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n`, `GIT_CONFIG_PARAMETERS`: `git -c`), the author and committer identities and dates, `GIT_DIR`/`GIT_WORK_TREE`/`GIT_COMMON_DIR`/`GIT_INDEX_FILE`/`GIT_OBJECT_DIRECTORY`, `GIT_CEILING_DIRECTORIES`, `GIT_NAMESPACE`, the HTTP and diff variables, the effective user id (for `safe.directory`), the current directory, and an `openIpcPort` that connects to git's fsmonitor daemon socket through `connectSocketPort`. Every option has a default from `process.env` and `node:os`; tests and servers pass `env` explicitly so the sandbox's own variables do not leak in. `breakingChanges: true` behaves as a git built with `WITH_BREAKING_CHANGES` (git 3.0's defaults).

Without a `hookRunner` no hook runs; without a `signer` every request to sign fails as git's does when gpg fails; without a `verifier` every signature check reads as git's when its program cannot run. The hook runner spawns each hook (and `sh -c` commands git runs through the shell: trailers' commands, the sequence editor, the fsmonitor hook, credential helpers) with git's variables in the worktree top. The signer runs `gpg --status-fd=2 -bsau <key>` for openpgp and x509, and `ssh-keygen -Y sign` for ssh (the one place here that writes temporary files with `node:fs`, because ssh-keygen reads and writes files); the verifier runs the matching verification and returns its raw output, which `@statewalker/vcs-commands` parses as git does.

### Sockets as MessagePorts

```typescript
import { duplexOverPort } from "@statewalker/webrun-rpc";
import { connectSocketPort, listenSocketPorts } from "@statewalker/vcs-utils-node/files";

// a client: a Unix-domain socket (a path) or a TCP address
const port = await connectSocketPort({ host: "127.0.0.1", port: 9418 });
const call = duplexOverPort(port);
port.start();
for await (const chunk of call([new TextEncoder().encode("0000")])) console.log(chunk);
port.close();

// a server: each accepted connection is handed over as a port
const server = await listenSocketPorts({ port: 9418 }, (served, peer) => {
  console.log("connection from", peer.remoteAddress);
  served.close();
});
await server.close();
```

Portable code (git://, the fsmonitor daemon's IPC, any stream-shaped protocol) talks only to a web `MessagePort`, so a `MessageChannel` in a test, a worker, a WebSocket bridge or a socket serve it alike. This module is the socket end: `socketMessagePort(socket)` turns a `net.Socket` (TCP or Unix-domain, opened `allowHalfOpen: true`) into one end of a `MessageChannel` served with webrun-rpc's `serveDuplexOverPort`, `connectSocketPort(target)` connects and gives that port (rejecting with the connect error), and `listenSocketPorts(target, onPort)` hands each accepted connection to `onPort` with its `SocketPeer` (`remoteAddress`/`remotePort`, TCP only), as `GitDaemon.serve(port, peer)` in `@statewalker/vcs-transport` takes it. The caller speaks `duplexOverPort(port)` (one stream per port), starts the port, and closes it when done.

Backpressure is the stream tier's per-chunk confirmation plus the socket's own: writes wait for `drain`, and the socket is read only as fast as the caller pulls. The end of the caller's input is the socket's half-close (a FIN: the peer still answers), the peer's FIN ends the output; a socket error, an abandoned output or a closed port destroy the socket and close the port.

## Internals

### Writes and lock files

- `write` streams: the chunks go to a temporary file beside the target as they arrive, and the temporary is renamed over the target once complete (`replace-file.ts`, ported from `@statewalker/webrun-files-node`, with an in-place copy fallback for bind-mounted or cross-device targets that never opens the target through a symbolic link). Storing a large object does not hold it in memory, and readers see the old file or the new one, never a partial one; a source that fails leaves the old file in place. `list` hides the temporaries.
- `createExclusive` is `open(path, "wx")` (`O_CREAT | O_EXCL`), after creating the parent directories, so the operating system decides who takes a lock. Lock files (`<ref>.lock`, `packed-refs.lock`, `index.lock`, `gc.pid`) go through `atomicFilesOver(files, gitDir)` from `@statewalker/vcs-utils/files`, which uses it: a lock excludes every other process on the machine, a running `git` included, and every other `FilesApi` instance over the same directory. If another process removes the lock's (empty) directory between the `mkdir` and the `open`, `atomicFilesOver` retries, as git's `raceproof_create_file` does.
- File names are bytes on Linux: a path holding `decodeGitPath` escapes (a git path that is not UTF-8, such as latin-1 `caf\xe9.txt`) goes to the operating system as its bytes (a `Buffer`), and `list` reads names as bytes, so such a name round-trips. A plain UTF-8 path goes as a string.
- `move` is a `rename(2)`, atomic on one filesystem; it reports failure by returning `false`, never by throwing, so callers must check it. A `FilesApi` rooted at `/` accepts absolute paths.
- `list` and `listKinds` throw for a directory they cannot read (`EACCES`); a missing directory lists nothing. Listings come sorted by name unless `listKinds(path, { readdirOrder: true })` asks for the operating system's order.
- `withLstatCache({ maxAgeMs? })` gives a `PosixNodeFilesApi` of the same root that remembers which leading directories it found to be real directories, not links, so each path component is checked once per operation rather than on every call (`Worktree.batch` uses it, and so do `gc()` and `repack()` of `@statewalker/vcs-store-files`, with a 1 s `maxAgeMs`). Removing a file keeps what it verified (gc unlinks thousands of loose objects in one run); removing or moving a directory, or any `ENOENT`/`ENOTDIR`/`ELOOP`, forgets it, so a link that replaces a removed directory is still refused. With `maxAgeMs` the cache is dropped once older than that.
- `rmdir(path)` removes an empty directory only, never recursively, and returns `false` when the directory is not empty or not there (gc removes emptied `objects/xx` directories with it, so a file written meanwhile keeps its directory).

### Dependencies

- `@statewalker/vcs-utils` for the `FilesApi` types, `createMountedFilesApi` and the git path encoding.
- `@statewalker/webrun-files` and `@statewalker/webrun-files-node`, which provide `NodeFilesApi`, the base of `PosixNodeFilesApi`.
- `@statewalker/webrun-rpc` for `serveDuplexOverPort`, the serving side of the socket adapter.

## License

MIT

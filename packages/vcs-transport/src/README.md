# FSM-based Git Protocol Implementation

The servers in this package (upload-pack v0/v1, receive-pack, protocol v2) are finite state machines: tables of transitions plus a handler per state. This page describes that engine and the source layout. The clients are not state machines: the fetch client (`fetch-client/`, git's fetch-pack) and the push client (`push-client/`, git's send-pack) are plain async code over a connection. The public API and its examples are in the [package README](../README.md) and [docs/transports.md](../docs/transports.md).

## Architecture Overview

```
┌──────────────────────────────────────────────────────────────────┐
│                        ProcessContext                             │
│  ┌────────────┐  ┌─────────────┐  ┌────────────┐  ┌───────────┐ │
│  │TransportApi│  │ Repository  │  │  Protocol  │  │  Handler  │ │
│  │   (I/O)    │  │   Facade    │  │   State    │  │  Output   │ │
│  └────────────┘  └─────────────┘  └────────────┘  └───────────┘ │
└──────────────────────────────────────────────────────────────────┘
                              │
                              ▼
              ┌───────────────────────────────┐
              │             FSM               │
              │  transitions + handlers       │
              └───────────────────────────────┘
```

### Design Principles

1. **Explicit FSM**: Transitions defined as tuples `[source, event, target]`
2. **Separated Concerns**: I/O, storage, state, and configuration are separate interfaces
3. **Stop States**: FSM can pause at specific states for HTTP protocol adaptation
4. **Composable**: Error recovery transitions merge with protocol transitions

## Core Components

### FSM Core

The FSM executes state handlers and follows transitions based on events:

```typescript
import { Fsm, type FsmTransition } from "@statewalker/vcs-transport";

// Define transitions
const transitions: FsmTransition[] = [
  ["", "START", "READ_REFS"],          // Initial → READ_REFS
  ["READ_REFS", "REFS_RECEIVED", "SEND_WANTS"],
  ["SEND_WANTS", "DONE", ""],          // → Final state
];

// Define handlers (return events)
const handlers = new Map([
  ["", async () => "START"],
  ["READ_REFS", async (ctx) => {
    await readRefs(ctx);
    return "REFS_RECEIVED";
  }],
  ["SEND_WANTS", async (ctx) => {
    await sendWants(ctx);
    return "DONE";
  }],
]);

// Run FSM
const fsm = new Fsm(transitions, handlers);
await fsm.run(context);
```

### Transition Format

| Source | Event | Target | Meaning |
|--------|-------|--------|---------|
| `""` | `"START"` | `"READ_REFS"` | Initial state → READ_REFS |
| `"STATE"` | `"EVENT"` | `""` | STATE → Final state (exit) |
| `"*"` | `"ERROR"` | `"HANDLE_ERROR"` | Any state → HANDLE_ERROR (wildcard) |
| `"RECOVER"` | `"OK"` | `"*"` | RECOVER → Previous state (return) |

### Stop States and Starting States

`run(context, ...stopStates)` returns when the machine reaches one of the stop states, and a later `run` resumes from there. `setState(state)` starts a fresh machine part way through, which is how the smart-HTTP server runs each POST: the advertisement already went out with `GET /info/refs`, so the upload-pack machine starts at `READ_WANTS`:

```typescript
const fsm = new Fsm(serverFetchTransitions, serverFetchHandlers);
fsm.setState("READ_WANTS");
await fsm.run(context);
```

## Context Types

### ProcessContext

Complete context passed to all FSM state handlers:

```typescript
type ProcessContext = {
  transport: TransportApi;       // Git wire protocol I/O
  repository: RepositoryFacade;  // Pack import/export, object checks
  refStore: RefStore;            // Ref management
  state: ProtocolState;          // Accumulated protocol state
  output: HandlerOutput;         // Handler results
  config: ProcessConfiguration;  // FSM execution options
};
```

### TransportApi

Handles Git wire protocol I/O (`createTransportApi(duplex, state)` builds it over a `Duplex`):

```typescript
interface TransportApi {
  // Pkt-line level
  readPktLine(): Promise<PktLineResult>;
  writePktLine(data: string | Uint8Array): Promise<void>;
  writeFlush(): Promise<void>;
  writeDelimiter(): Promise<void>;

  // Convenience methods
  readLine(): Promise<string | null>;
  writeLine(line: string): Promise<void>;

  // Sideband multiplexing
  readSideband(): Promise<SidebandResult>;
  writeSideband(channel: 1 | 2 | 3, data: Uint8Array): Promise<void>;

  // Pack streaming (side-band or raw)
  readPack(): AsyncGenerator<Uint8Array>;
  readRawPack(hashSize?: number): AsyncGenerator<Uint8Array>;
  writePack(data: AsyncIterable<Uint8Array>): Promise<void>;
  writeRawPack(data: AsyncIterable<Uint8Array>): Promise<void>;

  close?(): Promise<void>;
}
```

### RepositoryFacade

Repository operations for the transport layer. Four methods are required; the many optional ones (`getObjectType`, `getTreeEntries`, `isReachableFrom`, `computeShallowBoundaries`, `resolvePrefix`, `updateShallow`, `alternateRefs`, ...) turn on connectivity checks, request policies, shallow serving and the rest. `createRepositoryFacade({ history })` implements them over a vcs-core `History`:

```typescript
interface RepositoryFacade {
  importPack(packStream: AsyncIterable<Uint8Array>, options?: PackImportOptions): Promise<PackImportResult>;
  exportPack(wants: Set<string>, exclude: Set<string>, options?: ExportPackOptions): AsyncIterable<Uint8Array>;
  has(oid: string): Promise<boolean>;
  walkAncestors(startOid: string): AsyncGenerator<string>;
  // ...optional capabilities
}
```

### ProtocolState

Accumulated state during protocol execution (an excerpt: it also holds the shallow, deepen, filter, wanted-ref and packfile-URI state of a request):

```typescript
declare class ProtocolState {
  refs: Map<string, string>;             // Discovered refs
  wants: Set<string>;                    // Objects to fetch
  haves: Set<string>;                    // Objects client has
  commonBase: Set<string>;               // Common ancestor objects
  capabilities: Set<string>;             // Capabilities the client asked for
  advertisedCapabilities: Set<string>;   // What the server advertised
  protocolVersion?: number;              // 0, 1 or 2

  // Checkpoint support for error recovery
  createCheckpoint(): void;
  restoreCheckpoint(): boolean;
}
```

## Available FSMs

### Push FSM

The server side of push (receive-pack). The client side is not an FSM: it is the push client in
`push-client/` (git's send-pack: refspecs, per-ref checks, thin pack, report-status, over smart
HTTP or a duplex), used by `push` and `pushOverDuplex`.

```typescript
import { serverPushTransitions, serverPushHandlers } from "@statewalker/vcs-transport";

// Server push handler
const serverFsm = new Fsm(serverPushTransitions, serverPushHandlers);
await serverFsm.run(context);
```

**Server Push States:**
```
"" → SEND_ADVERTISEMENT → READ_COMMANDS → READ_PUSH_OPTIONS → AUTHORIZE
   → RECEIVE_PACK → [UNPACK] → CHECK_CONNECTIVITY → RUN_PRE_RECEIVE_HOOK
   → VALIDATE_COMMANDS → APPLY_UPDATES → SEND_STATUS → RUN_POST_RECEIVE_HOOK → ""
```

The proc-receive hook (`proc-receive.ts`) runs between the pre-receive hook and the ref updates for the commands `receive.procReceiveRefs` matches; `connectivity.ts` is git's `check_connected` over the received objects.

### Fetch FSM

The server side of fetch (upload-pack, Protocol V1). The client side is not an FSM: it is the
fetch client in `fetch-client/` (git's fetch-pack: negotiation, shallow, tags, ref updates, over
protocol v2 or v0, smart HTTP or a duplex), used by `fetch` and `fetchOverDuplex`.

```typescript
import { serverFetchTransitions, serverFetchHandlers } from "@statewalker/vcs-transport";

// Server fetch handler
const serverFsm = new Fsm(serverFetchTransitions, serverFetchHandlers);
await serverFsm.run(context);
```

**Server Fetch States:**
```
"" → SEND_ADVERTISEMENT → READ_WANTS → VALIDATE_WANTS
   → READ_SHALLOW_INFO → [COMPUTE_SHALLOW → SEND_SHALLOW_UPDATE]
   → READ_HAVES ⇄ SEND_ACKS → [SEND_FINAL_ACK] → SEND_PACK → ""
                                  (SEND_ERROR on a refused request)
```

**Fetch Features:**
- Multi-ack negotiation (`multi_ack`, `multi_ack_detailed`)
- Shallow clone support (`deepen`, `deepen-since`, `deepen-not`)
- Partial clone filtering (`filter`)
- Sideband multiplexing for progress/errors
- Request policy validation (ADVERTISED, TIP, REACHABLE_COMMIT, REACHABLE_COMMIT_TIP, ANY)
- `include-tag`, `uploadpack.packObjectsHook` (`pack-objects-hook.ts`), keep-alives while the pack is prepared

### Protocol V2 FSM

Git Protocol V2 server implementation (the v2 client is the fetch client):

```typescript
import { serverV2Transitions, serverV2Handlers } from "@statewalker/vcs-transport";
```

**Protocol V2 States:**
```
"" → SEND_CAPABILITIES → READ_COMMAND → HANDLE_LS_REFS | HANDLE_FETCH | HANDLE_OBJECT_INFO | HANDLE_BUNDLE_URI
HANDLE_FETCH → PARSE_FETCH → VALIDATE_FETCH_WANTS → PROCESS_HAVES → CHECK_READY_TO_SEND
   → SEND_ACKS_ONLY | SEND_FETCH_RESPONSE → [SEND_ACKNOWLEDGMENTS] → SEND_SHALLOW_INFO
   → SEND_WANTED_REFS → SEND_PACKFILE → READ_COMMAND
```

**Protocol V2 Commands:**
- `ls-refs`: List refs with `ref-prefix`, `symrefs`, `peel` and `unborn`
- `fetch`: negotiation, shallow and partial clones (`filter`), `ref-in-want`, `sideband-all`, `packfile-uris`, `wait-for-done`
- `object-info`: object sizes and types without fetching (under `transfer.advertiseObjectInfo`)
- `bundle-uri`: the repository's bundle list (under `uploadpack.advertiseBundleURIs`)

### Error Recovery FSM

Composable error handling that can be merged with a protocol FSM. It is exported for custom machines and tested on its own, but none of the package's servers uses it: they report failures to the client in git's words and end the session.

```typescript
import {
  withErrorRecovery,
  withErrorRecoveryHandlers,
  classifyError,
  errorRecoveryTransitions,
  errorRecoveryHandlers,
} from "@statewalker/vcs-transport";

// Merge with protocol transitions
const transitions = withErrorRecovery(serverV2Transitions);
const handlers = withErrorRecoveryHandlers(serverV2Handlers);

// Use the enhanced FSM
const fsm = new Fsm(transitions, handlers);
```

**Error Categories** (`classifyError`):
- `TIMEOUT`: Request/response timeout (retryable)
- `TRANSPORT_ERROR`: Connection issues (reconnectable)
- `PACK_ERROR`: Pack parsing/creation failed (fatal)
- `VALIDATION_ERROR`: Invalid request data (fatal)
- `PROTOCOL_ERROR`: Protocol violation (default, usually fatal)

**Error Recovery States:**
```
*:TIMEOUT         → HANDLE_TIMEOUT → RETRY_OPERATION | CLEANUP
*:TRANSPORT_ERROR → HANDLE_TRANSPORT_ERROR → ATTEMPTING_RECONNECT | CLEANUP
ATTEMPTING_RECONNECT:CONNECTED → RESTORE_STATE → * (previous state)
```

**Checkpoint/Restore:**
```typescript
// Create checkpoint before risky operation
context.state.createCheckpoint();

// On reconnection, restore state
if (context.state.restoreCheckpoint()) {
  // Resume from checkpoint
}
```

## Usage Examples

### Running a server machine by hand

`serveOverDuplex` does this for you; a custom server builds the context and runs the table itself:

```typescript
import type { History } from "@statewalker/vcs-core";
import {
  createRepositoryFacade,
  createTransportApi,
  createTransportRefStore,
  type Duplex,
  Fsm,
  HandlerOutput,
  type ProcessContext,
  ProcessConfiguration,
  ProtocolState,
  serverFetchHandlers,
  serverFetchTransitions,
} from "@statewalker/vcs-transport";

async function serveUploadPack(duplex: Duplex, history: History): Promise<boolean> {
  const state = new ProtocolState();
  const context: ProcessContext = {
    transport: createTransportApi(duplex, state),
    repository: createRepositoryFacade({ history }),
    refStore: createTransportRefStore(history.refs),
    state,
    output: new HandlerOutput(),
    config: new ProcessConfiguration(),
  };
  return new Fsm(serverFetchTransitions, serverFetchHandlers).run(context);
}
```

### Custom FSM Composition

Compose your own FSM by combining transitions:

```typescript
const myTransitions: FsmTransition[] = [
  ...baseProtocolTransitions,
  ...errorRecoveryTransitions,
  // Add custom transitions
  ["CUSTOM_STATE", "CUSTOM_EVENT", "NEXT_STATE"],
];

const myHandlers = new Map([
  ...baseProtocolHandlers,
  ...errorRecoveryHandlers,
  ["CUSTOM_STATE", async (ctx) => { /* ... */ return "CUSTOM_EVENT"; }],
]);
```

## Transports and Adapters

A remote URL becomes a session through a connector in a `GitTransportRegistry`. Smart HTTP
is built in (`createDefaultTransports`); every other transport carries git's own native
protocol over a byte stream (a `Duplex`, or a `MessagePort` the host hands over), with
git-daemon's request line first (`git-upload-pack /repo.git\0host=<host>\0`) so one server
serves any repository its resolver finds; `git://`, ssh and `ext::` get their streams from host
callbacks (`openSocket`, `exec`, `extExec`), and on Node the sockets become ports through
vcs-utils-node's `connectSocketPort`/`listenSocketPorts`. On the serving side, every adapter ends
in `serveGitConnection`:

```ts
const serve = {
  enableReceivePack: true,
  resolveRepository: createBasePathResolver({ files, basePath: "/srv/git", openRepository }),
};
```

Each adapter below is a client connector plus a server entry point taking `serve`. The user
guide, with client and server examples for every transport and the security notes, is
[docs/transports.md](../docs/transports.md).

### MessagePort (Workers, iframes, a MessageChannel)

```ts
// one session per MessageChannel; webrun-rpc's stream tier bounds both directions
transports.register(createMessagePortConnector({
  name: "worker", schemes: ["worker"],
  openPort: () => openPortToWorker(),          // a fresh port per session
}));
serveGitOverPort(port, serve);                  // in the worker, per port

// many sessions over one port (webrun-rpc's multiplexer, a window per session)
await serveGitOverPortMux(port, serve);         // in the worker; at most 64 sessions at once (maxPorts)
const peer = await connectGitOverPortMux(port1);
transports.register(createWebrunConnector({ name: "worker", schemes: ["worker"], call: () => peer.call }));
```

`Duplex.end` ends the client's input, which the server sees as the end of its input while
its answer goes on. The deprecated `createMessagePortDuplex` posted writes without
backpressure and ended with a `"__close__"` string.

### WebSocket

```ts
transports.register(createWebSocketConnector({ connectTimeout: 10_000 })); // ws:// and wss://
await git.clone().setURI("wss://git.example.com/repo.git").setTransports(transports).call();

new WebSocketServer({ port: 8080, maxPayload: DEFAULT_WEBSOCKET_MAX_FRAME_SIZE })
  .on("connection", (socket) => serveGitOverWebSocket(socket as unknown as WebSocketLike, serve));
```

One session per socket, binary frames. A WebSocket has no half-close, so **an empty binary
frame ends its sender's direction** (data frames are never empty). Writes wait while
`bufferedAmount` is above the high water mark; a socket that can pause (the `ws` package's)
pauses while its reader lags. A browser WebSocket cannot pause, so its reader must keep up.
Writes leave in frames of at most 64 KiB (`frameSize`); a received frame over 1 MiB
(`maxFrameSize`) closes the socket with 1009, and the `ws` server's `maxPayload` bounds what
it buffers before that. A socket that fails, or closes without the end frame and without a
normal closure code, fails the read side; a write to a socket that is not open fails.

### libp2p streams (duck-typed, no dependency)

```ts
await node.handle(GIT_LIBP2P_PROTOCOL, ({ stream }) => serveGitOverLibp2pStream(stream, serve));
transports.register(createLibp2pConnector({
  dial: (peer, protocol, { signal }) => node.dialProtocol(peerIdFromString(peer), protocol, { signal }),
  connectTimeout: 30_000,
}));
await git.fetch().setRemote(`libp2p://${peerId}/repo.git`).setTransports(transports).call();
```

Both stream shapes fit: libp2p 3's message streams (async iterable, `send` / `onDrain`,
`close` ending the write side, `abort`) and libp2p 1/2's `{ source, sink, closeWrite?, close? }`.
`Duplex.end` ends the write side without waiting for the peer; `Duplex.close` waits at most
`closeTimeout` (1 s) for what is written to go out, then aborts the stream, so a peer that
stopped reading cannot hold a session (or `serveGitConnection`'s `timeout`) open. A sink
that fails (a closed or reset stream) fails the writes with its error.

### webrun-streams channels (WebRTC, LiveKit, any `Serve`)

```ts
const handler = serveGitOverWebrun(serve);      // register with the channel's serve
transports.register(createWebrunConnector({ name: "peer", schemes: ["peer"], call: () => call }));
```

`webrunClientDuplex` / `webrunServerDuplex` bridge a webrun `Duplex` and a transport
`Duplex` both ways through bounded queues (`createByteQueue`, 1 MiB by default).

### Any other stream

```ts
transports.register(createDuplexConnector({ name: "tcp", schemes: ["tcp"], open: (req) => openStream(req.url) }));
await serveGitConnection({ ...serve, duplex });
```

## Testing

The FSM unit tests live with the package's other tests, which `pnpm --filter @statewalker/vcs-transport test` runs (`vitest.config.ts` includes `tests/**/*.test.ts`):

```
packages/vcs-transport/tests/unit/
├── fsm.test.ts                  # Core FSM
├── push-fsm.test.ts             # receive-pack machine
├── fetch-fsm.test.ts            # upload-pack machine
├── protocol-v2-fsm.test.ts      # protocol v2 machine
└── error-recovery-fsm.test.ts   # error recovery tables
```

`src/tests/unit/` still holds older copies of three of them (`fsm`, `push-fsm`, `error-recovery-fsm`), which no test run includes.

## Module Structure

```
packages/vcs-transport/src/
├── adapters/
│   ├── http/                # smart-HTTP server (createFetchHandler) and git's http-backend
│   │                        #   over ServedRepository resolvers (createServedFetchHandler)
│   ├── libp2p-stream/       # git over a libp2p stream (duck-typed)
│   ├── messageport/         # git over a MessagePort (webrun-rpc): messagePortDuplex,
│   │                        #   serveOverPort, serveGitOverPort, the port multiplexer
│   ├── webrun/              # webrun-streams Duplex bridge, serveGitOverWebrun
│   ├── webrun-http/         # smart HTTP over a webrun Duplex
│   └── websocket/           # git over a WebSocket (binary frames)
├── api/                     # Duplex, RepositoryFacade, TransportApi, credentials, results
├── connect/                 # parseGitUrl, connectors (HTTP, git://, ssh, ext::, duplex),
│                            #   GitTransportRegistry, createDefaultTransports, open-session
├── context/                 # ProtocolState, ProcessConfiguration, HandlerOutput,
│                            #   the RefStore over vcs-core refs, namespaced ref stores
├── factories/               # createRepositoryFacade, createTransportApi
├── fetch-client/            # git's fetch-pack: negotiators, shallow, tags, ref updates,
│                            #   dumb HTTP walker, object-info, packfile URIs
├── fsm/
│   ├── fsm.ts, types.ts     # Core FSM
│   ├── fetch/               # upload-pack v0/v1 server, filters, pack-objects hook
│   ├── push/                # receive-pack server, connectivity check, proc-receive
│   ├── protocol-v2/         # protocol v2 server
│   └── error-recovery/      # error recovery tables (not used by the servers)
├── http-client/             # SmartHttpClient: http.* settings, redirects, credential
│                            #   helpers, Digest authentication, post buffers
├── operations/              # fetch, push, lsRemote, *OverDuplex, p2pSync, serveGitConnection,
│                            #   git daemon, base-path resolver, server config, upload-archive
├── protocol/                # pkt-line, side-band, capabilities, report-status, push
│                            #   certificates, hidden refs, namespaces, object formats
├── push-client/             # git's send-pack: refspecs, per-ref status, leases, the pack
├── summary/                 # transport summaries
├── utils/                   # byte queues, idle timeouts, pack stream reader
└── tests/unit/              # stale copies (see Testing)
```

## Related Documentation

- [Transport Package README](../README.md) - Package overview and public API
- [Transport Architecture](../ARCHITECTURE.md) - Overall architecture

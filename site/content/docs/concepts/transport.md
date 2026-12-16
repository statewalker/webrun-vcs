---
title: "The transport"
description: "How StateWalker VCS moves objects and refs: git's wire protocol v0, v1 and v2, upload-pack and receive-pack as state machines, and one implementation over HTTP and any duplex stream."
---

[Concepts](/docs/concepts/) · run it: [Fetch & push example](/examples/fetch-push/)

`vcs-transport` speaks git's own wire protocol, so it can fetch from and push to a git server, and
serve one. It does not need a `git` binary or a socket: the same code runs over an HTTP `fetch`, a
`MessagePort` between tabs or workers, or a WebRTC data channel. The [fetch & push
example](/examples/fetch-push/) clones, pushes and fetches between two repositories in your tab,
first by local path, then over smart HTTP served in the tab.

## Two services: upload-pack and receive-pack

Git has two server roles. **git-upload-pack** sends objects: a fetch or clone talks to it.
**git-receive-pack** takes objects and ref updates: a push talks to it. Both start the same way,
with the server **advertising** its refs (`<id> <ref name>` lines) and its capabilities
(`side-band-64k`, `ofs-delta`, `multi_ack_detailed`, `report-status`, …). Every message is a
**pkt-line**: four hex digits of length, then the payload, at most 65520 bytes; `0000` is a flush.

## A fetch negotiates, then receives one pack

```text title="fetch, protocol v0/v1"
client (fetch)                               server (git-upload-pack)
                                  ◄──────  ref advertisement: <id> <ref>, capabilities
  want <id> (what I lack)         ──────►
  have <id> (what I already have) ──────►
                                  ◄──────  ACK <id> (common) / NAK
  done                            ──────►
                                  ◄──────  pack (side-band: data, progress, errors)
```

The client sends `want` lines for the advertised ids it lacks and `have` lines for commits it
already has, newest first. The server answers `ACK` for haves it has too: those are common, so
neither they nor their ancestors need to be sent. When the client has found enough common ground, or
gives up, it sends `done` and the server streams one [pack](/docs/concepts/object-model/#packs-hold-many-objects-some-as-deltas) with
exactly what is missing, usually a thin pack whose deltas lean on objects the client already has.

The fetch client gives up as git does: in v0/v1 it counts haves "in vain" since the last newly
common commit; in v2 any `ACK` resets the count, and after the first `ACK` the first request that
adds 256 haves says `done`. A clone is a fetch into an empty repository: there is nothing to have.

## Protocol v2 splits the conversation into commands

In protocol v2 the server advertises commands instead of refs, and the client asks for what it
needs: `ls-refs` lists refs (only the prefixes it asks for), `fetch` runs the negotiation and sends
the pack (with filters, `want-ref`, packfile URIs where the server allows them), `object-info`
answers object sizes and types, and `bundle-uri` names bundles to start a clone from. HTTP `fetch`
uses v2 when the server speaks it. Protocol v2 is fetch-only: a push always runs the v1 receive-pack
exchange.

## A push sends commands and a pack, and gets a status per ref

```text title="push"
client (push)                                server (git-receive-pack)
                                  ◄──────  ref advertisement
  <old-id> <new-id> <ref>         ──────►  one command per ref
  pack (objects the server lacks) ──────►
                                  ◄──────  report-status: ok <ref> / ng <ref> <reason>
```

Each command carries the old id the client saw, so a ref that moved since the advertisement is
refused (`ng <ref> failed to update ref`) instead of overwritten. Names must be valid refs under
`refs/`. The client refuses a non-fast-forward update unless the refspec forces it (`+`), and the
server refuses one when configured to, as git's `receive.denyNonFastForwards`. An `atomic` push is
one [ref batch](/docs/concepts/branches-and-merging/#ref-updates-are-atomic-and-logged): every ref changes or none.

## Every server role is a state machine over a duplex

```text title="the layers of vcs-transport"
HTTP operations: fetch · push · lsRemote          Duplex operations: fetchOverDuplex ·
                                                   pushOverDuplex · serveOverDuplex · p2pSync
                         \                        /
              Fsm (transition tables + handlers): upload-pack, receive-pack, protocol v2
                                       │
              TransportApi: pkt-lines, side-band, pack streams
                                       │
              Duplex: async-iterable bytes + write (HTTP body, MessagePort, WebRTC…)
```

Each server role is a table of `[state, event, next state]` transitions and a map of handlers that
do one protocol step each. Smart HTTP is stateless: each POST runs the machine from a saved state
to the next point where it waits for the client. That is also why the same machines can serve a
`MessagePort`. The clients (git's fetch-pack and send-pack) are plain async code over a connection.
Storage stays outside: the transport sees a repository only through a `RepositoryFacade` and a
`RefStore`, which `vcs-transport-adapters` builds from any
[backend](/docs/concepts/storage/#one-history-several-backends).

```ts title="connecting a History"
import { createRepositoryFacade, createTransportRefStore } from "@statewalker/vcs-transport";

// the transport sees a repository only through these two
const repository = createRepositoryFacade({ history }); // pack import/export, has, ancestry
const refStore = createTransportRefStore(history.refs);
```

Failures differ by layer: HTTP operations throw with git's words (`fatal: repository '<url>/' not
found` for a 404, an `AuthenticationError` for 401/403); duplex operations (`fetchOverDuplex`,
`pushOverDuplex`) return `{ success: false, error }` instead of throwing. From a browser, an
HTTP server must allow CORS; most git servers (GitHub, GitLab) do not, and a page reaches them
through a [same-origin front](/docs/packages/vcs-transport/transports/#browsers-and-servers-without-cors)
(`createGitHttpPassThrough`).

## The same protocol over any transport

A remote command finds its transport by the URL. Smart HTTP (and git's dumb HTTP protocol, for
fetching) is built in; local paths and `file://` are served in process. `git://`, ssh and `ext::`
run once the host supplies the byte stream (`createDefaultTransports({ openSocket, exec, extExec
})`), as a `MessagePort` or a `Duplex`: on Node, `connectSocketPort` from
`@statewalker/vcs-utils-node/files` turns a socket into one. Any other scheme (`ws://`, `libp2p://`,
`httpeers://`, a worker) is served by a connector registered with `Git.fromWorkingCopy(workingCopy,
{ transports })`. The [transports reference](/docs/packages/vcs-transport/transports/) has a
client and a server example for each, and the security notes for serving.

## Where to go next

- The [transports reference](/docs/packages/vcs-transport/transports/): HTTP, git://, ssh,
  MessagePort, WebSocket, libp2p and HTTPeers, client and server.
- The [vcs-transport reference](/docs/packages/vcs-transport/): entry points, constraints and
  failure messages.
- [vcs-transport-httpeers](/docs/packages/vcs-transport-httpeers/): git and LFS between the peers of
  an httpeers mesh.
- [Architecture](/docs/architecture/): why one transport serves servers and peers.

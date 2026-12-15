/**
 * Transport Helper Utilities
 *
 * Provides adapters and helpers for using the new VCS transport API over a
 * webrun-streams channel.
 *
 * Migrated off the retired `@statewalker/vcs-port-webrtc`: the old path was
 * RTCDataChannel -> MessagePort (`createDataChannelPort`) -> transport `Duplex`
 * (`createMessagePortDuplex`). The new path wraps the data channel as a webrun
 * `ByteChannel` (`byteChannelFromDataChannel`), turns it into a pipe for
 * `webrun-rpc`'s port stack (`messageTargetOverByteChannel`), multiplexes
 * logical calls over it (`createPeerMux`: one port per call), and bridges each
 * call to the git transport with `webrunClientDuplex` / `serveGitOverWebrun`.
 *
 * Each call starts with git-daemon's request line (`git-upload-pack /repo.git\0host=peer\0`),
 * as `git://` does, so one handler serves both fetch (upload-pack) and push (receive-pack).
 */

import { pushToDeployWorkingCopy } from "@statewalker/vcs-commands";
import { DefaultSerializationApi, type History, isSymbolicRef } from "@statewalker/vcs-core";
import {
  type Duplex,
  encodeGitProtocolRequest,
  type FetchResult,
  fetchOverDuplex,
  type GitProtocolService,
  type PushResult,
  pushOverDuplex,
  type ReceiveCommand,
  type RepositoryFacade,
  serveGitOverWebrun,
  type RefStore as TransportRefStore,
  webrunClientDuplex,
} from "@statewalker/vcs-transport";
import { createVcsRepositoryFacade } from "@statewalker/vcs-transport-adapters";
import type { WorkingCopy } from "@statewalker/vcs-working-tree";
import {
  byteChannelFromDataChannel,
  messageTargetOverByteChannel,
} from "@statewalker/webrun-streams-signaling";
import { createPeerMux as createPortStackMux, type PeerMux } from "./peer-mux.js";

/**
 * A multiplexer over a single peer connection: each `call` opens a fresh
 * logical git exchange, `serve` registers this side as a git server. The two
 * peers pick opposite `side`s so their port ids never collide.
 */
export type { PeerMux };

/**
 * Wrap an established `RTCDataChannel` as a multiplexed peer connection.
 *
 * @param channel - The open data channel to the peer.
 * @param side - `"initiator"` for the offering peer, `"responder"` for the
 *   answering peer (matches the WebRTC signaling role).
 */
export function createPeerMux(channel: RTCDataChannel, side: "initiator" | "responder"): PeerMux {
  const { target, signal, maxMessageSize } = messageTargetOverByteChannel(
    byteChannelFromDataChannel(channel),
  );
  return createPortStackMux(target, { side, signal, maxMessageSize });
}

/**
 * Create a transport RefStore adapter from History refs.
 *
 * Adapts the core History refs interface to the transport RefStore interface.
 */
export function createRefStoreAdapter(history: History): TransportRefStore {
  const refs = history.refs;

  return {
    async get(name: string): Promise<string | undefined> {
      const ref = await refs.resolve(name);
      return ref?.objectId;
    },

    async update(name: string, oid: string): Promise<void> {
      const ZERO_OID = "0".repeat(40);
      if (oid === ZERO_OID) {
        await refs.remove(name);
      } else {
        await refs.set(name, oid);
      }
    },

    async listAll(): Promise<Iterable<[string, string]>> {
      const result: Array<[string, string]> = [];
      for await (const ref of refs.list()) {
        if (!isSymbolicRef(ref) && ref.objectId) {
          result.push([ref.name, ref.objectId]);
        }
      }
      return result;
    },

    async getSymrefTarget(name: string): Promise<string | undefined> {
      const ref = await refs.get(name);
      if (ref && isSymbolicRef(ref)) {
        return ref.target;
      }
      return undefined;
    },

    async isRefTip(oid: string): Promise<boolean> {
      for await (const ref of refs.list()) {
        if (!isSymbolicRef(ref) && ref.objectId === oid) {
          return true;
        }
      }
      return false;
    },
  };
}

/**
 * Create a repository facade and ref store from a History instance.
 *
 * Returns both objects needed for transport operations.
 */
export function createRepositoryContext(history: History): {
  repository: RepositoryFacade;
  refStore: TransportRefStore;
} {
  const serialization = new DefaultSerializationApi({ history });
  const repository = createVcsRepositoryFacade({ history, serialization });
  const refStore = createRefStoreAdapter(history);
  return { repository, refStore };
}

/**
 * Fetch from a peer over the multiplexed connection.
 *
 * @param mux - The peer multiplexer (see {@link createPeerMux})
 * @param history - Local History instance to fetch into
 * @param refspecs - Optional refspecs to fetch
 * @returns Fetch result
 */
export async function fetchFromPeer(
  mux: PeerMux,
  history: History,
  refspecs?: string[],
): Promise<FetchResult> {
  const { repository, refStore } = createRepositoryContext(history);

  return fetchOverDuplex({
    duplex: await openPeerSession(mux, "git-upload-pack"),
    repository,
    refStore,
    refspecs: refspecs ?? ["+refs/heads/*:refs/remotes/peer/*"],
  });
}

/**
 * Push to a peer over the multiplexed connection.
 *
 * @param mux - The peer multiplexer (see {@link createPeerMux})
 * @param history - Local History instance to push from
 * @param refspecs - Optional refspecs to push
 * @returns Push result
 */
export async function pushToPeer(
  mux: PeerMux,
  history: History,
  refspecs?: string[],
): Promise<PushResult> {
  const { repository, refStore } = createRepositoryContext(history);

  return pushOverDuplex({
    duplex: await openPeerSession(mux, "git-receive-pack"),
    repository,
    refStore,
    refspecs: refspecs ?? ["refs/heads/main:refs/heads/main"],
  });
}

/** The path both peers name their repository by in the request line. */
export const PEER_REPOSITORY_PATH = "/repo.git";

/** The virtual host of the request line (git-daemon's `host=`). */
const PEER_HOST = "peer";

/**
 * Open one git session to the peer: a fresh call whose first pkt-line is git-daemon's
 * request line naming `service`, as git's `git://` transport sends it.
 */
export async function openPeerSession(mux: PeerMux, service: GitProtocolService): Promise<Duplex> {
  const duplex = webrunClientDuplex(mux.call);
  await duplex.write(
    encodeGitProtocolRequest({ service, path: PEER_REPOSITORY_PATH, host: PEER_HOST }),
  );
  return duplex;
}

/** What a window serves: its repository and, when it has one, its working copy. */
export interface ServedPeerRepository {
  history: History;
  /**
   * The working copy of `history`: receive-pack serves the repository as git's non-bare one
   * under `receive.denyCurrentBranch=updateInstead`. Absent: served bare.
   */
  workingCopy?: WorkingCopy;
}

/** Options of {@link servePeer}. */
export interface ServePeerOptions {
  /**
   * Called once a push the peer made has moved refs (git's post-receive): the commands that
   * landed. The working tree is already updated when the current branch moved.
   */
  onPush?: (commands: readonly ReceiveCommand[]) => void;
}

/**
 * Register this side as a git server for incoming peer requests.
 *
 * Serves git-daemon's protocol over every call the peer opens: `git-upload-pack` answers
 * its fetches and `git-receive-pack` its pushes (git-daemon's `--enable=receive-pack`).
 * Served with its working copy, the repository is a non-bare one under
 * `receive.denyCurrentBranch=updateInstead`: a push of the checked-out branch updates the
 * working tree and the index as well (`pushToDeployWorkingCopy`), and is refused with git's
 * reason ("Working directory has unstaged changes") while the working tree has changes.
 * Served as a bare History, a push moves the ref only. Returns the teardown that stops
 * accepting new calls.
 *
 * @param mux - The peer multiplexer (see {@link createPeerMux})
 * @param source - The History or repository to serve, or a function giving the current one
 *   for each request (undefined while no repository is open: the peer is told there is none)
 * @param options - {@link ServePeerOptions}
 * @returns Teardown that unregisters the server handler
 */
export function servePeer(
  mux: PeerMux,
  source: History | ServedPeerRepository | (() => History | ServedPeerRepository | undefined),
  options: ServePeerOptions = {},
): () => Promise<void> {
  const current = typeof source === "function" ? source : () => source;
  return mux.serve(
    serveGitOverWebrun({
      enableReceivePack: true,
      resolveRepository: async (path) => {
        const served = path === PEER_REPOSITORY_PATH ? current() : undefined;
        if (!served) return undefined;
        const { history, workingCopy } =
          "history" in served ? served : { history: served, workingCopy: undefined };
        const onPush = options.onPush;
        return {
          ...createRepositoryContext(history),
          settings: {
            ...(workingCopy
              ? {
                  bare: false,
                  denyCurrentBranch: "updateInstead" as const,
                  updateWorktree: (_ref: string, newOid: string) =>
                    pushToDeployWorkingCopy(workingCopy, newOid),
                }
              : {}),
            ...(onPush ? { hooks: { postReceive: (commands) => onPush(commands) } } : {}),
          },
        };
      },
    }),
  );
}

/**
 * HTTP Smart Protocol server handlers.
 *
 * Implements the Git Smart HTTP protocol:
 * - GET /info/refs?service=git-upload-pack - Ref advertisement (v0), or the capability
 *   advertisement with `Git-Protocol: version=2`
 * - POST /git-upload-pack - Pack negotiation and transfer (v0), or one stateless v2 command
 *   (`ls-refs`, `fetch`, `object-info`) with `Git-Protocol: version=2`
 * - GET /info/refs?service=git-receive-pack, POST /git-receive-pack - push (v0 only: git has
 *   no v2 push)
 */

import type { MemoryProfile } from "@statewalker/vcs-core";
import type { RepositoryFacade } from "../../api/repository-facade.js";
import {
  type ProcessContext as AdapterProcessContext,
  getOutput,
  setConfig,
  setOutput,
  setRefStore,
  setRepository,
  setState,
  setTransport,
} from "../../context/context-adapters.js";
import { HandlerOutput } from "../../context/handler-output.js";
import { namespacedRefStore } from "../../context/namespaced-ref-store.js";
import type {
  ProcessConfiguration,
  UploadPackRequestPolicy,
} from "../../context/process-config.js";
import type { ProcessContext, RefStore } from "../../context/process-context.js";
import { ProtocolState } from "../../context/protocol-state.js";
import { createTransportApi } from "../../factories/transport-api-factory.js";
import type { PackObjectsHook } from "../../fsm/fetch/pack-objects-hook.js";
import {
  defaultUploadPackCapabilities,
  serverFetchHandlers,
  serverFetchTransitions,
} from "../../fsm/fetch/server-fetch-fsm.js";
import {
  type UploadPackFilterPolicy,
  withFilterCapability,
} from "../../fsm/fetch/upload-pack-filter.js";
import { peelFully } from "../../fsm/fetch/upload-pack-graph.js";
import type { UploadPackConfig, UploadPackHooks } from "../../fsm/fetch/upload-pack-hooks.js";
import { Fsm } from "../../fsm/fsm.js";
import { serverV2Handlers, serverV2Transitions } from "../../fsm/protocol-v2/server-v2-fsm.js";
import {
  type ServerV2CapabilityOptions,
  serverV2Capabilities,
} from "../../fsm/protocol-v2/types.js";
import {
  DEFAULT_RECEIVE_PACK_WRITE_TIMEOUT_MS,
  type PushCertSettings,
  pushCertificatesOf,
  type ReceiveDenyAction,
  type ReceivePackConfig,
  type ReceivePackHooks,
  type ReceivePackLogger,
} from "../../fsm/push/receive-pack-types.js";
import {
  receivePackCapabilitiesOf,
  releaseReceivePack,
  serverPushHandlers,
  serverPushTransitions,
} from "../../fsm/push/server-push-fsm.js";
import { receivePackRefs, visibleRefs } from "../../protocol/hidden-refs.js";
import {
  formatOf,
  receivePackV0Capabilities,
  uploadPackV0Capabilities,
} from "../../protocol/object-format.js";
import { encodeFlush, encodePacketLine } from "../../protocol/pkt-line-codec.js";
import { pushCertNonce } from "../../protocol/push-cert.js";
import { gitNamespacePrefix } from "../../protocol/ref-namespace.js";
import { processSessionId, validSessionId } from "../../protocol/session-id.js";
import { readStreamWithIdleTimeout, withWriteTimeout } from "../../utils/idle-timeout.js";
import { createSimpleDuplex } from "./http-duplex.js";

/**
 * HTTP request information needed by handlers.
 */
export interface HttpRequest {
  /** HTTP method (GET, POST) */
  method: string;
  /** Request URL path */
  path: string;
  /** Query parameters */
  query: Record<string, string>;
  /** Request headers */
  headers: Record<string, string>;
  /** Request body as readable stream (for POST) */
  body?: ReadableStream<Uint8Array>;
}

/**
 * HTTP response to send back.
 */
export interface HttpResponse {
  /** HTTP status code */
  status: number;
  /** Response headers */
  headers: Record<string, string>;
  /**
   * Response body: bytes, or a stream (`handleUploadPack` streams the pack as it is written,
   * pulled by the reader: a slow client slows the pack writer down).
   */
  body: Uint8Array | ReadableStream<Uint8Array>;
}

/**
 * Server options for HTTP handlers.
 */
export interface HttpServerOptions {
  /**
   * Which objects upload-pack serves by id (see {@link UploadPackRequestPolicy}). Default as
   * git: "ADVERTISED" over protocol v0/v1, "ANY" over v2 (git's v2 serves any object it has).
   * Set "REACHABLE_COMMIT" to refuse, over both versions, objects no branch or tag reaches
   * (`ERR upload-pack: not our ref <oid>`); git has no such v2 setting.
   */
  requestPolicy?: UploadPackRequestPolicy;
  /** Advertised capabilities */
  capabilities?: string[];
  /**
   * Side-band keep-alive interval (ms) while upload-pack prepares the pack, until its first
   * byte (default 5000, as git's `uploadpack.keepAlive`; 0: none).
   */
  keepAliveMs?: number;
  /**
   * Largest request body accepted, in bytes after `Content-Encoding: gzip` is undone; a larger
   * one is answered 413. Default: {@link DEFAULT_MAX_UPLOAD_PACK_REQUEST_BYTES} for
   * upload-pack, {@link DEFAULT_MAX_RECEIVE_PACK_REQUEST_BYTES} for receive-pack (a push
   * carries its pack). With gzip, the compressed body is held to the same limit (plus gzip's
   * worst-case overhead). An upload-pack request is read whole before upload-pack runs (as
   * git's http-backend buffers it), so an over-limit one is always a 413.
   */
  maxRequestBodyBytes?: number;
  /**
   * Answer `Git-Protocol: version=2` upload-pack requests with protocol v2 (default true);
   * false serves them v0, as a server without v2.
   */
  protocolV2?: boolean;
  /** Capabilities of the v2 advertisement (default {@link SERVER_V2_CAPABILITIES}) */
  v2Capabilities?: string[];
  /**
   * Protocol v2: advertise and serve `object-info` (`object-info=size type`, as git with
   * `transfer.advertiseObjectInfo`). Default false, as git: not advertised, and a request for
   * it is refused ("invalid command 'object-info'").
   */
  advertiseObjectInfo?: boolean | "legacy";
  /**
   * upload-pack's partial clone filters (git's `uploadpack.allowFilter` and
   * `uploadpackfilter.*`; see `UploadPackFilterPolicy`). Default: none advertised.
   */
  uploadPackFilter?: UploadPackFilterPolicy;
  /**
   * upload-pack over v0/v1: git's `uploadpack.allow*SHA1InWant` (see
   * `ServeOverDuplexOptions.uploadPackRequestPolicy`); `requestPolicy` wins over it
   */
  uploadPackRequestPolicy?: UploadPackRequestPolicy;
  /** Protocol v2: `fetch=... ref-in-want` and `want-ref` (git's `uploadpack.allowRefInWant`) */
  allowRefInWant?: boolean;
  /** Protocol v2: `fetch=... sideband-all` (git's `uploadpack.allowSidebandAll`) */
  allowSidebandAll?: boolean;
  /** Protocol v2 acknowledges every have held (git before 2.45; see `ProcessConfiguration`) */
  acknowledgeEveryHave?: boolean;
  /**
   * Protocol v2 upload-pack as git before 2.45 (`process_args`, `parse_want_ref`): a
   * `packfile-uris` argument taken whatever `uploadpack.blobPackfileUri` says (a second one
   * adding to the first), `wanted-refs` listed in request order with repeated want-refs kept.
   * Default false: git 2.45+ takes `packfile-uris` only with a configured URI and keeps
   * want-refs in a strmap (hash order, a repeated one refused)
   */
  uploadPackBefore245?: boolean;
  /**
   * upload-pack: limits for small hosts (vcs-core's `MemoryProfile`: the delta window and
   * cache, the big-file threshold) every served pack is written under, over v0/v1 and v2.
   * Wins over the repository facade's own (`HistoryFacadeConfig.memory`). Unset: the
   * facade's, else the defaults.
   */
  memory?: MemoryProfile;
  /**
   * Protocol v2: `fetch=... packfile-uris` and the `uploadpack.blobPackfileUri` values
   * (`<object-hash> <pack-hash> <uri>`): objects left out of the pack for a client taking
   * their URI's protocol (with `sideband-all`)
   */
  blobPackfileUris?: readonly string[];
  /**
   * Protocol v2: git's `uploadpack.advertiseBundleURIs`: `bundle-uri` advertised and answered
   * with these lines, the served repository's `bundle.*` settings as `<key>=<value>` in config
   * order (`bundle_uri_command`). Undefined: not advertised, and the command refused
   */
  bundleUris?: readonly string[];
  /** git's `transfer.advertiseSID`: `session-id=<sessionId>` advertised by both services */
  advertiseSID?: boolean;
  /** The id {@link advertiseSID} advertises (default `processSessionId()`) */
  sessionId?: string;
  /**
   * Protocol v2: the `promisor-remote` capability's value (git's `promisor.advertise`,
   * `promisorRemoteAdvertisement`). Each smart-HTTP request is its own upload-pack, as git's
   * http-backend: what a client accepts in `ls-refs` does not reach its `fetch`
   */
  promisorRemoteInfo?: string;
  /** upload-pack: git's `uploadpack.packObjectsHook`, as the host runs it (`PackObjectsHook`) */
  packObjectsHook?: PackObjectsHook;
  /** receive-pack (push) hooks, limits and ref policies */
  receivePack?: ReceivePackServerOptions;
  /** upload-pack (fetch) hooks and hidden refs */
  uploadPack?: UploadPackServerOptions;
  /**
   * Hidden ref patterns of both services (git's `transfer.hideRefs`; see `isRefHidden`):
   * not advertised (nor listed by v2 `ls-refs`), a v2 `want-ref` of one is an unknown ref,
   * and a push changing one is refused ("deny updating a hidden ref"). The services' own
   * patterns (`uploadPack.hideRefs`, `receivePack.hideRefs`) come after these. Not access
   * control, as in git: hidden history stays fetchable by id under the "ANY" (v2's default),
   * "TIP" and reachable request policies, and HEAD naming a hidden branch is still advertised.
   */
  hideRefs?: string[];
  /**
   * The ref namespace served (http-backend's `GIT_NAMESPACE`; see
   * `ServeOverDuplexOptions.namespace`): both services see and write only its refs, named
   * without its prefix. A value git refuses answers 500, as http-backend dies.
   */
  namespace?: string;
  /** Logs hook failures that cannot reach the client (default: console.error) */
  logger?: ReceivePackLogger;
}

/**
 * upload-pack settings of the smart-HTTP server.
 *
 * @example
 * ```ts
 * createFetchHandler({
 *   resolveRepository,
 *   uploadPack: {
 *     hideRefs: ["refs/internal"],
 *     hooks: {
 *       authorize: (request, ctx) =>
 *         ctx.request?.headers.authorization === `Bearer ${token}` || "access denied",
 *     },
 *   },
 * });
 * ```
 */
export interface UploadPackServerOptions {
  /**
   * The hooks: `authorize` sees the wants of every request before the negotiation and may
   * refuse with `ERR <message>`; `postUpload` starts once a pack was sent.
   */
  hooks?: UploadPackHooks;
  /**
   * Hidden ref patterns of upload-pack, after `hideRefs` (git's `uploadpack.hideRefs`); not
   * access control (see {@link HttpServerOptions.hideRefs})
   */
  hideRefs?: string[];
}

/**
 * receive-pack settings of the smart-HTTP server. The request body limit is
 * {@link HttpServerOptions.maxRequestBodyBytes}.
 *
 * @example
 * ```ts
 * createFetchHandler({
 *   resolveRepository,
 *   receivePack: {
 *     hooks: {
 *       authorize: (_commands, ctx) =>
 *         ctx.request?.headers.authorization === `Bearer ${token}` || "permission denied",
 *       postReceive: (commands) => notify(commands),
 *     },
 *     maxCommands: 1000,
 *   },
 * });
 * ```
 */
export interface ReceivePackServerOptions {
  /**
   * The hooks. A push `authorize` refuses as a whole is answered 403 before its body is read;
   * `postReceive` starts once the report is written.
   */
  hooks?: ReceivePackHooks;
  /** Most commands in one push; more is a 400 (default 65536) */
  maxCommands?: number;
  /**
   * A request body that brings nothing for this long (ms) is abandoned: the push is answered
   * `unpack request idle for … ms` (default {@link DEFAULT_RECEIVE_PACK_IDLE_TIMEOUT_MS}; 0: none)
   */
  idleTimeoutMs?: number;
  /**
   * A client that takes no answer byte for this long (ms) is dropped and the run ends (its
   * quarantined objects discarded): default {@link DEFAULT_RECEIVE_PACK_WRITE_TIMEOUT_MS}; 0: none
   */
  writeTimeoutMs?: number;
  /** A hook still running after this long (ms) refuses its commands (default: none) */
  hookTimeoutMs?: number;
  /**
   * Side-band keep-alive interval (ms) while a received push is checked (default 5000, as
   * git's `receive.keepAlive`; 0: none)
   */
  keepAliveMs?: number;
  /** Allow ref deletions (default true; false: "deletion prohibited" under refs/heads/) */
  allowDeletes?: boolean;
  /** Allow non-fast-forward branch updates (default false) */
  allowNonFastForward?: boolean;
  /** Whether the repository has no working tree (default: `repository.isBare()`, else true) */
  bare?: boolean;
  /**
   * Refuse updating the checked-out branch of a non-bare repository (default true; see
   * `ReceiveDenyAction` for git's other `receive.denyCurrentBranch` values)
   */
  denyCurrentBranch?: boolean | ReceiveDenyAction;
  /** Refuse deleting the branch HEAD names (default true) */
  denyDeleteCurrent?: boolean | ReceiveDenyAction;
  /** The branch HEAD names (default: `refStore.getSymrefTarget("HEAD")`) */
  currentBranch?: string;
  /**
   * The branches the HEAD of each non-bare worktree uses, linked worktrees included (git's
   * `find_shared_symref`; see `ReceivePackConfig.checkedOutBranches`). A repository on disk
   * with linked worktrees must list them, or a push can move a branch another worktree has
   * checked out. Default: `currentBranch` unless bare.
   */
  checkedOutBranches?: readonly string[];
  /** `denyCurrentBranch: "updateInstead"`: see `ReceivePackConfig.updateWorktree` */
  updateWorktree?: ReceivePackConfig["updateWorktree"];
  /** Accept shallow pushes (git's `receive.shallowUpdate`; default false) */
  shallowUpdate?: boolean;
  /**
   * Hidden ref patterns of receive-pack, after the server's `hideRefs` (git's
   * `receive.hideRefs`): not advertised, and refused ("deny updating a hidden ref")
   */
  hideRefs?: string[];
  /**
   * An atomic push fails as a whole when any command is refused (default false: as git, a
   * command refused before the ref transaction — missing objects, shallow, `authorize`,
   * `preReceive` — keeps its error and the others still land together; see
   * `ReceivePackConfig.strictAtomic`)
   */
  strictAtomic?: boolean;
  /**
   * Run post-receive before the side-band closes, awaited, its messages relayed to the client
   * (git's receive-pack); default: detached once the report is out
   */
  relayPostReceive?: boolean;
  /** A push that is not atomic updates refs in two batches (git 2.5x; see `ReceivePackConfig`) */
  batchNonAtomic?: boolean;
  /** Each ref of a push that is not atomic updated after its update hook (git 2.43) */
  interleaveUpdateHook?: boolean;
  /** Objects published before the commands are checked (git's receive-pack; see `ReceivePackConfig`) */
  publishBeforeUpdate?: boolean;
  /** pre-receive sees the commands refused before it too (git's receive-pack; see `ReceivePackConfig`) */
  preReceiveSeesRefused?: boolean;
  /** git's `receive.procReceiveRefs` (see `ReceivePackConfig.procReceiveRefs`) */
  procReceiveRefs?: readonly string[];
  /** A receive-pack setting git cannot read (see `ReceivePackConfig.configError`) */
  receivePackConfigError?: string;
  /** git's `receive.advertisePushOptions` (default: advertised; see `ServeOverDuplexOptions`) */
  advertisePushOptions?: boolean;
  /** git's `receive.advertiseAtomic` (default: advertised; see `ServeOverDuplexOptions`) */
  advertiseAtomic?: boolean;
  /** git's `receive.maxInputSize` (see `ReceivePackConfig.maxInputSize`) */
  maxInputSize?: number;
  /** The largest object a pushed pack may hold (see `ReceivePackConfig.maxObjectSize`) */
  maxObjectSize?: number;
  /** Signed pushes (see `ReceivePackConfig.pushCertificates`) */
  pushCertificates?: PushCertSettings;
  /** git's `receive.certNonceSeed` (over `pushCertificates.nonceSeed`) */
  certNonceSeed?: string;
  /** git's `receive.certNonceSlop` (over `pushCertificates.nonceSlop`) */
  certNonceSlop?: number;
  /** git's `receive.keepAlive` in ms, over {@link keepAliveMs} (see `ServeOverDuplexOptions`) */
  receiveKeepAliveMs?: number;
  /** git's `receive.unpackLimit` (see `ReceivePackConfig.unpackLimit`) */
  unpackLimit?: number;
  /** What runs once a push is done (see `ReceivePackConfig.afterPush`) */
  afterPush?: ReceivePackConfig["afterPush"];
  /** `receive.fsckObjects`: the fsck of each push's objects (see `ReceivePackConfig.fsckObjects`) */
  fsckObjects?: ReceivePackConfig["fsckObjects"];
}

/**
 * What a handler is told besides the request: the repository path (for the hooks) and, with
 * `done`, a callback given the promise of the whole run (settled once the streamed response
 * is written and the run's quarantine released), for what must last as long as the run
 * (`ServedRepository.around`).
 */
export interface HttpHandlerContext {
  repoPath?: string;
  done?: (finished: Promise<void>) => void;
  /** The authenticated user (http-backend's `REMOTE_USER`), for receive-pack's hooks */
  remoteUser?: string;
  /** The client's address (http-backend's `REMOTE_ADDR`), for receive-pack's hooks */
  remoteAddr?: string;
}

/** Default idle timeout of a POST /git-receive-pack body. */
export const DEFAULT_RECEIVE_PACK_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

/** Default request body limit of POST /git-upload-pack (git's `http.maxRequestBuffer`). */
export const DEFAULT_MAX_UPLOAD_PACK_REQUEST_BYTES = 10 * 1024 * 1024;

/** Default request body limit of POST /git-receive-pack. */
export const DEFAULT_MAX_RECEIVE_PACK_REQUEST_BYTES = 1024 * 1024 * 1024;

const textEncoder = new TextEncoder();

/** upload-pack's hidden ref patterns: `transfer.hideRefs`, then `uploadpack.hideRefs`. */
function uploadPackHiddenRefs(options: HttpServerOptions): string[] {
  return [...(options.hideRefs ?? []), ...(options.uploadPack?.hideRefs ?? [])];
}

/** receive-pack's hidden ref patterns: `transfer.hideRefs`, then `receive.hideRefs`. */
function receivePackHiddenRefs(options: HttpServerOptions): string[] {
  return [...(options.hideRefs ?? []), ...(options.receivePack?.hideRefs ?? [])];
}

/** The refs a request sees: a namespace's (`options.namespace`), else all of them. */
interface ServedRefView {
  refStore: RefStore;
  /** The namespace's prefix ("" without one) */
  namespace: string;
  /** What the request's `ProcessConfiguration` gets of the namespace */
  config: Pick<ProcessConfiguration, "namespace" | "namespaceHead">;
}

/**
 * `options.namespace` applied to `refStore` (`namespacedRefStore`); with `head`, receive-pack's
 * `head_name` (the repository's own HEAD) too. A bad namespace is http-backend's death: 500.
 */
async function servedRefView(
  refStore: RefStore,
  options: HttpServerOptions,
  head = false,
): Promise<ServedRefView | HttpResponse> {
  let namespace: string;
  try {
    namespace = gitNamespacePrefix(options.namespace);
  } catch (error) {
    return plain(500, (error as Error).message);
  }
  if (!namespace) return { refStore, namespace, config: {} };
  const namespaceHead =
    head && options.receivePack?.currentBranch === undefined
      ? await refStore.getSymrefTarget?.("HEAD")
      : undefined;
  return {
    refStore: namespacedRefStore(refStore, namespace),
    namespace,
    config: { namespace, ...(namespaceHead !== undefined ? { namespaceHead } : {}) },
  };
}

/** upload-pack's hooks with the request they run for. */
function uploadPackConfig(
  options: HttpServerOptions,
  request: HttpRequest,
  repoPath: string | undefined,
): UploadPackConfig {
  return {
    hooks: options.uploadPack?.hooks,
    logger: options.logger,
    ...(options.packObjectsHook ? { packObjectsHook: options.packObjectsHook } : {}),
    request: {
      method: request.method,
      path: request.path,
      query: request.query,
      headers: request.headers,
    },
    repoPath,
  };
}

/**
 * git's http-backend `hdr_nocache`, sent with every info/refs and rpc response: neither the
 * advertisement nor a negotiation answer may come from a cache.
 */
export const NO_CACHE_HEADERS: Readonly<Record<string, string>> = {
  Expires: "Fri, 01 Jan 1980 00:00:00 GMT",
  Pragma: "no-cache",
  "Cache-Control": "no-cache, max-age=0, must-revalidate",
};

/** A request body larger than the server's limit (answered 413). */
export class RequestBodyTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`request body larger than ${limit} bytes`);
    this.name = "RequestBodyTooLargeError";
  }
}

/**
 * The request body as the protocol reads it: gzip undone (git's remote-curl gzips request
 * bodies) and cut at `limit` bytes, streamed. `tooLarge()` tells whether the limit was hit.
 * Returns an HTTP error response instead for an encoding it cannot undo, or a declared
 * `Content-Length` over the limit.
 *
 * The limit holds for the inflated bytes and, with gzip, for the compressed ones too (plus
 * gzip's worst-case overhead): a decompressor takes input faster than it hands output on, so
 * the inflated count alone would let a client push far more than `limit` bytes. At the
 * limit, the source is cancelled: nothing more is read from the client.
 */
function requestBody(
  request: HttpRequest,
  body: ReadableStream<Uint8Array>,
  limit: number,
): { body: ReadableStream<Uint8Array>; tooLarge: () => boolean } | HttpResponse {
  const encoding = (header(request, "content-encoding") ?? "").trim().toLowerCase();
  if (encoding !== "" && encoding !== "identity" && encoding !== "gzip" && encoding !== "x-gzip") {
    return plain(415, `Unsupported Content-Encoding: ${encoding}`);
  }
  const gzip = encoding === "gzip" || encoding === "x-gzip";
  const declared = Number(header(request, "content-length") ?? Number.NaN);
  const compressedLimit = gzip ? limit + Math.ceil(limit / 16384) * 5 + 64 : limit;
  if (declared > compressedLimit) {
    return plain(413, new RequestBodyTooLargeError(limit).message);
  }
  let exceeded = false;
  const onExceeded = () => {
    exceeded = true;
  };
  const input = limitStream(body, compressedLimit, limit, onExceeded);
  const decoded = gzip
    ? limitStream(
        input.pipeThrough(
          new DecompressionStream("gzip") as unknown as ReadableWritablePair<
            Uint8Array,
            Uint8Array
          >,
        ),
        limit,
        limit,
        onExceeded,
      )
    : input;
  return { body: decoded, tooLarge: () => exceeded };
}

/**
 * `source`, pulled one chunk at a time, failing with {@link RequestBodyTooLargeError} once
 * more than `max` bytes went through; the source is cancelled then.
 */
function limitStream(
  source: ReadableStream<Uint8Array>,
  max: number,
  limit: number,
  onExceeded: () => void,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let total = 0;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let next: ReadableStreamReadResult<Uint8Array>;
        try {
          next = await reader.read();
        } catch (error) {
          controller.error(error);
          return;
        }
        if (next.done) {
          controller.close();
          return;
        }
        total += next.value.byteLength;
        if (total > max) {
          onExceeded();
          const error = new RequestBodyTooLargeError(limit);
          controller.error(error);
          await reader.cancel(error).catch(() => {});
          return;
        }
        controller.enqueue(next.value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * The whole request body (at most `limit` bytes), as git's http-backend buffers an
 * upload-pack request before upload-pack runs: an over-limit body is a 413, never a response
 * cut short after its status went out.
 */
async function bufferBody(
  body: ReadableStream<Uint8Array>,
): Promise<{ bytes: Uint8Array } | { error: unknown }> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = body.getReader();
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
      size += next.value.byteLength;
    }
  } catch (error) {
    return { error };
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes };
}

function header(request: HttpRequest, name: string): string | undefined {
  const direct = request.headers[name];
  if (direct !== undefined) return direct;
  for (const [key, value] of Object.entries(request.headers)) {
    if (key.toLowerCase() === name) return value;
  }
  return undefined;
}

/**
 * upload-pack dying as it reads its config (a filter setting it cannot read): nothing of the
 * service is sent, the response a server error
 */
function uploadPackConfigError(options: HttpServerOptions): HttpResponse | undefined {
  const error = options.uploadPackFilter?.configError;
  return error === undefined ? undefined : plain(500, `fatal: ${error}`);
}

function plain(status: number, message: string): HttpResponse {
  return {
    status,
    headers: { "Content-Type": "text/plain" },
    body: textEncoder.encode(message),
  };
}

/** The capabilities upload-pack advertises by default (GET /info/refs). */
const DEFAULT_UPLOAD_PACK_CAPABILITIES = [
  "multi_ack",
  "multi_ack_detailed",
  "side-band",
  "side-band-64k",
  "thin-pack",
  "no-progress",
  "include-tag",
  "ofs-delta",
  "shallow",
  "no-done",
];

/** The session id advertised (`transfer.advertiseSID`), or undefined. */
function advertisedSessionId(options: HttpServerOptions): string | undefined {
  return options.advertiseSID
    ? (validSessionId(options.sessionId) ?? processSessionId())
    : undefined;
}

/** The v0 want policy: `requestPolicy`, else `uploadpack.allow*SHA1InWant`, else "ADVERTISED". */
function v0RequestPolicy(options: HttpServerOptions): UploadPackRequestPolicy {
  return options.requestPolicy ?? options.uploadPackRequestPolicy ?? "ADVERTISED";
}

/**
 * upload-pack's v0 capabilities over HTTP: the given ones, or the defaults with git's
 * `allow-tip-sha1-in-want` / `allow-reachable-sha1-in-want` for the want policy; `filter`
 * with uploadpack.allowFilter; `session-id=` with transfer.advertiseSID.
 */
function v0UploadPackCapabilities(options: HttpServerOptions): string[] {
  const capabilities = withFilterCapability(
    options.capabilities ?? [
      ...DEFAULT_UPLOAD_PACK_CAPABILITIES,
      ...allowWantCapabilities(v0RequestPolicy(options)),
    ],
    options.uploadPackFilter,
  );
  const sid = advertisedSessionId(options);
  if (sid !== undefined && !capabilities.some((c) => c.startsWith("session-id="))) {
    capabilities.push(`session-id=${sid}`);
  }
  return capabilities;
}

/** The `allow-*-sha1-in-want` capabilities of a want policy (write_v0_ref). */
function allowWantCapabilities(policy: UploadPackRequestPolicy): string[] {
  const out: string[] = [];
  if (policy === "TIP" || policy === "REACHABLE_COMMIT_TIP" || policy === "ANY") {
    out.push("allow-tip-sha1-in-want");
  }
  if (policy === "REACHABLE_COMMIT" || policy === "REACHABLE_COMMIT_TIP" || policy === "ANY") {
    out.push("allow-reachable-sha1-in-want");
  }
  return out;
}

/**
 * Handles GET /info/refs?service=git-upload-pack
 *
 * Returns ref advertisement in smart HTTP format. With `repository` (its `peelTag`), each
 * annotated tag is followed by its peeled line (`<oid> <tag>^{}`), as git advertises them:
 * clients follow tags by the commits they point at.
 *
 * @param refStore - Ref store for reading refs
 * @param options - Server options
 * @param repository - Repository facade, to peel annotated tags
 * @returns HTTP response
 */
export async function handleInfoRefs(
  servedRefs: RefStore,
  options: HttpServerOptions = {},
  repository?: RepositoryFacade,
  version1 = false,
): Promise<HttpResponse> {
  const unreadable = uploadPackConfigError(options);
  if (unreadable) return unreadable;
  const view = await servedRefView(servedRefs, options);
  if ("status" in view) return view;
  const { refStore, namespace } = view;
  // Get all refs but the hidden ones
  const refs = visibleRefs(await refStore.listAll(), uploadPackHiddenRefs(options), namespace);

  // Build ref advertisement
  const chunks: Uint8Array[] = [];

  // Service announcement line
  chunks.push(encodePacketLine("# service=git-upload-pack\n"));
  chunks.push(encodeFlush());
  // a client asking for v1: upload-pack's `version 1` line before the advertisement
  if (version1) chunks.push(encodePacketLine("version 1\n"));

  // Default capabilities (copied: the symref below must not change the caller's array)
  // `object-format=sha256` for a SHA-256 repository (a SHA-1 one advertises as before)
  const format = formatOf(repository);
  const capabilities = v0UploadPackCapabilities(options);

  // Add symref capability if HEAD is a symbolic ref
  if (refStore.getSymrefTarget) {
    const headTarget = await refStore.getSymrefTarget("HEAD");
    if (headTarget) {
      capabilities.push(`symref=HEAD:${headTarget}`);
    }
  }

  // First ref with capabilities
  // git's send_ref order, `object-format=` and `agent=` last
  const advertised = uploadPackV0Capabilities(capabilities, format);
  if (refs.length > 0) {
    const [firstRefName, firstOid] = refs[0] as [string, string];
    const capsStr = advertised.join(" ");
    chunks.push(encodePacketLine(`${firstOid} ${firstRefName}\0${capsStr}\n`));
    const firstPeeled = await peelFully(repository, firstOid);
    if (firstPeeled) chunks.push(encodePacketLine(`${firstPeeled} ${firstRefName}^{}\n`));

    // Remaining refs
    for (let i = 1; i < refs.length; i++) {
      const [refName, oid] = refs[i] as [string, string];
      chunks.push(encodePacketLine(`${oid} ${refName}\n`));
      const peeled = await peelFully(repository, oid);
      if (peeled) chunks.push(encodePacketLine(`${peeled} ${refName}^{}\n`));
    }
  } else {
    // Empty repo - send capabilities with the null id
    const capsStr = advertised.join(" ");
    chunks.push(encodePacketLine(`${format.nullId} capabilities^{}\0${capsStr}\n`));
  }
  // git's advertise_shallow_grafts: a shallow repository's shallow commits after the refs
  for (const oid of (await refStore.getShallow?.()) ?? []) {
    chunks.push(encodePacketLine(`shallow ${oid}\n`));
  }

  chunks.push(encodeFlush());

  // Concatenate all chunks
  const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const body = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }

  return {
    status: 200,
    headers: {
      "Content-Type": "application/x-git-upload-pack-advertisement",
      ...NO_CACHE_HEADERS,
    },
    body,
  };
}

/**
 * Whether a `Git-Protocol` header asks for protocol v2. The value holds `key=value` parameters
 * separated by `:` (git's `GIT_PROTOCOL`), e.g. `version=2` or `version=2:object-format=sha1`.
 * As git's `determine_protocol_version_server`, the entries are split on `:` exactly and not
 * trimmed: `foo : version=2` asks for no version (v0).
 */
export function requestsProtocolV2(gitProtocol: string | undefined): boolean {
  if (!gitProtocol) return false;
  return gitProtocol.split(":").some((param) => param === "version=2");
}

/**
 * The protocol version a `Git-Protocol` header asks for, as git's
 * `determine_protocol_version_server`: the highest `version=<n>` among its `:`-separated
 * parameters (0 without any).
 *
 * @example
 * ```ts
 * requestedProtocolVersion("version=1");           // 1
 * requestedProtocolVersion("version=1:version=2"); // 2
 * ```
 */
export function requestedProtocolVersion(gitProtocol: string | undefined): 0 | 1 | 2 {
  let version: 0 | 1 | 2 = 0;
  for (const param of (gitProtocol ?? "").split(":")) {
    if (param === "version=2") version = 2;
    else if (param === "version=1" && version < 1) version = 1;
  }
  return version;
}

/** Whether `request` carries `Git-Protocol: version=2` (and v2 is not switched off). */
export function isProtocolV2Request(
  request: HttpRequest,
  options: HttpServerOptions = {},
): boolean {
  return options.protocolV2 !== false && requestsProtocolV2(header(request, "git-protocol"));
}

/**
 * Handles GET /info/refs?service=git-upload-pack with `Git-Protocol: version=2`.
 *
 * Returns the v2 capability advertisement: `version 2`, one capability per line and a flush.
 * As git's http-backend, without the smart-HTTP `# service=git-upload-pack` preamble, which it
 * writes only for v0.
 *
 * @example
 * ```ts
 * const response = handleInfoRefsV2();
 * // "version 2", "agent=…", "ls-refs=unborn", "fetch=shallow wait-for-done", …, flush
 * ```
 */
/** What the v2 advertisement adds: `ref-in-want`, `session-id=`. */
function v2CapabilityOptions(options: HttpServerOptions): ServerV2CapabilityOptions {
  const sid = advertisedSessionId(options);
  return {
    ...(options.allowRefInWant ? { allowRefInWant: true } : {}),
    ...(options.allowSidebandAll ? { allowSidebandAll: true } : {}),
    ...(options.blobPackfileUris?.length ? { packfileUris: true } : {}),
    ...(sid !== undefined ? { sessionId: sid } : {}),
    ...(options.bundleUris !== undefined ? { bundleUri: true } : {}),
    ...(options.promisorRemoteInfo !== undefined
      ? { promisorRemote: options.promisorRemoteInfo }
      : {}),
  };
}

export function handleInfoRefsV2(
  options: HttpServerOptions = {},
  repository?: Pick<RepositoryFacade, "getObjectSize" | "getObjectType" | "objectFormat">,
): HttpResponse {
  const unreadable = uploadPackConfigError(options);
  if (unreadable) return unreadable;
  const chunks: Uint8Array[] = [encodePacketLine("version 2\n")];
  for (const capability of serverV2Capabilities(
    options.v2Capabilities,
    options.advertiseObjectInfo,
    repository,
    options.uploadPackFilter,
    v2CapabilityOptions(options),
  )) {
    chunks.push(encodePacketLine(`${capability}\n`));
  }
  chunks.push(encodeFlush());
  return {
    status: 200,
    headers: {
      "Content-Type": "application/x-git-upload-pack-advertisement",
      ...NO_CACHE_HEADERS,
    },
    body: concatBytes(chunks),
  };
}

/**
 * Handles POST /git-upload-pack
 *
 * Runs the fetch negotiation and sends pack data (protocol v0; see
 * {@link handleUploadPackV2} for a `Git-Protocol: version=2` request).
 *
 * @param request - HTTP request with body
 * @param repository - Repository facade for pack export
 * @param refStore - Ref store for reading refs
 * @param options - Server options
 * @returns HTTP response
 */
export async function handleUploadPack(
  request: HttpRequest,
  repository: RepositoryFacade,
  servedRefs: RefStore,
  options: HttpServerOptions = {},
  context: HttpHandlerContext = {},
): Promise<HttpResponse> {
  const unreadable = uploadPackConfigError(options);
  if (unreadable) return unreadable;
  const view = await servedRefView(servedRefs, options);
  if ("status" in view) return view;
  const { refStore, namespace } = view;
  const requestBytes = await readUploadPackRequest(request, options);
  if (!(requestBytes instanceof Uint8Array)) return requestBytes;

  const state = new ProtocolState();

  // What GET /info/refs advertised: the refs but the hidden ones
  const hiddenRefs = uploadPackHiddenRefs(options);
  for (const [refName, oid] of visibleRefs(await refStore.listAll(), hiddenRefs, namespace)) {
    state.refs.set(refName, oid);
  }

  // What GET /info/refs advertised; the client's first want line picks from it (the FSM sets
  // `state.capabilities` to that request, possibly empty)
  for (const cap of v0UploadPackCapabilities(options)) {
    state.advertisedCapabilities.add(cap);
  }

  const config: ProcessConfiguration = {
    requestPolicy: v0RequestPolicy(options),
    ...(options.uploadPackFilter ? { uploadPackFilter: options.uploadPackFilter } : {}),
    maxEmptyBatches: 10,
    keepAliveMs: options.keepAliveMs,
    hiddenRefs,
    ...(options.memory ? { memory: options.memory } : {}),
    ...view.config,
    uploadPack: uploadPackConfig(options, request, context.repoPath),
    // each POST is one request of a stateless negotiation (git's --stateless-rpc)
    statelessRpc: true,
  };

  // Run server FSM starting from READ_WANTS state
  // (ref advertisement was already sent in GET /info/refs)
  const fsm = new Fsm(serverFetchTransitions, serverFetchHandlers);
  fsm.setState("READ_WANTS");
  return streamUploadPack(requestBytes, fsm, { repository, refStore, state, config }, context);
}

/**
 * Handles POST /git-upload-pack with `Git-Protocol: version=2`.
 *
 * Runs one v2 command (`ls-refs`, `fetch` or `object-info`) with the v2 server FSM and streams
 * its response. Stateless, as git's http-backend: every request starts from a fresh state and
 * reads the command at once (GET /info/refs sent the capability advertisement), and a `fetch`
 * round carries all the client's haves, so nothing is kept between requests. The request body
 * is read whole first (gzip undone, at most `maxRequestBodyBytes`); the pack is streamed as
 * it is written.
 *
 * @example
 * ```ts
 * if (isProtocolV2Request(request)) {
 *   return handleUploadPackV2(request, repository, refStore);
 * }
 * ```
 */
export async function handleUploadPackV2(
  request: HttpRequest,
  repository: RepositoryFacade,
  servedRefs: RefStore,
  options: HttpServerOptions = {},
  context: HttpHandlerContext = {},
): Promise<HttpResponse> {
  const unreadable = uploadPackConfigError(options);
  if (unreadable) return unreadable;
  const view = await servedRefView(servedRefs, options);
  if ("status" in view) return view;
  const { refStore } = view;
  const requestBytes = await readUploadPackRequest(request, options);
  if (!(requestBytes instanceof Uint8Array)) return requestBytes;

  const state = new ProtocolState();
  // The v2 packfile section is always side-band-64k multiplexed (never advertised in v2)
  state.capabilities.add("side-band-64k");

  const config: ProcessConfiguration = {
    serverCapabilities: options.v2Capabilities,
    advertiseObjectInfo: options.advertiseObjectInfo,
    ...(options.uploadPackFilter ? { uploadPackFilter: options.uploadPackFilter } : {}),
    // git's v2 upload-pack serves any object it has
    requestPolicy: options.requestPolicy ?? "ANY",
    ...(options.allowRefInWant ? { allowRefInWant: true } : {}),
    ...(options.allowSidebandAll ? { allowSidebandAll: true } : {}),
    ...(options.acknowledgeEveryHave ? { acknowledgeEveryHave: true } : {}),
    ...(options.uploadPackBefore245 ? { uploadPackBefore245: true } : {}),
    ...(options.memory ? { memory: options.memory } : {}),
    ...(options.blobPackfileUris?.length ? { blobPackfileUris: options.blobPackfileUris } : {}),
    ...(options.bundleUris !== undefined ? { bundleUris: options.bundleUris } : {}),
    ...(advertisedSessionId(options) !== undefined
      ? { sessionId: advertisedSessionId(options) }
      : {}),
    ...(options.promisorRemoteInfo !== undefined
      ? { promisorRemote: options.promisorRemoteInfo }
      : {}),
    keepAliveMs: options.keepAliveMs,
    hiddenRefs: uploadPackHiddenRefs(options),
    ...view.config,
    uploadPack: uploadPackConfig(options, request, context.repoPath),
    // one command per request (git's serve loop with --stateless-rpc); more are ignored
    statelessRpc: true,
  };

  const fsm = new Fsm(serverV2Transitions, serverV2Handlers);
  fsm.setState("READ_COMMAND");
  return streamUploadPack(requestBytes, fsm, { repository, refStore, state, config }, context);
}

/**
 * The upload-pack request body, read whole (as git's http-backend buffers it, so an
 * over-limit body is a 413, never a response cut short after its status went out), or the
 * error response.
 */
async function readUploadPackRequest(
  request: HttpRequest,
  options: HttpServerOptions,
): Promise<Uint8Array | HttpResponse> {
  if (!request.body) return plain(400, "Missing request body");
  const maxBytes = options.maxRequestBodyBytes ?? DEFAULT_MAX_UPLOAD_PACK_REQUEST_BYTES;
  const input = requestBody(request, request.body, maxBytes);
  if ("status" in input) return input;
  const buffered = await bufferBody(input.body);
  if ("error" in buffered) {
    if (input.tooLarge()) return plain(413, new RequestBodyTooLargeError(maxBytes).message);
    return plain(400, `Cannot read request body: ${String(buffered.error)}`);
  }
  return buffered.bytes;
}

/**
 * Runs an upload-pack FSM over `requestBytes` and streams what it writes as the response
 * body: each write waits until the reader pulled the previous chunk (a slow client slows the
 * pack writer down; the pack is never buffered).
 *
 * A failure before the first write is a 500 (git's http-backend answers an empty 200 there,
 * its upload-pack having died before writing; the 500 carries the message). After the first
 * write the status is out, so every failure must still reach the client: one the FSM reported
 * in band (`errorReported`: an `ERR` line, or band 3 of the side-band) ends the response
 * normally; any other is written as an `ERR <message>` pkt-line, which git's client takes as
 * a remote error wherever a pkt-line may come; and where no pkt-line can come (raw pack bytes
 * were out, `streamBroken`) or the FSM threw, the response stream is aborted.
 */
async function streamUploadPack(
  requestBytes: Uint8Array,
  fsm: Fsm<ProcessContext>,
  parts: Pick<ProcessContext, "repository" | "refStore" | "state" | "config">,
  context: HttpHandlerContext = {},
): Promise<HttpResponse> {
  // An identity TransformStream with no readable buffer
  const pipe = new TransformStream<Uint8Array, Uint8Array>(
    undefined,
    { highWaterMark: 1 },
    { highWaterMark: 0 },
  );
  const out = pipe.writable.getWriter();
  let started: (() => void) | undefined;
  const firstWrite = new Promise<"started">((resolve) => {
    started = () => resolve("started");
  });
  const writer = (data: Uint8Array) => {
    started?.();
    return out.write(data);
  };

  const duplex = createSimpleDuplex(
    (async function* () {
      if (requestBytes.length > 0) yield requestBytes;
    })(),
    writer,
  );
  const ctx: ProcessContext = {
    ...parts,
    transport: createTransportApi(duplex, parts.state),
    output: new HandlerOutput(),
  };

  type Failure = { error: Error; how: "reported" | "err-line" | "abort" };
  const run: Promise<Failure | undefined> = fsm.run(ctx).then(
    () => {
      const output = ctx.output;
      if (!output.error) return undefined;
      const error = new Error(output.error);
      if (output.streamBroken) return { error, how: "abort" };
      return { error, how: output.errorReported ? "reported" : "err-line" };
    },
    (error: unknown) => ({
      error: error instanceof Error ? error : new Error(String(error)),
      how: "abort",
    }),
  );
  // Until the FSM writes, a failure can still be a 500; after that the status is sent
  const first = await Promise.race([run.then(() => "finished" as const), firstWrite]);
  if (first === "finished") {
    const failure = await run;
    if (failure) {
      await out.abort(failure.error).catch(() => {});
      return plain(500, failure.error.message);
    }
  }
  const finished = run.then(async (failure) => {
    if (failure?.how === "abort") {
      await out.abort(failure.error).catch(() => {});
      return;
    }
    if (failure?.how === "err-line") {
      try {
        await out.write(encodePacketLine(`ERR ${failure.error.message}\n`));
      } catch {
        // the client is gone
      }
    }
    await out.close().catch(() => {});
  });
  context.done?.(finished);

  return {
    status: 200,
    headers: {
      "Content-Type": "application/x-git-upload-pack-result",
      ...NO_CACHE_HEADERS,
    },
    body: pipe.readable,
  };
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const body = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return body;
}

/**
 * receive-pack's capabilities: `push-options` only while `receive.advertisePushOptions` allows,
 * `atomic` unless `receive.advertiseAtomic` is false.
 */
function receivePackCapabilities(options: HttpServerOptions): string[] {
  const offered = [...receivePackCapabilitiesOf(options.capabilities, options.receivePack ?? {})];
  // transfer.advertiseSID: after push-options (show_ref)
  const sid = advertisedSessionId(options);
  if (sid !== undefined && !offered.some((c) => c.startsWith("session-id="))) {
    offered.push(`session-id=${sid}`);
  }
  return offered;
}

/**
 * Handles GET /info/refs?service=git-receive-pack
 *
 * Returns ref advertisement for push operations.
 *
 * @param refStore - Ref store for reading refs
 * @param options - Server options
 * @returns HTTP response
 */
export async function handleReceivePackInfoRefs(
  servedRefs: RefStore,
  options: HttpServerOptions = {},
  version1 = false,
  repository?: Pick<RepositoryFacade, "alternateRefs" | "objectFormat">,
): Promise<HttpResponse> {
  // receive-pack dies reading its config (receive.procReceiveRefs without a value): nothing
  // is advertised, the response a server error
  const unreadable = options.receivePack?.receivePackConfigError;
  if (unreadable !== undefined) return plain(500, unreadable);
  const view = await servedRefView(servedRefs, options);
  if ("status" in view) return view;
  const { refStore, namespace } = view;
  // The refs under refs/ but the hidden ones (write_head_info: never HEAD)
  const refs = receivePackRefs(await refStore.listAll(), receivePackHiddenRefs(options), namespace);
  // write_head_info: then the alternates' refs as `.have`, each object id once and none an
  // advertised ref names
  const seen = new Set(refs.map(([, oid]) => oid));
  for (const oid of (await repository?.alternateRefs?.()) ?? []) {
    if (seen.has(oid)) continue;
    seen.add(oid);
    refs.push([".have", oid]);
  }

  // Build ref advertisement
  const chunks: Uint8Array[] = [];

  // Service announcement line
  chunks.push(encodePacketLine("# service=git-receive-pack\n"));
  chunks.push(encodeFlush());
  // a client asking for v1 (or v2, which push lacks: v0): receive-pack's `version 1` line
  if (version1) chunks.push(encodePacketLine("version 1\n"));

  const format = formatOf(repository);
  // receive.certNonceSeed: this request's nonce (a later POST checks it statelessly)
  const certs = pushCertificatesOf(options.receivePack ?? {}).pushCertificates;
  const nonce =
    certs?.nonceSeed !== undefined
      ? pushCertNonce(
          certs.nonceSeed,
          certs.serviceDir ?? ".",
          certs.now?.() ?? Math.floor(Date.now() / 1000),
          format,
        )
      : undefined;
  // show_ref's line: git's order, push-cert in its place, object-format and agent always
  const capabilities = receivePackV0Capabilities(receivePackCapabilities(options), format, {
    ...(nonce !== undefined ? { pushCertNonce: nonce } : {}),
  });

  // First ref with capabilities
  if (refs.length > 0) {
    const [firstRefName, firstOid] = refs[0] as [string, string];
    const capsStr = capabilities.join(" ");
    chunks.push(encodePacketLine(`${firstOid} ${firstRefName}\0${capsStr}\n`));

    // Remaining refs
    for (let i = 1; i < refs.length; i++) {
      const [refName, oid] = refs[i] as [string, string];
      chunks.push(encodePacketLine(`${oid} ${refName}\n`));
    }
  } else {
    // Empty repo - send capabilities with the null id
    const capsStr = capabilities.join(" ");
    chunks.push(encodePacketLine(`${format.nullId} capabilities^{}\0${capsStr}\n`));
  }

  chunks.push(encodeFlush());

  // Concatenate all chunks
  const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const body = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }

  return {
    status: 200,
    headers: {
      "Content-Type": "application/x-git-receive-pack-advertisement",
      ...NO_CACHE_HEADERS,
    },
    body,
  };
}

/**
 * Handles POST /git-receive-pack
 *
 * Runs receive-pack over the request body and streams its answer. The commands are read
 * first and handed to the `authorize` hook: until then a failure is an HTTP error (400 for a
 * malformed request or too many commands, 403 for a push `authorize` refuses as a whole, 413
 * for a body over the limit), and the pack is not read. Once the commands are authorized the
 * response head goes out at once, before the pack is read, so a relay that bounds a call by
 * its response head does not time out a long push; side-band keep-alive packets follow while
 * the push is checked, then the report. From then on every failure is answered in band (an
 * `unpack <error>` line for a pack that could not be read: over the limit, idle, corrupt).
 * The `postReceive` hook starts once the report is written.
 *
 * @param request - HTTP request with body
 * @param repository - Repository facade for pack import
 * @param refStore - Ref store for reading/writing refs
 * @param options - Server options
 * @param context - The repository path (for the hooks)
 * @returns HTTP response
 */
export async function handleReceivePack(
  request: HttpRequest,
  repository: RepositoryFacade,
  servedRefs: RefStore,
  options: HttpServerOptions = {},
  context: HttpHandlerContext = {},
): Promise<HttpResponse> {
  if (!request.body) return plain(400, "Missing request body");
  const unreadable = options.receivePack?.receivePackConfigError;
  if (unreadable !== undefined) return plain(500, unreadable);
  const view = await servedRefView(servedRefs, options, true);
  if ("status" in view) return view;
  const { refStore, namespace } = view;

  const limit = options.maxRequestBodyBytes ?? DEFAULT_MAX_RECEIVE_PACK_REQUEST_BYTES;
  const input = requestBody(request, request.body, limit);
  if ("status" in input) return input;
  const rp = options.receivePack ?? {};

  const state = new ProtocolState();
  // what GET /info/refs advertised: the refs under refs/ but the hidden ones
  const hiddenRefs = receivePackHiddenRefs(options);
  for (const [refName, oid] of receivePackRefs(await refStore.listAll(), hiddenRefs, namespace)) {
    state.refs.set(refName, oid);
  }
  // state.capabilities stays empty: READ_COMMANDS takes the client's request from the first
  // command (assuming a capability it did not ask for would misread the body)

  // An identity TransformStream with no readable buffer: each write waits for the reader
  const pipe = new TransformStream<Uint8Array, Uint8Array>(
    undefined,
    { highWaterMark: 1 },
    { highWaterMark: 0 },
  );
  const out = pipe.writable.getWriter();
  // one reader for the whole body: a stalled read cancels it, a refused pack is drained
  const body = readStreamWithIdleTimeout(
    input.body,
    rp.idleTimeoutMs ?? DEFAULT_RECEIVE_PACK_IDLE_TIMEOUT_MS,
  );
  // a client that stops reading the answer must not hold the run (and its quarantine) forever
  const duplex = createSimpleDuplex(
    body,
    withWriteTimeout(
      (data) => out.write(data),
      rp.writeTimeoutMs ?? DEFAULT_RECEIVE_PACK_WRITE_TIMEOUT_MS,
      (error) => {
        void out.abort(error).catch(() => {});
      },
    ),
  );

  let authorized: (() => void) | undefined;
  const onAuthorized = new Promise<"authorized">((resolve) => {
    authorized = () => resolve("authorized");
  });
  const afterReport: Array<() => Promise<void>> = [];

  const config: ProcessConfiguration = {
    serverCapabilities: receivePackCapabilities(options),
    requestPolicy: options.requestPolicy ?? "ADVERTISED",
    maxEmptyBatches: 10,
    allowDeletes: rp.allowDeletes ?? true,
    allowNonFastForward: rp.allowNonFastForward ?? false,
    denyCurrentBranch: rp.denyCurrentBranch ?? true,
    currentBranch: rp.currentBranch,
    hiddenRefs,
    ...view.config,
    // each POST is one request of a stateless push (git's --stateless-rpc)
    statelessRpc: true,
    receivePack: {
      hooks: rp.hooks,
      maxCommands: rp.maxCommands,
      keepAliveMs: rp.receiveKeepAliveMs ?? rp.keepAliveMs,
      ...(rp.maxInputSize ? { maxInputSize: rp.maxInputSize } : {}),
      ...(rp.maxObjectSize !== undefined ? { maxObjectSize: rp.maxObjectSize } : {}),
      ...pushCertificatesOf(rp),
      ...(rp.unpackLimit !== undefined ? { unpackLimit: rp.unpackLimit } : {}),
      ...(rp.afterPush ? { afterPush: rp.afterPush } : {}),
      hookTimeoutMs: rp.hookTimeoutMs,
      bare: rp.bare,
      denyDeleteCurrent: rp.denyDeleteCurrent,
      checkedOutBranches: rp.checkedOutBranches,
      updateWorktree: rp.updateWorktree,
      shallowUpdate: rp.shallowUpdate,
      strictAtomic: rp.strictAtomic,
      ...(rp.relayPostReceive ? { relayPostReceive: true } : {}),
      ...(rp.batchNonAtomic ? { batchNonAtomic: true } : {}),
      ...(rp.interleaveUpdateHook ? { interleaveUpdateHook: true } : {}),
      ...(rp.publishBeforeUpdate ? { publishBeforeUpdate: true } : {}),
      ...(rp.preReceiveSeesRefused ? { preReceiveSeesRefused: true } : {}),
      ...(rp.procReceiveRefs?.length ? { procReceiveRefs: rp.procReceiveRefs } : {}),
      ...(rp.receivePackConfigError !== undefined
        ? { configError: rp.receivePackConfigError }
        : {}),
      ...(rp.fsckObjects ? { fsckObjects: rp.fsckObjects } : {}),
      logger: options.logger,
      request: {
        method: request.method,
        path: request.path,
        query: request.query,
        headers: request.headers,
      },
      repoPath: context.repoPath,
      ...(context.remoteUser !== undefined ? { remoteUser: context.remoteUser } : {}),
      ...(context.remoteAddr !== undefined ? { remoteAddr: context.remoteAddr } : {}),
      // GIT_NAMESPACE as given, for the hooks receive-pack runs
      ...(view.namespace ? { namespaceName: options.namespace } : {}),
      // a push refused as a whole is a 403, its body unread
      authorizeFailure: "fatal",
      // a pack refused once the head is out is read and dropped (at most the body limit):
      // a client cut off mid-upload would never see the report
      drainRefusedPack: true,
      discardPack: () => body.discard(),
      onAuthorized: () => authorized?.(),
      afterReport: (task) => afterReport.push(task),
    },
  };

  const ctx: AdapterProcessContext = {};
  setTransport(ctx, createTransportApi(duplex, state));
  setRepository(ctx, repository);
  setRefStore(ctx, refStore);
  setState(ctx, state);
  setOutput(ctx, new HandlerOutput());
  setConfig(ctx, config);

  // The ref advertisement was sent by GET /info/refs: start at the commands
  const fsm = new Fsm(serverPushTransitions, serverPushHandlers);
  fsm.setState("READ_COMMANDS");
  const run: Promise<{ thrown?: unknown }> = fsm
    .run(ctx)
    .then(
      () => ({}),
      (thrown: unknown) => ({ thrown }),
    )
    // objects of a push that stopped before applying its refs are not left behind
    .then(async (r) => {
      await releaseReceivePack(ctx);
      return r;
    });

  const first = await Promise.race([run.then(() => "finished" as const), onAuthorized]);
  if (first === "finished") {
    // nothing was written: the answer is still an HTTP status
    const { thrown } = await run;
    const output = getOutput(ctx);
    const error = thrown ?? (output.error ? new Error(output.error) : undefined);
    await out.abort().catch(() => {});
    if (input.tooLarge()) return plain(413, new RequestBodyTooLargeError(limit).message);
    if (output.authorizationDenied !== undefined) return plain(403, output.authorizationDenied);
    if (error) {
      const message = error instanceof Error ? error.message : String(error);
      return plain(output.protocolError ? 400 : 500, message);
    }
    // no commands: an empty answer, as git's receive-pack
    return {
      status: 200,
      headers: { "Content-Type": "application/x-git-receive-pack-result", ...NO_CACHE_HEADERS },
      body: new Uint8Array(0),
    };
  }

  const finished = run.then(async ({ thrown }) => {
    const output = getOutput(ctx);
    const reported = (state as ProtocolState & { reportSent?: boolean }).reportSent === true;
    if (thrown === undefined && !reported && output.error?.startsWith("fatal: ")) {
      // receive-pack died (git's die(): a broken hook configuration, an aborted ref
      // transaction): http-backend's answer just ends, without a report; its message goes
      // to the server's log
      options.logger?.error("receive-pack died", new Error(output.error));
      await out.close().catch(() => {});
      return;
    }
    if (thrown !== undefined || (output.error && !reported)) {
      // the status is out and no report could be written: break the response
      const error = thrown ?? new Error(output.error);
      options.logger?.error("receive-pack failed", error);
      await out.abort(error).catch(() => {});
      return;
    }
    await out.close().catch(() => {});
    // git's post-receive: once the report is written, apart from the response
    for (const task of afterReport) setTimeout(() => void task(), 0);
  });
  context.done?.(finished);

  return {
    status: 200,
    headers: {
      "Content-Type": "application/x-git-receive-pack-result",
      ...NO_CACHE_HEADERS,
    },
    body: pipe.readable,
  };
}

/**
 * Parsed Git request information.
 */
export interface ParsedGitRequest {
  /** Repository path extracted from URL */
  repoPath: string;
  /** Git service type */
  service: "git-upload-pack" | "git-receive-pack";
  /** Whether this is an info/refs discovery request */
  isInfoRefs: boolean;
}

/**
 * Parses a Git HTTP request URL to extract repository path, service, and request type.
 *
 * Handles URLs in these formats:
 * - /repo.git/info/refs?service=git-upload-pack
 * - /repo.git/git-upload-pack
 * - /repo.git/git-receive-pack
 * - /path/to/repo.git/info/refs?service=git-receive-pack
 *
 * @param path - The URL path
 * @param query - Query parameters
 * @returns Parsed request info, or null if not a valid Git request
 */
export function parseGitRequest(
  path: string,
  query: Record<string, string>,
): ParsedGitRequest | null {
  // Check for info/refs request
  if (path.endsWith("/info/refs")) {
    const service = query.service;
    if (service !== "git-upload-pack" && service !== "git-receive-pack") {
      return null;
    }
    const repoPath = path.slice(0, -"/info/refs".length);
    return {
      repoPath: repoPath || "/",
      service,
      isInfoRefs: true,
    };
  }

  // Check for git-upload-pack or git-receive-pack POST request
  if (path.endsWith("/git-upload-pack")) {
    return {
      repoPath: path.slice(0, -"/git-upload-pack".length) || "/",
      service: "git-upload-pack",
      isInfoRefs: false,
    };
  }

  if (path.endsWith("/git-receive-pack")) {
    return {
      repoPath: path.slice(0, -"/git-receive-pack".length) || "/",
      service: "git-receive-pack",
      isInfoRefs: false,
    };
  }

  return null;
}

/**
 * Options for createHttpHandler.
 */
export interface HttpHandlerOptions {
  /** Resolve repository by path */
  resolveRepository: (repoPath: string) => Promise<{
    repository: RepositoryFacade;
    refStore: RefStore;
  } | null>;
  /** Which objects upload-pack serves by id (see {@link HttpServerOptions.requestPolicy}) */
  requestPolicy?: UploadPackRequestPolicy;
  /** Largest request body accepted (see {@link HttpServerOptions.maxRequestBodyBytes}) */
  maxRequestBodyBytes?: number;
  /** Serve protocol v2 to `Git-Protocol: version=2` (see {@link HttpServerOptions.protocolV2}) */
  protocolV2?: boolean;
  /** Capabilities of the v2 advertisement (see {@link HttpServerOptions.v2Capabilities}) */
  v2Capabilities?: string[];
  /** Advertise and serve v2 `object-info` (see {@link HttpServerOptions.advertiseObjectInfo}) */
  advertiseObjectInfo?: boolean | "legacy";
  /** v2 `ref-in-want` (see {@link HttpServerOptions.allowRefInWant}) */
  allowRefInWant?: boolean;
  /** v2 `sideband-all` (see {@link HttpServerOptions.allowSidebandAll}) */
  allowSidebandAll?: boolean;
  /** v2 ACKs of every have (see {@link HttpServerOptions.acknowledgeEveryHave}) */
  acknowledgeEveryHave?: boolean;
  /** v2 upload-pack as git before 2.45 (see {@link HttpServerOptions.uploadPackBefore245}) */
  uploadPackBefore245?: boolean;
  /** The `MemoryProfile` of served packs (see {@link HttpServerOptions.memory}) */
  memory?: MemoryProfile;
  /**
   * upload-pack's partial clone filters (see {@link HttpServerOptions.uploadPackFilter});
   * without it no `filter` is advertised and a filter request is not served
   */
  uploadPackFilter?: UploadPackFilterPolicy;
  /**
   * Protocol v2: `fetch=... packfile-uris` and the `uploadpack.blobPackfileUri` values
   * (`<object-hash> <pack-hash> <uri>`): objects left out of the pack for a client taking
   * their URI's protocol (with `sideband-all`)
   */
  blobPackfileUris?: readonly string[];
  /** v2 `bundle-uri` (see {@link HttpServerOptions.bundleUris}) */
  bundleUris?: readonly string[];
  /** `session-id` advertised (see {@link HttpServerOptions.advertiseSID}) */
  advertiseSID?: boolean;
  /** The id {@link advertiseSID} advertises (see {@link HttpServerOptions.sessionId}) */
  sessionId?: string;
  /** v2 `promisor-remote` (see {@link HttpServerOptions.promisorRemoteInfo}) */
  promisorRemoteInfo?: string;
  /** upload-pack's pack-objects hook (see {@link HttpServerOptions.packObjectsHook}) */
  packObjectsHook?: PackObjectsHook;
  /** receive-pack hooks, limits and ref policies (see {@link ReceivePackServerOptions}) */
  receivePack?: ReceivePackServerOptions;
  /** upload-pack hooks and hidden refs (see {@link UploadPackServerOptions}) */
  uploadPack?: UploadPackServerOptions;
  /** Hidden ref patterns of both services (see {@link HttpServerOptions.hideRefs}) */
  hideRefs?: string[];
  /** Optional logger */
  logger?: {
    info: (msg: string) => void;
    error: (msg: string, err?: unknown) => void;
  };
}

/**
 * Creates an HTTP handler for Git smart protocol requests.
 *
 * This is the main entry point for handling Git HTTP requests.
 * It parses the request, resolves the repository, and routes
 * to the appropriate handler (info/refs or service).
 *
 * @param options - Handler options including repository resolver
 * @returns An async function that handles HTTP requests
 *
 * @example
 * ```ts
 * const handleGit = createHttpHandler({
 *   async resolveRepository(repoPath) {
 *     const repo = await openRepository(repoPath);
 *     if (!repo) return null;
 *     return { repository: repo.facade, refStore: repo.refs };
 *   },
 * });
 *
 * // In your HTTP server
 * const response = await handleGit(request);
 * ```
 */
export function createHttpHandler(
  options: HttpHandlerOptions,
): (request: HttpRequest) => Promise<HttpResponse> {
  const {
    resolveRepository,
    requestPolicy,
    maxRequestBodyBytes,
    protocolV2,
    v2Capabilities,
    advertiseObjectInfo,
    allowRefInWant,
    allowSidebandAll,
    acknowledgeEveryHave,
    uploadPackBefore245,
    memory,
    uploadPackFilter,
    blobPackfileUris,
    bundleUris,
    advertiseSID,
    sessionId,
    promisorRemoteInfo,
    packObjectsHook,
    receivePack,
    uploadPack,
    hideRefs,
    logger,
  } = options;

  return async (request: HttpRequest): Promise<HttpResponse> => {
    // Parse the Git request
    const parsed = parseGitRequest(request.path, request.query);

    if (!parsed) {
      logger?.info(`Invalid Git request: ${request.method} ${request.path}`);
      return {
        status: 400,
        headers: { "Content-Type": "text/plain" },
        body: textEncoder.encode("Invalid Git request"),
      };
    }

    const serverOptions: HttpServerOptions = {
      requestPolicy,
      maxRequestBodyBytes,
      protocolV2,
      v2Capabilities,
      advertiseObjectInfo,
      ...(allowRefInWant ? { allowRefInWant } : {}),
      ...(allowSidebandAll ? { allowSidebandAll } : {}),
      ...(acknowledgeEveryHave ? { acknowledgeEveryHave } : {}),
      ...(uploadPackBefore245 ? { uploadPackBefore245 } : {}),
      ...(memory ? { memory } : {}),
      ...(uploadPackFilter ? { uploadPackFilter } : {}),
      ...(blobPackfileUris?.length ? { blobPackfileUris } : {}),
      ...(bundleUris !== undefined ? { bundleUris } : {}),
      ...(advertiseSID ? { advertiseSID } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(promisorRemoteInfo !== undefined ? { promisorRemoteInfo } : {}),
      ...(packObjectsHook ? { packObjectsHook } : {}),
      receivePack,
      uploadPack,
      hideRefs,
      logger,
    };
    // git has no v2 push: receive-pack is v0 whatever the client asks
    const v2 = parsed.service === "git-upload-pack" && isProtocolV2Request(request, serverOptions);

    logger?.info(
      `Git ${parsed.service} request for ${parsed.repoPath} (info/refs: ${parsed.isInfoRefs}, protocol: ${v2 ? "v2" : "v0"})`,
    );

    // Resolve repository
    let resolved: { repository: RepositoryFacade; refStore: RefStore } | null;
    try {
      resolved = await resolveRepository(parsed.repoPath);
    } catch (err) {
      logger?.error(`Error resolving repository ${parsed.repoPath}`, err);
      return {
        status: 500,
        headers: { "Content-Type": "text/plain" },
        body: textEncoder.encode("Internal server error"),
      };
    }

    if (!resolved) {
      logger?.info(`Repository not found: ${parsed.repoPath}`);
      return {
        status: 404,
        headers: { "Content-Type": "text/plain" },
        body: textEncoder.encode("Repository not found"),
      };
    }

    const { repository, refStore } = resolved;
    // v0 upload-pack advertises (and accepts) only what it implements for this repository
    const uploadPackOptions: HttpServerOptions = {
      ...serverOptions,
      capabilities: defaultUploadPackCapabilities(requestPolicy ?? "ADVERTISED", repository, true),
    };

    try {
      if (parsed.isInfoRefs) {
        // Handle GET /info/refs
        if (request.method !== "GET") {
          return {
            status: 405,
            headers: { "Content-Type": "text/plain", Allow: "GET" },
            body: textEncoder.encode("Method not allowed"),
          };
        }

        if (v2) return handleInfoRefsV2(serverOptions, repository);
        // determine_protocol_version_server: v1 when that is the highest asked for (v2 asked
        // of receive-pack, or of an upload-pack with v2 off, falls back to v0)
        const version1 = requestedProtocolVersion(header(request, "git-protocol")) === 1;
        if (parsed.service === "git-upload-pack") {
          return await handleInfoRefs(refStore, uploadPackOptions, repository, version1);
        } else {
          // git-receive-pack info/refs
          return await handleReceivePackInfoRefs(refStore, serverOptions, version1, repository);
        }
      } else {
        // Handle POST /git-upload-pack or /git-receive-pack
        if (request.method !== "POST") {
          return {
            status: 405,
            headers: { "Content-Type": "text/plain", Allow: "POST" },
            body: textEncoder.encode("Method not allowed"),
          };
        }

        const context = { repoPath: parsed.repoPath };
        if (v2) {
          return await handleUploadPackV2(request, repository, refStore, serverOptions, context);
        }
        if (parsed.service === "git-upload-pack") {
          return await handleUploadPack(request, repository, refStore, uploadPackOptions, context);
        } else {
          return await handleReceivePack(request, repository, refStore, serverOptions, {
            repoPath: parsed.repoPath,
          });
        }
      }
    } catch (err) {
      // the detail goes to the logger, never to the client
      logger?.error(`Error handling ${parsed.service} request`, err);
      return {
        status: 500,
        headers: { "Content-Type": "text/plain" },
        body: textEncoder.encode("Internal server error"),
      };
    }
  };
}

/**
 * Options for creating a Git HTTP server.
 */
export interface GitHttpServerOptions {
  /** Resolve repository by path, returning facade and ref store */
  resolveRepository: (
    repoPath: string,
  ) => Promise<{ repository: RepositoryFacade; refStore: RefStore } | null>;
  /** Which objects upload-pack serves by id (see {@link HttpServerOptions.requestPolicy}) */
  requestPolicy?: UploadPackRequestPolicy;
  /** Largest request body accepted (see {@link HttpServerOptions.maxRequestBodyBytes}) */
  maxRequestBodyBytes?: number;
  /** Serve protocol v2 to `Git-Protocol: version=2` (see {@link HttpServerOptions.protocolV2}) */
  protocolV2?: boolean;
  /** Capabilities of the v2 advertisement (see {@link HttpServerOptions.v2Capabilities}) */
  v2Capabilities?: string[];
  /** Advertise and serve v2 `object-info` (see {@link HttpServerOptions.advertiseObjectInfo}) */
  advertiseObjectInfo?: boolean | "legacy";
  /** upload-pack's partial clone filters (see {@link HttpServerOptions.uploadPackFilter}) */
  uploadPackFilter?: UploadPackFilterPolicy;
  /** receive-pack hooks, limits and ref policies (see {@link ReceivePackServerOptions}) */
  receivePack?: ReceivePackServerOptions;
  /** upload-pack hooks and hidden refs (see {@link UploadPackServerOptions}) */
  uploadPack?: UploadPackServerOptions;
  /** Hidden ref patterns of both services (see {@link HttpServerOptions.hideRefs}) */
  hideRefs?: string[];
  /** Optional logger */
  logger?: {
    info: (msg: string) => void;
    error: (msg: string, err?: unknown) => void;
  };
}

/**
 * Git HTTP server interface.
 */
export interface GitHttpServer {
  /** Handle an HTTP request */
  handleRequest: (request: HttpRequest) => Promise<HttpResponse>;
  /** Stop the server */
  close: () => Promise<void>;
}

/**
 * Create a Git HTTP server that handles Git protocol requests.
 *
 * Wraps createHttpHandler into a server object with a handleRequest
 * method and a close lifecycle hook.
 *
 * @param options - Server options
 * @returns A Git HTTP server
 *
 * @example
 * ```ts
 * const server = createGitHttpServer({
 *   async resolveRepository(repoPath) {
 *     const repo = await openRepository(repoPath);
 *     if (!repo) return null;
 *     return { repository: repo.facade, refStore: repo.refs };
 *   },
 * });
 *
 * const response = await server.handleRequest(request);
 * ```
 */
export function createGitHttpServer(options: GitHttpServerOptions): GitHttpServer {
  const handler = createHttpHandler({
    resolveRepository: options.resolveRepository,
    requestPolicy: options.requestPolicy,
    maxRequestBodyBytes: options.maxRequestBodyBytes,
    protocolV2: options.protocolV2,
    v2Capabilities: options.v2Capabilities,
    advertiseObjectInfo: options.advertiseObjectInfo,
    ...(options.uploadPackFilter ? { uploadPackFilter: options.uploadPackFilter } : {}),
    receivePack: options.receivePack,
    uploadPack: options.uploadPack,
    hideRefs: options.hideRefs,
    logger: options.logger,
  });

  return {
    handleRequest: handler,
    async close(): Promise<void> {
      // No persistent resources to clean up for the HTTP handler
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Fetch API Adapter
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Converts a Fetch API Request to our HttpRequest format.
 *
 * @param request - Fetch API Request object
 * @returns HttpRequest suitable for createHttpHandler
 */
export function fetchRequestToHttpRequest(request: Request): HttpRequest {
  const url = new URL(request.url);

  // Parse query parameters
  const query: Record<string, string> = {};
  url.searchParams.forEach((value, key) => {
    query[key] = value;
  });

  // Convert headers
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });

  return {
    method: request.method,
    path: url.pathname,
    query,
    headers,
    body: request.body ?? undefined,
  };
}

/**
 * Converts our HttpResponse to a Fetch API Response.
 *
 * @param response - Our HttpResponse object
 * @returns Fetch API Response object
 */
export function httpResponseToFetchResponse(response: HttpResponse): Response {
  if (response.body instanceof ReadableStream) {
    return new Response(response.body, { status: response.status, headers: response.headers });
  }
  // Create a new ArrayBuffer from the Uint8Array for Response constructor compatibility
  const buffer = new ArrayBuffer(response.body.length);
  const view = new Uint8Array(buffer);
  view.set(response.body);
  return new Response(buffer, {
    status: response.status,
    headers: response.headers,
  });
}

/**
 * Creates a Fetch API compatible handler for Git HTTP requests.
 *
 * This adapter wraps createHttpHandler for use in environments that use
 * the Fetch API (Workers, Deno, Bun, etc.).
 *
 * @param options - Handler options including repository resolver
 * @returns An async function that handles Fetch API Request and returns Response
 *
 * @example Cloudflare Worker
 * ```ts
 * const handleGit = createFetchHandler({
 *   async resolveRepository(repoPath) {
 *     return { repository: myRepo, refStore: myRefStore };
 *   },
 * });
 *
 * export default {
 *   async fetch(request: Request) {
 *     return handleGit(request);
 *   },
 * };
 * ```
 *
 * @example Deno
 * ```ts
 * const handleGit = createFetchHandler({
 *   async resolveRepository(repoPath) {
 *     return { repository: myRepo, refStore: myRefStore };
 *   },
 * });
 *
 * Deno.serve((request) => handleGit(request));
 * ```
 *
 * @example Bun
 * ```ts
 * const handleGit = createFetchHandler({
 *   async resolveRepository(repoPath) {
 *     return { repository: myRepo, refStore: myRefStore };
 *   },
 * });
 *
 * Bun.serve({ fetch: handleGit });
 * ```
 */
export function createFetchHandler(
  options: HttpHandlerOptions,
): (request: Request) => Promise<Response> {
  const httpHandler = createHttpHandler(options);

  return async (request: Request): Promise<Response> => {
    // Convert Fetch API Request to HttpRequest
    const httpRequest = fetchRequestToHttpRequest(request);

    // Handle with core handler
    const httpResponse = await httpHandler(httpRequest);

    // Convert HttpResponse to Fetch API Response
    return httpResponseToFetchResponse(httpResponse);
  };
}

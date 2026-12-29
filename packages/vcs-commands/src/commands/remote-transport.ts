/**
 * How a remote command reaches a remote, as git's `transport_get` and `git_connect` decide:
 * the URL (already rewritten by `url.<base>.insteadOf`, see `RemoteConfigStore`) is checked
 * against `protocol.allow`; a path or `file://` URL is git's local transport (served in
 * process, see `local-transport.ts`); anything else goes to the connector the transport
 * registry names for it (smart HTTP by default).
 */

import {
  type Credentials,
  type Duplex,
  type GitConnectRequest,
  type GitService,
  type GitSession,
  type GitTransportConnector,
  type GitTransportRegistry,
  type GitUrl,
  type HttpClientSettings,
  type HttpCredentialHelper,
  isGitUrl,
  type LocalRepositoryContext,
  openReceivePack,
  openUploadPack,
  parseGitUrl,
  protocolVersionFor,
  type ReceivePackConnection,
  type UploadPackConnection,
} from "@statewalker/vcs-transport";
import type {
  GitHostEnvironment,
  OpenedRepository,
  WorkingCopy,
} from "@statewalker/vcs-working-tree";
import { GitApiError, InvalidConfigError, TransportError } from "../errors/index.js";
import { RemoteConfigStore } from "../remote-config/index.js";
import {
  type BundleData,
  type BundleSource,
  openBundleData,
  packChunks,
} from "./bundle/bundle-source.js";
import { type BundleRemote, withBundleUploadPack } from "./bundle/bundle-transport.js";
import { verifyBundleIn } from "./bundle/bundle-verify.js";
import type { HookSession } from "./git-hooks.js";
import { hostEnvironmentOf } from "./git-ident.js";
import {
  createPackDuplexPair,
  openLocalRemote,
  type ReceivePackHost,
  withLocalReceivePack,
  withLocalUploadPack,
} from "./local-transport.js";
import { packObjectsHookOf } from "./serve-repository.js";
import type { ServedLazyFetchOptions } from "./served-lazy-fetch.js";
import { repositoryPlaceOf } from "./worktree-support.js";

/** A remote URL resolved to the transport that reaches it. */
export type ResolvedRemote =
  | {
      kind: "local";
      /** The URL as given (rewritten) */
      url: string;
      /** The repository's path, as git reports it (`file://` stripped and decoded) */
      path: string;
    }
  | {
      kind: "connector";
      url: string;
      parsed: GitUrl;
      connector: GitTransportConnector;
    };

/**
 * A resolved remote, its local repository opened; a local path naming a bundle file is a
 * bundle remote (transport.c's `bundle_vtable`, see `bundle-transport.ts`).
 */
export type PreparedRemote =
  | (Extract<ResolvedRemote, { kind: "local" }> & { repository: OpenedRepository })
  | {
      kind: "bundle";
      /** The URL as given (rewritten) */
      url: string;
      /** The bundle file's path, as given */
      path: string;
      remote: BundleRemote;
    }
  | Extract<ResolvedRemote, { kind: "connector" }>;

/** What {@link resolveRemote} reads: the configuration, the environment and the registry. */
export interface RemoteResolutionContext {
  /** `protocol.*` settings */
  config: RemoteConfigStore;
  /** `GIT_PROTOCOL_FROM_USER`, `GIT_ALLOW_PROTOCOL` */
  environment?: GitHostEnvironment;
  transports: GitTransportRegistry;
}

const NO_PATH = "fatal: no path specified; see 'git help pull' for valid url syntax";

type AllowPolicy = "always" | "never" | "user";

/** transport.c's `parse_protocol_config`. */
function parsePolicy(key: string, value: string): AllowPolicy {
  const lower = value.toLowerCase();
  if (lower === "always" || lower === "never" || lower === "user") return lower;
  throw new InvalidConfigError(key, `fatal: unknown value for config '${key}': ${value}`);
}

/**
 * transport.c's `is_transport_allowed`: `GIT_ALLOW_PROTOCOL` when set (the only transports
 * allowed); else `protocol.<type>.allow`, then `protocol.allow`, then git's defaults (http,
 * https, git and ssh always; ext never; any other, `file` included, only when
 * `GIT_PROTOCOL_FROM_USER` is not false).
 *
 * @example
 * ```ts
 * isTransportAllowed("ext", store);                          // false
 * isTransportAllowed("file", store, { protocolFromUser: false } as GitHostEnvironment); // false
 * ```
 */
export function isTransportAllowed(
  type: string,
  config: RemoteConfigStore,
  environment?: GitHostEnvironment,
): boolean {
  if (environment?.allowProtocol !== undefined) {
    return environment.allowProtocol.split(":").includes(type);
  }
  const key = `protocol.${type}.allow`;
  const own = config.value(key);
  const fallback = config.value("protocol.allow");
  let policy: AllowPolicy;
  if (own !== undefined) policy = parsePolicy(key, own);
  else if (fallback !== undefined) policy = parsePolicy("protocol.allow", fallback);
  else if (["http", "https", "git", "ssh"].includes(type)) policy = "always";
  else if (type === "ext") policy = "never";
  else policy = "user";
  if (policy === "user") return environment?.protocolFromUser ?? true;
  return policy === "always";
}

/** transport.c's `transport_check_allowed`: git's "transport '<type>' not allowed". */
export function checkTransportAllowed(
  type: string,
  config: RemoteConfigStore,
  environment?: GitHostEnvironment,
): void {
  if (!isTransportAllowed(type, config, environment)) {
    throw new TransportError(`fatal: transport '${type}' not allowed`);
  }
}

/**
 * `protocol.version` (git's `get_protocol_version_config`): 0, 1 or 2, default 2; any other
 * value is git's "unknown value for config 'protocol.version'".
 */
export function protocolVersionOf(config: RemoteConfigStore): 0 | 1 | 2 {
  const value = config.value("protocol.version");
  if (value === undefined) return 2;
  if (value === "0" || value === "1" || value === "2") return Number(value) as 0 | 1 | 2;
  throw new InvalidConfigError(
    "protocol.version",
    `fatal: unknown value for config 'protocol.version': ${value}`,
  );
}

/**
 * Resolves a remote URL (already rewritten by `insteadOf`) to its transport, in git's order
 * (transport_get, then git_connect): a `<helper>::<address>` URL goes to the connector for
 * the helper; `rsync:` is refused; a path or `file://` URL is the local transport (its path
 * checked first, then `protocol.file.allow`); `ssh`/`git` URLs (path, then
 * `protocol.<scheme>.allow`) and any other `<scheme>://` (`protocol.<scheme>.allow`) go to
 * the registry's connector. Without one, git's words: "unable to find remote helper" where
 * git would run a remote helper, ours for ssh and git:// (git would connect directly).
 *
 * @throws TransportError git's lines (exit 128)
 */
export function resolveRemote(url: string, context: RemoteResolutionContext): ResolvedRemote {
  const { config, environment, transports } = context;
  const parsed = parseGitUrl(url);
  const viaConnector = (type: string): ResolvedRemote | undefined => {
    checkTransportAllowed(type, config, environment);
    const connector = transports.resolve(parsed);
    return connector ? { kind: "connector", url, parsed, connector } : undefined;
  };
  const helperMissing = (helper: string) =>
    new TransportError(`fatal: unable to find remote helper for '${helper}'`);

  if (parsed.address !== undefined) {
    return viaConnector(parsed.scheme) ?? throwError(helperMissing(parsed.scheme));
  }
  if (url.startsWith("rsync:")) {
    throw new TransportError("fatal: git-over-rsync is no longer supported");
  }
  const builtin =
    !isGitUrl(url) || /^(?:file|git|ssh|git\+ssh|ssh\+git):\/\//.test(url) || url === "";
  if (!builtin) {
    // an external handler: the scheme as written
    const scheme = url.slice(0, url.indexOf(":"));
    return viaConnector(scheme) ?? throwError(helperMissing(scheme));
  }
  // parse_connect_url: `host:` names the empty path, a URL without one names none
  if (!parsed.path && !parsed.scpLike) throw new TransportError(NO_PATH);
  // git_connect runs a command for ssh and file (not for git://): an option-looking path, then
  // (after protocol.ssh.allow) host, never reaches it
  if (parsed.scheme === "ssh" || parsed.local) checkNotAnOption("pathname", parsed.path);
  if (parsed.scheme === "file") {
    checkTransportAllowed("file", config, environment);
    return { kind: "local", url, path: parsed.path };
  }
  if (parsed.scheme === "ssh") {
    checkTransportAllowed("ssh", config, environment);
    checkNotAnOption(
      "hostname",
      `${parsed.user !== undefined ? `${parsed.user}@` : ""}${parsed.host ?? ""}`,
    );
  }
  return (
    viaConnector(parsed.scheme) ??
    throwError(
      new TransportError(
        `fatal: cannot connect to '${url}': only http(s) and local repositories are reachable here`,
      ),
    )
  );
}

/**
 * connect.c's `looks_like_command_line_option` checks: git's "strange hostname '<host>'
 * blocked" (and pathname), so a remote URL cannot smuggle an option into the command git
 * runs (`ssh -oProxyCommand=...`).
 *
 * @throws TransportError git's line (exit 128)
 */
function checkNotAnOption(what: "hostname" | "pathname", value: string): void {
  if (value.startsWith("-")) throw new TransportError(`fatal: strange ${what} '${value}' blocked`);
}

function throwError(error: Error): never {
  throw error;
}

/**
 * {@link resolveRemote}, then a local remote's repository opened (git's "does not appear to
 * be a git repository" when it cannot be).
 */
export async function prepareRemote(
  workingCopy: WorkingCopy,
  url: string,
  transports: GitTransportRegistry,
): Promise<PreparedRemote> {
  return openResolvedRemote(
    workingCopy,
    resolveRemote(url, remoteContextOf(workingCopy, transports)),
  );
}

/**
 * The regular file a local path names, read as a stream each time (git's `is_file`), as
 * {@link repositoryPlaceOf} finds it; undefined when there is none.
 */
export async function openLocalFile(
  place: ReturnType<typeof repositoryPlaceOf>,
  path: string,
): Promise<BundleSource | undefined> {
  if (place?.openLocalFile) return place.openLocalFile(path);
  // a worktree of another host, which only reads files whole
  const bytes = await place?.readLocalFile?.(path);
  return bytes ? { read: () => packChunks(bytes) } : undefined;
}

/** A resolved remote with its local repository opened ({@link prepareRemote}'s second half). */
export async function openResolvedRemote(
  workingCopy: WorkingCopy,
  resolved: ResolvedRemote,
): Promise<PreparedRemote> {
  if (resolved.kind !== "local") return resolved;
  const bundle = await openBundleRemote(workingCopy, resolved.url, resolved.path);
  if (bundle) return { kind: "bundle", url: resolved.url, path: resolved.path, remote: bundle };
  return { ...resolved, repository: await openLocalRemote(workingCopy, resolved.path) };
}

/**
 * transport_get's `url_is_local_not_ssh(url) && is_file(url) && is_bundle(url, 1)`: a path
 * (not a `file://` URL) to a regular file whose header reads as a bundle's, with what checks
 * it against `workingCopy` (the repository fetching); undefined for anything else.
 */
export async function openBundleRemote(
  workingCopy: WorkingCopy,
  url: string,
  path: string,
): Promise<BundleRemote | undefined> {
  if (/^file:/i.test(url)) return undefined;
  const file = await openLocalFile(repositoryPlaceOf(workingCopy), path).catch(() => undefined);
  if (!file) return undefined;
  return bundleRemoteOf(workingCopy, file, path).catch(() => undefined);
}

/**
 * A bundle as a remote of `workingCopy` (the repository fetching), its header read now and
 * its pack only when a fetch wants it: undefined when it does not read as a bundle. `name` is how git reports it (its path as given).
 */
export async function bundleRemoteOf(
  workingCopy: WorkingCopy,
  data: BundleData,
  name: string,
): Promise<BundleRemote | undefined> {
  const opened = await openBundleData(data, name);
  if (!opened.ok) return undefined;
  const history = workingCopy.history;
  return {
    bundle: opened.bundle,
    verify: () =>
      verifyBundleIn(
        {
          history,
          refValues: () => refValuesOf(history.refs),
          shallow: async () => (await history.refs.getShallow?.().catch(() => undefined)) ?? [],
        },
        opened.bundle.header,
      ),
  };
}

/** Every ref's value and HEAD's (what `rev-list --all` starts from). */
async function refValuesOf(refs: WorkingCopy["history"]["refs"]): Promise<string[]> {
  const out = new Set<string>();
  for await (const ref of refs.list()) {
    const id =
      "objectId" in ref && ref.objectId
        ? ref.objectId
        : (await refs.resolve(ref.name).catch(() => undefined))?.objectId;
    if (id) out.add(id);
  }
  const head = (await refs.resolve("HEAD").catch(() => undefined))?.objectId;
  if (head) out.add(head);
  return [...out];
}

/** The resolution context of a working copy: its configuration and host environment. */
export function remoteContextOf(
  workingCopy: WorkingCopy,
  transports: GitTransportRegistry,
): RemoteResolutionContext {
  const environment = hostEnvironmentOf(workingCopy);
  return {
    config: RemoteConfigStore.from(workingCopy),
    ...(environment ? { environment } : {}),
    transports,
  };
}

/** How a remote command talks to a remote reached through a connector. */
export interface RemoteSessionOptions {
  credentials?: Credentials;
  headers?: Record<string, string>;
  timeout?: number;
  /** Smart HTTP: gzip large fetch request bodies */
  gzipRequests?: boolean;
  /** Smart HTTP: stream the push request body */
  streamRequestBody?: boolean;
  /** `protocol.version` ({@link protocolVersionOf}) */
  protocolVersion: 0 | 1 | 2;
  /** git's `http.*` settings for a remote's URL (`http.<url>.*`) */
  httpSettings?: (url: string) => HttpClientSettings;
  /** Asked for HTTP credentials after a 401 */
  credentialHelper?: HttpCredentialHelper;
  /**
   * The program the remote runs for the service (git's `--upload-pack` / `--receive-pack`,
   * `remote.<name>.uploadpack` / `receivepack`); connectors that run one (ssh, git://) use it
   */
  program?: string;
  /**
   * The local repository as git's remote helpers see it (`GIT_DIR`, git's working
   * directory: see `GitConnectRequest.localRepository`), asked when a session opens
   */
  localRepository?: () => Promise<LocalRepositoryContext | undefined>;
  /** Receives git's `warning:` lines while connecting (see `GitConnectRequest.onWarning`) */
  onWarning?: (line: string) => void;
  signal?: AbortSignal;
  /** Dumb HTTP: whether an alternate of the scheme may be used ({@link httpSessionSettings}) */
  alternateAllowed?: (scheme: string) => boolean;
  /** HTTP: `$GIT_SMART_HTTP` (false: the dumb protocol) */
  smartHttp?: boolean;
  /**
   * A local remote's hooks, as the upload-pack git's local transport spawns runs them
   * (`remoteHookSession(workingCopy, remote, { localPush: true })`): its
   * `uploadpack.packObjectsHook`, from the system and global files only
   */
  localHooks?: (remote: OpenedRepository) => HookSession | undefined;
  /**
   * `$GIT_NAMESPACE` (the host environment's `namespace`): the ref namespace a local remote's
   * upload-pack and receive-pack serve, as git's spawned ones inherit it
   */
  namespace?: string;
  /**
   * The host environment's `GIT_NO_LAZY_FETCH=0`, which git's spawned upload-pack inherits: a
   * local remote's upload-pack then fetches the absent promisor objects a pack needs from the
   * remote's own promisor remotes (see `localLazyFetchOf`); unset, it refuses them as git's
   */
  localLazyFetch?: ServedLazyFetchOptions;
}

/**
 * What a local remote's upload-pack inherits of the client for its lazy fetch: only under
 * the host environment's `GIT_NO_LAZY_FETCH=0` (git's upload-pack sets it to 1 unless the
 * variable is set), through the client's transports and per-URL credential helper. Static
 * credentials and headers never go: the promisor URLs are the remote repository's config.
 */
export function localLazyFetchOf(
  environment: GitHostEnvironment | undefined,
  options: Omit<ServedLazyFetchOptions, "environment">,
): { localLazyFetch?: ServedLazyFetchOptions } {
  if (environment?.noLazyFetch !== false) return {};
  return { localLazyFetch: { ...options, environment } };
}

/**
 * The dumb-HTTP settings a session takes from the configuration and the environment
 * (`http.followRedirects` and the other `http.*` keys come with `httpSettings`): which
 * alternates a dumb fetch may use (http-walker's `is_transport_allowed(<scheme>, 0)`: as a
 * transport not from the user) and `$GIT_SMART_HTTP`.
 */
export function httpSessionSettings(
  workingCopy: WorkingCopy,
): Pick<RemoteSessionOptions, "alternateAllowed" | "smartHttp"> {
  const config = RemoteConfigStore.from(workingCopy);
  const environment = hostEnvironmentOf(workingCopy);
  const notFromUser = { ...environment, protocolFromUser: false } as GitHostEnvironment;
  return {
    alternateAllowed: (scheme) => isTransportAllowed(scheme, config, notFromUser),
    ...(environment?.smartHttp === false ? { smartHttp: false } : {}),
  };
}

function connectRequest(
  remote: Extract<ResolvedRemote, { kind: "connector" }>,
  service: GitService,
  options: RemoteSessionOptions,
  localRepository: LocalRepositoryContext | undefined,
): GitConnectRequest {
  return {
    url: remote.parsed,
    service,
    // git_connect: receive-pack has no v2, so a push asks for v0; connectors never see 2
    protocolVersion: protocolVersionFor(service, options.protocolVersion),
    ...(options.program !== undefined ? { program: options.program } : {}),
    ...(localRepository ? { localRepository } : {}),
    ...(options.onWarning ? { onWarning: options.onWarning } : {}),
    ...(options.credentials ? { credentials: options.credentials } : {}),
    ...(options.headers ? { headers: options.headers } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.httpSettings ? { http: options.httpSettings(remote.url) } : {}),
    ...(options.credentialHelper ? { credentialHelper: options.credentialHelper } : {}),
  };
}

/**
 * A native session whose stream closes once: the connection opened over it closes the stream
 * (`closeDuplex`), and {@link withRemoteSession} closes it again for a `run` that opened none
 * or failed before; the second close does nothing.
 */
function closingOnce(session: GitSession): GitSession {
  if (session.kind !== "native") return session;
  const inner = session.duplex;
  let closing: Promise<void> | undefined;
  const duplex: Duplex = {
    [Symbol.asyncIterator]: () => inner[Symbol.asyncIterator](),
    write: (data) => inner.write(data),
    ...(inner.end ? { end: () => inner.end?.() ?? Promise.resolve() } : {}),
    close: () => {
      closing ??= inner.close?.() ?? Promise.resolve();
      return closing;
    },
  };
  return { ...session, duplex };
}

/**
 * Runs `run` over a session the remote's connector opens for `service` (the request's
 * protocol version as git_connect asks for it: v0 for receive-pack when v2 is configured); a
 * native session's stream is closed afterwards, once, whether or not `run` closed it.
 */
export async function withRemoteSession<T>(
  remote: Extract<ResolvedRemote, { kind: "connector" }>,
  service: GitService,
  options: RemoteSessionOptions,
  run: (session: GitSession, request: GitConnectRequest) => Promise<T>,
): Promise<T> {
  const local = await options.localRepository?.().catch(() => undefined);
  const request = connectRequest(remote, service, options, local);
  let session: GitSession | undefined;
  try {
    session = closingOnce(await remote.connector.connect(request));
    return await run(session, request);
  } catch (error) {
    throw connectorDeath(error);
  } finally {
    if (session?.kind === "native") await session.duplex.close?.().catch(() => undefined);
  }
}

/**
 * A connector's or the protocol layer's own death in git's words (a plain transport error
 * whose message is git's `fatal:` lines: a refused ssh host, an `ext::` placeholder, a
 * remote that closed before it spoke) as the command error git's exit status goes with (128);
 * anything else unchanged.
 */
function connectorDeath(error: unknown): unknown {
  if (
    error instanceof Error &&
    !(error instanceof GitApiError) &&
    error.name === "TransportError" &&
    /^fatal: /m.test(error.message)
  ) {
    return new TransportError(error.message, undefined, { cause: error, exitCode: 128 });
  }
  return error;
}

/**
 * Runs `run` over a connection to upload-pack of a remote: in process for a local one
 * (`withLocalUploadPack`, protocol v2 unless `protocol.version` says otherwise), else over
 * the session its connector opens (`openUploadPack`).
 */
export async function withRemoteUploadPack<T>(
  remote: PreparedRemote,
  options: RemoteSessionOptions,
  run: (connection: UploadPackConnection) => Promise<T>,
): Promise<T> {
  if (remote.kind === "local") {
    // git-upload-pack '<path>' reads the system and global files, never the command line's
    // config (connect.c's local_repo_env) nor the repository's
    const packObjectsHook = await packObjectsHookOf(options.localHooks?.(remote.repository), {
      commandLine: false,
    });
    return withLocalUploadPack(remote.repository, run, {
      protocolVersion: options.protocolVersion,
      ...(options.localLazyFetch ? { lazyFetch: options.localLazyFetch } : {}),
      ...(options.namespace ? { namespace: options.namespace } : {}),
      ...(packObjectsHook ? { packObjectsHook } : {}),
    });
  }
  if (remote.kind === "bundle")
    return withBundleUploadPack(remote.remote, () => createPackDuplexPair("client"), run);
  return withRemoteSession(remote, "git-upload-pack", options, async (session, request) => {
    const connection = await openUploadPack(session, request, {
      ...(options.gzipRequests !== undefined ? { gzipRequests: options.gzipRequests } : {}),
      ...(options.alternateAllowed ? { alternateAllowed: options.alternateAllowed } : {}),
      ...(options.smartHttp === false ? { smartHttp: false } : {}),
    });
    try {
      return await run(connection);
    } finally {
      await connection.close();
    }
  });
}

/**
 * Runs `run` over a connection to receive-pack of a remote: in process for a local one
 * (`withLocalReceivePack`, with the remote repository's hooks), else over the session its
 * connector opens (`openReceivePack`).
 */
export async function withRemoteReceivePack<T>(
  remote: PreparedRemote,
  options: RemoteSessionOptions,
  run: (connection: ReceivePackConnection) => Promise<T>,
  hooks?: HookSession,
  transactionHooks?: HookSession,
  /** A local receive-pack's host and its config warnings (see `withLocalReceivePack`) */
  local: { host?: ReceivePackHost; onWarning?: (line: string) => void } = {},
): Promise<T> {
  if (remote.kind === "bundle") {
    // the bundle transport has no push_refs: transport_push reports the failure
    throw new TransportError(`error: failed to push some refs to '${remote.url}'`, undefined, {
      exitCode: 1,
    });
  }
  if (remote.kind === "local") {
    return withLocalReceivePack(remote.repository, run, hooks, transactionHooks, {
      protocolVersion: options.protocolVersion,
      ...(options.namespace ? { namespace: options.namespace } : {}),
      ...local,
    });
  }
  return withRemoteSession(remote, "git-receive-pack", options, async (session, request) => {
    const connection = await openReceivePack(session, request, {
      ...(options.streamRequestBody !== undefined
        ? { streamRequestBody: options.streamRequestBody }
        : {}),
    });
    try {
      return await run(connection);
    } finally {
      await connection.close();
    }
  });
}

import {
  type Credentials,
  createDefaultTransports,
  type GitTransportRegistry,
  type HttpClientSettings,
  type HttpCredentialHelper,
  type ProgressInfo,
} from "@statewalker/vcs-transport";
import { dirname, joinPath } from "@statewalker/vcs-utils/files";
import type { ObjectFormat } from "@statewalker/vcs-utils/hash";
import type { WorkingCopy } from "@statewalker/vcs-working-tree";
import {
  type BundleData,
  type BundleUriHost,
  createBundleUriHost,
  fetchBundleUri,
} from "./commands/bundle/index.js";
import { configuresCredentialHelper, credentialHelperOf } from "./commands/credential-helper.js";
import { hookRunnerOf } from "./commands/git-hooks.js";
import { hostEnvironmentOf } from "./commands/git-ident.js";
import { httpClientSettingsOf } from "./commands/http-config.js";
import { remoteHookSession } from "./commands/local-transport.js";
import { createPromisorFetcher, promisorOf } from "./commands/promisor-remote.js";
import {
  bundleRemoteOf,
  httpSessionSettings,
  localLazyFetchOf,
  openLocalFile,
  openResolvedRemote,
  type PreparedRemote,
  prepareRemote,
  protocolVersionOf,
  type RemoteSessionOptions,
  type ResolvedRemote,
  remoteContextOf,
  resolveRemote,
} from "./commands/remote-transport.js";
import { repositoryPlaceOf } from "./commands/worktree-support.js";
import { GitCommand } from "./git-command.js";
import { RemoteConfigStore } from "./remote-config/index.js";

/**
 * The callback of the deprecated {@link TransportCommand.setProgressMonitor}, which nothing
 * calls: progress comes from `setProgress(monitor)`.
 */
export type ProgressCallback = (info: ProgressInfo) => void;

/**
 * Base class for commands that require network transport.
 *
 * Adds authentication, timeout, and progress support on top of GitCommand.
 * Based on JGit's TransportCommand<C, R>.
 *
 * @typeParam T - The return type of the command's call() method
 */
export abstract class TransportCommand<T> extends GitCommand<T> {
  /** Authentication credentials */
  protected credentials?: Credentials;
  /** Request timeout in milliseconds */
  protected timeout?: number;
  /** Custom HTTP headers */
  protected headers?: Record<string, string>;
  /** Gzip large fetch request bodies (undefined: the transport's default, true) */
  protected gzipRequests?: boolean;
  /** Progress message callback */
  protected progressMessageCallback?: (message: string) => void;
  /** The transports remote URLs are reached through (undefined: the defaults) */
  private transportRegistry?: GitTransportRegistry;
  /** Asked for HTTP credentials after a 401 (git's credential helpers) */
  protected credentialHelper?: HttpCredentialHelper;
  /** git's `warning:` lines of the HTTP client */
  protected warningCallback?: (line: string) => void;
  /** The helper built from `credential.helper` for this command (see {@link httpCredentialHelper}) */
  private configCredentialHelper?: HttpCredentialHelper | null;

  constructor(workingCopy: WorkingCopy) {
    super(workingCopy);
    // a partial clone's lazy fetch during the call (a clone's checkout, a pull's merge) reaches
    // the promisor remote as this command does: its transports, credentials, headers, timeout,
    // credential helper and warning sink;
    // the store's previous fetcher comes back when the call ends
    this.aroundEntryPoints(() => {
      if (
        !this.transportRegistry &&
        !this.credentials &&
        !this.headers &&
        !this.credentialHelper &&
        this.timeout === undefined
      ) {
        return undefined;
      }
      const promisor = promisorOf(this._workingCopy);
      if (!promisor) return undefined;
      const previous = promisor.fetcher;
      const fetcher = createPromisorFetcher(this._workingCopy, {
        ...this.promisorFetcherAuth(),
        ...(this.timeout !== undefined ? { timeout: this.timeout } : {}),
        // git's child fetch reads credential.helper: the helper is asked per URL, so the
        // guarded commands hand it over too
        ...(this.credentialHelper ? { credentialHelper: this.credentialHelper } : {}),
        ...(this.warningCallback ? { warningCallback: this.warningCallback } : {}),
      });
      promisor.setFetcher(fetcher);
      return () => {
        if (promisor.fetcher === fetcher) promisor.setFetcher(previous);
      };
    });
  }

  /**
   * What a lazy fetch during the call reaches the promisor remote with: this command's
   * transports, credentials and headers.
   */
  protected promisorFetcherAuth(): {
    transports?: GitTransportRegistry;
    credentials?: Credentials;
    headers?: Record<string, string>;
  } {
    return {
      ...(this.transportRegistry ? { transports: this.transportRegistry } : {}),
      ...(this.credentials ? { credentials: this.credentials } : {}),
      ...(this.headers ? { headers: this.headers } : {}),
    };
  }

  /**
   * Set the transports non-local remotes are reached through: the registry's connector for a
   * URL opens the session (default `createDefaultTransports()`: smart HTTP over the global
   * `fetch`). Paths and `file://` URLs are always git's local transport.
   *
   * @example
   * ```typescript
   * const transports = createDefaultTransports();
   * transports.register({ name: "peer", schemes: ["peer"], connect: openPeerSession });
   * await git.fetch().setRemote("peer://alice/repo").setTransports(transports).call();
   * ```
   *
   * @param transports The registry
   */
  setTransports(transports: GitTransportRegistry): this {
    this.checkCallable();
    this.transportRegistry = transports;
    return this;
  }

  /** The transports non-local remotes are reached through (see {@link setTransports}). */
  getTransports(): GitTransportRegistry {
    this.transportRegistry ??= createDefaultTransports();
    return this.transportRegistry;
  }

  /**
   * Set authentication credentials.
   *
   * @param credentials Username/password or token credentials
   */
  setCredentials(credentials: Credentials): this {
    this.checkCallable();
    this.credentials = credentials;
    return this;
  }

  /**
   * Set authentication using username and password.
   *
   * @param username Username
   * @param password Password
   */
  setCredentialsProvider(username: string, password: string): this {
    this.checkCallable();
    this.credentials = { username, password };
    return this;
  }

  /**
   * Set request timeout.
   *
   * @param timeout Timeout in milliseconds
   */
  setTimeout(timeout: number): this {
    this.checkCallable();
    this.timeout = timeout;
    return this;
  }

  /**
   * Send large upload-pack request bodies (a fetch's have-batches over 1024 bytes) gzipped,
   * with `Content-Encoding: gzip`, as git does (default true). Pass false for a browser behind
   * a CORS proxy that does not allow that header (it is not CORS-safelisted).
   *
   * @param gzip Whether to gzip large request bodies
   */
  setGzipRequests(gzip: boolean): this {
    this.checkCallable();
    this.gzipRequests = gzip;
    return this;
  }

  /**
   * Set custom HTTP headers.
   *
   * @param headers Custom headers
   */
  setHeaders(headers: Record<string, string>): this {
    this.checkCallable();
    this.headers = headers;
    return this;
  }

  /**
   * A credential helper, as git's `credential.helper`: asked for credentials when an HTTP
   * server answers 401 (with the `WWW-Authenticate` challenges; three tries in all), told
   * when they worked (`approve`, git's `store`) and when the server refused them (`reject`,
   * git's `erase`). Credentials from {@link setCredentials} go out with every request and are
   * never handed to it.
   *
   * @example
   * ```ts
   * await git.fetch().setCredentialHelper({
   *   fill: ({ host, wwwAuthenticate }) => vault.lookup(host, wwwAuthenticate),
   *   approve: (credentials, { host }) => vault.save(host, credentials),
   *   reject: (_credentials, { host }) => vault.forget(host),
   * }).call();
   * ```
   */
  setCredentialHelper(helper: HttpCredentialHelper): this {
    this.checkCallable();
    this.credentialHelper = helper;
    return this;
  }

  /**
   * The credential helper this command's HTTP requests ask: the one given to
   * {@link setCredentialHelper}, else, when the configuration names a `credential.helper`
   * and the host has a hook runner, git's helpers of that configuration (credential.c through
   * {@link credentialHelperOf}: their stderr in the hook output), as git's transports read
   * them; else none.
   */
  protected httpCredentialHelper(): HttpCredentialHelper | undefined {
    if (this.credentialHelper) return this.credentialHelper;
    if (this.configCredentialHelper === undefined) {
      this.configCredentialHelper =
        hookRunnerOf(this._workingCopy) && configuresCredentialHelper(this._workingCopy)
          ? credentialHelperOf(this._workingCopy, { hooks: this.hooks })
          : null;
    }
    return this.configCredentialHelper ?? undefined;
  }

  /**
   * Receives the `warning:` lines git's HTTP client prints on stderr (`rate limited, waiting
   * <n> seconds before retry`).
   */
  setWarningCallback(callback: (line: string) => void): this {
    this.checkCallable();
    this.warningCallback = callback;
    return this;
  }

  /**
   * git's `http.*` settings for a remote URL (`http.<url>.*` matched against it, the
   * `GIT_HTTP_*` variables over them), with this command's warning sink.
   */
  protected httpSettingsFor(url: string): HttpClientSettings {
    const settings = httpClientSettingsOf(
      RemoteConfigStore.from(this._workingCopy),
      url,
      hostEnvironmentOf(this._workingCopy),
      {
        compatibility: this.hooks.compatibility,
        ...(this.warningCallback ? { onWarning: this.warningCallback } : {}),
      },
    );
    return this.warningCallback ? { ...settings, onWarning: this.warningCallback } : settings;
  }

  /**
   * Accepted and ignored: nothing reports to this callback.
   *
   * @deprecated Use `setProgress(monitor)`, which reports git's own phases (`Receiving objects`,
   * `Resolving deltas`, `Updating files`, ...) with their counts.
   * @param _callback Never called
   */
  setProgressMonitor(_callback: ProgressCallback): this {
    this.checkCallable();
    return this;
  }

  /**
   * Set progress message callback.
   *
   * @param callback Progress message callback function
   */
  setProgressMessageCallback(callback: (message: string) => void): this {
    this.checkCallable();
    this.progressMessageCallback = callback;
    return this;
  }

  /**
   * Resolves a remote URL (already rewritten by `insteadOf`) to the transport that reaches it
   * and opens a local remote's repository (`resolveRemote`): git's errors for a transport
   * `protocol.allow` refuses, a URL nothing here reaches, a path holding no repository.
   */
  protected async prepareRemote(url: string): Promise<PreparedRemote> {
    return (
      (await this.givenBundle(url)) ?? prepareRemote(this._workingCopy, url, this.getTransports())
    );
  }

  /**
   * The remote at `url` is this bundle (git's bundle transport, for a bundle no path of the
   * repository's files names): its bytes, or a source that can be opened again, such as a file
   * of another FilesApi ({@link bundleFile}), which is streamed and never held. fetch, clone, pull and ls-remote of `url` read it as they read
   * a bundle file at a path, with git's checks (prerequisites, a filtered bundle's clone
   * refused). What does not read as a bundle leaves `url` to its usual transport.
   *
   * @example
   * ```ts
   * await git.fetch().addBundle("repo.bundle", bytes).setRemote("repo.bundle").call();
   * // a large one: read from its file as the fetch goes, more than once
   * await git.fetch().addBundle("big", bundleFile(files, "in/big.bundle")).setRemote("big").call();
   * ```
   */
  addBundle(url: string, bundle: BundleData): this {
    this.checkCallable();
    this.bundles.set(url, bundle);
    return this;
  }

  /** Bundles given by {@link addBundle}, by URL */
  protected readonly bundles = new Map<string, BundleData>();

  /** Whether what {@link addBundle} gave for `url` reads as a bundle */
  protected async hasGivenBundle(url: string): Promise<boolean> {
    return (await this.givenBundle(url)) !== undefined;
  }

  /** The bundle {@link addBundle} gave for `url`, as a prepared remote */
  private async givenBundle(url: string): Promise<PreparedRemote | undefined> {
    const bundle = this.bundles.get(url);
    if (!bundle) return undefined;
    const remote = await bundleRemoteOf(this._workingCopy, bundle, url);
    return remote ? { kind: "bundle", url, path: url, remote } : undefined;
  }

  /**
   * {@link prepareRemote} without opening a local repository: the transport is decided (and
   * refused in git's words) now, the repository opened later by {@link openRemote}.
   */
  protected async resolveRemote(url: string): Promise<ResolvedRemote> {
    if (await this.hasGivenBundle(url)) return { kind: "local", url, path: url };
    return resolveRemote(url, remoteContextOf(this._workingCopy, this.getTransports()));
  }

  /** Opens the local repository of a remote {@link resolveRemote} resolved. */
  protected async openRemote(resolved: ResolvedRemote): Promise<PreparedRemote> {
    const given = await this.givenBundle(resolved.url);
    return given ?? openResolvedRemote(this._workingCopy, resolved);
  }

  /** How this command talks to a remote: its credentials, headers, timeout, `protocol.version`. */
  protected remoteSessionOptions(): RemoteSessionOptions {
    return {
      ...(this.credentials ? { credentials: this.credentials } : {}),
      ...(this.headers ? { headers: this.headers } : {}),
      ...(this.timeout !== undefined ? { timeout: this.timeout } : {}),
      ...(this.gzipRequests !== undefined ? { gzipRequests: this.gzipRequests } : {}),
      protocolVersion: protocolVersionOf(RemoteConfigStore.from(this._workingCopy)),
      httpSettings: (url) => this.httpSettingsFor(url),
      ...credentialHelperOption(this.httpCredentialHelper()),
      ...httpSessionSettings(this._workingCopy),
      // a local remote's upload-pack runs the protected uploadpack.packObjectsHook through
      // this host's runner, in the remote's git directory, with local_repo_env cleared
      localHooks: (remote) => remoteHookSession(this._workingCopy, remote, { localPush: true }),
      // a remote helper (ext::) runs with GIT_DIR, in the worktree top (get_helper)
      localRepository: () => this.hooks.helperRepository(),
      // GIT_NAMESPACE: what a local remote's upload-pack and receive-pack serve
      ...(() => {
        const namespace = hostEnvironmentOf(this._workingCopy)?.namespace;
        return namespace ? { namespace } : {};
      })(),
      // GIT_NO_LAZY_FETCH=0: a local remote's upload-pack fetches what it lacks
      ...localLazyFetchOf(hostEnvironmentOf(this._workingCopy), {
        transports: this.getTransports(),
        ...(this.credentialHelper ? { credentialHelper: this.credentialHelper } : {}),
        ...(this.timeout !== undefined ? { timeout: this.timeout } : {}),
        ...(this.warningCallback ? { warningCallback: this.warningCallback } : {}),
      }),
    };
  }

  /**
   * The program a configured remote runs for a service (`remote.<name>.uploadpack` or
   * `remote.<name>.receivepack`, as git's `remote_get` reads them); undefined for a URL or when
   * unset.
   */
  protected remoteProgram(remote: string, key: "uploadpack" | "receivepack"): string | undefined {
    const store = RemoteConfigStore.from(this._workingCopy);
    if (store.urlFor(remote) === undefined) return undefined;
    return store.value(`remote.${remote}.${key}`);
  }

  /**
   * Gives a command this one runs (git's child `git fetch`) this command's transports,
   * credentials, headers, timeout, progress callbacks and hook session.
   */
  protected configureChild<C extends TransportCommand<unknown>>(child: C): C {
    child.shareHooksOf(this);
    child.setTransports(this.getTransports());
    for (const [url, bundle] of this.bundles) child.addBundle(url, bundle);
    if (this.credentials) child.setCredentials(this.credentials);
    if (this.headers) child.setHeaders(this.headers);
    if (this.timeout) child.setTimeout(this.timeout);
    if (this.gzipRequests !== undefined) child.setGzipRequests(this.gzipRequests);
    if (this.credentialHelper) child.setCredentialHelper(this.credentialHelper);
    if (this.warningCallback) child.setWarningCallback(this.warningCallback);
    if (this.progressMessageCallback)
      child.setProgressMessageCallback(this.progressMessageCallback);
    if (this.bundleUriOverride !== undefined) child.setBundleUri(this.bundleUriOverride);
    return child;
  }

  /**
   * The repository side of bundle URIs (`fetch_bundle_uri`, `fetch_bundle_list`) for this
   * command: downloads with its HTTP settings (static credentials and headers only to
   * `remoteUrl`'s origin), unbundling into `refs/bundles/`, `fetch.bundleCreationToken` read
   * from the config and written through `setConfigValue` (default: replacing its values).
   */
  protected bundleUriHost(options: {
    remoteUrl?: string;
    compatibility: "2.43" | "2.56";
    message(line: string): void;
    setConfigValue?(key: string, value: string): Promise<void>;
    tempFileName?(): string;
    /** The hash bundle headers are read in (default the repository's) */
    objectFormat?: ObjectFormat;
  }): BundleUriHost {
    const store = RemoteConfigStore.from(this._workingCopy);
    const worktree = repositoryPlaceOf(this._workingCopy);
    const environment = hostEnvironmentOf(this._workingCopy);
    return createBundleUriHost({
      ...(options.objectFormat ? { objectFormat: options.objectFormat } : {}),
      // git 2.46+'s unbundle_from_file: VERIFY_BUNDLE_FSCK under fetch_pack_fsck_objects, an
      // index-pack --fsck-objects given no message types (fetch.fsck.* is not read)
      ...(options.compatibility !== "2.43"
        ? {
            fsckObjects: async () => {
              // the module object, never destructured: tests/dynamic-import-shape.test.ts
              const fsck = await import("./commands/fsck/index.js");
              return fsck.fetchFsckOf({
                value: (key) => (/^fetch\.fsck\./i.test(key) ? undefined : store.value(key)),
                compatibility: options.compatibility,
                ...(environment
                  ? {
                      readFile: (path: string) => environment.readFile(path),
                      home: environment.home,
                    }
                  : {}),
              });
            },
          }
        : {}),
      workingCopy: this._workingCopy,
      setRef: (name, id, log) => this.refsStore.set(name, id, log),
      getRef: async (name) => (await this.refsStore.resolve(name).catch(() => undefined))?.objectId,
      reflogLine: (m) => this.reflogLine(m),
      compatibility: options.compatibility,
      readLocalFile: async (path) => worktree?.readLocalFile?.(path),
      openLocalFile: (path) => openLocalFile(worktree, path),
      // odb_mkstemp's `<objects>/bundles`
      downloadDirectory: async () => {
        // git's `<objects>/bundles`, beside the packs' directory
        const at = this._workingCopy.history.packs?.location;
        return at ? { files: at.files, dir: joinPath(dirname(at.dir), "bundles") } : undefined;
      },
      ...(options.remoteUrl !== undefined ? { remoteUrl: options.remoteUrl } : {}),
      ...(this.credentials ? { credentials: this.credentials } : {}),
      ...(this.headers ? { headers: this.headers } : {}),
      ...credentialHelperOption(this.httpCredentialHelper()),
      httpSettings: (url) => this.httpSettingsFor(url),
      configValue: (key) => store.value(key),
      setConfigValue:
        options.setConfigValue ??
        (async (key, value) => {
          store.setValues(key, [value]);
          await store.save();
        }),
      message: options.message,
      ...(options.tempFileName ? { tempFileName: options.tempFileName } : {}),
    });
  }

  /**
   * `git -c fetch.bundleURI=<uri> fetch`: the bundle URI this fetch downloads before talking
   * to the remote, over the config's `fetch.bundleURI` (`""` downloads nothing, as git's
   * children of `fetch --all` are told).
   */
  setBundleUri(uri: string): this {
    this.checkCallable();
    this.bundleUriOverride = uri;
    return this;
  }

  /** {@link setBundleUri}'s value */
  protected bundleUriOverride?: string;

  /**
   * cmd_fetch's bundle step: `fetch.bundleURI` (or {@link setBundleUri}) downloaded and applied
   * before the fetch (`fetch_bundle_uri`; a `creationToken` list only fetches bundles newer
   * than `fetch.bundleCreationToken`). Returns git's lines, `failed to fetch bundles from`
   * last when it failed.
   */
  protected async fetchConfiguredBundles(
    compatibility: "2.43" | "2.56" = this.hooks.compatibility,
  ): Promise<string[]> {
    const uri =
      this.bundleUriOverride ?? RemoteConfigStore.from(this._workingCopy).value("fetch.bundleURI");
    if (uri === undefined) return [];
    const lines: string[] = [];
    const host = this.bundleUriHost({
      compatibility,
      message: (line) => lines.push(line),
    });
    const fetched = await fetchBundleUri(host, uri);
    if (!fetched.ok) lines.push(`warning: failed to fetch bundles from '${uri}'`);
    return lines;
  }
}

/** The `credentialHelper` option of a session or host, when there is one. */
function credentialHelperOption(helper: HttpCredentialHelper | undefined): {
  credentialHelper?: HttpCredentialHelper;
} {
  return helper ? { credentialHelper: helper } : {};
}

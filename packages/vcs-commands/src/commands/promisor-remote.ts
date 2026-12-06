/**
 * A partial clone's promisor remotes and their lazy fetch (git's promisor-remote.c): the
 * {@link PromisorFetcher} vcs-commands installs on a repository's object store, so a read of
 * an absent object (or a batch a command prefetches) fetches it from the promisor remotes in
 * git's order, as the `git -c fetch.negotiationAlgorithm=noop fetch <remote> --no-tags
 * --no-write-fetch-head --recurse-submodules=no --filter=blob:none --stdin` git runs.
 *
 * Every command installs the default fetcher (smart HTTP, no credentials) when the store has
 * none. Clone, fetch and pull install one built from their own transports, credentials,
 * headers and timeout for the length of their call, then put the previous one back. For later
 * commands of a repository that needs credentials or custom transports, install a fetcher
 * once with {@link installPromisorFetcher}: it stays until replaced.
 *
 * @example
 * ```typescript
 * await git.clone().setURI(url).setFilter("blob:none").setCredentials(auth).call();
 * // later commands of this store fetch with the same credentials:
 * installPromisorFetcher(workingCopy, { transports, credentials: auth });
 * await git.switch().setName("side").call(); // the missing blobs come in one fetch
 * ```
 */

import {
  historyWithoutLazyFetch,
  type ObjectId,
  type ObjectPromisor,
  type PromisorFetchContext,
  type PromisorFetcher,
} from "@statewalker/vcs-core";
import {
  anonymizeUrl,
  type Credentials,
  createDefaultTransports,
  createRepositoryFacade,
  FetchCheckError,
  fetchPromisedObjects,
  type GitTransportRegistry,
  type HttpCredentialHelper,
  unpackLimitOf,
} from "@statewalker/vcs-transport";
import { parseGitBool } from "@statewalker/vcs-utils";
import type { OpenedRepositoryConfig, WorkingCopy } from "@statewalker/vcs-working-tree";
import { RemoteConfigStore } from "../remote-config/index.js";
import { hostEnvironmentOf } from "./git-ident.js";
import { httpClientSettingsOf } from "./http-config.js";
import { acceptedPromisorRemotes, promisorRemoteReplyOf } from "./promisor-remote-reply.js";

/** A promisor remote (git's `struct promisor_remote`). */
export interface PromisorRemote {
  name: string;
  /** `remote.<name>.partialclonefilter` */
  partialCloneFilter?: string;
}

/**
 * The promisor remotes in git's order (promisor_remote_init): each remote with
 * `remote.<name>.promisor = true` or a `remote.<name>.partialclonefilter`, in config order,
 * then the remote `extensions.partialClone` names moved (or added) last.
 *
 * @example
 * ```typescript
 * promisorRemotes(RemoteConfigStore.from(workingCopy)); // [{ name: "origin", partialCloneFilter: "blob:none" }]
 * ```
 */
export function promisorRemotes(store: RemoteConfigStore): PromisorRemote[] {
  const out: PromisorRemote[] = [];
  const find = (name: string) => out.find((r) => r.name === name);
  const entries =
    store.entriesWithPrefix("remote.") ??
    store.configuredNames().flatMap((name) => [
      { key: `remote.${name}.promisor`, value: store.value(`remote.${name}.promisor`) },
      {
        key: `remote.${name}.partialclonefilter`,
        value: store.value(`remote.${name}.partialclonefilter`),
      },
    ]);
  for (const { key, value } of entries) {
    const dot = key.lastIndexOf(".");
    const subkey = key.slice(dot + 1).toLowerCase();
    const name = key.slice("remote.".length, dot);
    if (dot <= "remote.".length || name === "") continue;
    if (subkey === "promisor") {
      // a variable without `=` is true, as git_config_bool reads it
      if (value === undefined ? store.value(key) === undefined : !parseGitBool(value)) continue;
      if (!find(name)) out.push({ name });
    } else if (subkey === "partialclonefilter") {
      if (value === undefined) continue;
      let remote = find(name);
      if (!remote) {
        remote = { name };
        out.push(remote);
      }
      remote.partialCloneFilter = value;
    }
  }
  const extension = store.value("extensions.partialclone");
  if (extension !== undefined && extension !== "") {
    const at = out.findIndex((r) => r.name === extension);
    const remote = at >= 0 ? (out.splice(at, 1)[0] as PromisorRemote) : { name: extension };
    out.push(remote);
  }
  return out;
}

/**
 * git's partial_clone_register: a remote already a promisor remote with a filter is left as
 * it is; else the repository format goes to 1 (no extension: git 2.29+ records the promisor
 * remote only) and the remote is marked as promisor, then the filter is recorded as its
 * default for later fetches. The caller saves the configuration.
 */
export function registerPartialClone(
  store: RemoteConfigStore,
  remote: string,
  filter: string,
): void {
  const known = promisorRemotes(store).find((r) => r.name === remote);
  if (known?.partialCloneFilter !== undefined) return;
  if (!known) {
    const version = Number.parseInt(store.value("core.repositoryformatversion") ?? "0", 10) || 0;
    if (version < 1) store.setValue("core.repositoryformatversion", "1");
    store.setValue(`remote.${remote}.promisor`, "true");
  }
  store.setValue(`remote.${remote}.partialclonefilter`, filter);
}

/** git's `repo_has_promisor_remote`. */
export function hasPromisorRemote(store: RemoteConfigStore): boolean {
  return promisorRemotes(store).length > 0;
}

/**
 * git's `repo_has_promisor_remote` for an opened repository (a served or pushed-to one), read
 * from its configuration as promisor_remote_config reads it: a `remote.<name>.promisor` that
 * is true (any of them), a valued `remote.<name>.partialclonefilter`, or a non-empty
 * `extensions.partialClone`.
 */
export function openedHasPromisorRemote(config: OpenedRepositoryConfig | undefined): boolean {
  for (const { key, value } of config?.list() ?? []) {
    const lower = key.toLowerCase();
    if (lower === "extensions.partialclone") {
      if (value) return true;
      continue;
    }
    if (!lower.startsWith("remote.")) continue;
    const dot = lower.lastIndexOf(".");
    if (dot <= "remote.".length) continue;
    const subkey = lower.slice(dot + 1);
    // a variable without `=` is true, as git_config_bool reads it
    if (subkey === "promisor" && (value === null || parseGitBool(value) === true)) return true;
    if (subkey === "partialclonefilter" && value !== null) return true;
  }
  return false;
}

/** How {@link createPromisorFetcher} reaches the promisor remotes. */
export interface PromisorFetcherOptions {
  /** The transports non-local remotes are reached through (default: smart HTTP) */
  transports?: GitTransportRegistry;
  credentials?: Credentials;
  headers?: Record<string, string>;
  timeout?: number;
  /**
   * Asked for HTTP credentials after a 401, per URL (git's child fetch reads
   * `credential.helper`): an answer for one host never goes to another
   */
  credentialHelper?: HttpCredentialHelper;
  /**
   * With no {@link credentialHelper}, whether the helper the configuration names
   * (`credential.helper`) is asked, as git's child fetch reads it (default true); a served
   * repository's lazy fetch passes false: its configuration is someone else's
   */
  configuredCredentialHelper?: boolean;
  /** git's `warning:` lines of the HTTP client (`rate limited, waiting ...`) */
  warningCallback?: (line: string) => void;
  /**
   * git's behaviour to follow: 2.43 knows no `GIT_NO_LAZY_FETCH` (default: the host's hook
   * runner's, else 2.56)
   */
  compatibility?: "2.43" | "2.56";
}

/** The warning git prints once per process when `GIT_NO_LAZY_FETCH` refuses a fetch. */
export const LAZY_FETCH_DISABLED_WARNING =
  "warning: lazy fetching disabled; some objects may not be available";

/**
 * The lazy fetch of a working copy's repository (git's promisor_remote_get_direct and
 * fetch_objects): see the module documentation. Under `GIT_NO_LAZY_FETCH` (git 2.45+) a read
 * fetches nothing and a batch is refused with git's warning.
 */
export function createPromisorFetcher(
  workingCopy: WorkingCopy,
  options: PromisorFetcherOptions = {},
): PromisorFetcher {
  const store = () => RemoteConfigStore.from(workingCopy);
  const compatibilityOf = () =>
    options.compatibility ?? hostEnvironmentOf(workingCopy)?.hookRunner?.compatibility ?? "2.56";
  const noLazyFetch = () =>
    compatibilityOf() !== "2.43" && hostEnvironmentOf(workingCopy)?.noLazyFetch === true;
  // git's fetch_objects warns once per process: once per command run (the fetch context's
  // run, statewalker/webrun-vcs#824); a fetch with no context, once per fetcher
  let warned = false;
  const promisor = () => workingCopy.history.objects?.promisor;
  /** Where a fetch's lines go: its context's run (and the store's log), else the log alone */
  const reporterOf = (context: PromisorFetchContext | undefined) =>
    context
      ? (line: string) => context.report(line)
      : (line: string) => promisor()?.warnings.push(line);
  /** The once-per-process `lazy fetching disabled` flag of the fetch's run */
  const firstRefusal = (context: PromisorFetchContext | undefined) => {
    if (context) return context.run.once(LAZY_FETCH_DISABLED_WARNING);
    if (warned) return false;
    warned = true;
    return true;
  };
  /**
   * git's child `fetch` reads `credential.helper` itself: with no helper given, each lazy
   * fetch builds the one the configuration names now (asked per URL, so only for the promisor
   * remote's own origin), run through the host's hook runner (none: no helper runs); its
   * stderr joins the promisor's warnings, as the child's stderr is git's
   */
  const configuredHelper = async (
    report: (line: string) => void,
  ): Promise<HttpCredentialHelper | undefined> => {
    // loaded when first needed: the hook session's module imports GitCommand
    // module objects, never destructured: tests/dynamic-import-shape.test.ts
    const credentials = await import("./credential-helper.js");
    const hooks = await import("./git-hooks.js");
    if (!hooks.hookRunnerOf(workingCopy) || !credentials.configuresCredentialHelper(workingCopy)) {
      return undefined;
    }
    return credentials.credentialHelperOf(workingCopy, {
      onStderr: (text) => {
        for (const line of text.split("\n")) {
          if (line) report(line);
        }
      },
    });
  };
  const fetchFrom = async (
    remote: PromisorRemote,
    ids: readonly ObjectId[],
    context: PromisorFetchContext | undefined,
  ) => {
    const report = reporterOf(context);
    if (noLazyFetch()) {
      if (firstRefusal(context)) report(LAZY_FETCH_DISABLED_WARNING);
      return false;
    }
    const config = store();
    // the child `git fetch <remote> --filter=blob:none` registers the filter first
    // (fetch_one_setup_partial's partial_clone_register): a promisor remote without one,
    // such as a large object promisor a server's promisor-remote capability named, gets it
    if (remote.partialCloneFilter === undefined) {
      registerPartialClone(config, remote.name, "blob:none");
      await config.save();
      remote.partialCloneFilter = "blob:none";
    }
    const url = config.remoteUrlOf(remote.name);
    // the child fetch runs with fetch_if_missing = 0: it reads through the history's view
    // without lazy fetch (a read elsewhere meanwhile still fetches)
    const history = historyWithoutLazyFetch(workingCopy.history);
    const compatibility = compatibilityOf();
    const run = async () => {
      // fetch-pack's --fsck-objects (fetch.fsckObjects, else transfer.fsckObjects); loaded
      // when first needed, as the transport's modules (fsck imports GitCommand)
      const fsckModule = await import("./fsck/index.js");
      const environment = hostEnvironmentOf(workingCopy);
      const fsckWarnings: string[] = [];
      const unpackLimit = unpackLimitOf({ getAll: (key) => config.values(key) }, "fetch");
      const fsck = await fsckModule.fetchFsckOf({
        value: (key) => config.value(key),
        entries: (prefix) => config.entriesWithPrefix(prefix),
        warnings: fsckWarnings,
        compatibility,
        ...(environment
          ? { readFile: (path: string) => environment.readFile(path), home: environment.home }
          : {}),
      });
      // loaded when first needed: GitCommand installs this fetcher, and the transport's
      // modules (local remotes run commands) import GitCommand
      // module objects, never destructured: tests/dynamic-import-shape.test.ts
      const remoteTransport = await import("./remote-transport.js");
      const localTransport = await import("./local-transport.js");
      const hooks = await import("./git-hooks.js");
      const credentialHelper =
        options.credentialHelper ??
        (options.configuredCredentialHelper === false ? undefined : await configuredHelper(report));
      const prepared = await remoteTransport.prepareRemote(
        workingCopy,
        url,
        options.transports ?? createDefaultTransports(),
      );
      await remoteTransport.withRemoteUploadPack(
        prepared,
        {
          ...(options.credentials ? { credentials: options.credentials } : {}),
          ...(options.headers ? { headers: options.headers } : {}),
          ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
          protocolVersion: remoteTransport.protocolVersionOf(config),
          httpSettings: (remoteUrl) => {
            const settings = httpClientSettingsOf(config, remoteUrl, environment, {
              compatibility,
              ...(options.warningCallback ? { onWarning: options.warningCallback } : {}),
            });
            return options.warningCallback
              ? { ...settings, onWarning: options.warningCallback }
              : settings;
          },
          ...(credentialHelper ? { credentialHelper } : {}),
          // a local promisor's upload-pack runs the protected uploadpack.packObjectsHook
          localHooks: (remote) =>
            localTransport.remoteHookSession(workingCopy, remote, { localPush: true }),
          // a remote helper (ext::) of the child fetch: git's exported GIT_DIR, in git's
          // directory (the worktree top), as any fetch's get_helper
          localRepository: () => new hooks.HookSession(workingCopy).helperRepository(),
          // the child fetch's local upload-pack inherits GIT_NAMESPACE
          ...(environment?.namespace ? { namespace: environment.namespace } : {}),
          // and its GIT_NO_LAZY_FETCH=0: a local promisor's upload-pack fetches what it lacks
          ...remoteTransport.localLazyFetchOf(environment, {
            transports: options.transports ?? createDefaultTransports(),
            // the local promisor's own fetch: never this repository's configured helpers
            // (git's child would read the promisor's own; served lazy fetches run none), only
            // one given in code
            ...(options.credentialHelper ? { credentialHelper: options.credentialHelper } : {}),
            ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
            ...(options.warningCallback ? { warningCallback: options.warningCallback } : {}),
          }),
        },
        async (connection) => {
          try {
            await fetchPromisedObjects(connection, {
              repository: createRepositoryFacade({ history }),
              ids,
              filter: "blob:none",
              url: anonymizeUrl(url),
              // the child fetch's fetch-pack answers the server's promisor-remote too
              promisorRemote: promisorRemoteReplyOf(workingCopy, (line) => report(line), {
                remember: false,
              }),
              compatibility,
              ...(fsck ? { fsckObjects: fsck } : {}),
              // the child fetch's fetch.unpackLimit: whether fetch-pack keeps the pack itself
              ...(unpackLimit !== undefined ? { unpackLimit } : {}),
            });
          } catch (error) {
            // fetch-pack ran: its start-up warnings came first
            if (error instanceof FetchCheckError) {
              throw new FetchCheckError(
                error.check,
                [...fsckWarnings, ...error.lines],
                error.exitCode,
              );
            }
            throw error;
          }
        },
      );
    };
    try {
      await run();
      return true;
    } catch (error) {
      const warnings = { push: (...lines: string[]) => lines.forEach(report) };
      if (error instanceof FetchCheckError) {
        // git's lines as the child fetch printed them
        warnings.push(...error.lines);
        return false;
      }
      const message = error instanceof Error ? error.message : String(error);
      // one die() message: its prefix on the first line only (a local transport's
      // "Could not read ..." goes on with an empty line and the access advice)
      const lines = message.split("\n");
      let continued = false;
      for (const line of lines) {
        if (/^(fatal|error|warning):/.test(line)) continued = true;
        else if (!continued) {
          warnings.push(`fatal: ${line}`);
          continued = true;
          continue;
        }
        warnings.push(line);
      }
      return false;
    }
  };
  // promisor_remote_init reads the configuration once (reinit after a registration)
  let known: boolean | undefined;
  return {
    hasPromisorRemote: () => {
      known ??= hasPromisorRemote(store());
      return known;
    },
    invalidate: () => {
      known = undefined;
    },
    fetchIfMissing: () => !noLazyFetch(),
    async fetch(ids, context) {
      let remaining = [...ids];
      // try_promisor_remotes: the first remote whose fetch succeeds ends it, the remotes a
      // server's promisor-remote capability made us accept first
      const all = promisorRemotes(store());
      const acceptedNames = acceptedPromisorRemotes(workingCopy);
      const ordered = [
        ...all.filter((r) => acceptedNames.has(r.name)),
        ...all.filter((r) => !acceptedNames.has(r.name)),
      ];
      for (const remote of ordered) {
        if (await fetchFrom(remote, remaining, context)) return [];
        if (remaining.length === 1) continue;
        // remove_fetched_oids: what a failed fetch brought all the same
        const objects = workingCopy.history.objects;
        const left: ObjectId[] = [];
        for (const id of remaining) if (!(await objects?.has(id))) left.push(id);
        remaining = left;
        if (remaining.length === 0) return [];
      }
      return remaining;
    },
  };
}

/**
 * Installs {@link createPromisorFetcher}'s fetcher on the repository of `workingCopy`
 * (replacing one there); returns the promisor, undefined for a store without one.
 */
export function installPromisorFetcher(
  workingCopy: WorkingCopy,
  options: PromisorFetcherOptions = {},
): ObjectPromisor | undefined {
  const promisor = promisorOf(workingCopy);
  promisor?.setFetcher(createPromisorFetcher(workingCopy, options));
  return promisor;
}

/** The promisor of a working copy's object store, if it has one. */
export function promisorOf(workingCopy: WorkingCopy): ObjectPromisor | undefined {
  try {
    return workingCopy.history?.objects?.promisor;
  } catch {
    return undefined;
  }
}

/**
 * Runs `run` while the store of `workingCopy` (a served repository's) holds a promisor fetcher
 * that asks no `credential.helper` its configuration names and carries no static credentials:
 * the served repository's configuration is someone else's (statewalker/webrun-vcs#688, #694,
 * #725), so a lazy fetch during receive-pack's own work (the auto maintenance after a push,
 * `receive.denyCurrentBranch=updateInstead`'s worktree update) runs none of it. Installed
 * before `run` makes its commands (`GitCommand` installs the default fetcher on a store without
 * one), and the store's previous fetcher (or none) is put back after, if the one installed
 * here is still in place, so nothing a push installed outlives it.
 */
export async function withServedPromisorFetcher<T>(
  workingCopy: WorkingCopy,
  run: () => Promise<T>,
): Promise<T> {
  const promisor = promisorOf(workingCopy);
  if (!promisor) return run();
  const previous = promisor.fetcher;
  const fetcher = createPromisorFetcher(workingCopy, { configuredCredentialHelper: false });
  promisor.setFetcher(fetcher);
  try {
    return await run();
  } finally {
    if (promisor.fetcher === fetcher) promisor.setFetcher(previous);
  }
}

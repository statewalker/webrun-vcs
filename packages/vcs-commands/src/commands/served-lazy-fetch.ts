/**
 * The lazy fetch of a served partial clone while upload-pack builds a pack (git's
 * upload-pack, whose pack-objects reads an absent promisor object through
 * promisor_remote_get_direct).
 *
 * Since git 2.45 (and the 2.43.4 backport) upload-pack sets `GIT_NO_LAZY_FETCH=1` unless its
 * environment already sets the variable, so by default a pack that needs an absent promisor
 * object fails: pack-objects prints `warning: lazy fetching disabled; some objects may not be
 * available` and dies `could not fetch <id> from promisor remote`. Ours does the same unless
 * lazy fetching is opted in: the operator's `servedRepositoryOf(opened, { lazyFetch })`, or a
 * local remote's upload-pack when the client's host environment says `GIT_NO_LAZY_FETCH=0`
 * (git's child inherits it). Then the absent object is fetched from the served repository's
 * own promisor remotes, through the transports given, and the pack holds it.
 *
 * Promisor URLs come from the served repository's configuration, which is repository content:
 * the fetch never carries static credentials or headers, only a per-URL credential helper.
 *
 * @example
 * ```ts
 * const served = await servedRepositoryOf(opened, {
 *   lazyFetch: { transports: createDefaultTransports() },
 * });
 * ```
 */

import {
  type History,
  historyWithoutLazyFetch,
  historyWithPromisorFetcher,
  type ObjectId,
  type PromisorFetcher,
} from "@statewalker/vcs-core";
import type { GitTransportRegistry, HttpCredentialHelper } from "@statewalker/vcs-transport";
import type {
  GitHostEnvironment,
  OpenedRepository,
  WorkingCopy,
} from "@statewalker/vcs-working-tree";
import { RemoteConfigStore } from "../remote-config/index.js";
import {
  createPromisorFetcher,
  hasPromisorRemote,
  LAZY_FETCH_DISABLED_WARNING,
} from "./promisor-remote.js";
import { worktreeAdminWorkingCopy } from "./worktree-support.js";

/**
 * How a served repository fetches its absent promisor objects (see the module
 * documentation). Static credentials and headers are deliberately not among them.
 */
export interface ServedLazyFetchOptions {
  /** The transports the promisor remotes are reached through (default: smart HTTP) */
  transports?: GitTransportRegistry;
  /** Asked for HTTP credentials after a 401, per URL */
  credentialHelper?: HttpCredentialHelper;
  timeout?: number;
  /** git's `warning:` lines of the HTTP client */
  warningCallback?: (line: string) => void;
  /**
   * The host environment the fetch runs in (its file reads, hook runner and git version);
   * by default the served repository's hooks' environment
   */
  environment?: GitHostEnvironment;
}

/**
 * The history upload-pack reads for `remote`, as git's upload-pack reads it: a view of its
 * own whose absent promisor objects are refused with git's warning and death
 * (`GIT_NO_LAZY_FETCH=1`), or, when `lazyFetch` opts in, fetched from the repository's
 * promisor remotes through its transports. The store's promisor and fetcher are left as
 * they are, so receive-pack and every other reader of the store are untouched. A repository
 * without worktrees or promisor remotes, or without promisor packs unless `lazyFetch` is
 * given, is read through its view without lazy fetch.
 *
 * @example
 * ```ts
 * const history = await uploadPackHistory(opened, { transports }, hooks.hostEnvironment);
 * ```
 */
export async function uploadPackHistory(
  remote: OpenedRepository,
  lazyFetch: ServedLazyFetchOptions | undefined,
  environment: GitHostEnvironment | undefined,
): Promise<History> {
  const plain = historyWithoutLazyFetch(remote.history);
  const promisor = (() => {
    try {
      return remote.history.objects?.promisor;
    } catch {
      return undefined;
    }
  })();
  if (!promisor || !remote.worktrees) return plain;
  // not a partial clone: nothing to refuse (git's refusal dies only for promisor objects)
  if (!lazyFetch && (await promisor.promisorPacks().catch(() => [])).length === 0) return plain;
  let view: History | undefined;
  const workingCopy = await servedWorkingCopy(
    remote,
    () => view ?? plain,
    lazyFetch?.environment ?? environment,
  ).catch(() => undefined);
  if (!workingCopy || !hasPromisorRemote(RemoteConfigStore.from(workingCopy))) return plain;
  // never the operator's or a client's static credentials: the promisor URL is the served
  // repository's configuration
  const fetcher = lazyFetch
    ? createPromisorFetcher(workingCopy, {
        ...(lazyFetch.transports ? { transports: lazyFetch.transports } : {}),
        ...(lazyFetch.credentialHelper ? { credentialHelper: lazyFetch.credentialHelper } : {}),
        // the served repository's configuration is its owner's: no helper it names runs
        configuredCredentialHelper: false,
        ...(lazyFetch.timeout !== undefined ? { timeout: lazyFetch.timeout } : {}),
        ...(lazyFetch.warningCallback ? { warningCallback: lazyFetch.warningCallback } : {}),
      })
    : refusingFetcher(() => view?.objects?.promisor?.warnings);
  view = historyWithPromisorFetcher(remote.history, fetcher);
  return view ?? plain;
}

/**
 * upload-pack's `GIT_NO_LAZY_FETCH=1`: every read of an absent object still asks (git's
 * pack-objects reads with `fetch_if_missing`), fetch_objects refuses with its warning (once
 * per upload-pack process: a refusal of a promisor object is its death), and
 * promisor_remote_get_direct dies for a promisor object.
 */
function refusingFetcher(warnings: () => string[] | undefined): PromisorFetcher {
  return {
    hasPromisorRemote: () => true,
    invalidate: () => {},
    fetchIfMissing: () => true,
    async fetch(ids: readonly ObjectId[]) {
      warnings()?.push(LAZY_FETCH_DISABLED_WARNING);
      return ids;
    },
  };
}

/**
 * The served repository as a working copy the promisor fetcher reads (its configuration,
 * remotes, local paths), over the history `history` gives (upload-pack's view: the fetch's
 * warnings go to its promisor, its objects to the store) and in `environment`.
 */
async function servedWorkingCopy(
  remote: OpenedRepository,
  history: () => History,
  environment: GitHostEnvironment | undefined,
): Promise<WorkingCopy | undefined> {
  const worktrees = remote.worktrees;
  if (!worktrees) return undefined;
  const base = worktreeAdminWorkingCopy(await worktrees.openAdmin());
  const own = <O extends object>(target: O, key: string | symbol): unknown => {
    const value = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  };
  const config = environment
    ? new Proxy(base.config, {
        get: (target, key) => (key === "environment" ? environment : own(target, key)),
      })
    : base.config;
  return new Proxy(base, {
    get: (target, key) => {
      if (key === "history") return history();
      if (key === "config") return config;
      return own(target, key);
    },
  });
}

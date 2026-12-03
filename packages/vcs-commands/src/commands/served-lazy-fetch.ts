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
  type PromisorFetchContext,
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
  const views = await uploadPackViews(remote, lazyFetch, environment);
  return views ? views() : historyWithoutLazyFetch(remote.history);
}

/**
 * What {@link uploadPackHistory} decides once per served repository: undefined when upload-pack
 * reads the history's view without lazy fetch, else a function making a new view per
 * upload-pack connection (git's upload-pack is one process per connection: its warning is
 * printed once per connection, and nothing it collects outlives it).
 *
 * @example
 * ```ts
 * const views = await uploadPackViews(opened, undefined, environment);
 * const history = views ? views() : historyWithoutLazyFetch(opened.history);
 * ```
 */
export async function uploadPackViews(
  remote: OpenedRepository,
  lazyFetch: ServedLazyFetchOptions | undefined,
  environment: GitHostEnvironment | undefined,
): Promise<(() => History) | undefined> {
  const promisor = (() => {
    try {
      return remote.history.objects?.promisor;
    } catch {
      return undefined;
    }
  })();
  if (!promisor || !remote.worktrees) return undefined;
  // not a partial clone: nothing to refuse (git's refusal dies only for promisor objects)
  if (!lazyFetch && (await promisor.promisorPacks().catch(() => [])).length === 0) {
    return undefined;
  }
  const base = await servedAdminWorkingCopy(remote, lazyFetch?.environment ?? environment).catch(
    () => undefined,
  );
  if (!base || !hasPromisorRemote(RemoteConfigStore.from(base))) return undefined;
  return () => {
    let view: History | undefined;
    const workingCopy = withHistory(base, () => view ?? historyWithoutLazyFetch(remote.history));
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
    return view ?? historyWithoutLazyFetch(remote.history);
  };
}

/**
 * upload-pack's `GIT_NO_LAZY_FETCH=1`: every read of an absent object still asks (git's
 * pack-objects reads with `fetch_if_missing`), fetch_objects refuses with its warning (once
 * per upload-pack process: a refusal of a promisor object is its death), and
 * promisor_remote_get_direct dies for a promisor object.
 */
function refusingFetcher(warnings: () => string[] | undefined): PromisorFetcher {
  let warned = false;
  return {
    hasPromisorRemote: () => true,
    invalidate: () => {},
    fetchIfMissing: () => true,
    async fetch(ids: readonly ObjectId[], context?: PromisorFetchContext) {
      // one upload-pack process per view: warned once per fetcher
      if (!warned) {
        warned = true;
        if (context) context.report(LAZY_FETCH_DISABLED_WARNING);
        else warnings()?.push(LAZY_FETCH_DISABLED_WARNING);
      }
      return ids;
    },
  };
}

/**
 * The served repository as a working copy the promisor fetcher reads (its configuration,
 * remotes, local paths) in `environment`; {@link withHistory} gives each view its history.
 */
async function servedAdminWorkingCopy(
  remote: OpenedRepository,
  environment: GitHostEnvironment | undefined,
): Promise<WorkingCopy | undefined> {
  const worktrees = remote.worktrees;
  if (!worktrees) return undefined;
  const base = worktreeAdminWorkingCopy(await worktrees.openAdmin());
  if (!environment) return base;
  const config = new Proxy(base.config, {
    get: (target, key) => (key === "environment" ? environment : own(target, key)),
  });
  return new Proxy(base, {
    get: (target, key) => (key === "config" ? config : own(target, key)),
  });
}

/**
 * `base` over the history `history` gives (upload-pack's view: the fetch's warnings go to its
 * promisor, its objects to the store).
 */
function withHistory(base: WorkingCopy, history: () => History): WorkingCopy {
  return new Proxy(base, {
    get: (target, key) => (key === "history" ? history() : own(target, key)),
  });
}

function own<O extends object>(target: O, key: string | symbol): unknown {
  const value = Reflect.get(target, key, target);
  return typeof value === "function" ? value.bind(target) : value;
}

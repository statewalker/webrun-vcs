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

import type { ObjectId, ObjectPromisor, PromisorFetcher } from "@statewalker/vcs-core";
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

/** The fetchers installed while upload-packs of a store run, counted per store. */
const installed = new WeakMap<
  ObjectPromisor,
  { count: number; previous: PromisorFetcher | undefined }
>();

/**
 * Runs `serve` (an upload-pack) with the served repository's object store fetching its absent
 * promisor objects as git's upload-pack does: refused with git's warning and death unless
 * `lazyFetch` opts in (then fetched through its transports). A store without worktrees or
 * promisor remotes, or without promisor packs unless `lazyFetch` is given, is served as it is.
 */
export async function withServedLazyFetch<T>(
  remote: OpenedRepository,
  lazyFetch: ServedLazyFetchOptions | undefined,
  environment: GitHostEnvironment | undefined,
  serve: () => Promise<T>,
): Promise<T> {
  const promisor = promisorOfStore(remote);
  if (!promisor || !remote.worktrees) return serve();
  // not a partial clone: nothing to refuse (git's refusal dies only for promisor objects)
  if (!lazyFetch && (await promisor.promisorPacks().catch(() => [])).length === 0) return serve();
  const fetcher = await servedFetcher(remote, lazyFetch, lazyFetch?.environment ?? environment);
  if (!fetcher) return serve();
  // concurrent upload-packs of one store share the first one's fetcher
  const slot = installed.get(promisor);
  if (slot) slot.count++;
  else {
    installed.set(promisor, { count: 1, previous: promisor.fetcher });
    promisor.setFetcher(fetcher);
  }
  try {
    return await serve();
  } finally {
    const current = installed.get(promisor);
    if (current && --current.count === 0) {
      installed.delete(promisor);
      promisor.setFetcher(current.previous);
    }
  }
}

function promisorOfStore(remote: OpenedRepository): ObjectPromisor | undefined {
  try {
    return remote.history.objects?.promisor;
  } catch {
    return undefined;
  }
}

/** The served repository's fetcher: undefined when it has no promisor remote. */
async function servedFetcher(
  remote: OpenedRepository,
  lazyFetch: ServedLazyFetchOptions | undefined,
  environment: GitHostEnvironment | undefined,
): Promise<PromisorFetcher | undefined> {
  const workingCopy = await servedWorkingCopy(remote, environment).catch(() => undefined);
  if (!workingCopy || !hasPromisorRemote(RemoteConfigStore.from(workingCopy))) return undefined;
  if (lazyFetch) {
    // never the operator's or a client's static credentials: the promisor URL is the served
    // repository's configuration
    return createPromisorFetcher(workingCopy, {
      ...(lazyFetch.transports ? { transports: lazyFetch.transports } : {}),
      ...(lazyFetch.credentialHelper ? { credentialHelper: lazyFetch.credentialHelper } : {}),
      ...(lazyFetch.timeout !== undefined ? { timeout: lazyFetch.timeout } : {}),
      ...(lazyFetch.warningCallback ? { warningCallback: lazyFetch.warningCallback } : {}),
    });
  }
  return refusingFetcher(remote);
}

/**
 * upload-pack's `GIT_NO_LAZY_FETCH=1`: every read of an absent object still asks (git's
 * pack-objects reads with `fetch_if_missing`), fetch_objects refuses with its warning once per
 * process, and promisor_remote_get_direct dies for a promisor object.
 */
function refusingFetcher(remote: OpenedRepository): PromisorFetcher {
  let warned = false;
  return {
    hasPromisorRemote: () => true,
    invalidate: () => {},
    fetchIfMissing: () => true,
    async fetch(ids: readonly ObjectId[]) {
      if (!warned) {
        warned = true;
        promisorOfStore(remote)?.warnings.push(LAZY_FETCH_DISABLED_WARNING);
      }
      return ids;
    },
  };
}

/**
 * The served repository as a working copy the promisor fetcher reads (its configuration,
 * remotes, local paths), over the opened repository's own history (whose store the pack is
 * read from) and in `environment`.
 */
async function servedWorkingCopy(
  remote: OpenedRepository,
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
      if (key === "history") return remote.history;
      if (key === "config") return config;
      return own(target, key);
    },
  });
}

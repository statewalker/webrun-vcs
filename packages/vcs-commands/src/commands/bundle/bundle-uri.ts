/**
 * Bundle URIs on the client (bundle-uri.c): before a clone or a fetch talks to the remote,
 * bundles are downloaded from a URI (`git clone --bundle-uri`, `fetch.bundleURI`) or from the
 * list the server advertises (`transfer.bundleURI`, the v2 `bundle-uri` command) and
 * unbundled into the repository, their refs written under `refs/bundles/`. The fetch that
 * follows then has them as local tips, so it asks only for what they lack.
 *
 * The engine is the host's: {@link BundleUriHost} downloads a URI (to a temporary file when it
 * is large, removed once this is done), unbundles it and reads
 * and writes `fetch.bundleCreationToken`. {@link fetchBundleUri} and {@link fetchBundleList}
 * follow git's walk, its recursion limit, `all`/`any` modes and the `creationToken`
 * heuristic, and give git's warnings in order.
 */

import type { ObjectFormat } from "@statewalker/vcs-utils/hash";

import { concatBytes } from "../plumbing-shared.js";
import { parseBundleHeader } from "./bundle-format.js";
import { BundleList, parseBundleListConfig, type RemoteBundleInfo } from "./bundle-list.js";
import { type BundleData, type BundleSource, openBundleData } from "./bundle-source.js";

/** A downloaded bundle; `dispose` removes its temporary file, if it has one. */
export type DownloadedBundle = Uint8Array | (BundleSource & { dispose?(): Promise<void> });

/** What the walk needs of the repository and the network. */
export interface BundleUriHost {
  /**
   * `copy_uri_to_file`: what is at `uri` (an `http(s)://` URL, a `file://` URL or a path), or
   * undefined when it cannot be had (git's warning follows). It is read more than once, then
   * disposed of, whatever became of it
   */
  download(uri: string): Promise<DownloadedBundle | undefined>;
  /**
   * `unbundle_from_file`: the bundle verified (quietly) and its pack indexed, then its refs
   * written under `refs/bundles/`; false when the header, the prerequisites or the pack fail
   */
  unbundle(bundle: BundleData): Promise<boolean>;
  /** `fetch.bundleCreationToken` as set (undefined: unset; null: set without a value) */
  creationToken(): string | null | undefined;
  /** Stores `fetch.bundleCreationToken` in the repository's config */
  setCreationToken(value: string): Promise<void>;
  /** A line git prints on stderr (`warning: ...`, `error: ...`) */
  message(line: string): void;
  /**
   * How git names a downloaded list in its `bad config line` error (its temporary file,
   * `<objects>/bundles/tmp_uri_XXXXXX`)
   */
  tempFileName?(): string;
  /**
   * The hash a bundle header without `@object-format=` is read in (git's `the_hash_algo`, the
   * repository's; default SHA-1)
   */
  objectFormat?: ObjectFormat;
}

/** bundle-uri.c's `max_bundle_uri_depth`. */
const MAX_BUNDLE_URI_DEPTH = 4;

/** Largest bundle list read: anything longer that is no bundle is no list either. */
const MAX_BUNDLE_LIST_SIZE = 16 * 1024 * 1024;

/** Whether the bytes read as a bundle (`is_bundle`: the whole header parses). */
export function isBundle(bytes: Uint8Array, objectFormat?: ObjectFormat): boolean {
  return parseBundleHeader(bytes, undefined, objectFormat).ok;
}

/** {@link isBundle} of a download, of which only the header is read. */
async function isBundleData(data: BundleData, objectFormat?: ObjectFormat): Promise<boolean> {
  const opened = await openBundleData(data, "<bundle>", objectFormat).catch(() => undefined);
  return opened?.ok === true;
}

/** A download that is no bundle, collected to be read as a list; undefined when too long. */
async function listBytes(data: BundleData): Promise<Uint8Array | undefined> {
  if (data instanceof Uint8Array) return data;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of data.read()) {
    size += chunk.length;
    if (size > MAX_BUNDLE_LIST_SIZE) return undefined;
    chunks.push(chunk);
  }
  return concatBytes(chunks);
}

/**
 * Runs `run` with a host whose downloads are all disposed of afterwards, on failure too
 * (git's `clear_bundle_list` unlinks its temporary files); one already unbundled is dropped
 * at once.
 */
async function withDownloads<T>(
  host: BundleUriHost,
  run: (host: BundleUriHost) => Promise<T>,
): Promise<T> {
  const downloads = new Set<BundleSource & { dispose?(): Promise<void> }>();
  const drop = async (data: BundleSource & { dispose?(): Promise<void> }) => {
    if (downloads.delete(data)) await data.dispose?.().catch(() => undefined);
  };
  const tracked: BundleUriHost = {
    async download(uri) {
      const data = await host.download(uri);
      if (data && !(data instanceof Uint8Array)) downloads.add(data);
      return data;
    },
    async unbundle(data) {
      const applied = await host.unbundle(data);
      if (applied && !(data instanceof Uint8Array)) await drop(data);
      return applied;
    },
    creationToken: () => host.creationToken(),
    setCreationToken: (value) => host.setCreationToken(value),
    message: (line) => host.message(line),
    ...(host.tempFileName ? { tempFileName: () => host.tempFileName?.() ?? "<bundle list>" } : {}),
    ...(host.objectFormat ? { objectFormat: host.objectFormat } : {}),
  };
  try {
    return await run(tracked);
  } finally {
    for (const data of [...downloads]) await drop(data);
  }
}

/**
 * `fetch_bundle_uri_internal`: downloads `bundle`; a bundle is added to `global` (applied
 * later), anything else is read as a bundle list and followed. True when it worked.
 */
async function fetchBundleUriInternal(
  host: BundleUriHost,
  bundle: RemoteBundleInfo,
  depth: number,
  global: BundleList,
): Promise<boolean> {
  if (depth >= MAX_BUNDLE_URI_DEPTH) {
    host.message(`warning: exceeded bundle URI recursion limit (${MAX_BUNDLE_URI_DEPTH})`);
    return false;
  }
  if (bundle.uri === undefined) {
    host.message(`error: bundle '${bundle.id}' has no uri`);
    return false;
  }
  const data = await host.download(bundle.uri);
  if (data === undefined) {
    bundle.file = null;
    host.message(`warning: failed to download bundle from URI '${bundle.uri}'`);
    return false;
  }
  bundle.file = data;
  if (!(await isBundleData(data, host.objectFormat))) {
    const bytes = await listBytes(data).catch(() => undefined);
    const ok =
      bytes !== undefined &&
      (await fetchBundleListInConfigFormat(host, global, bundle, bytes, depth));
    if (!ok) {
      bundle.file = null;
      host.message(`warning: file at URI '${bundle.uri}' is not a bundle or bundle list`);
    }
    return ok;
  }
  global.add({ id: bundle.id, file: data, creationToken: 0n });
  return true;
}

/** `fetch_bundle_list_in_config_format`: the downloaded list followed. */
async function fetchBundleListInConfigFormat(
  host: BundleUriHost,
  global: BundleList,
  bundle: RemoteBundleInfo,
  bytes: Uint8Array,
  depth: number,
): Promise<boolean> {
  const list = new BundleList();
  const messages: string[] = [];
  const parsed = await parseBundleListConfig(
    bundle.uri ?? "",
    bytes,
    host.tempFileName?.() ?? "<bundle list>",
    list,
    messages,
  );
  for (const line of messages) host.message(line);
  if (!parsed) return false;
  // a creationToken list advertises bundles, not nested lists
  if (list.heuristic === "creationToken") {
    const ok = await fetchBundlesByToken(host, list);
    global.heuristic = "creationToken";
    return ok;
  }
  await downloadBundleList(host, list, global, depth);
  return true;
}

/** `download_bundle_list`: each bundle of `local` fetched into `global` (one in `any` mode). */
async function downloadBundleList(
  host: BundleUriHost,
  local: BundleList,
  global: BundleList,
  depth: number,
): Promise<void> {
  let count = 0;
  for (const bundle of local.bundles()) {
    if (local.mode === "any" && count > 0) continue;
    // download_bundle_to_file recurses at ctx->depth + 1 with ctx->depth = depth + 1
    if (await fetchBundleUriInternal(host, bundle, depth + 2, global)) count++;
  }
}

/**
 * `fetch_bundles_by_token`: the bundles newest first, downloaded until one unbundles, then
 * back towards the newest, applying each; `fetch.bundleCreationToken` stops the walk at what
 * an earlier fetch applied, and is set to the newest token applied when the walk completes.
 * False where git returns nonzero (the walk ran off the end of the list).
 */
async function fetchBundlesByToken(host: BundleUriHost, list: BundleList): Promise<boolean> {
  const bundles = list.bundles();
  if (bundles.length === 0) return true;
  // QSORT (glibc's merge sort: stable) by creationToken, decreasing
  bundles.sort((a, b) =>
    a.creationToken > b.creationToken ? -1 : a.creationToken < b.creationToken ? 1 : 0,
  );
  let maxToken = 0n;
  let newMaxToken = 0n;
  const stored = host.creationToken();
  if (stored !== undefined) {
    const match = stored === null ? null : /^\s*(\d+)/.exec(stored);
    maxToken = match ? BigInt(match[1] ?? "0") % (1n << 64n) : 0n;
    if ((bundles[0]?.creationToken ?? 0n) <= maxToken) return true;
  }
  let cur = 0;
  let direction = 0;
  while (cur >= 0 && cur < bundles.length) {
    const bundle = bundles[cur] as RemoteBundleInfo;
    if (bundle.creationToken <= maxToken) break;
    let skipUnbundle = false;
    if (bundle.file === undefined) {
      if (!(await fetchBundleUriInternal(host, bundle, 1, list))) {
        bundle.unbundled = true;
        direction = 1;
        skipUnbundle = true;
      } else if (!bundle.file || !(await isBundleData(bundle.file, host.objectFormat))) {
        host.message(`warning: file downloaded from '${bundle.uri}' is not a bundle`);
        break;
      }
    }
    if (!skipUnbundle && bundle.file && !bundle.unbundled) {
      if (!(await host.unbundle(bundle.file))) {
        direction = 1;
      } else {
        direction = -1;
        bundle.unbundled = true;
        if (bundle.creationToken > newMaxToken) newMaxToken = bundle.creationToken;
      }
    }
    cur += direction;
  }
  if (cur < 0) {
    try {
      await host.setCreationToken(String(newMaxToken));
    } catch {
      host.message("warning: failed to store maximum creation token");
    }
  }
  return cur < 0;
}

/**
 * `unbundle_all_bundles`: passes over the list applying what applies, until a pass applies
 * nothing (a bundle may need another's objects first).
 */
async function unbundleAllBundles(host: BundleUriHost, list: BundleList): Promise<void> {
  for (;;) {
    let applied = false;
    for (const bundle of list.bundles()) {
      if (!bundle.file || bundle.unbundled) continue;
      if (await host.unbundle(bundle.file)) {
        bundle.unbundled = true;
        applied = true;
        break;
      }
    }
    if (!applied) return;
  }
}

/**
 * `fetch_bundle_uri`: the bundle (or bundle list) at `uri` downloaded and applied. An empty
 * URI does nothing (a configured `fetch.bundleURI` turned off). `ok` false where git returns
 * nonzero (its warnings already given); `hasHeuristic` when a list used `creationToken` (git's
 * clone then stores the URI as `fetch.bundleURI`).
 */
export async function fetchBundleUri(
  host: BundleUriHost,
  uri: string,
): Promise<{ ok: boolean; hasHeuristic: boolean }> {
  const list = new BundleList();
  if (uri === "") return { ok: true, hasHeuristic: false };
  const bundle: RemoteBundleInfo = { id: "", uri, creationToken: 0n };
  return withDownloads(host, async (tracked) => {
    const ok = await fetchBundleUriInternal(tracked, bundle, 0, list);
    if (ok) await unbundleAllBundles(tracked, list);
    return { ok, hasHeuristic: list.heuristic !== undefined };
  });
}

/**
 * `fetch_bundle_list`: the list a server advertised, downloaded and applied (by token under
 * the `creationToken` heuristic). False where git warns `failed to fetch advertised bundles`.
 */
export async function fetchBundleList(host: BundleUriHost, list: BundleList): Promise<boolean> {
  return withDownloads(host, async (tracked) => {
    if (list.heuristic === "creationToken") return fetchBundlesByToken(tracked, list);
    const global = new BundleList();
    await downloadBundleList(tracked, list, global, 0);
    await unbundleAllBundles(tracked, global);
    return true;
  });
}

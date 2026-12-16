/**
 * A loopback server shared by the tests of a file, split into scopes so that one test's
 * requests never count in another's (statewalker/webrun-vcs#937).
 *
 * ```ts
 * const shared = await serveScoped(backend.fetch, () => ({ fetch: 0 }), (body, c) => c.fetch++);
 * beforeEach(() => ({ baseUrl, bucket: counts } = shared.scope()));
 * // clone `${baseUrl}/repo.git`, then read `counts`
 * ```
 *
 * Each scope's base URL starts its path with `/s<n>`, which the server strips before the
 * handler sees the request; every upload-pack POST under that prefix is told to `observe`
 * with that scope's bucket. A clone keeps the scope's URL as its remote, so a test that
 * overran its timeout and keeps fetching (vitest does not stop it) counts into its own
 * bucket, and a stall fails that one test instead of the tests after it.
 */
import { gunzipSync } from "node:zlib";
import { serveOnLoopback } from "./http-loopback-support.js";

export interface ScopedServer<T> {
  /** A new scope: its base URL (`http://127.0.0.1:<port>/s<n>`) and its bucket. */
  scope(): { baseUrl: string; bucket: T };
  close(): Promise<void>;
}

/**
 * Serves `handler` on loopback, in scopes. `observe` gets the (inflated) body of each
 * upload-pack POST, as latin1 text, with the bucket of the scope it came through;
 * `onRequest`, when given, the path (scope prefix stripped) of every request. Requests
 * outside any scope are refused (404).
 */
export async function serveScoped<T>(
  handler: (request: Request) => Promise<Response>,
  newBucket: () => T,
  observe: (body: string, bucket: T) => void,
  onRequest?: (path: string, bucket: T) => void,
): Promise<ScopedServer<T>> {
  const buckets = new Map<string, T>();
  let next = 0;
  const server = await serveOnLoopback(async (request) => {
    const url = new URL(request.url);
    const m = /^\/s(\d+)(\/.*)$/.exec(url.pathname);
    const bucket = m ? buckets.get(m[1] as string) : undefined;
    if (!m || bucket === undefined) return new Response("no such scope", { status: 404 });
    url.pathname = m[2] as string;
    onRequest?.(url.pathname, bucket);
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const raw = hasBody ? Buffer.from(await request.arrayBuffer()) : undefined;
    if (raw && request.method === "POST" && url.pathname.endsWith("/git-upload-pack")) {
      const body = request.headers.get("content-encoding") === "gzip" ? gunzipSync(raw) : raw;
      observe(body.toString("latin1"), bucket);
    }
    return handler(
      new Request(url, { method: request.method, headers: request.headers, body: raw }),
    );
  });
  return {
    scope: () => {
      const id = String(next++);
      const bucket = newBucket();
      buckets.set(id, bucket);
      return { baseUrl: `${server.baseUrl}/s${id}`, bucket };
    },
    close: () => server.close(),
  };
}

/** The upload-pack requests a scope's server answered: `fetch` commands (v2) and v0 POSTs, ls-refs. */
export interface Counts {
  fetch: number;
  lsRefs: number;
}

/** A scoped server counting each scope's upload-pack requests. */
export function serveCounting(
  handler: (request: Request) => Promise<Response>,
): Promise<ScopedServer<Counts>> {
  return serveScoped<Counts>(
    handler,
    () => ({ fetch: 0, lsRefs: 0 }),
    (text, counts) => {
      if (text.includes("command=ls-refs")) counts.lsRefs++;
      else counts.fetch++;
    },
  );
}

/**
 * A scoped server recording the path of each request a scope's URL received (a static file
 * server's downloads, as packfile URIs name them: statewalker/webrun-vcs#943).
 */
export function serveRecording(
  handler: (request: Request) => Promise<Response>,
): Promise<ScopedServer<string[]>> {
  return serveScoped<string[]>(
    handler,
    () => [],
    () => {},
    (path, requests) => requests.push(path),
  );
}

/**
 * A same-origin front for git smart-HTTP servers that send no CORS headers.
 *
 * Every smart-HTTP request a browser makes needs a CORS preflight: `Git-Protocol` is not a
 * CORS-safelisted header, and neither are git's `Content-Type` values. GitHub, GitLab and many
 * other git servers answer no preflight, so a page cannot reach them across origins. A page can
 * reach its own origin, though: this handler runs there, on a server (a Workers-style edge host,
 * a Deno or Bun server, a Node adapter, behind the site's reverse proxy), and forwards git's
 * requests to the upstreams it was given, and nothing else. It cannot run inside the browser
 * (a Service Worker or a Web Worker): the browser applies CORS to their `fetch` too.
 *
 * ```ts
 * const handleGit = createGitHttpPassThrough({
 *   prefix: "/git/",
 *   upstreams: { github: "https://github.com/" },
 * });
 * // https://app.example.com/git/github/owner/repo.git → https://github.com/owner/repo.git
 * ```
 *
 * Web APIs only (`Request`, `Response`, `Headers`, `URL`, `fetch`).
 */

export interface GitHttpPassThroughOptions {
  /**
   * The upstreams requests may reach, by name: `<prefix><name>/<repository path>/...` is
   * forwarded to `<base URL>/<repository path>/...`. Base URLs are `http:` or `https:`, without
   * credentials, query or fragment; a base with a path (`https://host/org/`) allows only the
   * repositories below it. There is no other way to name a target: no open proxy.
   */
  upstreams: Readonly<Record<string, string>>;
  /** The path the front is served at (default `/`); requests outside it answer 404 */
  prefix?: string;
  /** The `fetch` used for upstream requests (default `globalThis.fetch`) */
  fetch?: (request: Request) => Promise<Response>;
  /**
   * Origins allowed to call the front across origins (the front itself on another origin, such
   * as an edge Worker of its own host name). For those the handler answers CORS preflights and
   * marks its answers; with none (the default) it serves only same-origin pages.
   */
  allowOrigins?: readonly string[];
  /**
   * Forward request bodies as streams (`duplex: "half"`) instead of reading them whole first.
   * Off by default: not every host's `fetch` streams an upload (browsers' only over HTTP/2).
   */
  streamRequestBodies?: boolean;
}

/** The request headers git's smart-HTTP clients send that the front passes on */
const FORWARDED_REQUEST_HEADERS = [
  "accept",
  "authorization",
  "content-encoding",
  "content-type",
  "git-protocol",
  "user-agent",
];

/**
 * The response headers passed back. `content-encoding` and `content-length` are not: `fetch`
 * hands over the body decoded.
 */
const FORWARDED_RESPONSE_HEADERS = [
  "cache-control",
  "content-type",
  "expires",
  "pragma",
  "retry-after",
  "www-authenticate",
];

/** The request headers a cross-origin caller may send (the preflight's answer) */
const CORS_ALLOWED_HEADERS = "Accept, Authorization, Content-Encoding, Content-Type, Git-Protocol";
/** The non-safelisted response headers a cross-origin caller needs */
const CORS_EXPOSED_HEADERS = "WWW-Authenticate, Retry-After";

const SERVICES = new Set(["git-upload-pack", "git-receive-pack"]);

interface Upstream {
  name: string;
  base: URL;
}

/**
 * Creates the pass-through: `(request: Request) => Promise<Response>`. It forwards only git's
 * smart-HTTP requests (`GET <repo>/info/refs?service=git-upload-pack|git-receive-pack`, `POST
 * <repo>/git-upload-pack|git-receive-pack`) to the named upstreams, with git's headers and
 * `Authorization`, never cookies; anything else answers 4xx without reaching an upstream.
 */
export function createGitHttpPassThrough(
  options: GitHttpPassThroughOptions,
): (request: Request) => Promise<Response> {
  const upstreams = new Map<string, Upstream>();
  for (const [name, baseUrl] of Object.entries(options.upstreams)) {
    if (!isSegmentName(name)) throw new Error(`invalid upstream name: ${JSON.stringify(name)}`);
    upstreams.set(name, { name, base: parseUpstreamBase(name, baseUrl) });
  }
  if (upstreams.size === 0) throw new Error("createGitHttpPassThrough: no upstream given");
  const prefix = normalizePrefix(options.prefix ?? "/");
  const allowOrigins = new Set(options.allowOrigins ?? []);
  const fetchImpl = options.fetch ?? ((request: Request) => globalThis.fetch(request));

  return async (request) => {
    const url = new URL(request.url);
    const origin = request.headers.get("origin");
    const corsOrigin = origin !== null && allowOrigins.has(origin) ? origin : undefined;

    const target = resolveTarget(url, prefix, upstreams);
    if (typeof target === "number") return refuse(target, corsOrigin);

    if (request.method === "OPTIONS") {
      if (!corsOrigin) return refuse(403, undefined);
      const method = request.headers.get("access-control-request-method");
      if (method !== target.method) return refuse(405, corsOrigin);
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": corsOrigin,
          "Access-Control-Allow-Methods": target.method,
          "Access-Control-Allow-Headers": CORS_ALLOWED_HEADERS,
          "Access-Control-Max-Age": "600",
          Vary: "Origin",
        },
      });
    }
    if (request.method !== target.method) return refuse(405, corsOrigin);

    const headers = new Headers();
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    const init: RequestInit & { duplex?: "half" } = {
      method: request.method,
      headers,
      redirect: "manual",
    };
    if (request.method === "POST") {
      if (options.streamRequestBodies && request.body) {
        init.body = request.body;
        init.duplex = "half";
      } else {
        init.body = await request.arrayBuffer();
      }
    }

    let response: Response;
    try {
      response = await fetchImpl(new Request(target.url, init));
    } catch {
      return refuse(502, corsOrigin, "upstream unreachable");
    }

    const out = new Headers();
    for (const name of FORWARDED_RESPONSE_HEADERS) {
      const value = response.headers.get(name);
      if (value !== null) out.set(name, value);
    }
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      // a redirect may only lead to another allowed upstream, named through the front
      const location = response.headers.get("location");
      const front = location ? frontLocation(location, target, url, prefix, upstreams) : null;
      if (response.type === "opaqueredirect" || !front) {
        await response.body?.cancel();
        return refuse(502, corsOrigin, "redirect outside the allowed upstreams");
      }
      out.set("location", front);
    }
    if (corsOrigin) addCorsHeaders(out, corsOrigin);
    return new Response(response.body, { status: response.status, headers: out });
  };
}

function refuse(status: number, corsOrigin: string | undefined, text?: string): Response {
  const headers = new Headers({ "content-type": "text/plain; charset=utf-8" });
  if (corsOrigin) addCorsHeaders(headers, corsOrigin);
  const reason =
    text ?? (status === 404 ? "not found" : status === 405 ? "method not allowed" : "forbidden");
  return new Response(`${reason}\n`, { status, headers });
}

function addCorsHeaders(headers: Headers, origin: string): void {
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Expose-Headers", CORS_EXPOSED_HEADERS);
  headers.append("Vary", "Origin");
}

/** A name usable as one path segment: no separator, no dot segment, no encoding */
function isSegmentName(name: string): boolean {
  return /^[A-Za-z0-9._~-]+$/.test(name) && name !== "." && name !== "..";
}

function parseUpstreamBase(name: string, baseUrl: string): URL {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    throw new Error(`upstream ${name}: invalid URL ${JSON.stringify(baseUrl)}`);
  }
  if (base.protocol !== "https:" && base.protocol !== "http:") {
    throw new Error(`upstream ${name}: only http: and https: are allowed`);
  }
  if (base.username || base.password || base.search || base.hash) {
    throw new Error(`upstream ${name}: no credentials, query or fragment in the base URL`);
  }
  if (!base.pathname.endsWith("/")) base.pathname = `${base.pathname}/`;
  return base;
}

function normalizePrefix(prefix: string): string {
  let result = prefix.startsWith("/") ? prefix : `/${prefix}`;
  if (!result.endsWith("/")) result = `${result}/`;
  return result;
}

/**
 * Splits `<prefix><name>/<repository path>/<git suffix>` into the upstream URL, or answers the
 * status refusing it. Every segment of the repository path must be a plain name once decoded
 * (no `.`/`..`, no encoded `/` or `\`, not empty), so the target stays below the upstream's
 * base whatever the encoding.
 */
function resolveTarget(
  url: URL,
  prefix: string,
  upstreams: Map<string, Upstream>,
): { url: string; method: "GET" | "POST"; upstream: Upstream } | number {
  if (!url.pathname.startsWith(prefix)) return 404;
  const segments = url.pathname.slice(prefix.length).split("/");
  const upstream = upstreams.get(segments[0] ?? "");
  if (!upstream) return 404;

  let suffixLength: number;
  let method: "GET" | "POST";
  const last = segments[segments.length - 1];
  if (last === "refs" && segments[segments.length - 2] === "info") {
    // GET <repo>/info/refs?service=<service>: the query is exactly that
    const query = url.searchParams;
    const service = query.get("service");
    if ([...query.keys()].length !== 1 || !service || !SERVICES.has(service)) return 403;
    suffixLength = 2;
    method = "GET";
  } else if (SERVICES.has(last ?? "")) {
    if (url.search) return 403;
    suffixLength = 1;
    method = "POST";
  } else {
    return 404;
  }

  const repository = segments.slice(1, segments.length - suffixLength);
  if (repository.length === 0) return 404;
  for (const segment of repository) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return 404;
    }
    if (decoded === "" || decoded === "." || decoded === ".." || /[/\\]/.test(decoded)) {
      return 404;
    }
  }
  const path = segments.slice(1).join("/");
  const target = new URL(`./${path}${url.search}`, upstream.base);
  if (
    target.origin !== upstream.base.origin ||
    !target.pathname.startsWith(upstream.base.pathname)
  ) {
    return 404;
  }
  return { url: target.href, method, upstream };
}

/**
 * The front's URL for a redirect target inside one of the upstreams of the redirecting
 * upstream's origin, else null. Every upstream shares the front's origin, so a redirect to
 * another host rewritten to the front would keep the client's `Authorization` (a client drops it
 * only across hosts): such a redirect is refused instead.
 */
function frontLocation(
  location: string,
  from: { url: string; upstream: Upstream },
  front: URL,
  prefix: string,
  upstreams: Map<string, Upstream>,
): string | null {
  let target: URL;
  try {
    target = new URL(location, from.url);
  } catch {
    return null;
  }
  if (target.origin !== from.upstream.base.origin) return null;
  for (const upstream of upstreams.values()) {
    const { base } = upstream;
    if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname)) continue;
    const candidate = new URL(
      `${prefix}${upstream.name}/${target.pathname.slice(base.pathname.length)}${target.search}`,
      front.origin,
    );
    // the same checks as a request: a redirect leads only where a request could go
    const resolved = resolveTarget(candidate, prefix, upstreams);
    if (typeof resolved === "number" || resolved.url !== target.href) continue;
    return candidate.href;
  }
  return null;
}

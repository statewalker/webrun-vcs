/**
 * The smart-HTTP pass-through (`createGitHttpPassThrough`): a same-origin front that forwards
 * git's smart-HTTP requests to an explicit list of upstreams, so a browser reaches a git server
 * that sends no CORS headers. These tests drive it with a recording upstream `fetch`: what it
 * forwards (paths, query, headers, bodies), what it refuses (other targets, path escapes,
 * requests that are no smart-HTTP request), redirects, and the optional CORS answers.
 */

import { describe, expect, it } from "vitest";

import { createGitHttpPassThrough, type GitHttpPassThroughOptions } from "../../src/index.js";

interface Recorded {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  redirect: RequestRedirect;
}

function recordingUpstream(
  answer: (request: Request) => Response = () =>
    new Response("ok", {
      status: 200,
      headers: { "content-type": "application/x-git-upload-pack-advertisement" },
    }),
) {
  const requests: Recorded[] = [];
  const fetchImpl = async (request: Request): Promise<Response> => {
    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      headers[key] = value;
    });
    requests.push({
      method: request.method,
      url: request.url,
      headers,
      body: request.body ? await request.text() : "",
      redirect: request.redirect,
    });
    return answer(request);
  };
  return { requests, fetch: fetchImpl };
}

const FRONT = "https://app.example.com";

function passThrough(
  upstream: ReturnType<typeof recordingUpstream>,
  options: Partial<GitHttpPassThroughOptions> = {},
) {
  return createGitHttpPassThrough({
    prefix: "/git/",
    upstreams: {
      hub: "https://git.example.org/",
      team: "https://other.example.net/teams/core",
    },
    fetch: upstream.fetch,
    ...options,
  });
}

describe("createGitHttpPassThrough: forwarding", () => {
  it("forwards the ref advertisement of either service to the named upstream", async () => {
    const upstream = recordingUpstream();
    const handle = passThrough(upstream);
    const upload = await handle(
      new Request(`${FRONT}/git/hub/notes.git/info/refs?service=git-upload-pack`),
    );
    const receive = await handle(
      new Request(`${FRONT}/git/team/a/b.git/info/refs?service=git-receive-pack`),
    );
    expect(upload.status).toBe(200);
    expect(receive.status).toBe(200);
    expect(await upload.text()).toBe("ok");
    expect(upstream.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "GET https://git.example.org/notes.git/info/refs?service=git-upload-pack",
      "GET https://other.example.net/teams/core/a/b.git/info/refs?service=git-receive-pack",
    ]);
    expect(upload.headers.get("content-type")).toBe("application/x-git-upload-pack-advertisement");
  });

  it("forwards the service POSTs with their bodies and git's headers, not cookies", async () => {
    const upstream = recordingUpstream(
      () =>
        new Response("result", {
          headers: {
            "content-type": "application/x-git-upload-pack-result",
            "set-cookie": "upstream=1",
            "content-encoding": "gzip",
            "cache-control": "no-cache",
          },
        }),
    );
    const handle = passThrough(upstream);
    const response = await handle(
      new Request(`${FRONT}/git/hub/notes.git/git-upload-pack`, {
        method: "POST",
        body: "0032want 0123456789012345678901234567890123456789\n00000009done\n",
        headers: {
          "content-type": "application/x-git-upload-pack-request",
          accept: "application/x-git-upload-pack-result",
          "git-protocol": "version=2",
          authorization: "Basic dXNlcjpwYXNz",
          cookie: "session=front-secret",
          "x-other": "dropped",
        },
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("result");
    expect(response.headers.get("set-cookie")).toBeNull();
    // the body reaching the caller is already decoded by fetch: its encoding is not passed on
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("cache-control")).toBe("no-cache");
    const [sent] = upstream.requests;
    expect(sent.method).toBe("POST");
    expect(sent.url).toBe("https://git.example.org/notes.git/git-upload-pack");
    expect(sent.body).toBe("0032want 0123456789012345678901234567890123456789\n00000009done\n");
    expect(sent.redirect).toBe("manual");
    expect(sent.headers["content-type"]).toBe("application/x-git-upload-pack-request");
    expect(sent.headers["git-protocol"]).toBe("version=2");
    expect(sent.headers.authorization).toBe("Basic dXNlcjpwYXNz");
    expect(sent.headers.accept).toBe("application/x-git-upload-pack-result");
    expect(sent.headers.cookie).toBeUndefined();
    expect(sent.headers["x-other"]).toBeUndefined();
  });

  it("passes the upstream's 401 challenge and status through", async () => {
    const upstream = recordingUpstream(
      () =>
        new Response("auth", {
          status: 401,
          headers: { "www-authenticate": 'Basic realm="git"' },
        }),
    );
    const response = await passThrough(upstream)(
      new Request(`${FRONT}/git/hub/notes.git/info/refs?service=git-receive-pack`),
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe('Basic realm="git"');
  });

  it("keeps the path's encoding as sent", async () => {
    const upstream = recordingUpstream();
    await passThrough(upstream)(
      new Request(`${FRONT}/git/hub/my%20repo.git/info/refs?service=git-upload-pack`),
    );
    expect(upstream.requests[0].url).toBe(
      "https://git.example.org/my%20repo.git/info/refs?service=git-upload-pack",
    );
  });

  it("answers 502 when the upstream cannot be reached", async () => {
    const handle = passThrough({
      requests: [],
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    const response = await handle(
      new Request(`${FRONT}/git/hub/notes.git/info/refs?service=git-upload-pack`),
    );
    expect(response.status).toBe(502);
  });

  it("forwards a request body as a stream when asked", async () => {
    const upstream = recordingUpstream();
    const handle = passThrough(upstream, { streamRequestBodies: true });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("0000"));
        controller.close();
      },
    });
    const response = await handle(
      new Request(`${FRONT}/git/hub/notes.git/git-receive-pack`, {
        method: "POST",
        body,
        duplex: "half",
      } as RequestInit),
    );
    expect(response.status).toBe(200);
    expect(upstream.requests[0].body).toBe("0000");
  });

  it("serves at the root when no prefix is given", async () => {
    const upstream = recordingUpstream();
    const handle = createGitHttpPassThrough({
      upstreams: { hub: "https://git.example.org" },
      fetch: upstream.fetch,
    });
    const response = await handle(
      new Request(`${FRONT}/hub/notes.git/info/refs?service=git-upload-pack`),
    );
    expect(response.status).toBe(200);
    expect(upstream.requests[0].url).toBe(
      "https://git.example.org/notes.git/info/refs?service=git-upload-pack",
    );
  });
});

describe("createGitHttpPassThrough: no open proxy", () => {
  const refused: Array<[string, RequestInit?]> = [
    // an upstream not on the list, or a name of Object.prototype
    ["/git/evil/notes.git/info/refs?service=git-upload-pack"],
    ["/git/__proto__/notes.git/info/refs?service=git-upload-pack"],
    ["/git/constructor/notes.git/info/refs?service=git-upload-pack"],
    ["/git/hasOwnProperty/notes.git/info/refs?service=git-upload-pack"],
    // a full URL in the path instead of a name
    ["/git/https://evil.example.com/notes.git/info/refs?service=git-upload-pack"],
    ["/git//evil.example.com/notes.git/info/refs?service=git-upload-pack"],
    // escaping the upstream's base path, plain or encoded
    ["/git/team/../../evil/notes.git/info/refs?service=git-upload-pack"],
    ["/git/team/%2e%2e/%2E%2E/evil/info/refs?service=git-upload-pack"],
    ["/git/team/a%2F..%2F..%2Fevil/info/refs?service=git-upload-pack"],
    ["/git/team/a%5C..%5C..%5Cevil/info/refs?service=git-upload-pack"],
    ["/git/team/a//b.git/info/refs?service=git-upload-pack"],
    // outside the prefix
    ["/other/hub/notes.git/info/refs?service=git-upload-pack"],
    // no repository path at all
    ["/git/hub/info/refs?service=git-upload-pack"],
    // requests that are no smart-HTTP request
    ["/git/hub/notes.git/HEAD"],
    ["/git/hub/notes.git/objects/info/packs"],
    ["/git/hub/notes.git/info/refs"],
    ["/git/hub/notes.git/info/refs?service=git-upload-archive"],
    ["/git/hub/notes.git/info/refs?service=git-upload-pack&x=1"],
    ["/git/hub/notes.git/git-upload-pack"],
    ["/git/hub/notes.git/git-upload-pack?x=1", { method: "POST", body: "0000" }],
    ["/git/hub/notes.git/info/refs?service=git-upload-pack", { method: "POST", body: "0000" }],
    ["/git/hub/notes.git/git-upload-archive", { method: "POST", body: "0000" }],
    ["/git/hub/notes.git/info/lfs/objects/batch", { method: "POST", body: "{}" }],
    ["/git/hub/notes.git/git-receive-pack", { method: "PUT", body: "0000" }],
    ["/git/hub/notes.git/info/refs?service=git-upload-pack", { method: "DELETE" }],
  ];

  for (const [path, init] of refused) {
    it(`refuses ${init?.method ?? "GET"} ${path}`, async () => {
      const upstream = recordingUpstream();
      const response = await passThrough(upstream)(new Request(`${FRONT}${path}`, init));
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(500);
      expect(upstream.requests).toEqual([]);
    });
  }

  it("refuses upstream lists that would not be an allowlist", () => {
    const fetch = async () => new Response();
    expect(() => createGitHttpPassThrough({ upstreams: {}, fetch })).toThrow();
    expect(() =>
      createGitHttpPassThrough({ upstreams: { a: "ftp://example.com/" }, fetch }),
    ).toThrow();
    expect(() =>
      createGitHttpPassThrough({ upstreams: { a: "https://example.com/?x=1" }, fetch }),
    ).toThrow();
    expect(() =>
      createGitHttpPassThrough({ upstreams: { "a/b": "https://example.com/" }, fetch }),
    ).toThrow();
    expect(() =>
      createGitHttpPassThrough({ upstreams: { "..": "https://example.com/" }, fetch }),
    ).toThrow();
    expect(() =>
      createGitHttpPassThrough({ upstreams: { a: "https://user:pw@example.com/" }, fetch }),
    ).toThrow();
  });
});

describe("createGitHttpPassThrough: redirects", () => {
  it("rewrites a redirect inside an allowed upstream to the front's path", async () => {
    const upstream = recordingUpstream(
      () =>
        new Response(null, {
          status: 301,
          headers: {
            location: "https://git.example.org/mirror/moved.git/info/refs?service=git-upload-pack",
          },
        }),
    );
    const response = await passThrough(upstream, {
      upstreams: { hub: "https://git.example.org/", mirror: "https://git.example.org/mirror/" },
    })(new Request(`${FRONT}/git/hub/notes.git/info/refs?service=git-upload-pack`));
    expect(response.status).toBe(301);
    // the first upstream listed that holds the target names it
    expect(response.headers.get("location")).toBe(
      `${FRONT}/git/hub/mirror/moved.git/info/refs?service=git-upload-pack`,
    );
  });

  it("refuses a redirect to an allowed upstream of another host (credentials would follow)", async () => {
    const upstream = recordingUpstream(
      () =>
        new Response(null, {
          status: 301,
          headers: {
            location:
              "https://other.example.net/teams/core/moved.git/info/refs?service=git-upload-pack",
          },
        }),
    );
    const response = await passThrough(upstream)(
      new Request(`${FRONT}/git/hub/notes.git/info/refs?service=git-upload-pack`),
    );
    expect(response.status).toBe(502);
    expect(response.headers.get("location")).toBeNull();
  });

  it("refuses a redirect leaving the allowed upstreams", async () => {
    for (const location of [
      "https://evil.example.com/notes.git/info/refs?service=git-upload-pack",
      "https://other.example.net/teams/other/x.git/info/refs?service=git-upload-pack",
      "/elsewhere/x.git/info/refs?service=git-upload-pack",
    ]) {
      const upstream = recordingUpstream(
        () => new Response(null, { status: 302, headers: { location } }),
      );
      const response = await passThrough(upstream)(
        new Request(`${FRONT}/git/team/notes.git/info/refs?service=git-upload-pack`),
      );
      expect(response.status).toBe(502);
      expect(response.headers.get("location")).toBeNull();
    }
  });

  it("refuses a redirect the upstream fetch hands back for another host", async () => {
    const handle = passThrough({
      requests: [],
      fetch: async () => Response.redirect("https://evil.example.com/", 302),
    });
    const response = await handle(
      new Request(`${FRONT}/git/hub/notes.git/info/refs?service=git-upload-pack`),
    );
    expect(response.status).toBe(502);
  });
});

describe("createGitHttpPassThrough: cross-origin callers", () => {
  it("answers no preflight and adds no CORS header by default", async () => {
    const upstream = recordingUpstream();
    const handle = passThrough(upstream);
    const preflight = await handle(
      new Request(`${FRONT}/git/hub/notes.git/info/refs?service=git-upload-pack`, {
        method: "OPTIONS",
        headers: {
          origin: "https://elsewhere.example.com",
          "access-control-request-method": "GET",
          "access-control-request-headers": "git-protocol",
        },
      }),
    );
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
    expect(preflight.ok).toBe(false);
    const response = await handle(
      new Request(`${FRONT}/git/hub/notes.git/info/refs?service=git-upload-pack`, {
        headers: { origin: "https://elsewhere.example.com" },
      }),
    );
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(upstream.requests[0].headers.origin).toBeUndefined();
  });

  it("answers preflights and marks answers for the listed origins only", async () => {
    const upstream = recordingUpstream(
      () =>
        new Response("auth", {
          status: 401,
          headers: { "www-authenticate": 'Basic realm="git"' },
        }),
    );
    const handle = passThrough(upstream, { allowOrigins: ["https://app.example.io"] });
    const url = `${FRONT}/git/hub/notes.git/git-receive-pack`;
    const preflight = await handle(
      new Request(url, {
        method: "OPTIONS",
        headers: {
          origin: "https://app.example.io",
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type,git-protocol,authorization",
        },
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://app.example.io");
    expect(preflight.headers.get("vary")).toContain("Origin");
    const allowed = (preflight.headers.get("access-control-allow-headers") ?? "")
      .toLowerCase()
      .split(/\s*,\s*/);
    expect(allowed).toEqual(
      expect.arrayContaining(["content-type", "git-protocol", "authorization", "content-encoding"]),
    );
    expect(preflight.headers.get("access-control-allow-methods")).toContain("POST");
    expect(upstream.requests).toEqual([]);

    const response = await handle(
      new Request(url, {
        method: "POST",
        body: "0000",
        headers: { origin: "https://app.example.io" },
      }),
    );
    expect(response.headers.get("access-control-allow-origin")).toBe("https://app.example.io");
    expect(response.headers.get("access-control-expose-headers")?.toLowerCase()).toContain(
      "www-authenticate",
    );

    const stranger = await handle(
      new Request(url, {
        method: "OPTIONS",
        headers: {
          origin: "https://evil.example.com",
          "access-control-request-method": "POST",
        },
      }),
    );
    expect(stranger.headers.get("access-control-allow-origin")).toBeNull();
    expect(stranger.ok).toBe(false);
  });
});

/**
 * Test-only: native `git http-backend` (the CGI behind git's smart HTTP) as a Fetch handler,
 * to put behind `serveLoopback`. Each request spawns one `git http-backend` over the
 * repositories under `projectRoot` (`<base>/<name>.git/...`).
 */

import { spawn } from "node:child_process";

/** A clean environment for native git: no user config, a fixed identity and date. */
export function nativeEnv(home: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    LANG: "C",
    LC_ALL: "C",
    GIT_AUTHOR_NAME: "A U Thor",
    GIT_AUTHOR_EMAIL: "author@example.com",
    GIT_COMMITTER_NAME: "C O Mitter",
    GIT_COMMITTER_EMAIL: "committer@example.com",
    GIT_AUTHOR_DATE: "1700000000 +0000",
    GIT_COMMITTER_DATE: "1700000000 +0000",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "maintenance.auto",
    GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "gc.auto",
    GIT_CONFIG_VALUE_1: "0",
    ...(process.env.GIT_EXEC_PATH ? { GIT_EXEC_PATH: process.env.GIT_EXEC_PATH } : {}),
  };
}

/** Serves the repositories under `projectRoot` through `git http-backend`. */
export function gitHttpBackendHandler(
  projectRoot: string,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const url = new URL(request.url);
    const body = request.method === "POST" ? Buffer.from(await request.arrayBuffer()) : undefined;
    const env: Record<string, string> = {
      ...nativeEnv(projectRoot),
      GIT_PROJECT_ROOT: projectRoot,
      GIT_HTTP_EXPORT_ALL: "1",
      REQUEST_METHOD: request.method,
      PATH_INFO: decodeURIComponent(url.pathname),
      QUERY_STRING: url.search.replace(/^\?/, ""),
      CONTENT_TYPE: request.headers.get("content-type") ?? "",
      REMOTE_ADDR: "127.0.0.1",
    };
    if (body) env.CONTENT_LENGTH = String(body.length);
    const protocol = request.headers.get("git-protocol");
    if (protocol) env.GIT_PROTOCOL = protocol;
    const encoding = request.headers.get("content-encoding");
    if (encoding) env.HTTP_CONTENT_ENCODING = encoding;
    const child = spawn("git", ["http-backend"], { env });
    child.stderr.resume();
    // a backend that answers without reading its input (a GET) closes stdin first: EPIPE
    child.stdin.on("error", () => {});
    child.stdin.end(body ?? Buffer.alloc(0));

    // the CGI head, then the body as it comes
    const reader = child.stdout[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
    let head = Buffer.alloc(0);
    let rest = Buffer.alloc(0);
    for (;;) {
      const next = await reader.next();
      if (next.done) break;
      head = Buffer.concat([head, next.value]);
      const end = head.indexOf("\r\n\r\n");
      if (end >= 0) {
        rest = head.subarray(end + 4);
        head = head.subarray(0, end);
        break;
      }
    }
    const headers = new Headers();
    let status = 200;
    for (const line of head.toString("latin1").split("\r\n")) {
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      const name = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
      else headers.append(name, value);
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (rest.length > 0) controller.enqueue(new Uint8Array(rest));
      },
      async pull(controller) {
        const next = await reader.next();
        if (next.done) controller.close();
        else controller.enqueue(new Uint8Array(next.value));
      },
      cancel() {
        child.kill();
      },
    });
    return new Response(stream, { status, headers });
  };
}

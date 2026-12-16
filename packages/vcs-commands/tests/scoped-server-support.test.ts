/**
 * The scoped loopback server keeps each test's requests apart: a request that arrives late,
 * after the next test took its scope, still counts in the scope its URL names
 * (statewalker/webrun-vcs#937, #943).
 */
import { afterEach, describe, expect, it } from "vitest";
import { type ScopedServer, serveRecording } from "./scoped-server-support.js";

describe("serveRecording", () => {
  let server: ScopedServer<string[]> | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it("records each request's path, without its scope prefix, in its own scope", async () => {
    const seen: string[] = [];
    server = await serveRecording(async (request) => {
      seen.push(new URL(request.url).pathname);
      return new Response("ok");
    });
    const a = server.scope();
    const b = server.scope();
    expect(await (await fetch(`${a.baseUrl}/dumb/x.pack`)).text()).toBe("ok");
    expect(await (await fetch(`${b.baseUrl}/dumb/y.pack`)).text()).toBe("ok");
    expect(a.bucket).toEqual(["/dumb/x.pack"]);
    expect(b.bucket).toEqual(["/dumb/y.pack"]);
    expect(seen).toEqual(["/dumb/x.pack", "/dumb/y.pack"]);
    // outside every scope: refused, recorded nowhere
    const base = a.baseUrl.replace(/\/s\d+$/, "");
    expect((await fetch(`${base}/dumb/x.pack`)).status).toBe(404);
    expect((await fetch(`${base}/s99/dumb/x.pack`)).status).toBe(404);
    expect(seen).toHaveLength(2);
  });

  it("a delayed request of an earlier scope never lands in a later one", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server = await serveRecording(async (request) => {
      if (new URL(request.url).pathname === "/slow") await held;
      return new Response("ok");
    });
    // the first "test" starts a download and stalls; the next one takes its scope meanwhile
    const first = server.scope();
    const late = fetch(`${first.baseUrl}/slow`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = server.scope();
    const before = second.bucket.length;
    expect(await (await fetch(`${second.baseUrl}/fast`)).text()).toBe("ok");
    release();
    expect(await (await late).text()).toBe("ok");
    // the stalled request, finished during the second test, counts only in the first
    expect(second.bucket.slice(before)).toEqual(["/fast"]);
    expect(first.bucket).toEqual(["/slow"]);
  });
});

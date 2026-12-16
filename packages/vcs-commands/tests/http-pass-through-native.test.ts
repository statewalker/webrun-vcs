/**
 * Reaching a smart-HTTP server that sends no CORS headers through the same-origin
 * pass-through (`createGitHttpPassThrough`, statewalker/webrun-vcs#949). The upstream is
 * native `git http-backend` on a loopback port: like GitHub and GitLab it answers no CORS
 * preflight, so a page on another origin cannot reach it (every smart-HTTP request needs one:
 * `Git-Protocol` and git's `Content-Type` values are not CORS-safelisted). The front, on the
 * page's own origin, forwards git's requests to it: native git and ours clone, fetch and push
 * through the front, and native git checks the results.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitHttpPassThrough } from "@statewalker/vcs-transport";
import {
  createNodeGitHostEnvironment,
  createNodeHookRunner,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Git } from "../src/index.js";
import { type LoopbackServer, serveOnLoopback } from "./http-loopback-support.js";
import { openOurs } from "./merge-native-helpers.js";
import { gitAsync } from "./native-connect-support.js";
import {
  type NativeGitHttpBackend,
  nativeGitAvailable,
  nativeGitHttpBackend,
} from "./native-git-http-backend.js";
import { gitOut, testEnv } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

/** The page's origin: the front serves it, the upstream is another origin */
const PAGE_ORIGIN = "http://app.localhost";

let root: string;
let backend: NativeGitHttpBackend;
let upstream: LoopbackServer;
let front: LoopbackServer;
let counter = 0;

const git = (cwd: string, args: string[]) => gitOut(root, cwd, args);

async function nativeGit(cwd: string, args: string[]): Promise<string> {
  const run = await gitAsync(root, cwd, args);
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout;
}

/**
 * The browser's CORS preflight for a request with these headers, and its CORS check of the
 * answer (Fetch standard: an ok status, the page's origin allowed, the method and every
 * non-safelisted request header listed). False is what a page sees as a network error.
 */
async function preflightPasses(url: string, method: string, headers: string[]) {
  const answer = await fetch(url, {
    method: "OPTIONS",
    headers: {
      Origin: PAGE_ORIGIN,
      "Access-Control-Request-Method": method,
      "Access-Control-Request-Headers": headers.join(","),
    },
  });
  await answer.arrayBuffer();
  const allowOrigin = answer.headers.get("access-control-allow-origin");
  const allowMethods = (answer.headers.get("access-control-allow-methods") ?? "")
    .split(",")
    .map((m) => m.trim().toUpperCase());
  const allowHeaders = (answer.headers.get("access-control-allow-headers") ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase());
  return {
    status: answer.status,
    passes:
      answer.ok &&
      (allowOrigin === PAGE_ORIGIN || allowOrigin === "*") &&
      (method === "GET" || method === "POST" || allowMethods.includes(method)) &&
      headers.every((h) => allowHeaders.includes(h.toLowerCase()) || allowHeaders.includes("*")),
  };
}

/** A bare repository served by the upstream, with one commit on main; its name. */
function served(): string {
  const name = `repo-${counter++}.git`;
  const work = join(root, `seed-${counter}`);
  git(root, ["init", "-q", "-b", "main", work]);
  writeFileSync(join(work, "a.txt"), "a\n");
  git(work, ["add", "a.txt"]);
  git(work, ["commit", "-qm", "a"]);
  git(root, ["clone", "-q", "--bare", work, join(root, "srv", name)]);
  git(join(root, "srv", name), ["config", "http.receivepack", "true"]);
  return name;
}

function commitIn(dir: string, file: string, text: string): string {
  writeFileSync(join(dir, file), text);
  git(dir, ["add", file]);
  git(dir, ["commit", "-qm", file]);
  return git(dir, ["rev-parse", "HEAD"]).trim();
}

const upstreamHead = (name: string, ref = "main") =>
  git(join(root, "srv", name), ["rev-parse", ref]).trim();

function fsckClean(dir: string): void {
  git(dir, ["fsck", "--strict", "--no-progress"]);
}

async function ours(dir: string): Promise<Git> {
  const env = testEnv(root);
  return openOurs(
    root,
    createNodeGitHostEnvironment({ env, hookRunner: createNodeHookRunner({ env }) }),
    undefined,
    dir.slice(root.length + 1),
  );
}

describeGit("smart HTTP through the same-origin pass-through, as native git", () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "http-pass-through-"));
    mkdirSync(join(root, "srv"));
    backend = nativeGitHttpBackend(join(root, "srv"), root);
    upstream = await serveOnLoopback((request) => backend.fetch(request));
    front = await serveOnLoopback(
      createGitHttpPassThrough({ prefix: "/git/", upstreams: { origin: upstream.baseUrl } }),
    );
  });

  afterAll(async () => {
    await front?.close();
    await upstream?.close();
    backend?.close();
    await removeTempDir(root);
  }, CLEANUP_TIMEOUT);

  it("a page on another origin cannot reach the upstream: its preflight is refused", async () => {
    const name = served();
    const direct = `${upstream.baseUrl}/${name}`;
    // the headers git's smart-HTTP requests carry beyond the safelisted ones
    const advertisement = await preflightPasses(
      `${direct}/info/refs?service=git-upload-pack`,
      "GET",
      ["git-protocol"],
    );
    const uploadPack = await preflightPasses(`${direct}/git-upload-pack`, "POST", [
      "content-type",
      "git-protocol",
    ]);
    const receivePack = await preflightPasses(`${direct}/git-receive-pack`, "POST", [
      "content-type",
    ]);
    expect(advertisement.passes).toBe(false);
    expect(uploadPack.passes).toBe(false);
    expect(receivePack.passes).toBe(false);

    // nor does an actual answer carry a CORS header a browser would accept
    const answer = await fetch(`${direct}/info/refs?service=git-upload-pack`, {
      headers: { Origin: PAGE_ORIGIN, "Git-Protocol": "version=2" },
    });
    await answer.arrayBuffer();
    expect(answer.status).toBe(200);
    expect(answer.headers.get("access-control-allow-origin")).toBeNull();

    // the front is the page's own origin (no preflight), and it opens no route to the
    // upstream for anything but git's requests to the listed upstream
    const other = await fetch(
      `${front.baseUrl}/git/other/${name}/info/refs?service=git-upload-pack`,
    );
    expect(other.status).toBe(404);
    await other.arrayBuffer();
    const dumb = await fetch(`${front.baseUrl}/git/origin/${name}/HEAD`);
    expect(dumb.status).toBe(404);
    await dumb.arrayBuffer();
  });

  it("native git clones, pushes and fetches through the front", async () => {
    const name = served();
    const url = `${front.baseUrl}/git/origin/${name}`;
    const before = front.requests.length;
    const one = join(root, `native-one-${counter}`);
    const two = join(root, `native-two-${counter}`);

    for (const version of ["0", "2"]) {
      const dir = `${one}-v${version}`;
      await nativeGit(root, ["-c", `protocol.version=${version}`, "clone", "-q", url, dir]);
      expect(git(dir, ["rev-parse", "HEAD"]).trim()).toBe(upstreamHead(name));
    }

    await nativeGit(root, ["clone", "-q", url, two]);
    const pushed = commitIn(`${one}-v2`, "b.txt", "b\n");
    await nativeGit(`${one}-v2`, ["push", "-q", "origin", "main"]);
    expect(upstreamHead(name)).toBe(pushed);
    fsckClean(join(root, "srv", name));

    await nativeGit(two, ["fetch", "-q", "origin"]);
    expect(git(two, ["rev-parse", "origin/main"]).trim()).toBe(pushed);
    fsckClean(two);

    // every exchange went through the front
    const seen = front.requests.slice(before);
    expect(seen.some((r) => r.method === "POST" && r.url.endsWith("/git-receive-pack"))).toBe(true);
    expect(seen.some((r) => r.method === "POST" && r.url.endsWith("/git-upload-pack"))).toBe(true);
    expect(seen.every((r) => r.status === 200)).toBe(true);
  });

  it("ours clones, pushes and fetches through the front; native git checks the results", async () => {
    const name = served();
    const url = `${front.baseUrl}/git/origin/${name}`;
    const dest = join(root, `ours-${counter}`);
    git(root, ["init", "-q", "-b", "main", dest]);

    const g = await ours(dest);
    await g.clone().setURI(url).call();
    expect(git(dest, ["rev-parse", "HEAD"]).trim()).toBe(upstreamHead(name));
    expect(git(dest, ["status", "--porcelain"])).toBe("");
    fsckClean(dest);

    const pushed = commitIn(dest, "c.txt", "c\n");
    const push = await (await ours(dest)).push().setRemote("origin").add("main").call();
    expect(push.remoteUpdates.map((u) => u.status)).toEqual(["ok"]);
    expect(upstreamHead(name)).toBe(pushed);
    fsckClean(join(root, "srv", name));

    // a commit lands upstream behind our back; ours fetches it through the front
    const other = join(root, `other-${counter}`);
    await nativeGit(root, ["clone", "-q", url, other]);
    const theirs = commitIn(other, "d.txt", "d\n");
    await nativeGit(other, ["push", "-q", "origin", "main"]);
    await (await ours(dest)).fetch().setRemote("origin").call();
    expect(git(dest, ["rev-parse", "origin/main"]).trim()).toBe(theirs);
    fsckClean(dest);
  });
});

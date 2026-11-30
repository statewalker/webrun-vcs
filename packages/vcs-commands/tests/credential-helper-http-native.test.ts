/**
 * Configured credential helpers on the HTTP transports (statewalker/webrun-vcs#564): a
 * loopback server in front of native `git http-backend` answers `/auth/*` with 401 until it
 * gets alice's Basic credentials; `credential.helper` (command line, as `-c` sets it, or the
 * repository's file) names a helper script logging every operation and what git wrote to it.
 * Native git and ours clone, fetch and push with no helper given in code: ours builds the
 * helpers from the configuration and runs them through the host's hook runner. Native git
 * decides the helper log (operations, keys, `wwwauth[]`, capabilities, paths), the requests'
 * shape and the outcome.
 */

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createNodeGitHostEnvironment,
  createNodeHookRunner,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Git } from "../src/index.js";
import { type LoopbackServer, serveOnLoopback } from "./http-loopback-support.js";
import { openOurs } from "./merge-native-helpers.js";
import { gitAsync } from "./native-connect-support.js";
import { nativeGitAvailable, nativeGitHttpBackend } from "./native-git-http-backend.js";
import { gitOut, gitRun, testEnv } from "./status-native-support.js";

const nativeVersion = (() => {
  const m = /git version (\d+)\.(\d+)/.exec(gitRun(tmpdir(), tmpdir(), ["--version"]).stdout);
  return m ? Number(m[1]) * 100 + Number(m[2]) : 0;
})();
const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;
const compatibility = nativeVersion >= 246 ? "2.56" : "2.43";

const USER = "alice";
const PASS = "secret-passwd";
const BASIC = `Basic ${Buffer.from(`${USER}:${PASS}`).toString("base64")}`;

let root: string;
let srv: string;
let bin: string;
let backend: ReturnType<typeof nativeGitHttpBackend>;
let server: LoopbackServer;
/** The same repositories on a second origin (another port) */
let server2: LoopbackServer;
/** `<method> <path> <auth|-> <status>` of every request */
let seen: string[] = [];
let counter = 0;

const git = (cwd: string, ...args: string[]) => gitOut(root, cwd, args);

/** git-credential-logger: logs `<name>: <op>` and each stdin line to `$CRED_LOG`. */
const LOGGER = `#!/bin/sh
name=$1; user=$2; pass=$3; op=$4
{ echo "$name: $op"; while IFS= read -r line; do echo "$name: $line"; done; } >>"$CRED_LOG"
echo "$name says hello on stderr" >&2
if test "$op" = get; then
	test -z "$user" || echo username=$user
	test -z "$pass" || echo password=$pass
fi
exit 0
`;

function route(): (request: Request) => Promise<Response> {
  return async (request) => {
    const url = new URL(request.url);
    const auth = request.headers.get("authorization");
    const m = /^\/(open|auth)(\/.*)$/.exec(url.pathname);
    let response: Response;
    if (!m) response = new Response("not found\n", { status: 404 });
    else if (m[1] === "auth" && auth !== BASIC) {
      response = new Response("no\n", {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="example.com"' },
      });
    } else {
      response = await backend.fetch(
        new Request(`${url.origin}${m[2]}${url.search}`, {
          method: request.method,
          headers: request.headers,
          ...(request.method === "POST" ? { body: request.body, duplex: "half" } : {}),
        } as RequestInit),
      );
    }
    const service = url.searchParams.get("service");
    seen.push(
      `${request.method} ${url.pathname.replace(/^\/(open|auth)\/[^/]+/, "/$1/<repo>")}${service ? `?${service}` : ""} ${auth ? "auth" : "-"} ${response.status}`,
    );
    return response;
  };
}

/** The environment of one side: its helper log, `-c` entries as GIT_CONFIG_COUNT. */
function envFor(log: string, config: [string, string][]): Record<string, string> {
  const env = testEnv(root, {
    PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    CRED_LOG: log,
  });
  let count = Number(env.GIT_CONFIG_COUNT ?? "0");
  for (const [key, value] of config) {
    env[`GIT_CONFIG_KEY_${count}`] = key;
    env[`GIT_CONFIG_VALUE_${count}`] = value;
    count++;
  }
  env.GIT_CONFIG_COUNT = String(count);
  return env;
}

const readLog = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};

function fresh(prefix: string): string {
  const dir = join(root, `${prefix}-${counter++}`);
  mkdirSync(dir);
  return dir;
}

async function ours(dir: string, env: Record<string, string>): Promise<Git> {
  return openOurs(
    root,
    createNodeGitHostEnvironment({
      env,
      hookRunner: createNodeHookRunner({ env, compatibility }),
    }),
    undefined,
    dir.slice(root.length + 1),
  );
}

/** A served repository with one commit, its name. */
function served(): string {
  const name = `repo-${counter++}`;
  const work = fresh("work");
  git(work, "init", "-q", "-b", "main", ".");
  writeFileSync(join(work, "a"), "a\n");
  git(work, "add", "a");
  git(work, "commit", "-qm", "a");
  git(work, "clone", "-q", "--bare", ".", join(srv, `${name}.git`));
  return name;
}

interface Side {
  ok: boolean;
  log: string;
  seen: string[];
}

/**
 * Runs the native command, then ours, each with its own log and the same configuration
 * (`config` as `-c`, `repoConfig` written to each side's repository first).
 */
async function twins(options: {
  config: [string, string][];
  repoConfig?: [string, string][];
  /** Prepares a side's directory (both sides alike), returns the directory commands run in */
  prepare(dir: string): Promise<string>;
  native(dir: string, env: Record<string, string>): string[];
  ours(g: Git): Promise<unknown>;
}): Promise<{ native: Side; ours: Side; stderr: string }> {
  const sides: Side[] = [];
  let stderr = "";
  for (const which of ["native", "ours"] as const) {
    const base = fresh(which);
    const dir = await options.prepare(base);
    for (const [key, value] of options.repoConfig ?? []) git(dir, "config", "--add", key, value);
    const log = join(base, "helper.log");
    const env = envFor(log, options.config);
    seen = [];
    let ok: boolean;
    if (which === "native") {
      const run = await gitAsync(root, dir, options.native(dir, env), env);
      ok = run.status === 0;
      stderr = run.stderr;
    } else {
      const g = await ours(dir, env);
      ok = await options.ours(g).then(
        () => true,
        () => false,
      );
    }
    sides.push({ ok, log: readLog(log), seen: [...seen] });
  }
  return { native: sides[0] as Side, ours: sides[1] as Side, stderr };
}

/** An empty repository to clone into, on either side. */
async function emptyDest(base: string): Promise<string> {
  const dest = join(base, "dest");
  git(base, "init", "-q", "-b", "main", dest);
  return dest;
}

const logger = (name: string, user = "", pass = "") =>
  `logger ${name} ${user || '""'} ${pass || '""'}`;

describeGit("configured credential helpers on HTTP, as native git", () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "credential-helper-http-"));
    srv = join(root, "srv");
    bin = join(root, "bin");
    mkdirSync(srv);
    mkdirSync(bin);
    writeFileSync(join(bin, "git-credential-logger"), LOGGER);
    chmodSync(join(bin, "git-credential-logger"), 0o755);
    backend = nativeGitHttpBackend(srv, root, { REMOTE_USER: USER });
    server = await serveOnLoopback(route());
    server2 = await serveOnLoopback(route());
  });

  afterAll(async () => {
    await server?.close();
    await server2?.close();
    backend?.close();
    await rm(root, { recursive: true, force: true });
  });

  /** Native `git clone <url> dest`; ours clones into an empty repository there. */
  async function cloneBoth(url: string, config: [string, string][]) {
    const result: Side[] = [];
    for (const which of ["native", "ours"] as const) {
      const base = fresh(which);
      const log = join(base, "helper.log");
      const env = envFor(log, config);
      seen = [];
      let ok: boolean;
      if (which === "native") {
        ok = (await gitAsync(root, base, ["clone", "-q", url, "dest"], env)).status === 0;
      } else {
        const dest = await emptyDest(base);
        const g = await ours(dest, env);
        ok = await g
          .clone()
          .setURI(url)
          .call()
          .then(
            () => true,
            () => false,
          );
      }
      result.push({ ok, log: readLog(log), seen: [...seen] });
    }
    return { native: result[0] as Side, ours: result[1] as Side };
  }

  it("clone: the helper's credentials are asked after the 401, then stored", async () => {
    const url = `${server.baseUrl}/auth/${served()}.git`;
    const t = await cloneBoth(url, [["credential.helper", logger("one", USER, PASS)]]);
    expect(t.native.ok).toBe(true);
    expect(t.native.log).toContain("one: store");
    expect(t.ours.ok).toBe(true);
    expect(t.ours.log).toBe(t.native.log);
    expect(t.ours.seen).toEqual(t.native.seen);
  });

  it("clone: refused credentials are erased and the clone fails", async () => {
    const url = `${server.baseUrl}/auth/${served()}.git`;
    const t = await cloneBoth(url, [["credential.helper", logger("bad", USER, "wrong")]]);
    expect(t.native.ok).toBe(false);
    expect(t.native.log).toContain("bad: erase");
    expect(t.ours.ok).toBe(false);
    expect(t.ours.log).toBe(t.native.log);
    expect(t.ours.seen).toEqual(t.native.seen);
  });

  it("clone: helpers are asked in order until one answers both, then all store", async () => {
    const url = `${server.baseUrl}/auth/${served()}.git`;
    const t = await cloneBoth(url, [
      ["credential.helper", logger("dropped", USER, "wrong")],
      ["credential.helper", ""],
      ["credential.username", "bob"],
      ["credential.helper", logger("partial", USER)],
      ["credential.helper", logger("full", "", PASS)],
      ["credential.helper", logger("last", "carol", "nope")],
    ]);
    expect(t.native.ok).toBe(true);
    expect(t.ours.ok).toBe(true);
    expect(t.ours.log).toBe(t.native.log);
    expect(t.ours.seen).toEqual(t.native.seen);
  });

  it("clone: per-URL helpers, useHttpPath and username (credential.<url>.*)", async () => {
    const repo = served();
    const url = `${server.baseUrl}/auth/${repo}.git`;
    const t = await cloneBoth(url, [
      [`credential.${server.baseUrl}.useHttpPath`, "true"],
      [`credential.${server.baseUrl}/auth/${repo}.git.helper`, logger("repo", "", PASS)],
      ["credential.http://elsewhere.example.helper", logger("elsewhere", USER, PASS)],
      [`credential.${server.baseUrl}.username`, USER],
    ]);
    expect(t.native.ok).toBe(true);
    expect(t.native.log).toContain(`path=auth/${repo}.git`);
    expect(t.native.log).not.toContain("elsewhere");
    expect(t.ours.ok).toBe(true);
    expect(t.ours.log).toBe(t.native.log);
  });

  it("fetch: the repository's own credential.helper answers", async () => {
    const repo = served();
    const url = `${server.baseUrl}/auth/${repo}.git`;
    const t = await twins({
      config: [],
      repoConfig: [["credential.helper", logger("file", USER, PASS)]],
      prepare: async (base) => {
        const dir = join(base, "r");
        git(base, "init", "-q", "-b", "main", dir);
        return dir;
      },
      native: () => ["fetch", "-q", url, "main"],
      ours: (g) => g.fetch().setRemote(url).setRefSpecs("main").call(),
    });
    expect(t.native.ok, t.stderr).toBe(true);
    expect(t.ours.ok).toBe(true);
    expect(t.ours.log).toBe(t.native.log);
    expect(t.ours.seen).toEqual(t.native.seen);
  });

  it("push: asked for receive-pack's 401, stored after the push", async () => {
    const repo = served();
    const url = `${server.baseUrl}/auth/${repo}.git`;
    const t = await twins({
      config: [["credential.helper", logger("push", USER, PASS)]],
      prepare: async (base) => {
        const dir = join(base, "r");
        git(base, "clone", "-q", join(srv, `${repo}.git`), dir);
        writeFileSync(join(dir, "b"), `${base}\n`);
        git(dir, "add", "b");
        git(dir, "commit", "-qm", "b");
        return dir;
      },
      native: (dir) => ["push", "-q", url, `main:refs/heads/${dir.includes("native") ? "n" : "o"}`],
      ours: (g) => g.push().setRemote(url).setRefSpecs("main:refs/heads/o").call(),
    });
    expect(t.native.ok, t.stderr).toBe(true);
    expect(t.ours.ok).toBe(true);
    expect(t.ours.log).toBe(t.native.log);
    expect(t.ours.seen).toEqual(t.native.seen);
  });

  /** A served repository allowing filters: `main` at a second commit, `old` at the first. */
  function servedForPartialClone(): string {
    const name = `repo-${counter++}`;
    const work = fresh("work");
    git(work, "init", "-q", "-b", "main", ".");
    writeFileSync(join(work, "a"), "a one\n");
    git(work, "add", "a");
    git(work, "commit", "-qm", "one");
    git(work, "branch", "old");
    writeFileSync(join(work, "a"), "a two\n");
    writeFileSync(join(work, "b"), "b two\n");
    git(work, "add", "a", "b");
    git(work, "commit", "-qm", "two");
    const bare = join(srv, `${name}.git`);
    git(work, "clone", "-q", "--bare", ".", bare);
    git(bare, "config", "uploadpack.allowFilter", "true");
    return name;
  }

  /**
   * statewalker/webrun-vcs#635: a partial clone's lazy fetches (the clone's checkout, a later
   * switch) ask the configured helper, as git's child `fetch` reads `credential.helper`.
   */
  async function partialCloneBoth(
    url: string,
    config: [string, string][],
    beforeSwitch?: (dest: string) => void,
  ) {
    const result: (Side & { switched: boolean; switchLog: string })[] = [];
    for (const which of ["native", "ours"] as const) {
      const base = fresh(which);
      const log = join(base, "helper.log");
      const env = envFor(log, config);
      seen = [];
      let ok: boolean;
      let switched = false;
      let cloneLog = "";
      const dest = join(base, "dest");
      if (which === "native") {
        ok =
          (await gitAsync(root, base, ["clone", "-q", "--filter=blob:none", url, "dest"], env))
            .status === 0;
        if (ok) {
          beforeSwitch?.(dest);
          cloneLog = readLog(log);
          switched = (await gitAsync(root, dest, ["switch", "-q", "old"], env)).status === 0;
        }
      } else {
        await emptyDest(base);
        const g = await ours(dest, env);
        ok = await g
          .clone()
          .setURI(url)
          .setFilter("blob:none")
          .call()
          .then(
            () => true,
            () => false,
          );
        if (ok) {
          beforeSwitch?.(dest);
          cloneLog = readLog(log);
          switched = await (await ours(dest, env))
            .switch()
            .setName("old")
            .call()
            .then(
              () => true,
              () => false,
            );
        }
      }
      if (switched) expect(readFileSync(join(dest, "a"), "utf8")).toBe("a one\n");
      const full = readLog(log);
      result.push({
        ok,
        switched,
        log: full,
        switchLog: full.slice(cloneLog.length),
        seen: [...seen],
      });
    }
    type PartialSide = Side & { switched: boolean; switchLog: string };
    return { native: result[0] as PartialSide, ours: result[1] as PartialSide };
  }

  it("partial clone: lazy fetches of the checkout and a later switch ask the helper (#635)", async () => {
    const url = `${server.baseUrl}/auth/${servedForPartialClone()}.git`;
    const t = await partialCloneBoth(url, [["credential.helper", logger("lazy", USER, PASS)]]);
    expect(t.native.ok).toBe(true);
    expect(t.native.switched).toBe(true);
    expect(t.ours.ok).toBe(true);
    expect(t.ours.switched).toBe(true);
    expect(t.ours.log).toBe(t.native.log);
    expect(t.ours.seen).toEqual(t.native.seen);
  });

  it("partial clone: a lazy fetch asks only the helper of the promisor remote's origin (#635)", async () => {
    const repo = servedForPartialClone();
    const url = `${server.baseUrl}/auth/${repo}.git`;
    // the clone authenticates through "one" (its origin); the promisor remote then moves to a
    // second origin, whose helper is "two": the switch's lazy fetch asks "two" alone
    const t = await partialCloneBoth(
      url,
      [
        [`credential.${server.baseUrl}.helper`, logger("one", USER, PASS)],
        [`credential.${server2.baseUrl}.helper`, logger("two", USER, PASS)],
      ],
      (dest) => git(dest, "config", "remote.origin.url", `${server2.baseUrl}/auth/${repo}.git`),
    );
    expect(t.native.ok).toBe(true);
    expect(t.native.switched).toBe(true);
    expect(t.native.switchLog).toContain("two: get");
    expect(t.native.switchLog).not.toContain("one:");
    expect(t.ours.ok).toBe(true);
    expect(t.ours.switched).toBe(true);
    expect(t.ours.switchLog).toBe(t.native.switchLog);
    expect(t.ours.log).toBe(t.native.log);
  });

  it("no hook runner: no configured helper runs", async () => {
    const url = `${server.baseUrl}/auth/${served()}.git`;
    const base = fresh("no-runner");
    const log = join(base, "helper.log");
    const env = envFor(log, [["credential.helper", logger("never", USER, PASS)]]);
    const dest = await emptyDest(base);
    const g = await openOurs(
      root,
      createNodeGitHostEnvironment({ env }),
      undefined,
      dest.slice(root.length + 1),
    );
    await expect(g.clone().setURI(url).call()).rejects.toThrow();
    expect(readLog(log)).toBe("");
  });
});

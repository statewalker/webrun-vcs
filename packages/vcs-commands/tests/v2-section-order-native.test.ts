/**
 * The order of a v2 fetch answer's `shallow-info` and `wanted-refs` sections
 * (statewalker/webrun-vcs#571). Released upload-pack (2.43 to 2.56) writes `wanted-refs`
 * first (upload-pack.c: `send_wanted_ref_info`, then `send_shallow_info`), while fetch-pack
 * reads `shallow-info` first: a released client fetching with `want-ref` and any deepen
 * against a released server dies with `fatal: expected 'packfile', received 'shallow-info'`.
 * git master swapped the two calls. Our server writes git master's order under every
 * compatibility, the one every client accepts: a deliberate divergence from released
 * upload-pack, which this file pins. Our client takes either order.
 *
 * Each native client (PATH's git, `$GIT3`) clones `--depth 1` from a server taking
 * `want-ref` (`uploadpack.allowRefInWant`), two commits land upstream, then it runs
 * `fetch --deepen=1`: against our git:// server it succeeds with `shallow-info` before
 * `wanted-refs` in `GIT_TRACE_PACKET`; against its own upload-pack the order is the version's.
 * Our client deepens against each native upload-pack too: the server's `GIT_TRACE_PACKET`
 * shows it answered `wanted-refs` (so `want-ref` was sent) in one of the two orders, and the
 * fetch succeeds.
 */

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createBasePathResolver,
  createDefaultTransports,
  serveGitConnection,
} from "@statewalker/vcs-transport";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openLocalRemote } from "../src/commands/local-transport.js";
import { type Git, servedRepositoryOf } from "../src/index.js";
import { openOurs } from "./merge-native-helpers.js";
import { childDuplex, daemonArgs, startTcpServer } from "./native-connect-support.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { git3Binary, nativeGit3Env } from "./native-git3.js";
import { gitOut, putFile, testEnv } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

const git3 = git3Binary();
const CLIENTS: Array<{ name: string; bin: string; env: (home: string) => Record<string, string> }> =
  [
    { name: "PATH's git", bin: "git", env: (home) => testEnv(home) },
    ...(git3
      ? [
          {
            name: "$GIT3",
            bin: git3,
            env: (home: string) => ({ ...nativeGit3Env(home), GIT_DEFAULT_REF_FORMAT: "files" }),
          },
        ]
      : []),
  ];

let root: string;
let srv: string;
let counter = 0;
let host: Git;
let daemon: { port: number; close(): Promise<void> } | undefined;
const git = (cwd: string, ...args: string[]) => gitOut(root, cwd, args);

function commit(repo: string, name: string): void {
  putFile(repo, `${name}.t`, `${name}\n`);
  git(repo, "add", `${name}.t`);
  git(repo, "commit", "-q", "-m", name);
}

/** Native `bin` in `cwd`, without blocking (ours serves in this process). */
function run(
  bin: string,
  env: Record<string, string>,
  cwd: string,
  args: string[],
): Promise<{ status: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd, env });
    let stderr = "";
    child.stdout.resume();
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("latin1");
    });
    child.stdin.end();
    child.on("close", (status) => resolve({ status, stderr }));
  });
}

/** The section headers of the fetch answers the client read, in order. */
function sections(trace: string): string[] {
  return readFileSync(trace, "latin1")
    .split("\n")
    .map((l) => / fetch(?:-pack)?< (shallow-info|wanted-refs|packfile)$/.exec(l)?.[1])
    .filter((l): l is string => l !== undefined);
}

/** A bare server repository taking want-ref, two commits deep. */
function serverRepo(name: string): string {
  const work = join(root, `work-${name}`);
  git(root, "init", "-q", "-b", "main", work);
  commit(work, "c1");
  commit(work, "c2");
  const dest = join(srv, name);
  git(root, "clone", "-q", "--bare", work, dest);
  git(dest, "config", "uploadpack.allowRefInWant", "true");
  return dest;
}

/** Two commits land on the server's main. */
function advance(repo: string): void {
  const work = join(root, `push-${counter++}`);
  git(root, "clone", "-q", repo, work);
  commit(work, "c3");
  commit(work, "c4");
  git(work, "push", "-q", "origin", "main");
}

describeGit("v2 fetch: shallow-info before wanted-refs (statewalker/webrun-vcs#571)", () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "v2-section-order-"));
    srv = join(root, "srv");
    mkdirSync(srv);
    serverRepo("host");
    host = await openOurs(
      srv,
      createNodeGitHostEnvironment({ env: testEnv(root) }),
      undefined,
      "host",
    );
    const resolveRepository = createBasePathResolver({
      files: createNodeFilesApi({ rootDir: srv }),
      exportAll: true,
      openRepository: async (gitDir) => {
        const opened = await openLocalRemote(host.workingCopy, `..${gitDir}`).catch(
          () => undefined,
        );
        return opened ? servedRepositoryOf(opened) : undefined;
      },
    });
    daemon = await startTcpServer((duplex) => serveGitConnection({ duplex, resolveRepository }));
  });

  afterAll(async () => {
    await daemon?.close();
    await removeTempDir(root);
  }, CLEANUP_TIMEOUT);

  for (const client of CLIENTS) {
    it(`${client.name} fetching --deepen=1 from our server: shallow-info first, the fetch succeeds`, async () => {
      const repo = serverRepo(`ours-${counter++}`);
      const url = `git://127.0.0.1:${daemon?.port}/${repo.slice(srv.length + 1)}`;
      const env = client.env(root);
      const dir = join(root, `native-${counter++}`);
      const c = await run(client.bin, env, root, [
        "-c",
        "protocol.version=2",
        "clone",
        "-q",
        "--depth",
        "1",
        url,
        dir,
      ]);
      expect(c.status, c.stderr).toBe(0);
      advance(repo);
      const trace = join(root, `trace-${counter++}`);
      const f = await run(client.bin, { ...env, GIT_TRACE_PACKET: trace }, dir, [
        "-c",
        "protocol.version=2",
        "fetch",
        "-q",
        "--deepen=1",
      ]);
      expect(f.status, f.stderr).toBe(0);
      expect(sections(trace)).toEqual(["shallow-info", "wanted-refs", "packfile"]);
      expect(git(dir, "rev-parse", "refs/remotes/origin/main")).toBe(
        git(repo, "rev-parse", "main"),
      );
    });

    // the documented divergence: released upload-pack's own order, which its client refuses
    it(`${client.name} fetching --deepen=1 from its own upload-pack: the version's order`, async () => {
      const repo = serverRepo(`native-${counter++}`);
      const env = client.env(root);
      const dir = join(root, `native-${counter++}`);
      // cloned before the server takes want-ref (a released client cannot clone so with it)
      git(repo, "config", "uploadpack.allowRefInWant", "false");
      const c = await run(client.bin, env, root, [
        "-c",
        "protocol.version=2",
        "clone",
        "-q",
        "--depth",
        "1",
        `file://${repo}`,
        dir,
      ]);
      expect(c.status, c.stderr).toBe(0);
      git(repo, "config", "uploadpack.allowRefInWant", "true");
      advance(repo);
      const trace = join(root, `trace-${counter++}`);
      const f = await run(client.bin, { ...env, GIT_TRACE_PACKET: trace }, dir, [
        "-c",
        "protocol.version=2",
        "fetch",
        "-q",
        "--deepen=1",
      ]);
      if (f.status === 0) {
        // git master
        expect(sections(trace)).toEqual(["shallow-info", "wanted-refs", "packfile"]);
      } else {
        // released git: wanted-refs first, then the death
        expect(f.stderr).toContain("fatal: expected 'packfile', received 'shallow-info'");
        expect(sections(trace)).toEqual(["wanted-refs", "shallow-info"]);
      }
    });

    it(`our client fetching --deepen=1 from ${client.name}'s upload-pack succeeds`, async () => {
      const repo = serverRepo(`theirs-${counter++}`);
      const daemonEnv = client.env(root);
      let serverTrace: string | undefined;
      const transports = createDefaultTransports({
        openSocket: async () =>
          childDuplex(
            spawn(client.bin, daemonArgs(srv, false), {
              env: serverTrace ? { ...daemonEnv, GIT_TRACE_PACKET: serverTrace } : daemonEnv,
            }),
          ),
      });
      const dir = join(root, `ours-${counter++}`);
      git(root, "init", "-q", "-b", "main", dir);
      git(dir, "config", "protocol.version", "2");
      const open = () =>
        openOurs(
          root,
          createNodeGitHostEnvironment({ env: testEnv(root) }),
          undefined,
          dir.slice(root.length + 1),
        );
      const url = `git://localhost/${repo.slice(srv.length + 1)}`;
      await (await open()).clone().setURI(url).setDepth(1).setTransports(transports).call();
      advance(repo);
      serverTrace = join(root, `trace-${counter++}`);
      await (await open()).fetch().setDeepen(1).setTransports(transports).call();
      // the answer carried wanted-refs (our want-ref was used), in one of the two orders git
      // writes (released: wanted-refs first; master: shallow-info first), which our client reads
      const answered = readFileSync(serverTrace, "latin1")
        .split("\n")
        .map((l) => / upload-pack> (shallow-info|wanted-refs|packfile)$/.exec(l)?.[1])
        .filter((l): l is string => l !== undefined);
      expect([
        ["wanted-refs", "shallow-info", "packfile"],
        ["shallow-info", "wanted-refs", "packfile"],
      ]).toContainEqual(answered);
      expect(git(dir, "rev-parse", "refs/remotes/origin/main")).toBe(
        git(repo, "rev-parse", "main"),
      );
      // deepen-relative: one commit past the old boundary (c2), so c1 too
      expect(git(dir, "rev-list", "--count", "refs/remotes/origin/main").trim()).toBe("4");
    });
  }
});

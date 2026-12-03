/**
 * receive-pack's connectivity check in a partial clone (statewalker/webrun-vcs#783). git's
 * `check_connected` runs `rev-list --objects --stdin --not --all`, plus
 * `--exclude-promisor-objects` when the receiving repository has a promisor remote, and that
 * walk takes two kinds of absent objects as present:
 *
 * - every tree and blob the trees of the edge commits name (the existing parents of the new
 *   commits: `mark_edges_uninteresting`), whether or not the repository has them. This is
 *   what accepts a native push into a `blob:none` clone whose new tree names a blob the clone
 *   never fetched, and it holds without a promisor remote too;
 * - with a promisor remote, every absent promisor object (`is_promisor_object`). A native
 *   pusher's pack never leaves out an object outside the receiver's edge trees (its own walk
 *   marks the same edges), so this half is shown with a crafted pack fed to receive-pack.
 *
 * `src` commits `a.txt` and `sub/old.txt`; `dst` is a bare `blob:none` clone of it (its
 * promisor remote's URL moved to a missing directory, so a lazy fetch, which git 2.43's
 * `GIT_NO_LAZY_FETCH` cannot refuse, never brings anything). git 2.43 and 2.5x behave alike.
 */

import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromisorFetcher } from "@statewalker/vcs-core";
import {
  createBasePathResolver,
  createServedFetchHandler,
  serveGitConnection,
} from "@statewalker/vcs-transport";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
  createNodeHookRunner,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openLocalRemote, remoteHookSession } from "../src/commands/local-transport.js";
import { servedRepositoryOf } from "../src/index.js";
import { serveOnLoopback } from "./http-loopback-support.js";
import { openOurs } from "./merge-native-helpers.js";
import { gitAsync, openTcpSocket, startTcpServer } from "./native-connect-support.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { gitOut, gitRun, putFile, testEnv } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

let root: string;
let counter = 0;
const git = (cwd: string, ...args: string[]) => gitOut(root, cwd, args).trim();
const ZERO = "0".repeat(40);

function hostEnvironment() {
  const env = testEnv(root);
  return createNodeGitHostEnvironment({ env, hookRunner: createNodeHookRunner({ env }) });
}

interface Scenario {
  dir: string;
  src: string;
  /** The receiving partial clone of native git */
  nativeDst: string;
  /** Its copy, received by ours */
  oursDst: string;
  oldBlob: string;
  /** The commit to push */
  head: string;
}

/**
 * The repositories of the file's header. `edge`: `src` then stages `sub/old.txt`'s blob again
 * as `old.txt` on top (the blob is in the edge commit's tree). Else `src` first removes
 * `sub/old.txt` (commit `two`, which the clone gets), then a commit on top names the blob as
 * `old.txt` again: an edge's tree no longer names it, the clone's promisor pack does (through
 * the first commit's tree).
 */
function setup(edge: boolean): Scenario {
  const dir = join(root, `t${counter++}`);
  const src = join(dir, "src");
  const nativeDst = join(dir, "native.git");
  const oursDst = join(dir, "ours.git");
  git(root, "init", "-q", "-b", "main", src);
  git(src, "config", "uploadpack.allowFilter", "true");
  putFile(src, "a.txt", "a\n");
  putFile(src, "sub/old.txt", "old content\n");
  git(src, "add", ".");
  git(src, "commit", "-qm", "one");
  const oldBlob = git(src, "rev-parse", "HEAD:sub/old.txt");
  if (!edge) {
    git(src, "rm", "-q", "sub/old.txt");
    git(src, "commit", "-qm", "two");
  }
  git(root, "clone", "-q", "--bare", "--filter=blob:none", `file://${src}`, nativeDst);
  git(nativeDst, "config", "receive.autogc", "false");
  git(nativeDst, "config", "remote.origin.url", join(dir, "gone.git"));
  cpSync(nativeDst, oursDst, { recursive: true });
  git(src, "update-index", "--add", "--cacheinfo", `100644,${oldBlob},old.txt`);
  git(src, "commit", "-qm", "three");
  return { dir, src, nativeDst, oursDst, oldBlob, head: git(src, "rev-parse", "HEAD") };
}

/** Drops the receiving repositories' promisor remote (their promisor packs stay). */
function withoutPromisorRemote(t: Scenario): void {
  git(t.nativeDst, "config", "--unset", "remote.origin.promisor");
  git(t.nativeDst, "config", "--unset", "remote.origin.partialclonefilter");
  cpSync(join(t.nativeDst, "config"), join(t.oursDst, "config"));
}

/** Whether `repo` holds `id`. */
const holds = (repo: string, id: string) =>
  gitRun(root, repo, ["cat-file", "-e", id], { GIT_NO_LAZY_FETCH: "1" }).status === 0;

/** The pusher's stderr with the receiving URL as `<url>`. */
const normalized = (stderr: string, url: string) => stderr.split(url).join("<url>");

/** A fetcher recording every fetch asked of it (none must be). */
function recordingFetcher(asked: string[][]): PromisorFetcher {
  return {
    hasPromisorRemote: () => true,
    fetch: async (ids) => {
      asked.push([...ids]);
      return ids;
    },
  };
}

/** Our served repositories under `root`, each store given `asked`'s recording fetcher. */
function resolverRecording(asked: string[][]) {
  return createBasePathResolver({
    files: createNodeFilesApi({ rootDir: root }),
    exportAll: true,
    openRepository: async (gitDir) => {
      const host = await openOurs(root, hostEnvironment(), undefined, "host");
      const o = await openLocalRemote(host.workingCopy, `..${gitDir}`).catch(() => undefined);
      if (!o) return undefined;
      o.history.objects?.promisor?.setFetcher(recordingFetcher(asked));
      const hooks = remoteHookSession(host.workingCopy, o);
      return servedRepositoryOf(o, hooks ? { hooks } : {});
    },
  });
}

/** A pkt-line of `text` (latin-1). */
const pkt = (text: string) => `${(text.length + 4).toString(16).padStart(4, "0")}${text}`;

/**
 * A push request creating `refs/heads/new` at `t.head` whose pack holds only that commit
 * and its tree (`git pack-objects` given the two ids): every blob is left out.
 */
function craftedRequest(t: Scenario): Buffer {
  const tree = git(t.src, "rev-parse", "HEAD^{tree}");
  const pack = spawnSync("git", ["pack-objects", "--stdout", "-q"], {
    cwd: t.src,
    env: testEnv(root),
    input: `${t.head}\n${tree}\n`,
  }).stdout;
  const head = `${pkt(`${ZERO} ${t.head} refs/heads/new\0report-status agent=test\n`)}0000`;
  return Buffer.concat([Buffer.from(head, "latin1"), pack]);
}

/** The pkt-lines after the advertisement's flush (the report), as text. */
function reportOf(stream: string): string[] {
  const lines: string[] = [];
  let at = 0;
  let flushes = 0;
  while (at + 4 <= stream.length) {
    const len = Number.parseInt(stream.slice(at, at + 4), 16);
    if (Number.isNaN(len)) break;
    if (len === 0) {
      flushes++;
      at += 4;
      continue;
    }
    if (flushes >= 1) lines.push(stream.slice(at + 4, at + len).replace(/\n$/, ""));
    at += len;
  }
  return lines;
}

/** Native `git receive-pack` fed `request`: its report lines and stderr. */
function nativeReceive(dir: string, request: Buffer) {
  const r = spawnSync("git", ["receive-pack", "."], {
    cwd: dir,
    env: testEnv(root),
    input: request,
  });
  return { report: reportOf(r.stdout.toString("latin1")), stderr: r.stderr.toString() };
}

/** Ours over git:// fed `request` after the daemon's request line: its report lines. */
async function oursReceive(port: number, path: string, request: Buffer): Promise<string[]> {
  const duplex = await openTcpSocket("127.0.0.1", port);
  const head = pkt(`git-receive-pack ${path}\0host=127.0.0.1\0`);
  const chunks: Uint8Array[] = [];
  const reading = (async () => {
    for await (const chunk of duplex) chunks.push(chunk);
  })();
  await duplex.write(Buffer.concat([Buffer.from(head, "latin1"), request]));
  await duplex.end?.();
  await reading;
  return reportOf(Buffer.concat(chunks).toString("latin1"));
}

describeGit("receive-pack connectivity in a partial clone (#783)", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "receive-promisor-"));
    git(root, "init", "-q", join(root, "host"));
  });

  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  /** A native push of `t.head` to `url` (the pack leaves out what the edge trees name). */
  const nativePush = (t: Scenario, url: string) =>
    gitAsync(root, t.src, ["-c", "pack.useSparse=false", "push", url, "HEAD:refs/heads/new"]);

  for (const promisor of [true, false]) {
    const label = promisor ? "" : ", no promisor remote";
    it(`native receive-pack takes the edge's absent blob as present${label} (the setup is sound)`, async () => {
      const t = setup(true);
      if (!promisor) withoutPromisorRemote(t);
      expect(holds(t.nativeDst, t.oldBlob)).toBe(false);
      const r = await nativePush(t, t.nativeDst);
      expect(r.status, r.stderr).toBe(0);
      expect(git(t.nativeDst, "rev-parse", "refs/heads/new")).toBe(t.head);
      expect(holds(t.nativeDst, t.oldBlob)).toBe(false);
    });

    it(`our pusher over a local path: accepted, the blob still absent${label}`, async () => {
      const t = setup(true);
      if (!promisor) withoutPromisorRemote(t);
      const mine = await openOurs(root, hostEnvironment(), undefined, t.src.slice(root.length + 1));
      const result = await mine
        .push()
        .setRemote(t.oursDst)
        .setRefSpecs("HEAD:refs/heads/new")
        .call();
      expect(result.remoteUpdates.map((u) => [u.status, u.message])).toEqual([["ok", undefined]]);
      expect(git(t.oursDst, "rev-parse", "refs/heads/new")).toBe(t.head);
      expect(holds(t.oursDst, t.oldBlob)).toBe(false);
    }, 60_000);
  }

  for (const via of ["git://", "smart HTTP"] as const) {
    it(`native pusher to ours over ${via}: as to native receive-pack, no lazy fetch`, async () => {
      const t = setup(true);
      if (via === "smart HTTP") git(t.oursDst, "config", "http.receivepack", "true");
      const asked: string[][] = [];
      const resolveRepository = resolverRecording(asked);
      const server =
        via === "git://"
          ? await startTcpServer((duplex) =>
              serveGitConnection({ duplex, resolveRepository, enableReceivePack: true }),
            )
          : await serveOnLoopback(
              createServedFetchHandler({ resolveRepository, enableReceivePack: true }),
            );
      const base = "port" in server ? `git://127.0.0.1:${server.port}` : server.baseUrl;
      const url = `${base}${t.oursDst.slice(root.length)}`;
      const native = await nativePush(t, t.nativeDst);
      let ours: Awaited<ReturnType<typeof gitAsync>>;
      try {
        ours = await nativePush(t, url);
      } finally {
        await server.close();
      }
      expect(ours.status, ours.stderr).toBe(native.status);
      expect(normalized(ours.stderr, url)).toBe(normalized(native.stderr, t.nativeDst));
      expect(git(t.oursDst, "rev-parse", "refs/heads/new")).toBe(t.head);
      expect(holds(t.oursDst, t.oldBlob)).toBe(false);
      expect(asked).toEqual([]);
    }, 60_000);
  }

  // --exclude-promisor-objects alone decides: the blob is in no edge tree (the clone's tip
  // removed it), only the clone's promisor pack names it
  for (const promisor of [true, false]) {
    it(`a crafted pack leaving out a promisor blob${promisor ? "" : ", no promisor remote"}`, async () => {
      const t = setup(false);
      if (!promisor) withoutPromisorRemote(t);
      const request = craftedRequest(t);
      const native = nativeReceive(t.nativeDst, request);
      const asked: string[][] = [];
      const daemon = await startTcpServer((duplex) =>
        serveGitConnection({
          duplex,
          resolveRepository: resolverRecording(asked),
          enableReceivePack: true,
        }),
      );
      let ours: string[];
      try {
        ours = await oursReceive(daemon.port, t.oursDst.slice(root.length), request);
      } finally {
        await daemon.close();
      }
      expect(native.report).toEqual(
        promisor
          ? ["unpack ok", "ok refs/heads/new"]
          : ["unpack ok", "ng refs/heads/new missing necessary objects"],
      );
      if (!promisor) expect(native.stderr).toContain(`missing blob object '${t.oldBlob}'`);
      expect(ours).toEqual(native.report);
      const refs = (repo: string) => git(repo, "for-each-ref", "--format=%(objectname) %(refname)");
      expect(refs(t.oursDst)).toBe(refs(t.nativeDst));
      expect(holds(t.oursDst, t.oldBlob)).toBe(false);
      expect(asked).toEqual([]);
    }, 60_000);
  }
});

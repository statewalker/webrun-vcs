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
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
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

/**
 * What `check_connected` never looks at (statewalker/webrun-vcs#819), over raw receive-pack
 * requests fed to native `git receive-pack` and to ours (git 2.43 and 2.5x alike):
 *
 * - the `check_connected_promisor` shortcut: with a promisor remote, a push whose every new
 *   id a promisor pack holds is accepted without rev-list;
 * - `--exclude-promisor-objects` marks every object of a promisor pack UNINTERESTING up front
 *   (`prepare_revision_walk`), so a present promisor commit is never walked;
 * - `mark_edges_uninteresting` also marks the trees of the commits `limit_list` collected and
 *   later found reachable from the refs (a commit dated after the ref tip reaching it).
 *
 * Promisor fixture (`promisorFixture`): `main` at an unrelated root R; commit A (tree naming
 * blob X) stored loose without X; commit B (parent A, tree naming only `b.txt`) in a pack
 * marked `.promisor`, so no promisor-pack object names X; no ref reaches A or B.
 */
describeGit("receive-pack connectivity skips what git does not walk (#819)", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "receive-promisor-819-"));
    git(root, "init", "-q", join(root, "host"));
  });

  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  /** Pack bytes of `ids` from `repo`. */
  const packOf = (repo: string, ids: string[]) =>
    spawnSync("git", ["pack-objects", "--stdout", "-q"], {
      cwd: repo,
      env: testEnv(root),
      input: ids.length > 0 ? `${ids.join("\n")}\n` : "",
    }).stdout;

  /** `ids` from `repo` written loose into `dst`. */
  const copyLoose = (repo: string, dst: string, ids: string[]) => {
    const r = spawnSync("git", ["unpack-objects", "-q"], {
      cwd: dst,
      env: testEnv(root),
      input: packOf(repo, ids),
    });
    expect(r.status, r.stderr.toString()).toBe(0);
  };

  /** A commit in `w` of `files` (path to content) on `parents`, at `date`. */
  const commitIn = (
    w: string,
    files: Record<string, string>,
    parents: string[],
    date: number,
  ): { commit: string; tree: string; blobs: string[] } => {
    git(w, "read-tree", "--empty");
    const blobs: string[] = [];
    for (const [path, content] of Object.entries(files)) {
      putFile(w, `.f/${path}`, content);
      const blob = git(w, "hash-object", "-w", `.f/${path}`);
      blobs.push(blob);
      git(w, "update-index", "--add", "--cacheinfo", `100644,${blob},${path}`);
    }
    const tree = git(w, "write-tree");
    const args = ["commit-tree", tree, "-m", `c${date}`];
    for (const p of parents) args.push("-p", p);
    const stamp = `${date} +0000`;
    const commit = gitOut(root, w, args, {
      GIT_AUTHOR_DATE: stamp,
      GIT_COMMITTER_DATE: stamp,
    }).trim();
    return { commit, tree, blobs };
  };

  /** Subtrees of `tree` in `w`, recursively (ids of `ls-tree -r -t`'s trees). */
  const subtrees = (w: string, tree: string) =>
    git(w, "ls-tree", "-r", "-t", tree)
      .split("\n")
      .filter((l) => l.includes(" tree "))
      .map((l) => l.split(/\s+/)[2] as string);

  interface Pair {
    dir: string;
    w: string;
    nativeDst: string;
    oursDst: string;
  }

  /** A work repository `w` and an empty bare `native.git`. */
  const start = (): Pair => {
    const dir = join(root, `u${counter++}`);
    const w = join(dir, "w");
    const nativeDst = join(dir, "native.git");
    git(root, "init", "-q", w);
    git(root, "init", "-q", "--bare", nativeDst);
    git(nativeDst, "config", "receive.autogc", "false");
    return { dir, w, nativeDst, oursDst: join(dir, "ours.git") };
  };

  interface PromisorFixture extends Pair {
    a: string;
    b: string;
    x: string;
    /** New commit on B (point 1) */
    n: ReturnType<typeof commitIn>;
    /** New commit on A (control) */
    n2: ReturnType<typeof commitIn>;
  }

  function promisorFixture(promisorRemote: boolean): PromisorFixture {
    const p = start();
    const r = commitIn(p.w, { "r.txt": "r\n" }, [], 1_700_000_000);
    const a = commitIn(p.w, { "x.txt": "x content\n" }, [], 1_700_000_100);
    const b = commitIn(p.w, { "b.txt": "b\n" }, [a.commit], 1_700_000_200);
    const n = commitIn(p.w, { "n.txt": "n\n" }, [b.commit], 1_700_000_300);
    const n2 = commitIn(p.w, { "n2.txt": "n2\n" }, [a.commit], 1_700_000_400);
    copyLoose(p.w, p.nativeDst, [r.commit, r.tree, ...r.blobs]);
    copyLoose(p.w, p.nativeDst, [a.commit, a.tree]);
    const name = spawnSync(
      "git",
      ["pack-objects", "-q", join(p.nativeDst, "objects", "pack", "pack")],
      {
        cwd: p.w,
        env: testEnv(root),
        input: `${[b.commit, b.tree, ...b.blobs].join("\n")}\n`,
      },
    )
      .stdout.toString()
      .trim();
    writeFileSync(join(p.nativeDst, "objects", "pack", `pack-${name}.promisor`), "");
    git(p.nativeDst, "update-ref", "refs/heads/main", r.commit);
    git(p.nativeDst, "config", "core.repositoryformatversion", "1");
    git(p.nativeDst, "config", "remote.origin.url", join(p.dir, "gone.git"));
    if (promisorRemote) git(p.nativeDst, "config", "remote.origin.promisor", "true");
    cpSync(p.nativeDst, p.oursDst, { recursive: true });
    return { ...p, a: a.commit, b: b.commit, x: a.blobs[0] as string, n, n2 };
  }

  /** A request creating `ref` at `id` per entry, with `pack` (none: an empty pack). */
  const request = (updates: [string, string][], pack: Buffer | undefined, w: string) => {
    const lines = updates.map(([ref, id], i) =>
      pkt(`${ZERO} ${id} ${ref}${i === 0 ? "\0report-status agent=test" : ""}\n`),
    );
    return Buffer.concat([Buffer.from(`${lines.join("")}0000`, "latin1"), pack ?? packOf(w, [])]);
  };

  /** The request fed to native receive-pack and to ours: the two reports and refs agree. */
  async function twin(p: Pair, req: Buffer): Promise<string[]> {
    const native = nativeReceive(p.nativeDst, req);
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
      ours = await oursReceive(daemon.port, p.oursDst.slice(root.length), req);
    } finally {
      await daemon.close();
    }
    expect(ours).toEqual(native.report);
    const refs = (repo: string) => git(repo, "for-each-ref", "--format=%(objectname) %(refname)");
    expect(refs(p.oursDst)).toBe(refs(p.nativeDst));
    expect(asked).toEqual([]);
    return native.report;
  }

  const ACCEPTED = (ref: string) => ["unpack ok", `ok ${ref}`];
  const REFUSED = (ref: string) => ["unpack ok", `ng ${ref} missing necessary objects`];

  for (const promisorRemote of [true, false]) {
    const label = promisorRemote ? "" : ", no promisor remote: refused";
    it(`a ref at a promisor-pack commit with an empty pack (check_connected_promisor)${label}`, async () => {
      const p = promisorFixture(promisorRemote);
      const report = await twin(p, request([["refs/heads/b", p.b]], undefined, p.w));
      expect(report).toEqual(promisorRemote ? ACCEPTED("refs/heads/b") : REFUSED("refs/heads/b"));
    }, 60_000);

    it(`a new commit on a promisor-pack commit (its history not walked)${label}`, async () => {
      const p = promisorFixture(promisorRemote);
      const { n } = p;
      const pack = packOf(p.w, [n.commit, n.tree, ...n.blobs]);
      const report = await twin(p, request([["refs/heads/n", n.commit]], pack, p.w));
      expect(report).toEqual(promisorRemote ? ACCEPTED("refs/heads/n") : REFUSED("refs/heads/n"));
    }, 60_000);
  }

  it("control: the absent blob reached through a commit outside the promisor packs is refused", async () => {
    const p = promisorFixture(true);
    expect(await twin(p, request([["refs/heads/a", p.a]], undefined, p.w))).toEqual(
      REFUSED("refs/heads/a"),
    );
    const { n2 } = p;
    const pack = packOf(p.w, [n2.commit, n2.tree, ...n2.blobs]);
    expect(await twin(p, request([["refs/heads/n2", n2.commit]], pack, p.w))).toEqual(
      REFUSED("refs/heads/n2"),
    );
  }, 60_000);

  /**
   * statewalker/webrun-vcs#844: B (a promisor pack holds it), N2 (on A, whose blob X is
   * absent) and F (its blob left out of the pack), in command order. connected.c's
   * check_connected takes the tips a promisor pack holds one by one and hands rev-list only
   * the first other tip and those after it, so B paints A uninteresting only when it comes
   * after N2. When that combined check fails, receive-pack's set_connectivity_errors checks
   * each command alone: B passes (check_connected_promisor), N2 alone walks A and fails.
   */
  for (const [withF, bFirst, n2Accepted] of [
    [true, true, false],
    [false, true, false],
    [false, false, true],
    [true, false, false],
  ] as const) {
    it(`a promisor-pack tip pushed ${bFirst ? "before" : "after"} a tip on its parent${withF ? " and a failing one" : ""}`, async () => {
      const p = promisorFixture(true);
      const { n2 } = p;
      const f = commitIn(p.w, { "f.txt": "f content\n" }, [], 1_700_000_450);
      const ids = [n2.commit, n2.tree, ...n2.blobs];
      if (withF) ids.push(f.commit, f.tree);
      const b: [string, string] = ["refs/heads/b", p.b];
      const n: [string, string] = ["refs/heads/n2", n2.commit];
      const updates = bFirst ? [b, n] : [n, b];
      if (withF) updates.push(["refs/heads/f", f.commit]);
      const report = await twin(p, request(updates, packOf(p.w, ids), p.w));
      const line = ([ref]: [string, string]) =>
        ref === "refs/heads/b" || (ref === "refs/heads/n2" && n2Accepted)
          ? `ok ${ref}`
          : `ng ${ref} missing necessary objects`;
      expect(report).toEqual(["unpack ok", ...updates.map(line)]);
    }, 60_000);
  }

  /**
   * statewalker/webrun-vcs#844: a hidden ref (`receive.hideRefs`) at H, whose blob is absent.
   * The combined check walks `--exclude-hidden=receive --all` and fails (F lacks its blob);
   * set_connectivity_errors' single checks walk plain `--all`, so N1 on H passes alone.
   */
  it("a single check after a failed combined one counts hidden refs (set_connectivity_errors)", async () => {
    const p = start();
    const h = commitIn(p.w, { "h.txt": "h content\n" }, [], 1_700_000_100);
    const n1 = commitIn(p.w, { "n1.txt": "n1\n" }, [h.commit], 1_700_000_200);
    const f = commitIn(p.w, { "f.txt": "f content\n" }, [], 1_700_000_300);
    copyLoose(p.w, p.nativeDst, [h.commit, h.tree]);
    git(p.nativeDst, "update-ref", "refs/hidden/x", h.commit);
    git(p.nativeDst, "config", "receive.hideRefs", "refs/hidden");
    cpSync(p.nativeDst, p.oursDst, { recursive: true });
    const pack = packOf(p.w, [n1.commit, n1.tree, ...n1.blobs, f.commit, f.tree]);
    const report = await twin(
      p,
      request(
        [
          ["refs/heads/n1", n1.commit],
          ["refs/heads/f", f.commit],
        ],
        pack,
        p.w,
      ),
    );
    expect(report).toEqual([
      ...ACCEPTED("refs/heads/n1"),
      "ng refs/heads/f missing necessary objects",
    ]);
  }, 60_000);

  /**
   * `main` at M; T, dated after M, holds subtree `s` (S), absent and not in M's tree. N
   * (parent M) names S too. No promisor remote: mark_edges_uninteresting alone decides.
   *
   * `between`: M's parent is I, whose parent is T. limit_list pops T (interesting, newest)
   * before M paints it through I, so T stays in its list, uninteresting, and its tree is an
   * edge. Without I, T is M's parent: prepare_revision_walk's handle_commit marks the parsed
   * parents of `--not` refs uninteresting before limit_list runs (the tips are parsed as
   * they are read), so T never enters the list and S is missing, as native git says (the
   * issue's brief expected acceptance there).
   */
  function lateEdgeFixture(between: boolean) {
    const p = start();
    const t = commitIn(p.w, { "s/f.txt": "deep\n", "t.txt": "t\n" }, [], 1_700_000_500);
    const i = between ? commitIn(p.w, { "i.txt": "i\n" }, [t.commit], 1_700_000_050) : t;
    const m = commitIn(p.w, { "m.txt": "m\n" }, [i.commit], 1_700_000_100);
    const n = commitIn(p.w, { "s/f.txt": "deep\n", "n.txt": "n\n" }, [m.commit], 1_700_000_900);
    const s = git(p.w, "rev-parse", `${t.commit}:s`);
    const loose = [t.commit, t.tree, ...t.blobs.slice(1), m.commit, m.tree, ...m.blobs];
    if (between) loose.push(i.commit, i.tree, ...i.blobs);
    copyLoose(p.w, p.nativeDst, loose);
    git(p.nativeDst, "update-ref", "refs/heads/main", m.commit);
    cpSync(p.nativeDst, p.oursDst, { recursive: true });
    const pack = packOf(p.w, [n.commit, n.tree, ...n.blobs.slice(1)]);
    expect(subtrees(p.w, n.tree)).toEqual([s]);
    return { ...p, t: t.commit, n: n.commit, s, pack };
  }

  const pushTAndN = (p: ReturnType<typeof lateEdgeFixture>) =>
    request(
      [
        ["refs/heads/t", p.t],
        ["refs/heads/n", p.n],
      ],
      p.pack,
      p.w,
    );

  it("the tree of a commit found reachable from the refs late is an edge (mark_edges_uninteresting)", async () => {
    const p = lateEdgeFixture(true);
    expect(gitRun(root, p.nativeDst, ["cat-file", "-e", p.s]).status).not.toBe(0);
    expect(await twin(p, pushTAndN(p))).toEqual([...ACCEPTED("refs/heads/t"), "ok refs/heads/n"]);
  }, 60_000);

  it("a ref's parsed parent is uninteresting before limit_list: its tree is no edge", async () => {
    const p = lateEdgeFixture(false);
    // the combined check fails; each command is then checked alone (set_connectivity_errors)
    expect(await twin(p, pushTAndN(p))).toEqual([
      ...ACCEPTED("refs/heads/t"),
      "ng refs/heads/n missing necessary objects",
    ]);
  }, 60_000);

  it("control: without the late commit pushed, the absent subtree is refused", async () => {
    const p = lateEdgeFixture(true);
    expect(await twin(p, request([["refs/heads/n", p.n]], p.pack, p.w))).toEqual(
      REFUSED("refs/heads/n"),
    );
  }, 60_000);
});

/**
 * Ref names that are not UTF-8 over the wire, as native git sends them (statewalker/webrun-vcs#780).
 *
 * Ref names are git bytes: native git creates `refs/heads/caf\351` (latin-1) and advertises,
 * fetches and pushes it byte for byte. Ours carries such a name as `decodeGitPath`'s escape
 * (`caf\udce9`) and must put the same bytes on the wire: advertisements and `ls-refs`
 * answers, `symref` targets, `want-ref`, push commands and report-status. The twins compare,
 * byte for byte, native clients against our git:// and smart-HTTP servers with the same
 * clients against `git daemon` and `git http-backend`, and our client against native
 * servers (daemon, a path, http-backend) with native git doing the same, in both protocol
 * versions; the refs are read as native git lists them (latin-1 stdout) and as the ref
 * directories hold them (names read as buffers). One twin writes a reftable destination,
 * read back by a git 2.45+ (`$GIT3`, else the git on PATH when recent enough).
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitFilesBackend, openGitLinkedWorktrees } from "@statewalker/vcs-store-files";
import {
  createBasePathResolver,
  createDefaultTransports,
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
import { Git, servedRepositoryOf } from "../src/index.js";
import { nativeIs25x } from "./hooks-native-support.js";
import { type LoopbackServer, serveOnLoopback } from "./http-loopback-support.js";
import { daemonOpener, startTcpServer, writeNativeScripts } from "./native-connect-support.js";
import {
  nativeGitAvailable,
  nativeGitHttpBackend,
  noMaintenance,
} from "./native-git-http-backend.js";
import { gitOut, gitRun, putFile, testEnv } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

/** The system's git, which speaks HTTP (a git built without curl does not). */
const SYSTEM_PATH = "/usr/bin:/bin";
const systemGitHasHttp =
  spawnSync("git", ["remote-https", "x", "y"], { env: { PATH: SYSTEM_PATH } }).error ===
    undefined && existsSync("/usr/lib/git-core/git-remote-https");
const describeHttp = systemGitHasHttp ? describe : describe.skip;

/** A git that reads reftable repositories (2.45+): `$GIT3`, else the git on PATH. */
const reftableGit = (() => {
  for (const candidate of [process.env.GIT3, "git"]) {
    if (!candidate) continue;
    const r = spawnSync(candidate, ["--version"], { encoding: "utf8" });
    const m = /git version (\d+)\.(\d+)/.exec(r.stdout ?? "");
    if (m && (Number(m[1]) > 2 || Number(m[2]) >= 45)) return candidate;
  }
  return undefined;
})();

/** `refs/heads/caf\351` and `refs/tags/v\351`, as latin-1 text and as our escapes. */
const BRANCH = "caf\xe9";
const TAG = "v\xe9";
const ANNOTATED = "t\xe9";
const ours = (latin1: string) =>
  latin1.replace(/[\x80-\xff]/g, (c) => String.fromCharCode(0xdc00 + c.charCodeAt(0)));

let root: string;
let srv: string;
let counter = 0;
const git = (cwd: string, ...args: string[]) => gitOut(root, cwd, args);

/**
 * `arg` as a shell word giving its latin-1 bytes: Node passes argv as UTF-8, so a byte above
 * 0x7f reaches git only through `printf` (as t/ writes `"$(printf 'caf\\351')"`).
 */
function shWord(arg: string): string {
  let octal = "";
  for (const c of arg) octal += `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}`;
  return `"$(printf '${octal}')"`;
}

/** Native git run with latin-1 arguments (bytes), stdout and stderr as latin-1 text. */
function nativeGit(
  cwd: string,
  args: string[],
  extra: Record<string, string> = {},
  bin = "git",
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const script = [shWord(bin), ...args.map(shWord)].join(" ");
    const child = spawn("sh", ["-c", script], { cwd, env: testEnv(root, extra) });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("latin1");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("latin1");
    });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

/**
 * A repository's refs as native git lists them (latin-1: one character per byte), plus the
 * bytes of its ref storage: `packed-refs` and every loose ref file's name, read as buffers.
 */
function refsOf(repo: string) {
  const gitDir = existsSync(join(repo, ".git")) ? join(repo, ".git") : repo;
  const loose: string[] = [];
  const walk = (dir: Buffer, rel: string) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir, { encoding: "buffer" })) {
      const path = Buffer.concat([dir, Buffer.from("/"), name]);
      const relName = `${rel}/${name.toString("latin1")}`;
      if (readdirSafe(path)) walk(path, relName);
      else loose.push(relName);
    }
  };
  walk(Buffer.from(join(gitDir, "refs")), "refs");
  const packed = join(gitDir, "packed-refs");
  return {
    refs: git(repo, "for-each-ref", "--format=%(refname) %(objectname) %(symref)"),
    loose: loose.sort(),
    packed: existsSync(packed) ? readFileSync(packed, "latin1") : "",
  };
}

/**
 * The refs a push left, as stored: native git's listing plus every name the ref storage
 * holds, loose or packed. Our files store commits a batch of several refs through
 * packed-refs where git 2.5x writes them loose (CLAUDE.md, "Receive limits"), so push twins
 * compare the names' bytes, not where they are kept.
 */
function pushedRefsOf(repo: string) {
  const { refs, loose, packed } = refsOf(repo);
  const names = new Set(loose);
  for (const line of packed.split("\n")) {
    const m = /^[0-9a-f]+ (refs\/.*)$/.exec(line);
    if (m) names.add(m[1]);
  }
  return { refs, stored: [...names].sort() };
}

function readdirSafe(path: Buffer): boolean {
  try {
    readdirSync(path);
    return true;
  } catch {
    return false;
  }
}

/** native fsck of a repository: clean. */
function fsckClean(repo: string): void {
  const r = gitRun(root, repo, ["fsck", "--strict", "--no-progress", "--no-dangling"]);
  expect(r.status, r.stdout + r.stderr).toBe(0);
}

/** Our Git over the repository `dir` (below `root`), through its linked worktrees. */
async function openLinked(dir: string): Promise<Git> {
  const files = createNodeFilesApi({ rootDir: root });
  const rel = dir.slice(root.length + 1);
  const bare = !existsSync(join(dir, ".git"));
  const gitDir = bare ? rel : `${rel}/.git`;
  const environment = createNodeGitHostEnvironment({
    env: testEnv(root),
    hookRunner: createNodeHookRunner({
      env: testEnv(root),
      compatibility: nativeIs25x ? "2.56" : "2.43",
    }),
  });
  const { history } = await createGitFilesBackend({ files, gitDir, environment });
  const worktrees = await openGitLinkedWorktrees({ files, gitDir, history, environment });
  return Git.fromWorktreeAdmin(await worktrees.openAdmin());
}

/** A fresh copy of the served source, `name` below srv. */
function copySource(name: string): string {
  const dir = join(srv, name);
  git(root, "clone", "-q", "--bare", "--no-local", join(srv, "src.git"), dir);
  git(dir, "config", "http.receivepack", "true");
  noMaintenance(dir);
  return dir;
}

/** A fresh empty repository below root. */
function emptyRepo(name: string, version: string, args: string[] = []): string {
  const dir = join(root, `${name}-${counter++}`);
  git(root, "init", "-q", "-b", "main", ...args, dir);
  git(dir, "config", "protocol.version", version);
  noMaintenance(dir);
  return dir;
}

describeGit("ref names that are not UTF-8, over the wire", () => {
  let scripts: ReturnType<typeof writeNativeScripts>;
  let host: Git;
  let ourDaemon: { port: number; close(): Promise<void> };
  let ourHttp: LoopbackServer;
  let nativeHttp: { server: LoopbackServer; close(): Promise<void> };
  const ourUrl = (path: string) => `git://127.0.0.1:${ourDaemon.port}/${path}`;
  const daemonUrl = (path: string) => `git://localhost/${path}`;
  const proxy = () => ({ GIT_PROXY_COMMAND: scripts.proxy });

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "non-utf8-refs-wire-"));
    srv = join(root, "srv");
    mkdirSync(srv);
    scripts = writeNativeScripts(root, srv);
    const work = join(root, "work");
    git(root, "init", "-q", "-b", "main", work);
    for (let n = 1; n <= 3; n++) {
      putFile(work, "f.txt", `${n}\n`);
      git(work, "add", "-A");
      git(work, "commit", "-qm", `c${n}`);
    }
    // native git's own bytes: names created through sh, as t/ creates them
    const sh = (script: string) =>
      expect(spawnSync("sh", ["-c", script], { cwd: work, env: testEnv(root) }).status).toBe(0);
    sh(`git branch "$(printf 'caf\\351')" HEAD~1`);
    sh(`git tag "$(printf 'v\\351')" HEAD~2`);
    sh(`git tag -a -m annotated "$(printf 't\\351')" HEAD~1`);
    git(root, "clone", "-q", "--bare", "--no-local", work, join(srv, "src.git"));
    const src = join(srv, "src.git");
    git(src, "config", "http.receivepack", "true");
    git(src, "config", "uploadpack.allowRefInWant", "true");
    noMaintenance(src);
    // HEAD names the non-UTF-8 branch: the `symref` capability and ls-refs' symref-target
    git(root, "clone", "-q", "--bare", "--no-local", work, join(srv, "headed.git"));
    const headed = await nativeGit(join(srv, "headed.git"), [
      "symbolic-ref",
      "HEAD",
      `refs/heads/${BRANCH}`,
    ]);
    expect(headed.status, headed.stderr).toBe(0);
    noMaintenance(join(srv, "headed.git"));

    git(root, "init", "-q", join(srv, "host"));
    host = await openLinked(join(srv, "host"));
    const opener = async (gitDir: string, push: boolean) => {
      const opened = await openLocalRemote(host.workingCopy, `../..${gitDir}`).catch(
        () => undefined,
      );
      if (!opened) return undefined;
      return servedRepositoryOf(
        opened,
        push ? { hooks: remoteHookSession(host.workingCopy, opened) } : {},
      );
    };
    ourDaemon = await startTcpServer((duplex) =>
      serveGitConnection({
        duplex,
        enableReceivePack: true,
        resolveRepository: createBasePathResolver({
          files: createNodeFilesApi({ rootDir: root }),
          basePath: "/srv",
          exportAll: true,
          openRepository: (gitDir) => opener(gitDir, true),
        }),
      }),
    );
    ourHttp = await serveOnLoopback(
      createServedFetchHandler({
        resolveRepository: createBasePathResolver({
          files: createNodeFilesApi({ rootDir: srv }),
          exportAll: true,
          openRepository: async (gitDir) => {
            const opened = await openLocalRemote(host.workingCopy, `..${gitDir}`).catch(
              () => undefined,
            );
            return opened
              ? servedRepositoryOf(opened, { hooks: remoteHookSession(host.workingCopy, opened) })
              : undefined;
          },
        }),
      }),
    );
    const backend = nativeGitHttpBackend(srv, root);
    const server = await serveOnLoopback((request) => backend.fetch(request));
    nativeHttp = {
      server,
      close: async () => {
        await server.close();
        backend.close();
      },
    };
  });

  afterAll(async () => {
    await ourDaemon?.close();
    await ourHttp?.close();
    await nativeHttp?.close();
    if (root) await removeTempDir(root);
  }, CLEANUP_TIMEOUT);

  it("the source holds the latin-1 names (native git's bytes)", () => {
    const { refs, loose, packed } = refsOf(join(root, "work"));
    expect(refs).toContain(`refs/heads/${BRANCH} `);
    expect(refs).toContain(`refs/tags/${TAG} `);
    expect(loose).toContain(`refs/heads/${BRANCH}`);
    expect(packed).toBe("");
  });

  for (const version of ["0", "2"] as const) {
    const c = ["-c", `protocol.version=${version}`];

    describe(`native clients against our servers (v${version})`, () => {
      it("ls-remote over git:// lists the bytes git daemon lists", async () => {
        for (const repo of ["src.git", "headed.git"]) {
          const a = await nativeGit(root, [...c, "ls-remote", "--symref", ourUrl(repo)]);
          const b = await nativeGit(
            root,
            [...c, "ls-remote", "--symref", daemonUrl(repo)],
            proxy(),
          );
          expect(a.status, a.stderr).toBe(0);
          expect(a.stdout).toBe(b.stdout);
          expect(a.stdout).toContain(`\trefs/heads/${BRANCH}\n`);
          expect(a.stdout).toContain(`\trefs/tags/${ANNOTATED}^{}\n`);
        }
        expect(
          (await nativeGit(root, [...c, "ls-remote", "--symref", ourUrl("headed.git")])).stdout,
        ).toContain(`ref: refs/heads/${BRANCH}\tHEAD\n`);
      });

      it("clone and fetch over git:// write the refs git daemon's give", async () => {
        const mine = join(root, `nc-ours-${counter}`);
        const theirs = join(root, `nc-native-${counter++}`);
        const a = await nativeGit(root, [...c, "clone", "-q", "--mirror", ourUrl("src.git"), mine]);
        const b = await nativeGit(
          root,
          [...c, "clone", "-q", "--mirror", daemonUrl("src.git"), theirs],
          proxy(),
        );
        expect(a.status, a.stderr).toBe(0);
        expect(b.status, b.stderr).toBe(0);
        expect(refsOf(mine)).toEqual(refsOf(theirs));
        expect(refsOf(mine).refs).toContain(`refs/heads/${BRANCH} `);
        fsckClean(mine);
        // a fetch of a refspec naming the bytes, into a repository without them
        const fa = emptyRepo("nf-ours", version);
        const fb = emptyRepo("nf-native", version);
        const spec = `refs/heads/${BRANCH}:refs/remotes/o/${BRANCH}`;
        const ra = await nativeGit(fa, [
          "fetch",
          "-q",
          ourUrl("src.git"),
          spec,
          `refs/tags/${TAG}:refs/tags/${TAG}`,
        ]);
        const rb = await nativeGit(
          fb,
          ["fetch", "-q", daemonUrl("src.git"), spec, `refs/tags/${TAG}:refs/tags/${TAG}`],
          proxy(),
        );
        expect(ra.status, ra.stderr).toBe(0);
        expect(rb.status, rb.stderr).toBe(0);
        expect(refsOf(fa)).toEqual(refsOf(fb));
        expect(refsOf(fa).loose).toContain(`refs/remotes/o/${BRANCH}`);
      });

      it("push over git:// creates, updates and deletes the names as git daemon's receive-pack", async () => {
        const n = counter++;
        const mine = copySource(`push-ours-${n}.git`);
        const theirs = copySource(`push-native-${n}.git`);
        const local = join(root, `push-work-${n}`);
        git(root, "clone", "-q", "--no-local", join(srv, "src.git"), local);
        const refspecs = [
          `main:refs/heads/n${"\xe9"}w`,
          `+main:refs/heads/${BRANCH}`,
          `:refs/tags/${TAG}`,
          `main:refs/tags/w${"\xe9"}`,
        ];
        const a = await nativeGit(local, [
          ...c,
          "push",
          "--porcelain",
          ourUrl(mine.slice(srv.length + 1)),
          ...refspecs,
        ]);
        const b = await nativeGit(
          local,
          [...c, "push", "--porcelain", daemonUrl(theirs.slice(srv.length + 1)), ...refspecs],
          proxy(),
        );
        expect(a.status, a.stderr).toBe(0);
        expect(b.status, b.stderr).toBe(0);
        const toLine = (out: string) => out.replace(/^To .*\n/, "To <url>\n");
        expect(toLine(a.stdout)).toBe(toLine(b.stdout));
        expect(pushedRefsOf(mine)).toEqual(pushedRefsOf(theirs));
        expect(pushedRefsOf(mine).stored).toContain(`refs/heads/n${"\xe9"}w`);
        fsckClean(mine);
      });
    });

    describeHttp(`native clients against our smart-HTTP server (v${version})`, () => {
      const env = { PATH: SYSTEM_PATH };
      it("ls-remote, clone and push as against http-backend", async () => {
        const ourBase = ourHttp.baseUrl;
        const nativeBase = nativeHttp.server.baseUrl;
        const a = await nativeGit(
          root,
          [...c, "ls-remote", "--symref", `${ourBase}/headed.git`],
          env,
        );
        const b = await nativeGit(
          root,
          [...c, "ls-remote", "--symref", `${nativeBase}/headed.git`],
          env,
        );
        expect(a.status, a.stderr).toBe(0);
        expect(a.stdout).toBe(b.stdout);
        expect(a.stdout).toContain(`\trefs/heads/${BRANCH}\n`);

        const mine = join(root, `hc-ours-${counter}`);
        const theirs = join(root, `hc-native-${counter++}`);
        const ca = await nativeGit(
          root,
          [...c, "clone", "-q", "--mirror", `${ourBase}/src.git`, mine],
          env,
        );
        const cb = await nativeGit(
          root,
          [...c, "clone", "-q", "--mirror", `${nativeBase}/src.git`, theirs],
          env,
        );
        expect(ca.status, ca.stderr).toBe(0);
        expect(cb.status, cb.stderr).toBe(0);
        expect(refsOf(mine)).toEqual(refsOf(theirs));

        const n = counter++;
        const pushOurs = copySource(`hpush-ours-${n}.git`);
        const pushNative = copySource(`hpush-native-${n}.git`);
        const local = join(root, `hpush-work-${n}`);
        git(root, "clone", "-q", "--no-local", join(srv, "src.git"), local);
        const refspecs = [`main:refs/heads/h${"\xe9"}`, `:refs/heads/${BRANCH}`];
        const pa = await nativeGit(
          local,
          [...c, "push", "-q", `${ourBase}/${pushOurs.slice(srv.length + 1)}`, ...refspecs],
          env,
        );
        const pb = await nativeGit(
          local,
          [...c, "push", "-q", `${nativeBase}/${pushNative.slice(srv.length + 1)}`, ...refspecs],
          env,
        );
        expect(pa.status, pa.stderr).toBe(0);
        expect(pb.status, pb.stderr).toBe(0);
        expect(pushedRefsOf(pushOurs)).toEqual(pushedRefsOf(pushNative));
        expect(pushedRefsOf(pushOurs).stored).toContain(`refs/heads/h${"\xe9"}`);
      });
    });

    describe(`our client against native servers (v${version})`, () => {
      for (const via of ["daemon", "path", "http"] as const) {
        const url = (repo: string) =>
          via === "daemon"
            ? daemonUrl(repo)
            : via === "path"
              ? join(srv, repo)
              : `${nativeHttp.server.baseUrl}/${repo}`;
        const transports = () =>
          via === "daemon"
            ? createDefaultTransports({ openSocket: daemonOpener(root, srv) })
            : undefined;
        const nativeEnv = () => (via === "http" ? { PATH: SYSTEM_PATH } : proxy());
        const itVia = via === "http" && !systemGitHasHttp ? it.skip : it;

        itVia(`ls-remote (${via}) lists the names native ls-remote lists`, async () => {
          const repo = emptyRepo("ol", version);
          const g = await openLinked(repo);
          const ls = g.lsRemote().setRemote(url("headed.git"));
          const t = transports();
          if (t) ls.setTransports(t);
          const result = await ls.call();
          const native = await nativeGit(repo, ["ls-remote", url("headed.git")], nativeEnv());
          expect(native.status, native.stderr).toBe(0);
          const nativeRefs = native.stdout
            .split("\n")
            .filter((l) => l && !l.endsWith("\tHEAD") && !l.endsWith("^{}"))
            .map((l) => l.split("\t")[1]);
          expect(result.refs.map((r) => r.name)).toEqual(nativeRefs.map(ours));
          expect(result.defaultBranch).toBe(ours(BRANCH));
        });

        itVia(`clone and fetch (${via}) write the refs native git writes`, async () => {
          const mine = emptyRepo("oc-ours", version);
          const theirs = join(root, `oc-native-${counter++}`);
          const r = await nativeGit(
            root,
            [...c, "clone", "-q", url("headed.git"), theirs],
            nativeEnv(),
          );
          expect(r.status, r.stderr).toBe(0);
          const g = await openLinked(mine);
          const clone = g.clone().setURI(url("headed.git"));
          const t = transports();
          if (t) clone.setTransports(t);
          await clone.call();
          git(theirs, "config", "protocol.version", version);
          noMaintenance(theirs);
          // the same configuration but for the remote's URL, which differs for the daemon
          expect(refsOf(mine)).toEqual(refsOf(theirs));
          expect(refsOf(mine).refs).toContain(`refs/remotes/origin/${BRANCH} `);
          expect(git(mine, "symbolic-ref", "HEAD")).toBe(`refs/heads/${BRANCH}\n`);
          fsckClean(mine);

          const fa = emptyRepo("of-ours", version);
          const fb = emptyRepo("of-native", version);
          const spec = `refs/heads/${BRANCH}:refs/remotes/o/${BRANCH}`;
          const tagSpec = `refs/tags/${ANNOTATED}:refs/tags/${ANNOTATED}`;
          const nf = await nativeGit(
            fb,
            ["fetch", "-q", url("src.git"), spec, tagSpec],
            nativeEnv(),
          );
          expect(nf.status, nf.stderr).toBe(0);
          const gf = await openLinked(fa);
          const fetch = gf.fetch().setRemote(url("src.git")).setRefSpecs(ours(spec), ours(tagSpec));
          if (t) fetch.setTransports(transports() ?? t);
          await fetch.call();
          expect(refsOf(fa)).toEqual(refsOf(fb));
          expect(refsOf(fa).loose).toContain(`refs/tags/${ANNOTATED}`);
        });

        itVia(`push (${via}) writes the names native git's push writes`, async () => {
          const n = counter++;
          const mine = copySource(`op-ours-${n}.git`);
          const theirs = copySource(`op-native-${n}.git`);
          const local = emptyRepo("op-work", version);
          git(local, "fetch", "-q", "--update-head-ok", join(srv, "src.git"), "+refs/*:refs/*");
          git(local, "checkout", "-q", "main");
          putFile(local, "p.txt", "p\n");
          git(local, "add", "-A");
          git(local, "commit", "-qm", "p");
          const refspecs = [
            `main:refs/heads/n${"\xe9"}w`,
            `+main:refs/heads/${BRANCH}`,
            `:refs/tags/${TAG}`,
          ];
          const target = (d: string) => url(d.slice(srv.length + 1));
          const nb = await nativeGit(
            local,
            ["push", "-q", target(theirs), ...refspecs],
            nativeEnv(),
          );
          expect(nb.status, nb.stderr).toBe(0);
          const g = await openLinked(local);
          const push = g.push().setRemote(target(mine));
          const t = transports();
          if (t) push.setTransports(t);
          for (const spec of refspecs) push.add(ours(spec));
          await push.call();
          expect(pushedRefsOf(mine)).toEqual(pushedRefsOf(theirs));
          expect(pushedRefsOf(mine).stored).toContain(`refs/heads/n${"\xe9"}w`);
          fsckClean(mine);
        });
      }
    });
  }

  (reftableGit ? describe : describe.skip)("reftable ref storage keeps the names", () => {
    // the repositories here are bare: a git 3.0 build defaults to `safe.bareRepository=explicit`,
    // so native git is given the repository through GIT_DIR
    const rgit = (cwd: string, ...args: string[]) => {
      const env = testEnv(root, cwd === root ? {} : { GIT_DIR: cwd });
      const r = spawnSync(reftableGit ?? "git", args, { cwd, env });
      expect(r.status, r.stderr?.toString()).toBe(0);
      return r.stdout.toString("latin1");
    };
    const list = (repo: string) =>
      rgit(repo, "for-each-ref", "--format=%(refname) %(objectname) %(symref)");

    for (const version of ["0", "2"] as const) {
      it(`our clone (daemon, v${version}) into a reftable repository`, async () => {
        const mine = join(root, `rt-ours-${counter}`);
        const theirs = join(root, `rt-native-${counter++}`);
        for (const d of [mine, theirs]) {
          // SHA-1 as the source (git master's breaking-changes default is SHA-256)
          rgit(
            root,
            "init",
            "-q",
            "--bare",
            "-b",
            "main",
            "--ref-format=reftable",
            "--object-format=sha1",
            d,
          );
          rgit(d, "config", "protocol.version", version);
        }
        const r = spawnSync(
          reftableGit ?? "git",
          [
            "-c",
            `protocol.version=${version}`,
            "fetch",
            "-q",
            daemonUrl("src.git"),
            "+refs/*:refs/*",
          ],
          { cwd: theirs, env: testEnv(root, { ...proxy(), GIT_DIR: theirs }) },
        );
        expect(r.status, r.stderr.toString()).toBe(0);
        const g = await openLinked(mine);
        await g
          .fetch()
          .setRemote(daemonUrl("src.git"))
          .setRefSpecs("+refs/*:refs/*")
          .setTransports(createDefaultTransports({ openSocket: daemonOpener(root, srv) }))
          .call();
        expect(list(mine)).toBe(list(theirs));
        expect(list(mine)).toContain(`refs/heads/${BRANCH} `);
      });
    }

    it("a native push to our git:// server over a reftable repository", async () => {
      const n = counter++;
      const pushOurs = join(srv, `rtp-ours-${n}.git`);
      const pushNative = join(srv, `rtp-native-${n}.git`);
      for (const d of [pushOurs, pushNative]) {
        rgit(
          root,
          "init",
          "-q",
          "--bare",
          "-b",
          "main",
          "--ref-format=reftable",
          "--object-format=sha1",
          d,
        );
        rgit(d, "config", "maintenance.auto", "false");
        rgit(d, "config", "gc.auto", "0");
      }
      const local = join(root, `rtp-work-${n}`);
      git(root, "clone", "-q", "--no-local", join(srv, "src.git"), local);
      const refspecs = ["main", `main:refs/heads/${BRANCH}`, `refs/tags/${TAG}:refs/tags/${TAG}`];
      const a = await nativeGit(local, [
        "push",
        "-q",
        ourUrl(pushOurs.slice(srv.length + 1)),
        ...refspecs,
      ]);
      // git daemon must read the reftable repository: the reftable-capable git serves it
      const daemonPath = reftableGit?.includes("/")
        ? `${reftableGit.slice(0, reftableGit.lastIndexOf("/"))}:${process.env.PATH ?? ""}`
        : (process.env.PATH ?? "");
      const b = await nativeGit(
        local,
        ["push", "-q", daemonUrl(pushNative.slice(srv.length + 1)), ...refspecs],
        { ...proxy(), PATH: daemonPath },
      );
      expect(a.status, a.stderr).toBe(0);
      expect(b.status, b.stderr).toBe(0);
      expect(list(pushOurs)).toBe(list(pushNative));
      expect(list(pushOurs)).toContain(`refs/heads/${BRANCH} `);
    });
  });
});

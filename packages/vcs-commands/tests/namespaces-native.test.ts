/**
 * Ref namespaces (`GIT_NAMESPACE`, `git --namespace`) on the serving side, against native git
 * (2.43 and 2.5x): t5509-fetch-push-namespaces.sh.
 *
 * Each scenario runs the same native client twice: against native upload-pack/receive-pack
 * in a namespace (`ext::git --namespace=<ns> %s <dir>`, as t5509's remotes) and against our
 * git:// server serving a copy of the repository with `settings.namespace`. git decides what
 * the client sees (ls-remote, clone, fetch) and what lands in the served repository.
 */
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  createBasePathResolver,
  createServedFetchHandler,
  type GitServeOptions,
  serveGitConnection,
} from "@statewalker/vcs-transport";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
  createNodeHookRunner,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { openLocalRemote, remoteHookSession } from "../src/commands/local-transport.js";
import { type Git, servedRepositoryOf } from "../src/index.js";
import { type LoopbackServer, serveOnLoopback } from "./http-loopback-support.js";
import { openOurs } from "./merge-native-helpers.js";
import { gitAsync, startTcpServer } from "./native-connect-support.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { gitOut, gitRun, testEnv } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

let root: string;
let srv: string;
let original: string;
let port: number;
let closeServer: () => Promise<void>;
let http: LoopbackServer;
let counter = 0;
let commit0: string;
let commit1: string;
const git = (cwd: string, ...args: string[]) => gitOut(root, cwd, args);
const EXT = ["-c", "protocol.ext.allow=always"];

/**
 * Whether native git is 2.45 or later: before, receive-pack and upload-pack matched hidden
 * ref patterns against the full names of packed refs (the namespace's prefix unstripped),
 * which t5509's `pack-refs --all` cases check; ours follows 2.45+
 */
function nativeIs245(): boolean {
  const m = /git version (\d+)\.(\d+)/.exec(gitOut(tmpdir(), tmpdir(), ["--version"]));
  return m ? Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 45) : false;
}

/** Whether native git is 2.50 or later (else 2.43): the hook runner's compatibility. */
function nativeIs25x(): boolean {
  const m = /git version (\d+)\.(\d+)/.exec(gitOut(tmpdir(), tmpdir(), ["--version"]));
  return m ? Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 50) : false;
}

type Side = "native" | "ours" | "http";

/** One served repository, once per server: native git's copy, ours over git:// and HTTP. */
type Twin = Record<Side, string>;

/** Copies of the repository at `dir` in `srv`, one for each server. */
function twin(dir: string): Twin {
  const name = `${basename(dir)}-${counter++}`;
  const copy = (side: Side) => {
    const at = join(srv, `${name}-${side}`);
    cpSync(dir, at, { recursive: true });
    return at;
  };
  return { native: copy("native"), ours: copy("ours"), http: copy("http") };
}

/**
 * The URL of the repository in namespace `ns` (none when undefined): native git's `ext::`
 * remote (t5509's `pushee-namespaced`), or our git:// server, which reads the namespace from
 * the path's first segment (`-` for none)
 */
function urlOf(dir: string, ns: string | undefined, side: Side): string {
  if (side === "native") {
    return ns === undefined ? dir : `ext::git --namespace=${ns} %s ${dir}`;
  }
  if (side === "http") return `${http.baseUrl}/${ns ?? "-"}/${basename(dir)}`;
  return `git://127.0.0.1:${port}/${ns ?? "-"}/${basename(dir)}`;
}

/**
 * Runs native git against each server of `pair` (`run` gets the side's served directory and
 * name); `http` adds our smart-HTTP server (otherwise its result is native's)
 */
async function bothSides<T>(
  pair: Twin,
  run: (dir: string, side: Side) => Promise<T>,
  overHttp = false,
): Promise<Record<Side, T>> {
  const native = await run(pair.native, "native");
  const ours = await run(pair.ours, "ours");
  return { native, ours, http: overHttp ? await run(pair.http, "http") : native };
}

/** The refs of the repository at `dir`, as `git for-each-ref` lists them. */
function refsOf(dir: string): string {
  return git(dir, "for-each-ref", "--format=%(objectname) %(objecttype)\t%(refname)");
}

/** A bare repository holding `original`'s commits as t5509's pushee has them after its pushes. */
function pushedPushee(): string {
  const dir = join(root, `pushee-${counter++}`);
  git(root, "init", "-q", "--bare", "-b", "main", dir);
  // a local push starts receive-pack with local_repo_env cleared (GIT_CONFIG_COUNT too), so
  // its detached auto maintenance would change objects/ while twin() copies the repository
  for (const [key, value] of [
    ["receive.autogc", "false"],
    ["maintenance.auto", "false"],
    ["gc.auto", "0"],
  ]) {
    git(dir, "config", key, value);
  }
  git(original, "push", "-q", dir, "main:refs/namespaces/namespace/refs/heads/main");
  git(original, "push", "-q", dir, "refs/tags/*:refs/namespaces/namespace/refs/tags/*");
  return dir;
}

describeGit("ref namespaces against native git (t5509)", () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "namespaces-native-"));
    srv = join(root, "srv");
    mkdirSync(srv);
    original = join(root, "original");
    git(root, "init", "-q", "-b", "main", original);
    for (const n of ["0", "1"]) {
      writeFileSync(join(original, "count"), `${n}\n`);
      git(original, "add", "count");
      git(original, "commit", "-q", "-m", n);
      git(original, "tag", n);
    }
    commit0 = git(original, "rev-parse", "HEAD^").trim();
    commit1 = git(original, "rev-parse", "HEAD").trim();

    const env = testEnv(root);
    git(srv, "init", "-q", "-b", "main", "host");
    const host: Git = await openOurs(srv, createNodeGitHostEnvironment({ env }), undefined, "host");
    const base = createBasePathResolver({
      files: createNodeFilesApi({ rootDir: srv }),
      exportAll: true,
      openRepository: async (gitDir) => {
        const opened = await openLocalRemote(host.workingCopy, `..${gitDir}`).catch(
          () => undefined,
        );
        if (!opened) return undefined;
        return servedRepositoryOf(opened, { hooks: remoteHookSession(host.workingCopy, opened) });
      },
    });
    // `/<ns>/<repo>`: the namespace the resolver serves the repository in (`-`: none)
    const resolveRepository: GitServeOptions["resolveRepository"] = async (path, request) => {
      const [, ns, repo] = path.split("/");
      const served = await base(`/${repo}`, request);
      if (!served || ns === "-" || ns === undefined) return served;
      return { ...served, settings: { ...served.settings, namespace: ns } };
    };
    http = await serveOnLoopback(
      createServedFetchHandler({ resolveRepository, enableReceivePack: true }),
    );
    const server = await startTcpServer((duplex) =>
      serveGitConnection({ duplex, resolveRepository, enableReceivePack: true }),
    );
    port = server.port;
    closeServer = server.close;
  });

  afterAll(async () => {
    await closeServer?.();
    await http?.close();
    if (root) await removeTempDir(root);
  }, CLEANUP_TIMEOUT);

  it('t5509-fetch-push-namespaces.sh: "pushing into a repository using a ref namespace"', async () => {
    const empty = join(root, `empty-${counter++}`);
    git(root, "init", "-q", "--bare", "-b", "main", empty);
    const pair = twin(empty);
    const runs = await bothSides(
      pair,
      async (dir, side) => {
        const url = urlOf(dir, "namespace", side);
        const out: string[] = [];
        const push = await gitAsync(root, original, [...EXT, "push", url, "main"]);
        out.push(`push ${push.status}`);
        for (const version of ["0", "2"]) {
          const ls = await gitAsync(root, original, [
            ...EXT,
            "-c",
            `protocol.version=${version}`,
            "ls-remote",
            url,
          ]);
          out.push(ls.stdout);
        }
        const tags = await gitAsync(root, original, [...EXT, "push", url, "--tags"]);
        out.push(`push --tags ${tags.status}`);
        for (const version of ["0", "2"]) {
          for (const ns of ["namespace", "garbage", undefined]) {
            const ls = await gitAsync(root, original, [
              ...EXT,
              "-c",
              `protocol.version=${version}`,
              "ls-remote",
              urlOf(dir, ns, side),
            ]);
            out.push(`${ns}: ${ls.status}\n${ls.stdout}`);
          }
        }
        return { out, refs: refsOf(dir) };
      },
      true,
    );
    expect(runs.ours).toEqual(runs.native);
    expect(runs.http).toEqual(runs.native);
    // t5509's expectations, to make sure the twins test something
    expect(runs.native.out[1]).toBe(`${commit1}\trefs/heads/main\n`);
    expect(runs.native.refs).toBe(
      [
        `${commit1} commit\trefs/namespaces/namespace/refs/heads/main`,
        `${commit0} commit\trefs/namespaces/namespace/refs/tags/0`,
        `${commit1} commit\trefs/namespaces/namespace/refs/tags/1`,
        "",
      ].join("\n"),
    );
  });

  it('t5509-fetch-push-namespaces.sh: "pulling from a repository using a ref namespace"', async () => {
    const pair = twin(pushedPushee());
    const runs = await bothSides(pair, async (dir, side) => {
      const out: string[] = [];
      for (const version of ["0", "2"]) {
        const puller = join(root, `puller-${counter++}`);
        git(root, "init", "-q", "-b", "main", puller);
        const url = urlOf(dir, "namespace", side);
        git(puller, "remote", "add", "pushee-namespaced", url);
        const r = await gitAsync(root, puller, [
          ...EXT,
          "-c",
          `protocol.version=${version}`,
          "fetch",
          "-q",
          "pushee-namespaced",
        ]);
        out.push(`${r.status}\n${refsOf(puller)}`);
      }
      return out;
    });
    expect(runs.ours).toEqual(runs.native);
    expect(runs.native[0]).toContain(`${commit1} commit\trefs/remotes/pushee-namespaced/main`);
  });

  /** ls-remote of the namespace with `hideRefs` set in the served repository, v0 and v2. */
  async function lsRemoteHidden(hideRefs: string, packRefs = false) {
    const compare = !packRefs || nativeIs245();
    const pair = twin(pushedPushee());
    for (const dir of [pair.native, pair.ours]) {
      if (packRefs) git(dir, "pack-refs", "--all");
      git(dir, "config", "transfer.hideRefs", hideRefs);
    }
    const runs = await bothSides(pair, async (dir, side) => {
      const out: string[] = [];
      for (const version of ["0", "2"]) {
        const ls = await gitAsync(root, original, [
          ...EXT,
          "-c",
          `protocol.version=${version}`,
          "ls-remote",
          urlOf(dir, "namespace", side),
        ]);
        out.push(`${ls.status}\n${ls.stdout}`);
      }
      return out;
    });
    if (compare) expect(runs.ours).toEqual(runs.native);
    return runs;
  }

  it('t5509-fetch-push-namespaces.sh: "hide namespaced refs with transfer.hideRefs"', async () => {
    const { native } = await lsRemoteHidden("refs/tags");
    expect(native[0]).toBe(`0\n${commit1}\trefs/heads/main\n`);
  });

  it('t5509-fetch-push-namespaces.sh: "check that transfer.hideRefs does not match unstripped refs"', async () => {
    const { ours } = await lsRemoteHidden("refs/namespaces/namespace/refs/tags", true);
    expect(ours[0]).toContain("refs/tags/1");
    expect(ours[1]).toContain("refs/tags/1");
  });

  it('t5509-fetch-push-namespaces.sh: "hide full refs with transfer.hideRefs"', async () => {
    const { native } = await lsRemoteHidden("^refs/namespaces/namespace/refs/tags");
    expect(native[0]).toBe(`0\n${commit1}\trefs/heads/main\n`);
  });

  /** A push of `main` into the namespace with `hideRefs` set in the served repository. */
  async function pushHidden(hideRefs: string, prepare?: (dir: string) => void) {
    const pair = twin(pushedPushee());
    for (const dir of [pair.native, pair.ours]) {
      prepare?.(dir);
      git(dir, "config", "transfer.hideRefs", hideRefs);
    }
    const runs = await bothSides(pair, async (dir, side) => {
      const trace = join(root, `trace-${counter++}`);
      const r = await gitAsync(
        root,
        original,
        [...EXT, "push", urlOf(dir, "namespace", side), "main"],
        { GIT_TRACE_PACKET: trace },
      );
      const lines = r.stderr.split("\n").filter((l) => /^ ! |up-to-date/.test(l));
      const traced = readFileSync(trace, "latin1");
      return { status: r.status, lines, refs: refsOf(dir), traced };
    });
    const strip = ({ traced: _, ...rest }: typeof runs.native) => rest;
    expect(strip(runs.ours)).toEqual(strip(runs.native));
    return runs;
  }

  it('t5509-fetch-push-namespaces.sh: "try to update a hidden ref"', async () => {
    const runs = await pushHidden("refs/heads/main");
    expect(runs.native.status).not.toBe(0);
    expect(runs.native.lines.join("\n")).toContain("deny updating a hidden ref");
  });

  it('t5509-fetch-push-namespaces.sh: "try to update a ref that is not hidden"', async () => {
    const runs = await pushHidden("refs/namespaces/namespace/refs/heads/main");
    expect(runs.native.status).toBe(0);
  });

  it('t5509-fetch-push-namespaces.sh: "git-receive-pack(1) with transfer.hideRefs does not match unstripped refs during advertisement"', async () => {
    const runs = await pushHidden("refs/namespaces/namespace/refs/heads/foo", (dir) => {
      git(dir, "update-ref", "refs/namespaces/namespace/refs/heads/foo/1", commit1);
      git(dir, "pack-refs", "--all");
    });
    // git 2.43 hides the packed ref (it matched the unstripped name)
    if (nativeIs245()) expect(runs.native.traced).toContain("refs/heads/foo/1");
    expect(runs.ours.traced).toContain("refs/heads/foo/1");
  });

  it('t5509-fetch-push-namespaces.sh: "try to update a hidden full ref"', async () => {
    const runs = await pushHidden("^refs/namespaces/namespace/refs/heads/main");
    expect(runs.native.status).not.toBe(0);
  });

  it('t5509-fetch-push-namespaces.sh: "clone chooses correct HEAD (v0)", "clone chooses correct HEAD (v2)"', async () => {
    const ambiguous = join(root, `ambiguous-${counter++}`);
    git(root, "init", "-q", "-b", "main", ambiguous);
    git(ambiguous, "commit", "-q", "--allow-empty", "-m", "foo");
    git(ambiguous, "update-ref", "refs/namespaces/ns/refs/heads/one", "HEAD");
    git(ambiguous, "update-ref", "refs/namespaces/ns/refs/heads/two", "HEAD");
    git(ambiguous, "symbolic-ref", "refs/namespaces/ns/HEAD", "refs/namespaces/ns/refs/heads/two");
    const pair = twin(ambiguous);
    const runs = await bothSides(
      pair,
      async (dir, side) => {
        const out: string[] = [];
        for (const version of ["0", "2"]) {
          const clone = join(root, `clone-${counter++}`);
          const r = await gitAsync(root, root, [
            ...EXT,
            "-c",
            `protocol.version=${version}`,
            "clone",
            "-q",
            urlOf(dir, "ns", side),
            clone,
          ]);
          out.push(`${r.status} ${git(clone, "symbolic-ref", "HEAD").trim()}\n${refsOf(clone)}`);
        }
        return out;
      },
      true,
    );
    expect(runs.ours).toEqual(runs.native);
    expect(runs.http).toEqual(runs.native);
    expect(runs.native[0]).toMatch(/^0 refs\/heads\/two\n/);
    expect(runs.native[1]).toMatch(/^0 refs\/heads\/two\n/);
  });

  // not from t5509: a namespace's client asking, by id, for a commit only another namespace
  // reaches, under uploadpack.allowTipSHA1InWant + allowReachableSHA1InWant (v0): git counts
  // only the namespace's own tips
  it("a want reachable only from another namespace is not ours (v0 reachable tips)", async () => {
    const dir = pushedPushee();
    const other = join(root, `other-${counter++}`);
    git(root, "init", "-q", "-b", "main", other);
    writeFileSync(join(other, "secret"), "x\n");
    git(other, "add", "secret");
    git(other, "commit", "-q", "-m", "secret");
    const secret = git(other, "rev-parse", "HEAD").trim();
    git(other, "push", "-q", dir, "main:refs/namespaces/b/refs/heads/main");
    for (const key of ["allowTipSHA1InWant", "allowReachableSHA1InWant"]) {
      git(dir, "config", `uploadpack.${key}`, "true");
    }
    const pair = twin(dir);
    const runs = await bothSides(pair, async (served, side) => {
      const out: string[] = [];
      for (const want of [commit0, secret]) {
        const client = join(root, `client-${counter++}`);
        git(root, "init", "-q", "-b", "main", client);
        const r = await gitAsync(root, client, [
          ...EXT,
          "-c",
          "protocol.version=0",
          "fetch",
          "-q",
          urlOf(served, "namespace", side),
          want,
        ]);
        out.push(`${r.status === 0} ${/not our ref/.test(r.stderr)}`);
      }
      return out;
    });
    expect(runs.ours).toEqual(runs.native);
    expect(runs.native).toEqual(["true false", "false true"]);
  });

  it('t5509-fetch-push-namespaces.sh: "denyCurrentBranch and unborn branch with ref namespace"', async () => {
    const unborn = join(root, `unborn-${counter++}`);
    git(root, "init", "-q", "-b", "main", unborn);
    const pair = twin(unborn);
    const runs = await bothSides(pair, async (dir, side) => {
      const url = urlOf(dir, "namespace", side);
      const refused = await gitAsync(root, original, [...EXT, "push", url, "HEAD:main"]);
      git(dir, "config", "receive.denyCurrentBranch", "updateInstead");
      const pushed = await gitAsync(root, original, [...EXT, "push", url, "HEAD:main"]);
      return {
        statuses: [refused.status, pushed.status],
        refused: refused.stderr.split("\n").filter((l) => /^ ! /.test(l)),
        refs: refsOf(dir),
        head: git(dir, "symbolic-ref", "HEAD").trim(),
        files: readdirSync(dir).sort(),
      };
    });
    expect(runs.ours).toEqual(runs.native);
    expect(runs.native.statuses).toEqual([1, 0]);
  });

  // --- the client's GIT_NAMESPACE on the local transport (statewalker/webrun-vcs#424) ---
  //
  // git's local transport spawns upload-pack and receive-pack, which inherit the client's
  // GIT_NAMESPACE and serve that namespace; their hooks inherit it too. Ours serves in
  // process and reads it from the host environment (`GitHostEnvironment.namespace`).

  /**
   * Our working copy over `dir` (a path below `root`) whose host environment carries
   * `GIT_NAMESPACE=<ns>`. The hook runner's own variables leave it out (`hookEnv`), so a hook
   * sees it only where ours hands it on, as git's receive-pack hands its environment on.
   */
  async function oursWithNamespace(
    dir: string,
    ns: string | undefined,
    hookEnv: Record<string, string> = {},
  ): Promise<Git> {
    const env = testEnv(root, hookEnv);
    return openOurs(
      root,
      createNodeGitHostEnvironment({
        env: { ...env, ...(ns !== undefined ? { GIT_NAMESPACE: ns } : {}) },
        hookRunner: createNodeHookRunner({ env, compatibility: nativeIs25x() ? "2.56" : "2.43" }),
      }),
      undefined,
      dir.slice(root.length + 1),
    );
  }

  it('t5509-fetch-push-namespaces.sh: "clone chooses correct HEAD (v0)", "clone chooses correct HEAD (v2)" (GIT_NAMESPACE, local path)', async () => {
    const ambiguous = join(root, `ambiguous-${counter++}`);
    git(root, "init", "-q", "-b", "main", ambiguous);
    git(ambiguous, "commit", "-q", "--allow-empty", "-m", "foo");
    git(ambiguous, "update-ref", "refs/namespaces/ns/refs/heads/one", "HEAD");
    git(ambiguous, "update-ref", "refs/namespaces/ns/refs/heads/two", "HEAD");
    git(ambiguous, "symbolic-ref", "refs/namespaces/ns/HEAD", "refs/namespaces/ns/refs/heads/two");
    const runs: Record<"native" | "ours", string[]> = { native: [], ours: [] };
    for (const version of ["0", "2"]) {
      const theirs = join(root, `clone-native-${counter++}`);
      const r = gitRun(
        root,
        root,
        ["-c", `protocol.version=${version}`, "clone", "-q", ambiguous, theirs],
        { GIT_NAMESPACE: "ns" },
      );
      runs.native.push(
        `${r.status} ${git(theirs, "symbolic-ref", "HEAD").trim()}\n${refsOf(theirs)}`,
      );
      const mine = join(root, `clone-ours-${counter++}`);
      git(root, "init", "-q", mine);
      git(mine, "config", "protocol.version", version);
      const g = await oursWithNamespace(mine, "ns");
      let status = 0;
      try {
        await g.clone().setURI(ambiguous).call();
      } catch {
        status = 128;
      }
      runs.ours.push(`${status} ${git(mine, "symbolic-ref", "HEAD").trim()}\n${refsOf(mine)}`);
    }
    expect(runs.ours).toEqual(runs.native);
    expect(runs.native[0]).toMatch(/^0 refs\/heads\/two\n/);
    expect(runs.native[1]).toMatch(/^0 refs\/heads\/two\n/);
    expect(runs.native[0]).not.toContain("refs/namespaces/");
  });

  it('t5509-fetch-push-namespaces.sh: "pushing into a repository using a ref namespace" (GIT_NAMESPACE, local path)', async () => {
    const empty = join(root, `empty-${counter++}`);
    git(root, "init", "-q", "--bare", "-b", "main", empty);
    const pair = twin(empty);
    const pusher = join(root, `pusher-${counter++}`);
    cpSync(original, pusher, { recursive: true });
    const native = [
      gitRun(root, original, ["push", "-q", pair.native, "main"], { GIT_NAMESPACE: "namespace" })
        .status,
      gitRun(root, original, ["push", "-q", pair.native, "--tags"], { GIT_NAMESPACE: "namespace" })
        .status,
    ];
    const g = await oursWithNamespace(pusher, "namespace");
    await g.push().setRemote(pair.ours).setRefSpecs("main").call();
    await g.push().setRemote(pair.ours).setPushTags(true).call();
    expect(native).toEqual([0, 0]);
    expect(refsOf(pair.ours)).toBe(refsOf(pair.native));
    expect(refsOf(pair.native)).toBe(
      [
        `${commit1} commit\trefs/namespaces/namespace/refs/heads/main`,
        `${commit0} commit\trefs/namespaces/namespace/refs/tags/0`,
        `${commit1} commit\trefs/namespaces/namespace/refs/tags/1`,
        "",
      ].join("\n"),
    );
  });

  it("a bad GIT_NAMESPACE is the local upload-pack's death", async () => {
    const theirs = join(root, `bad-native-${counter++}`);
    const r = gitRun(root, root, ["clone", "-q", original, theirs], { GIT_NAMESPACE: "//" });
    const mine = join(root, `bad-ours-${counter++}`);
    git(root, "init", "-q", mine);
    const g = await oursWithNamespace(mine, "//");
    const error = await g
      .clone()
      .setURI(original)
      .call()
      .then(
        () => undefined,
        (e: unknown) => e as Error,
      );
    expect(r.status).toBe(128);
    expect(error?.message.split("\n")[0]).toBe(r.stderr.split("\n")[0]);
    expect(r.stderr.split("\n")[0]).toBe('fatal: bad git namespace path "//"');
    // git 2.43's client dies itself on the variable (setup_git_env); 2.5x's after upload-pack
    if (nativeIs25x()) expect(`${error?.message}\n`).toBe(r.stderr);
    expect(refsOf(mine)).toBe("");
  });

  /** The receive hooks that log their name and whether (and how) GIT_NAMESPACE is set. */
  const NS_HOOKS = [
    "pre-receive",
    "update",
    "post-receive",
    "post-update",
    "reference-transaction",
  ];
  const NS_HOOK_SCRIPT = `#!/bin/sh
n=$(basename "$0")
case "$n" in reference-transaction) n="$n $1" ;; esac
printf '%s %s\\n' "$n" "\${GIT_NAMESPACE-<unset>}" >> "$HOOK_LOG"
cat >/dev/null
exit 0
`;

  /** A bare repository holding `original`'s history with the logging receive hooks. */
  function hookedPushee(): string {
    const dir = pushedPushee();
    mkdirSync(join(dir, "hooks"), { recursive: true });
    for (const name of NS_HOOKS) {
      writeFileSync(join(dir, "hooks", name), NS_HOOK_SCRIPT);
      chmodSync(join(dir, "hooks", name), 0o755);
    }
    return dir;
  }

  const readLog = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");

  /** A new commit on top of `original`'s main in a copy of it (what each push sends). */
  function pusherWithCommit(): string {
    const pusher = join(root, `pusher-${counter++}`);
    cpSync(original, pusher, { recursive: true });
    writeFileSync(join(pusher, "count"), "2\n");
    git(pusher, "commit", "-q", "-am", "2");
    return pusher;
  }

  it("receive hooks of a local push see the client's GIT_NAMESPACE (t5509 push, hooks logging)", async () => {
    const pair = twin(hookedPushee());
    const pusher = pusherWithCommit();
    const nativeLog = join(root, `hooks-native-${counter++}.log`);
    const oursLog = join(root, `hooks-ours-${counter++}.log`);
    const pushed = gitRun(root, pusher, ["push", "-q", pair.native, "main"], {
      GIT_NAMESPACE: "namespace",
      HOOK_LOG: nativeLog,
    });
    expect(pushed.status).toBe(0);
    const g = await oursWithNamespace(pusher, "namespace", { HOOK_LOG: oursLog });
    await g.push().setRemote(pair.ours).setRefSpecs("main").call();
    expect(readLog(oursLog)).toBe(readLog(nativeLog));
    expect(refsOf(pair.ours)).toBe(refsOf(pair.native));
    expect(readLog(nativeLog)).toContain("pre-receive namespace\n");
    expect(readLog(nativeLog)).toContain("reference-transaction committed namespace\n");
    // no namespace: no variable
    const plain = twin(hookedPushee());
    const plainNative = join(root, `hooks-native-${counter++}.log`);
    const plainOurs = join(root, `hooks-ours-${counter++}.log`);
    gitRun(root, pusher, ["push", "-q", plain.native, "main"], { HOOK_LOG: plainNative });
    const p = await oursWithNamespace(pusher, undefined, { HOOK_LOG: plainOurs });
    await p.push().setRemote(plain.ours).setRefSpecs("main").call();
    expect(readLog(plainOurs)).toBe(readLog(plainNative));
    expect(readLog(plainNative)).toContain("pre-receive <unset>\n");
  });

  it("receive hooks of a push served in a namespace see GIT_NAMESPACE (git://, smart HTTP)", async () => {
    const servedLog = join(root, `hooks-served-${counter++}.log`);
    // a server whose hook runner leaves GIT_NAMESPACE out: hooks get it from the push
    const env = testEnv(root, { HOOK_LOG: servedLog });
    const hostDir = join(srv, `hooked-host-${counter++}`);
    git(srv, "init", "-q", "-b", "main", hostDir);
    const host = await openOurs(
      srv,
      createNodeGitHostEnvironment({
        env,
        hookRunner: createNodeHookRunner({ env, compatibility: nativeIs25x() ? "2.56" : "2.43" }),
      }),
      undefined,
      basename(hostDir),
    );
    const base = createBasePathResolver({
      files: createNodeFilesApi({ rootDir: srv }),
      exportAll: true,
      openRepository: async (gitDir) => {
        const opened = await openLocalRemote(host.workingCopy, `..${gitDir}`).catch(
          () => undefined,
        );
        if (!opened) return undefined;
        return servedRepositoryOf(opened, { hooks: remoteHookSession(host.workingCopy, opened) });
      },
    });
    const resolveRepository: GitServeOptions["resolveRepository"] = async (path, request) => {
      const [, ns, repo] = path.split("/");
      const served = await base(`/${repo}`, request);
      if (!served || ns === "-" || ns === undefined) return served;
      return { ...served, settings: { ...served.settings, namespace: ns } };
    };
    const server = await startTcpServer((duplex) =>
      serveGitConnection({ duplex, resolveRepository, enableReceivePack: true }),
    );
    const web = await serveOnLoopback(
      createServedFetchHandler({ resolveRepository, enableReceivePack: true }),
    );
    try {
      const pusher = pusherWithCommit();
      const logs: Record<string, string> = {};
      // a native git built without curl has no smart-HTTP client (a local build of 2.5x)
      const nativeHttp = !/not a git command/.test(gitRun(root, root, ["remote-http"]).stderr);
      const sides = nativeHttp
        ? (["native", "ours", "http"] as const)
        : (["native", "ours"] as const);
      for (const side of sides) {
        const source = hookedPushee();
        const dir = join(srv, `${basename(source)}-${side}`);
        cpSync(source, dir, { recursive: true });
        for (const ns of ["namespace", undefined]) {
          const log = side === "native" ? join(root, `hooks-ext-${counter++}.log`) : servedLog;
          writeFileSync(log, "");
          const url =
            side === "native"
              ? ns === undefined
                ? dir
                : `ext::git --namespace=${ns} %s ${dir}`
              : side === "http"
                ? `${web.baseUrl}/${ns ?? "-"}/${basename(dir)}`
                : `git://127.0.0.1:${server.port}/${ns ?? "-"}/${basename(dir)}`;
          const branch = `refs/heads/b-${ns ?? "none"}`;
          const r = await gitAsync(root, pusher, [...EXT, "push", "-q", url, `main:${branch}`], {
            HOOK_LOG: log,
          });
          expect(r.status, r.stderr).toBe(0);
          logs[`${side} ${ns}`] = readLog(log);
        }
      }
      expect(logs["ours namespace"]).toBe(logs["native namespace"]);
      if (nativeHttp) expect(logs["http namespace"]).toBe(logs["native namespace"]);
      expect(logs["native namespace"]).toContain("update namespace\n");
      expect(logs["native namespace"]).toContain("reference-transaction prepared namespace\n");
      // a push served without a namespace runs its hooks without the variable
      expect(logs["ours undefined"]).toBe(logs["native undefined"]);
      expect(logs["native undefined"]).toContain("update <unset>\n");
    } finally {
      await server.close();
      await web.close();
    }
  });
});

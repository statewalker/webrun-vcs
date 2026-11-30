/**
 * The order of a v2 fetch request's wants when the server takes `want-ref`
 * (`uploadpack.allowRefInWant`), against native git: fetch-pack's add_wants writes one line
 * per ref it seeks, in one pass over the remote's refs sorted by name (HEAD first for a clone,
 * do_fetch_pack's sort and filter_refs), then the ids no listed ref matched (exact-id
 * refspecs): `want-ref <name>` for a listed ref, `want <id>` for an exact id, a ref whose
 * object is complete here skipped. upload-pack walks its wants in that order
 * (get_shallow_commits), so a shallow server's shallow-info, and a clone's `.git/shallow`,
 * follow it.
 *
 * The request lines native upload-pack read (`GIT_TRACE_PACKET`, `upload-pack<`) are compared:
 * native git fetching over file://, ours over `git daemon --inetd`, both v2.
 */

import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultTransports } from "@statewalker/vcs-transport";
import { createNodeGitHostEnvironment } from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Git } from "../src/index.js";
import { openOurs } from "./merge-native-helpers.js";
import { childDuplex, daemonArgs, gitAsync } from "./native-connect-support.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { git3Binary, nativeGit3Env } from "./native-git3.js";
import { gitOut, putFile, testEnv } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

let root: string;
let srv: string;
/**
 * The git on PATH's version, as our compatibility: batched fetch ref updates (and so a tag
 * backfill that finds no new ref stored) came with git 2.51 (0e358de64a)
 */
const nativeCompatibility: "2.43" | "2.56" = (() => {
  if (!nativeGitAvailable()) return "2.56";
  const m = /git version (\d+)\.(\d+)/.exec(gitOut("/", "/", ["--version"]));
  return m && (Number(m[1]) > 2 || Number(m[2]) >= 51) ? "2.56" : "2.43";
})();
let counter = 0;
const git = (cwd: string, ...args: string[]) => gitOut(root, cwd, args);

// one temporary root for the file; each describe block works in a directory of its own
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "want-ref-order-"));
});
afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

/** The wants, deepen and have lines upload-pack read, in order. */
function requestLines(trace: string): string[] {
  return readFileSync(trace, "latin1")
    .split("\n")
    .map((l) => /upload-pack< (.*)$/.exec(l)?.[1])
    .filter(
      (l): l is string =>
        l !== undefined && /^(want|want-ref|deepen|deepen-relative|shallow|have|done)( |$)/.test(l),
    );
}

function commit(repo: string, name: string): string {
  putFile(repo, `${name}.t`, `${name}\n`);
  git(repo, "add", `${name}.t`);
  git(repo, "commit", "-q", "-m", name);
  return git(repo, "rev-parse", "HEAD").trim();
}

describeGit("want-ref lines in git's order, as native git", () => {
  const ids: Record<string, string> = {};

  beforeAll(() => {
    srv = join(root, "srv");
    const repo = join(srv, "repo");
    git(root, "init", "-q", "-b", "main", repo);
    ids.base = commit(repo, "base");
    for (const branch of ["zeta", "alpha", "mid", "beta"]) {
      git(repo, "checkout", "-q", "-b", branch, ids.base as string);
      ids[branch] = commit(repo, branch);
    }
    // two names of one commit, and an annotated tag of beta (followed)
    git(repo, "branch", "twin", ids.alpha as string);
    git(repo, "tag", "-a", "-m", "v1", "v1", ids.beta as string);
    git(repo, "checkout", "-q", "main");
    ids.main = commit(repo, "main");
    // a branch at the remote HEAD's commit (statewalker/webrun-vcs#576)
    git(repo, "branch", "same", "main");
    git(repo, "config", "uploadpack.allowRefInWant", "true");
  });

  /** An empty repository, and our working copy of it. */
  async function emptyRepo(name: string): Promise<{ dir: string; ours: Git }> {
    const dir = join(root, `${name}-${counter++}`);
    git(root, "init", "-q", "-b", "main", dir);
    git(dir, "config", "protocol.version", "2");
    const ours = await openOurs(
      root,
      createNodeGitHostEnvironment({ env: testEnv(root) }),
      undefined,
      dir.slice(root.length + 1),
    );
    return { dir, ours };
  }

  /** `git daemon --inetd` over `srv`, tracing what upload-pack reads into `trace`. */
  const transports = (trace: string) =>
    createDefaultTransports({
      openSocket: async () =>
        childDuplex(
          spawn("git", daemonArgs(srv), { env: testEnv(root, { GIT_TRACE_PACKET: trace }) }),
        ),
    });

  const FETCHES: Array<[string, () => string[]]> = [
    [
      "named refs given out of order",
      () => ["refs/heads/zeta:refs/x/zeta", "refs/heads/alpha:refs/x/alpha", "mid:refs/x/mid"],
    ],
    [
      "named refs mixed with an exact id",
      () => [
        "refs/heads/zeta:refs/x/zeta",
        `${ids.mid}:refs/x/exact`,
        "refs/heads/alpha:refs/x/alpha",
      ],
    ],
    [
      "an exact id a named ref also lists",
      () => ["refs/heads/zeta:refs/x/zeta", `${ids.alpha}:refs/x/exact`, "alpha:refs/x/alpha"],
    ],
    ["two names of one commit", () => ["twin:refs/x/twin", "alpha:refs/x/alpha"]],
    [
      "exact ids alone, in both orders",
      () =>
        [ids.zeta, ids.mid, ids.alpha]
          .sort()
          .reverse()
          .map((id, i) => `${id}:refs/x/e${i}`),
    ],
    ["a followed tag", () => ["zeta:refs/x/zeta", "beta:refs/x/beta"]],
  ];

  for (const [name, specs] of FETCHES) {
    it(`a fetch of ${name}: the request lines native upload-pack read`, async () => {
      const nativeTrace = join(root, `trace-${counter++}`);
      const native = await emptyRepo("native");
      const r = await gitAsync(
        root,
        native.dir,
        ["fetch", "-q", `file://${join(srv, "repo")}`, ...specs()],
        { GIT_TRACE_PACKET: nativeTrace },
      );
      expect(r.status, r.stderr).toBe(0);

      const ourTrace = join(root, `trace-${counter++}`);
      const mine = await emptyRepo("ours");
      await mine.ours
        .fetch()
        .setRemote("git://localhost/repo")
        .setRefSpecs(...specs())
        .setTransports(transports(ourTrace))
        .call();
      expect(requestLines(ourTrace)).toEqual(requestLines(nativeTrace));
      expect(git(mine.dir, "for-each-ref")).toBe(git(native.dir, "for-each-ref"));
    });
  }

  it("a clone: HEAD first, then the refs by name", async () => {
    const nativeTrace = join(root, `trace-${counter++}`);
    const nativeDir = join(root, `native-clone-${counter++}`);
    const r = await gitAsync(
      root,
      root,
      ["-c", "protocol.version=2", "clone", "-q", `file://${join(srv, "repo")}`, nativeDir],
      { GIT_TRACE_PACKET: nativeTrace },
    );
    expect(r.status, r.stderr).toBe(0);

    const ourTrace = join(root, `trace-${counter++}`);
    const mine = await emptyRepo("ours-clone");
    await mine.ours
      .clone()
      .setURI("git://localhost/repo")
      .setTransports(transports(ourTrace))
      .call();
    expect(requestLines(ourTrace)).toEqual(requestLines(nativeTrace));
  });
});

/**
 * statewalker/webrun-vcs#576: request corners. A `--single-branch --branch <b>` clone seeks
 * no HEAD (clone.c: `wants_head` off with `--branch` in 2.5x; 2.43's wanted_peer_refs resets
 * its list), even when `<b>` is at the remote HEAD's commit; a `--deepen` fetch seeks only
 * the refs not up to date (transport_fetch_refs), all of them when none is left; a tag
 * backfill passes the tags to fetch-pack as sought refs (backfill_tags), so they go out as
 * `want-ref refs/tags/<t>`. The backfill round needs a server that leaves the tag out of the
 * first pack: native upload-pack with a pack-objects hook dropping `--include-tag`.
 */
describeGit("want-ref request corners, as native git", () => {
  let base: string;
  let up: string;
  let hookEnv: Record<string, string>;

  beforeAll(() => {
    base = join(root, "corners");
    up = join(base, "srv", "up");
    mkdirSync(base, { recursive: true });
    git(base, "init", "-q", "-b", "main", up);
    for (const n of [1, 2, 3]) commit(up, `c${n}`);
    git(up, "branch", "other", "HEAD~1");
    git(up, "branch", "same", "main");
    git(up, "config", "uploadpack.allowRefInWant", "true");
    // the pack-objects hook (protected config: a global file) dropping --include-tag
    const hook = join(base, "no-include-tag.sh");
    writeFileSync(
      hook,
      '#!/bin/sh\nfor a; do shift; [ "$a" = --include-tag ] || set -- "$@" "$a"; done\nexec "$@"\n',
    );
    chmodSync(hook, 0o755);
    const global = join(base, "gitconfig");
    writeFileSync(global, `[uploadpack]\n\tpackObjectsHook = ${hook}\n`);
    hookEnv = { GIT_CONFIG_GLOBAL: global };
  });

  const transports = (trace: string, extra: Record<string, string> = {}) =>
    createDefaultTransports({
      openSocket: async () =>
        childDuplex(
          spawn("git", daemonArgs(join(base, "srv")), {
            env: testEnv(base, { GIT_TRACE_PACKET: trace, ...extra }),
          }),
        ),
    });

  async function oursAt(dir: string): Promise<Git> {
    return openOurs(
      base,
      createNodeGitHostEnvironment({ env: testEnv(base) }),
      undefined,
      dir.slice(base.length + 1),
    );
  }

  async function emptyAt(name: string): Promise<{ dir: string; ours: Git }> {
    const dir = join(base, `${name}-${counter++}`);
    git(base, "init", "-q", "-b", "main", dir);
    git(dir, "config", "protocol.version", "2");
    return { dir, ours: await oursAt(dir) };
  }

  it("a clone --single-branch --branch at the remote HEAD's commit seeks no HEAD", async () => {
    const nativeTrace = join(base, `trace-${counter++}`);
    const nativeDir = join(base, `native-${counter++}`);
    const r = await gitAsync(
      base,
      base,
      [
        "-c",
        "protocol.version=2",
        "clone",
        "-q",
        "--single-branch",
        "--branch",
        "same",
        `file://${up}`,
        nativeDir,
      ],
      { GIT_TRACE_PACKET: nativeTrace },
    );
    expect(r.status, r.stderr).toBe(0);
    const ourTrace = join(base, `trace-${counter++}`);
    const mine = await emptyAt("ours-clone");
    await mine.ours
      .clone()
      .setURI("git://localhost/up")
      .setBranch("same")
      .setSingleBranch(true)
      .setTransports(transports(ourTrace))
      .call();
    expect(requestLines(ourTrace)).toEqual(requestLines(nativeTrace));
    expect(git(mine.dir, "for-each-ref")).toBe(git(nativeDir, "for-each-ref"));
  });

  // released git (2.43 to 2.56) dies on this fetch's answer (its upload-pack writes
  // wanted-refs before shallow-info, statewalker/webrun-vcs#571), after its request: the
  // request lines are compared, the result only where native git succeeds (git master)
  it("a fetch --deepen with a ref up to date seeks only the others", async () => {
    // both clones at depth 1 (want-ref off: released git cannot clone so with it), then main
    // moves on upstream (other stays) and the server takes want-ref
    const deepSrv = join(base, "srv", `deep-${counter++}`);
    git(base, "clone", "-q", "--bare", up, deepSrv);
    const nativeDir = join(base, `native-${counter++}`);
    const r = await gitAsync(base, base, [
      "-c",
      "protocol.version=2",
      "clone",
      "-q",
      "--depth",
      "1",
      "--no-single-branch",
      `file://${deepSrv}`,
      nativeDir,
    ]);
    expect(r.status, r.stderr).toBe(0);
    const mine = await emptyAt("ours-deep");
    await mine.ours
      .clone()
      .setURI(`git://localhost/${deepSrv.slice(join(base, "srv").length + 1)}`)
      .setDepth(1)
      .setSingleBranch(false)
      .setTransports(transports(join(base, `trace-${counter++}`)))
      .call();
    const work = join(base, `work-${counter++}`);
    git(base, "clone", "-q", deepSrv, work);
    commit(work, "c4");
    git(work, "push", "-q", "origin", "main");
    git(deepSrv, "config", "uploadpack.allowRefInWant", "true");

    const nativeTrace = join(base, `trace-${counter++}`);
    const d = await gitAsync(
      base,
      nativeDir,
      ["-c", "protocol.version=2", "fetch", "-q", "--deepen=1"],
      { GIT_TRACE_PACKET: nativeTrace },
    );
    if (d.status !== 0) {
      expect(d.stderr).toContain("fatal: expected 'packfile', received 'shallow-info'");
    }
    const ourTrace = join(base, `trace-${counter++}`);
    await (await oursAt(mine.dir)).fetch().setDeepen(1).setTransports(transports(ourTrace)).call();
    const lines = requestLines(nativeTrace);
    expect(lines).toContain("want-ref refs/heads/main");
    expect(lines).not.toContain("want-ref refs/heads/other");
    expect(requestLines(ourTrace)).toEqual(lines);
    if (d.status === 0) {
      expect(git(mine.dir, "for-each-ref")).toBe(git(nativeDir, "for-each-ref"));
      expect(readFileSync(join(mine.dir, ".git/shallow"), "latin1")).toBe(
        readFileSync(join(nativeDir, ".git/shallow"), "latin1"),
      );
    }
  });

  // review of #665: a tag the remote added on a commit here is in the ref map
  // (find_non_local_tags) with no local ref, so never up to date: a deepening fetch seeks it,
  // and it alone when no ref moved
  // with an explicit refspec without a destination, main is a ref map entry of its own (no
  // peer ref, never up to date): sought beside the tag
  for (const refspecs of [[], ["origin", "main", "main:refs/remotes/origin/main"]]) {
    it(`a fetch --deepen ${refspecs.join(" ")} with a new tag on a commit here seeks the tag`, async () => {
      const deepSrv = join(base, "srv", `deeptag-${counter++}`);
      git(base, "clone", "-q", "--bare", up, deepSrv);
      const nativeDir = join(base, `native-${counter++}`);
      const r = await gitAsync(base, base, [
        "-c",
        "protocol.version=2",
        "clone",
        "-q",
        "--depth",
        "1",
        "--no-single-branch",
        `file://${deepSrv}`,
        nativeDir,
      ]);
      expect(r.status, r.stderr).toBe(0);
      const mine = await emptyAt("ours-deeptag");
      await mine.ours
        .clone()
        .setURI(`git://localhost/${deepSrv.slice(join(base, "srv").length + 1)}`)
        .setDepth(1)
        .setSingleBranch(false)
        .setTransports(transports(join(base, `trace-${counter++}`)))
        .call();
      git(deepSrv, "tag", "-a", "-m", "t2", "t2", "main");
      git(deepSrv, "config", "uploadpack.allowRefInWant", "true");

      const nativeTrace = join(base, `trace-${counter++}`);
      const d = await gitAsync(
        base,
        nativeDir,
        ["-c", "protocol.version=2", "fetch", "-q", "--deepen=1", ...refspecs],
        { GIT_TRACE_PACKET: nativeTrace },
      );
      if (d.status !== 0) {
        expect(d.stderr).toContain("fatal: expected 'packfile', received 'shallow-info'");
      }
      const ourTrace = join(base, `trace-${counter++}`);
      const fetch = (await oursAt(mine.dir))
        .fetch()
        .setDeepen(1)
        .setTransports(transports(ourTrace));
      if (refspecs.length > 0) fetch.setRemote("origin").setRefSpecs(...refspecs.slice(1));
      await fetch.call();
      const lines = requestLines(nativeTrace);
      expect(lines.filter((l) => l.startsWith("want"))).toEqual(
        refspecs.length > 0
          ? ["want-ref refs/heads/main", "want-ref refs/tags/t2"]
          : ["want-ref refs/tags/t2"],
      );
      expect(requestLines(ourTrace)).toEqual(lines);
    });
  }

  it("a tag backfill seeks the tags by name", async () => {
    // a server whose pack leaves the followed tag out: the second round fetches it
    const tagSrv = join(base, "srv", `tags-${counter++}`);
    git(base, "clone", "-q", "--bare", up, tagSrv);
    git(tagSrv, "config", "uploadpack.allowRefInWant", "true");
    const work = join(base, `work-${counter++}`);
    git(base, "clone", "-q", tagSrv, work);
    // a tag of a commit inside the fetched history, not of a tip: found after the fetch
    commit(work, "c4");
    git(work, "tag", "-a", "-m", "t1", "t1");
    commit(work, "c5");
    git(work, "push", "-q", "origin", "main", "t1");

    const native = join(base, `native-${counter++}`);
    git(base, "init", "-q", "-b", "main", native);
    git(native, "remote", "add", "origin", `file://${tagSrv}`);
    git(native, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main");
    const nativeTrace = join(base, `trace-${counter++}`);
    const r = await gitAsync(base, native, ["-c", "protocol.version=2", "fetch", "-q", "origin"], {
      GIT_TRACE_PACKET: nativeTrace,
      ...hookEnv,
    });
    expect(r.status, r.stderr).toBe(0);

    const mine = await emptyAt("ours-tags");
    git(
      mine.dir,
      "remote",
      "add",
      "origin",
      `git://localhost/${tagSrv.slice(join(base, "srv").length + 1)}`,
    );
    git(mine.dir, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main");
    const ourTrace = join(base, `trace-${counter++}`);
    await (await oursAt(mine.dir))
      .fetch()
      .setRemote("origin")
      .setCompatibility(nativeCompatibility)
      .setTransports(transports(ourTrace, hookEnv))
      .call();
    // the backfill round: the tag sought by name, and the haves of git's second fetch-pack
    // (statewalker/webrun-vcs#655): 2.43 has written the first round's refs by then, so the
    // remote refs they reach are known common (have c5, have c3); 2.51+ commits one
    // transaction after the backfill (git 0e358de64a), so nothing is complete and no have goes
    const wantLines = (trace: string) => requestLines(trace).filter((l) => l.startsWith("want"));
    expect(wantLines(nativeTrace)).toEqual(["want-ref refs/heads/main", "want-ref refs/tags/t1"]);
    expect(requestLines(ourTrace)).toEqual(requestLines(nativeTrace));
    // the remote HEAD followed by 2.48+ only (set_head), which ours follows by default
    const refs = (d: string) =>
      git(d, "for-each-ref")
        .split("\n")
        .filter((l) => !l.endsWith("refs/remotes/origin/HEAD"))
        .join("\n");
    expect(refs(mine.dir)).toBe(refs(native));
  });
});

/**
 * A shallow server taking `want-ref`: upload-pack's shallow-info follows its want list
 * (get_shallow_commits), yet native git writes a `--depth` clone's `.git/shallow` sorted and
 * sends a shallow server's own commits in graft order, so the file is the same whatever order
 * the wants went out in; the request lines are compared above. Released git (2.43 to 2.56)
 * cannot clone so itself (its upload-pack writes `wanted-refs` before `shallow-info`, which its
 * fetch-pack refuses: `expected 'packfile', received 'shallow-info'`), so the oracle is native
 * git's clone of the same server without `want-ref` (add_wants writes its `want <id>` lines in
 * the same order); git master (`$GIT3`) clones so, and is compared directly, request lines too.
 */
const git3 = git3Binary();
const ORACLES: Array<{ name: string; bin: string; env: (home: string) => Record<string, string> }> =
  [
    { name: "PATH's git", bin: "git", env: (home) => testEnv(home) },
    ...(git3
      ? [
          {
            name: "$GIT3",
            bin: git3,
            // files repositories, which PATH's git reads back
            env: (home: string) => ({ ...nativeGit3Env(home), GIT_DEFAULT_REF_FORMAT: "files" }),
          },
        ]
      : []),
  ];

/** Native `bin` in `cwd`, without blocking (ours may serve in this process). */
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

for (const oracle of ORACLES) {
  describeGit(`want-ref from a shallow server, as native git (${oracle.name})`, () => {
    let base: string;
    let shalSrv: string;
    const env = () => oracle.env(base);

    beforeAll(() => {
      base = join(root, `shallow-${oracle.bin === "git" ? "path" : "git3"}`);
      shalSrv = join(base, "srv");
      mkdirSync(base, { recursive: true });
      const full = join(base, "full");
      git(base, "init", "-q", "-b", "main", full);
      for (const n of [1, 2, 3, 4, 5]) commit(full, `c${n}`);
      git(full, "tag", "-a", "v1", "-m", "v1", "HEAD~3");
      git(full, "branch", "side", "HEAD~1");
      for (const b of ["zeta", "alpha"]) {
        git(full, "checkout", "-q", "-b", b, "main~2");
        commit(full, b);
      }
      git(full, "checkout", "-q", "main");
      for (const [name, refInWant] of [
        ["shal-ref", "true"],
        ["shal-plain", "false"],
      ] as const) {
        const dest = join(shalSrv, name);
        git(base, "clone", "-q", "--no-local", "--depth", "2", "--no-single-branch", full, dest);
        git(dest, "config", "uploadpack.allowRefInWant", refInWant);
      }
    });

    const transports = (trace?: string) =>
      createDefaultTransports({
        openSocket: async () =>
          childDuplex(
            spawn(oracle.bin, daemonArgs(shalSrv), {
              env: { ...env(), ...(trace ? { GIT_TRACE_PACKET: trace } : {}) },
            }),
          ),
      });

    /** The shallow file's bytes, refs and objects a clone left. */
    const stateOf = (repo: string) => ({
      shallow: existsSync(join(repo, ".git/shallow"))
        ? readFileSync(join(repo, ".git/shallow"), "latin1")
        : "",
      refs: git(repo, "for-each-ref", "--format=%(refname) %(objectname)"),
      objects: git(repo, "rev-list", "--all", "--objects").split("\n").filter(Boolean).sort(),
    });

    for (const depth of [undefined, 1]) {
      it(`a clone${depth ? ` --depth ${depth}, then fetch --deepen=1` : ""}: .git/shallow as native git's`, async () => {
        const n = counter++;
        const nativeClone = (repo: string, dest: string, trace?: string) =>
          run(oracle.bin, { ...env(), ...(trace ? { GIT_TRACE_PACKET: trace } : {}) }, base, [
            "-c",
            "protocol.version=2",
            "clone",
            "-q",
            ...(depth ? ["--depth", String(depth), "--no-single-branch"] : []),
            `file://${join(shalSrv, repo)}`,
            dest,
          ]);
        const plain = join(base, `plain-${n}`);
        const r = await nativeClone("shal-plain", plain);
        expect(r.status, r.stderr).toBe(0);
        // native git's own want-ref clone: dies on released git, compared where it works
        const native = join(base, `native-${n}`);
        const nativeTrace = join(base, `trace-${n}-native`);
        const nr = await nativeClone("shal-ref", native, nativeTrace);
        if (nr.status !== 0) {
          expect(nr.stderr).toContain("fatal: expected 'packfile', received 'shallow-info'");
        }

        const dir = join(base, `ours-${n}`);
        git(base, "init", "-q", "-b", "main", dir);
        git(dir, "config", "protocol.version", "2");
        const open = () =>
          openOurs(
            base,
            createNodeGitHostEnvironment({ env: testEnv(base) }),
            undefined,
            dir.slice(base.length + 1),
          );
        const ourTrace = join(base, `trace-${n}-ours`);
        const clone = (await open())
          .clone()
          .setURI("git://localhost/shal-ref")
          .setTransports(transports(ourTrace));
        if (depth) clone.setDepth(depth).setSingleBranch(false);
        await clone.call();
        expect(stateOf(dir)).toEqual(stateOf(plain));
        if (nr.status === 0) {
          expect(stateOf(dir)).toEqual(stateOf(native));
          expect(requestLines(ourTrace)).toEqual(requestLines(nativeTrace));
        }

        if (depth) {
          const d = await run(oracle.bin, env(), plain, [
            "-c",
            "protocol.version=2",
            "fetch",
            "-q",
            "--deepen=1",
          ]);
          expect(d.status, d.stderr).toBe(0);
          await (await open()).fetch().setDeepen(1).setTransports(transports()).call();
          expect(stateOf(dir)).toEqual(stateOf(plain));
          if (nr.status === 0) {
            const nd = await run(oracle.bin, env(), native, [
              "-c",
              "protocol.version=2",
              "fetch",
              "-q",
              "--deepen=1",
            ]);
            expect(nd.status, nd.stderr).toBe(0);
            expect(stateOf(dir)).toEqual(stateOf(native));
          }
        }
      });
    }
  });
}

/**
 * statewalker/webrun-vcs#675: three more request corners. A tag of a commit being fetched is
 * in the ref map (find_non_local_tags) and sought by name even when its id is already wanted
 * (add_wants writes one line per sought ref); a deepening fetch with nothing left passes every
 * ref to fetch-pack, so a filtered one's `.promisor` lists them all; a short
 * `branch.<name>.merge` matches a ref map entry by refname_match's rules (`refs/tags/<v>` too),
 * so a merge value naming a tag mapped by the refspecs is up to date with it.
 */
describeGit("want-ref request corners of #675, as native git", () => {
  let base: string;
  let srvDir: string;
  let up: string;

  beforeAll(() => {
    base = join(root, "corners-675");
    srvDir = join(base, "srv");
    up = join(srvDir, "up");
    mkdirSync(base, { recursive: true });
    git(base, "init", "-q", "-b", "main", up);
    for (const n of [1, 2, 3]) commit(up, `c${n}`);
    git(up, "branch", "other", "HEAD~1");
    git(up, "tag", "-a", "-m", "v1", "v1");
  });

  const transports = (trace: string) =>
    createDefaultTransports({
      openSocket: async () =>
        childDuplex(
          spawn("git", daemonArgs(srvDir), {
            env: testEnv(base, { GIT_TRACE_PACKET: trace }),
          }),
        ),
    });

  async function oursAt(dir: string): Promise<Git> {
    return openOurs(
      base,
      createNodeGitHostEnvironment({ env: testEnv(base) }),
      undefined,
      dir.slice(base.length + 1),
    );
  }

  /** A bare copy of `up` in `srv/<name>-<n>`, and its git:// path */
  function server(name: string, config: Record<string, string> = {}): [string, string] {
    const dir = join(srvDir, `${name}-${counter++}`);
    git(base, "clone", "-q", "--bare", up, dir);
    for (const [k, v] of Object.entries(config)) git(dir, "config", k, v);
    return [dir, `git://localhost/${dir.slice(srvDir.length + 1)}`];
  }

  /** Native `clone <args> file://<srv>` and ours (`configure`) over git://, both v2 */
  async function cloneTwins(
    [dir, url]: [string, string],
    args: string[],
    configure: (c: ReturnType<Git["clone"]>) => ReturnType<Git["clone"]> = (c) => c,
  ): Promise<[string, string]> {
    const native = join(base, `native-${counter++}`);
    const r = await gitAsync(base, base, [
      "-c",
      "protocol.version=2",
      "clone",
      "-q",
      ...args,
      `file://${dir}`,
      native,
    ]);
    expect(r.status, r.stderr).toBe(0);
    const mine = join(base, `ours-${counter++}`);
    git(base, "init", "-q", "-b", "main", mine);
    git(mine, "config", "protocol.version", "2");
    await configure((await oursAt(mine)).clone().setURI(url))
      .setTransports(transports(join(base, `trace-${counter++}`)))
      .call();
    return [native, mine];
  }

  /** A commit on `branch` of the bare `dir`, pushed from a work clone (and `tags` on it) */
  function advance(dir: string, branch: string, tags: string[] = []): void {
    const work = join(base, `work-${counter++}`);
    git(base, "clone", "-q", "-b", branch, dir, work);
    commit(work, `n${counter++}`);
    for (const t of tags) git(work, "tag", t);
    git(work, "push", "-q", "origin", branch, ...tags);
  }

  /** The `.promisor` files' contents, sorted (pack names are not compared) */
  const promisors = (repo: string) => {
    const pack = join(repo, ".git/objects/pack");
    return readdirSync(pack)
      .filter((f) => f.endsWith(".promisor"))
      .map((f) => readFileSync(join(pack, f), "latin1"))
      .sort();
  };

  it("a lightweight tag on a moved branch tip is sought by name beside the branch", async () => {
    const srv = server("lt", { "uploadpack.allowRefInWant": "true" });
    const [native, mine] = await cloneTwins(srv, []);
    advance(srv[0], "main", ["lt"]);
    const nativeTrace = join(base, `trace-${counter++}`);
    const r = await gitAsync(base, native, ["-c", "protocol.version=2", "fetch", "-q"], {
      GIT_TRACE_PACKET: nativeTrace,
    });
    expect(r.status, r.stderr).toBe(0);
    const ourTrace = join(base, `trace-${counter++}`);
    await (await oursAt(mine)).fetch().setTransports(transports(ourTrace)).call();
    const lines = requestLines(nativeTrace);
    expect(lines.filter((l) => l.startsWith("want"))).toEqual([
      "want-ref refs/heads/main",
      "want-ref refs/tags/lt",
    ]);
    expect(requestLines(ourTrace)).toEqual(lines);
    expect(git(mine, "for-each-ref")).toBe(git(native, "for-each-ref"));
  });

  // released git dies on a want-ref deepening fetch's answer (statewalker/webrun-vcs#571): the
  // request lines are compared against a server taking want-ref, the `.promisor` file (from
  // fetch-pack's sought refs, whatever the want lines) against one that does not
  it("a filtered fetch --deepen with nothing left seeks every ref, its .promisor lists them all", async () => {
    const plain = server("deep-plain", { "uploadpack.allowFilter": "true" });
    const [native, mine] = await cloneTwins(
      plain,
      ["--depth", "1", "--no-single-branch", "--no-checkout", "--filter=blob:none"],
      (c) => c.setDepth(1).setSingleBranch(false).setNoCheckout(true).setFilter("blob:none"),
    );
    // a pack of at least one object is kept (index-pack --keep), so fetch-pack writes its
    // sought refs into the `.promisor` file
    for (const d of [native, mine]) git(d, "config", "fetch.unpackLimit", "1");
    const copies = [native, mine].map((d) => {
      const copy = `${d}-ref`;
      execFileSync("cp", ["-a", d, copy]);
      return copy;
    });

    const nativeTrace = join(base, `trace-${counter++}`);
    const r = await gitAsync(
      base,
      native,
      ["-c", "protocol.version=2", "fetch", "-q", "--deepen=1"],
      { GIT_TRACE_PACKET: nativeTrace },
    );
    expect(r.status, r.stderr).toBe(0);
    const ourTrace = join(base, `trace-${counter++}`);
    await (await oursAt(mine)).fetch().setDeepen(1).setTransports(transports(ourTrace)).call();
    expect(requestLines(ourTrace)).toEqual(requestLines(nativeTrace));
    expect(promisors(mine)).toEqual(promisors(native));
    expect(promisors(native).some((p) => p.includes(" refs/heads/main\n"))).toBe(true);

    // the same against a server taking want-ref: every ref sought by name
    const [refDir, refUrl] = server("deep-ref", {
      "uploadpack.allowFilter": "true",
      "uploadpack.allowRefInWant": "true",
    });
    git(copies[0] as string, "remote", "set-url", "origin", `file://${refDir}`);
    git(copies[1] as string, "remote", "set-url", "origin", refUrl);
    const nativeRefTrace = join(base, `trace-${counter++}`);
    const d = await gitAsync(
      base,
      copies[0] as string,
      ["-c", "protocol.version=2", "fetch", "-q", "--deepen=1"],
      { GIT_TRACE_PACKET: nativeRefTrace },
    );
    if (d.status !== 0) {
      expect(d.stderr).toContain("fatal: expected 'packfile', received 'shallow-info'");
    }
    const ourRefTrace = join(base, `trace-${counter++}`);
    await (await oursAt(copies[1] as string))
      .fetch()
      .setDeepen(1)
      .setTransports(transports(ourRefTrace))
      .call();
    expect(requestLines(ourRefTrace)).toEqual(requestLines(nativeRefTrace));
  });

  it("a short branch.<name>.merge naming a mapped tag is up to date under --deepen", async () => {
    // cloned before the server takes want-ref (released git cannot clone --depth with it)
    const srv = server("merge");
    const twins = await cloneTwins(srv, ["--depth", "1", "--no-single-branch"], (c) =>
      c.setDepth(1).setSingleBranch(false),
    );
    for (const dir of twins) {
      git(dir, "config", "--add", "remote.origin.fetch", "+refs/tags/*:refs/tags/*");
      git(dir, "config", "branch.main.merge", "v1");
    }
    advance(srv[0], "other");
    git(srv[0], "config", "uploadpack.allowRefInWant", "true");
    const nativeTrace = join(base, `trace-${counter++}`);
    const d = await gitAsync(
      base,
      twins[0],
      ["-c", "protocol.version=2", "fetch", "-q", "--deepen=1"],
      { GIT_TRACE_PACKET: nativeTrace },
    );
    if (d.status !== 0) {
      expect(d.stderr).toContain("fatal: expected 'packfile', received 'shallow-info'");
    }
    const ourTrace = join(base, `trace-${counter++}`);
    await (await oursAt(twins[1])).fetch().setDeepen(1).setTransports(transports(ourTrace)).call();
    const lines = requestLines(nativeTrace);
    expect(lines.filter((l) => l.startsWith("want"))).toEqual(["want-ref refs/heads/other"]);
    expect(requestLines(ourTrace)).toEqual(lines);
  });
});

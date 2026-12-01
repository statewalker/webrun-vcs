/**
 * A push to a repository under `receive.denyCurrentBranch=updateInstead` (receive-pack.c's
 * `push_to_deploy`: `read-tree -u -m` of the pushed commit in the worktree that has the branch
 * checked out) never runs a `credential.helper` the served repository's own configuration
 * names, and leaves no promisor fetcher on the served store (statewalker/webrun-vcs#725, as
 * #694 did for `receive.autogc`). Native receive-pack's child `read-tree` reads that
 * configuration and lazily fetches through it (the first test shows it); this project treats a
 * served repository's configuration as someone else's (#688), so while the worktree update
 * runs the store's promisor holds a fetcher that asks no configured helper, and the one it had
 * comes back after.
 *
 * The served repository is a non-bare `blob:none` partial clone checked out sparse, so the
 * blob of `sub/old.txt` was never fetched, whose promisor remote is moved to a loopback server
 * answering every request 401 (so a fetch through it would ask a helper), with a
 * `credential.helper` writing a marker file.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import type { OpenedRepository } from "@statewalker/vcs-working-tree";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  openLocalRemote,
  pushToDeploy,
  remoteHookSession,
} from "../src/commands/local-transport.js";
import { servedRepositoryOf } from "../src/index.js";
import { type LoopbackServer, serveOnLoopback } from "./http-loopback-support.js";
import { openOurs } from "./merge-native-helpers.js";
import { gitAsync, startTcpServer } from "./native-connect-support.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { gitOut, gitRun, putFile, testEnv } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

let root: string;
let counter = 0;
let refusing: LoopbackServer;
const git = (cwd: string, ...args: string[]) => gitOut(root, cwd, args).trim();

function hostEnvironment(compatibility: "2.43" | "2.56") {
  const env = testEnv(root);
  return createNodeGitHostEnvironment({
    env,
    hookRunner: createNodeHookRunner({ env, compatibility }),
  });
}

/**
 * `src`: `a.txt` and `sub/old.txt`; `dst`: a `blob:none` clone of it checked out sparse (cone
 * mode, the top directory only, so `sub/old.txt`'s blob is never fetched), its promisor remote
 * moved to the refusing server, configured as the file's header says. `src` then commits on
 * top: with `restore`, a tree adding `old.txt` with that same blob at the top (native pushers
 * with `pack.useSparse=false`, whose walk marks the whole edge tree uninteresting, do not send
 * the blob, which the receiver's branch reaches through `sub/`, so `read-tree -u` must fetch
 * it); else a new file `b.txt`, every object of which the push sends.
 */
function setup(restore: boolean): {
  dir: string;
  src: string;
  dst: string;
  marker: string;
  oldBlob: string;
} {
  const dir = join(root, `t${counter++}`);
  const src = join(dir, "src");
  const dst = join(dir, "dst");
  const marker = join(dir, "helper-ran");
  git(root, "init", "-q", "-b", "main", src);
  git(src, "config", "uploadpack.allowFilter", "true");
  putFile(src, "a.txt", "a\n");
  putFile(src, "sub/old.txt", "old content\n");
  git(src, "add", ".");
  git(src, "commit", "-qm", "one");
  const oldBlob = git(src, "rev-parse", "HEAD:sub/old.txt");
  git(
    root,
    "clone",
    "-q",
    "--filter=blob:none",
    "--no-checkout",
    "--no-local",
    `file://${src}`,
    dst,
  );
  git(dst, "sparse-checkout", "set", "--cone");
  git(dst, "checkout", "-q", "main");
  const config: [string, string][] = [
    ["remote.origin.url", `${refusing.baseUrl}/p.git`],
    ["credential.helper", `!f() { cat >/dev/null; echo "$1" >>"${marker}"; }; f`],
    ["receive.denyCurrentBranch", "updateInstead"],
    ["receive.autogc", "false"],
  ];
  for (const [k, v] of config) git(dst, "config", k, v);
  if (restore) git(src, "update-index", "--add", "--cacheinfo", `100644,${oldBlob},old.txt`);
  else {
    putFile(src, "b.txt", "b\n");
    git(src, "add", "b.txt");
  }
  git(src, "commit", "-qm", "two");
  return { dir, src, dst, marker, oldBlob };
}

/** A lazy read of `id` through `opened`'s store (refused or not found). */
async function lazyRead(opened: OpenedRepository, id: string): Promise<void> {
  await opened.history.objects?.get(id).catch(() => {});
}

describeGit("a served updateInstead push and the served store's promisor fetcher", () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "served-update-instead-"));
    git(root, "init", "-q", join(root, "host"));
    refusing = await serveOnLoopback(
      async () =>
        new Response("no\n", {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="example.com"' },
        }),
    );
  });

  afterAll(async () => {
    await refusing?.close();
    await removeTempDir(root);
  }, CLEANUP_TIMEOUT);

  // native git is what the fix departs from: its receive-pack's `read-tree -u -m` lazily
  // fetches the blob and asks the served configuration's helper (here refused with a 401)
  it("native git's updateInstead fetches the absent blob through the helper (the setup is sound)", async () => {
    const t = setup(true);
    const absent = gitRun(root, t.dst, ["cat-file", "-e", t.oldBlob], { GIT_NO_LAZY_FETCH: "1" });
    expect(absent.status).not.toBe(0);
    // async: the refusing server runs in this process
    const r = await gitAsync(
      root,
      t.src,
      ["-c", "pack.useSparse=false", "push", "../dst", "HEAD:refs/heads/main"],
      { GIT_TERMINAL_PROMPT: "0" },
    );
    expect(r.stderr).toContain("Could not update working tree to new HEAD");
    expect(existsSync(t.marker)).toBe(true);
  });

  for (const compatibility of ["2.43", "2.56"] as const) {
    for (const via of ["git://", "smart HTTP"] as const) {
      it(`served over ${via} (${compatibility}): no helper runs, the fetcher comes back`, async () => {
        const t = setup(false);
        if (via === "smart HTTP") git(t.dst, "config", "http.receivepack", "true");
        let opened: OpenedRepository | undefined;
        let before: unknown = "unset";
        const resolveRepository = createBasePathResolver({
          files: createNodeFilesApi({ rootDir: root }),
          exportAll: true,
          openRepository: async (gitDir) => {
            const host = await openOurs(root, hostEnvironment(compatibility), undefined, "host");
            const o = await openLocalRemote(host.workingCopy, `..${gitDir}`).catch(() => undefined);
            if (!o) return undefined;
            opened = o;
            before = o.history.objects?.promisor?.fetcher;
            const hooks = remoteHookSession(host.workingCopy, o);
            return servedRepositoryOf(o, hooks ? { hooks } : {});
          },
        });
        const rel = t.dst.slice(root.length);
        const url =
          via === "git://"
            ? await startTcpServer((duplex) =>
                serveGitConnection({ duplex, resolveRepository, enableReceivePack: true }),
              )
            : await serveOnLoopback(
                createServedFetchHandler({ resolveRepository, enableReceivePack: true }),
              );
        try {
          const base = "port" in url ? `git://127.0.0.1:${url.port}` : url.baseUrl;
          const r = await gitAsync(root, t.src, ["push", `${base}${rel}`, "HEAD:refs/heads/main"]);
          expect(r.status, r.stderr).toBe(0);
        } finally {
          await url.close();
        }
        expect(opened).toBeDefined();
        if (!opened) return;
        // updateInstead brought the worktree to the pushed commit
        expect(git(t.dst, "rev-parse", "main")).toBe(git(t.src, "rev-parse", "HEAD"));
        expect(existsSync(join(t.dst, "b.txt"))).toBe(true);
        expect(existsSync(t.marker)).toBe(false);
        // nothing a served push installed outlives it
        expect(opened.history.objects?.promisor?.fetcher).toBe(before);
        // and a later lazy read on the served store runs no helper of its configuration
        await lazyRead(opened, t.oldBlob);
        expect(existsSync(t.marker)).toBe(false);
      }, 60_000);
    }

    // a local push opens the target's store for the push alone and drops it after, so no
    // fetcher can outlive it there: this checks only that no helper runs during the push
    it(`local push (${compatibility}): no helper of the target's configuration runs`, async () => {
      const t = setup(false);
      const mine = await openOurs(
        root,
        hostEnvironment(compatibility),
        undefined,
        t.src.slice(root.length + 1),
      );
      const result = await mine
        .push()
        .setRemote("../dst")
        .setRefSpecs("HEAD:refs/heads/main")
        .call();
      expect(result.remoteUpdates.every((u) => u.status === "ok")).toBe(true);
      expect(existsSync(join(t.dst, "b.txt"))).toBe(true);
      expect(existsSync(t.marker)).toBe(false);
    }, 60_000);

    // ours refuses that push before the worktree update (statewalker/webrun-vcs#783: its
    // connectivity check does not take promised objects as git's `--exclude-promisor-objects`
    // does), so the worktree update is run here directly, its objects written into the clone
    // as receive-pack would have
    it(`the worktree update itself (${compatibility}): its lazy fetch asks no helper`, async () => {
      const t = setup(true);
      const tree = git(t.src, "rev-parse", "HEAD^{tree}");
      for (const id of [git(t.src, "rev-parse", "HEAD"), tree]) {
        const type = git(t.src, "cat-file", "-t", id);
        const body = gitOut(root, t.src, ["cat-file", type, id]);
        const written = execFileSync(
          "git",
          ["hash-object", "-w", "-t", type, "--stdin", "--literally"],
          {
            cwd: t.dst,
            env: testEnv(root, { GIT_NO_LAZY_FETCH: "1" }),
            input: Buffer.from(body, "latin1"),
          },
        )
          .toString()
          .trim();
        expect(written).toBe(id);
      }
      const host = await openOurs(root, hostEnvironment(compatibility), undefined, "host");
      const opened = await openLocalRemote(host.workingCopy, `..${t.dst.slice(root.length)}`);
      const worktrees = opened.worktrees;
      if (!worktrees) throw new Error("no worktrees");
      const before = opened.history.objects?.promisor?.fetcher;
      const verdict = await pushToDeploy(
        worktrees,
        "refs/heads/main",
        git(t.src, "rev-parse", "HEAD"),
      );
      // the blob's fetch is refused (401, no credentials asked), so the update fails as git's
      expect(verdict).toBe("Could not update working tree to new HEAD");
      expect(existsSync(t.marker)).toBe(false);
      expect(opened.history.objects?.promisor?.fetcher).toBe(before);
      await lazyRead(opened, t.oldBlob);
      expect(existsSync(t.marker)).toBe(false);
    }, 60_000);
  }
});

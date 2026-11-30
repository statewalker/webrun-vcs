/**
 * A served push's `receive.autogc` never leaves a promisor fetcher on the served store that
 * runs a credential helper the served repository's own configuration names
 * (statewalker/webrun-vcs#694). Native receive-pack's child `git maintenance run --auto` (2.5x)
 * or `git gc --auto` (2.43) reads that configuration; this project treats a served repository's
 * configuration as someone else's (#688), so while `afterPush` runs the store's promisor holds
 * a fetcher that asks no configured helper, and the fetcher it had before comes back after.
 *
 * The served repository names a promisor remote on a loopback server that answers every
 * request 401 (so a fetch through it would ask a helper), a `credential.helper` writing a
 * marker file, `maintenance.prefetch.enabled` and auto maintenance on.
 */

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
import { openLocalRemote, remoteHookSession } from "../src/commands/local-transport.js";
import { createPromisorFetcher, promisorOf } from "../src/commands/promisor-remote.js";
import { worktreeAdminWorkingCopy } from "../src/commands/worktree-support.js";
import { servedRepositoryOf } from "../src/index.js";
import { type LoopbackServer, serveOnLoopback } from "./http-loopback-support.js";
import { openOurs } from "./merge-native-helpers.js";
import { gitAsync, startTcpServer } from "./native-connect-support.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { gitOut, putFile, testEnv } from "./status-native-support.js";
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

/** A source with one commit and a bare target configured as the file's header says. */
function setup(): { dir: string; src: string; dst: string; marker: string } {
  const dir = join(root, `t${counter++}`);
  const src = join(dir, "src");
  const dst = join(dir, "dst");
  const marker = join(dir, "helper-ran");
  git(root, "init", "-q", "-b", "main", src);
  putFile(src, "a.txt", "a\n");
  git(src, "add", ".");
  git(src, "commit", "-qm", "one");
  git(root, "init", "-q", "--bare", "-b", "main", dst);
  const config: [string, string][] = [
    ["remote.p.url", `${refusing.baseUrl}/p.git`],
    ["remote.p.promisor", "true"],
    ["remote.p.partialclonefilter", "blob:none"],
    ["credential.helper", `!f() { cat >/dev/null; echo "$1" >>"${marker}"; }; f`],
    ["maintenance.prefetch.enabled", "true"],
    ["maintenance.auto", "true"],
    ["maintenance.autoDetach", "false"],
    ["gc.autoDetach", "false"],
    ["gc.auto", "1"],
    ["receive.autogc", "true"],
  ];
  for (const [k, v] of config) git(dst, "config", "--add", k, v);
  return { dir, src, dst, marker };
}

/** A lazy read of an object nobody has, through `opened`'s store (refused or not found). */
async function lazyRead(opened: OpenedRepository): Promise<void> {
  await opened.history.objects?.get("0123456789abcdef0123456789abcdef01234567").catch(() => {});
}

describeGit("a served push's receive.autogc and the served store's promisor fetcher", () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "served-autogc-"));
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

  // the lazy read is a check of the test itself: a fetcher that asks the configured helper
  // does run it against the refusing server
  it("a store fetcher asking the configured helper runs it (the setup is sound)", async () => {
    const t = setup();
    const host = await openOurs(root, hostEnvironment("2.56"), undefined, "host");
    const opened = await openLocalRemote(
      host.workingCopy,
      `../${t.dir.slice(root.length + 1)}/dst`,
    );
    const admin = await opened.worktrees?.openAdmin();
    if (!admin) throw new Error("no admin");
    const base = worktreeAdminWorkingCopy(admin);
    const environment = remoteHookSession(host.workingCopy, opened)?.hostEnvironment;
    const config = new Proxy(base.config, {
      get: (target, key) =>
        key === "environment" ? environment : Reflect.get(target, key, target),
    });
    const workingCopy = new Proxy(base, {
      get: (target, key) => (key === "config" ? config : Reflect.get(target, key, target)),
    });
    promisorOf(workingCopy)?.setFetcher(createPromisorFetcher(workingCopy));
    await lazyRead(opened);
    expect(existsSync(t.marker)).toBe(true);
  }, 60_000);

  for (const compatibility of ["2.43", "2.56"] as const) {
    for (const via of ["git://", "smart HTTP"] as const) {
      it(`served over ${via} (${compatibility}): no helper runs, the fetcher comes back`, async () => {
        const t = setup();
        // http-backend's rule: receive-pack over HTTP needs http.receivepack without a user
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
            // the last repository opened is the one receive-pack ran in
            opened = o;
            before = o.history.objects?.promisor?.fetcher;
            const hooks = remoteHookSession(host.workingCopy, o);
            return servedRepositoryOf(o, hooks ? { hooks } : {});
          },
        });
        const rel = t.dst.slice(root.length);
        if (via === "git://") {
          const daemon = await startTcpServer((duplex) =>
            serveGitConnection({ duplex, resolveRepository, enableReceivePack: true }),
          );
          try {
            const r = await gitAsync(root, t.src, [
              "push",
              `git://127.0.0.1:${daemon.port}${rel}`,
              "HEAD:refs/heads/main",
            ]);
            expect(r.status, r.stderr).toBe(0);
          } finally {
            await daemon.close();
          }
        } else {
          const server = await serveOnLoopback(
            createServedFetchHandler({ resolveRepository, enableReceivePack: true }),
          );
          try {
            const r = await gitAsync(root, t.src, [
              "push",
              `${server.baseUrl}${rel}`,
              "HEAD:refs/heads/main",
            ]);
            expect(r.status, r.stderr).toBe(0);
          } finally {
            await server.close();
          }
        }
        expect(opened).toBeDefined();
        if (!opened) return;
        expect(git(t.dst, "rev-parse", "main")).toBe(git(t.src, "rev-parse", "HEAD"));
        expect(existsSync(t.marker)).toBe(false);
        // nothing a served push installed outlives it
        expect(opened.history.objects?.promisor?.fetcher).toBe(before);
        // and a later lazy read on the served store runs no helper of its configuration
        await lazyRead(opened);
        expect(existsSync(t.marker)).toBe(false);
      }, 60_000);
    }

    // a local push opens the target's store for the push alone and drops it after, so no
    // fetcher can outlive it there: this checks only that no helper runs during the push
    it(`local push (${compatibility}): no helper of the target's configuration runs`, async () => {
      const t = setup();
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
      expect(git(t.dst, "rev-parse", "main")).toBe(git(t.src, "rev-parse", "HEAD"));
      expect(existsSync(t.marker)).toBe(false);
    }, 60_000);
  }
});

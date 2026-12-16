import { join } from "node:path";
import {
  fetchPromisedObjects,
  openHttpConnection,
  push,
  fetch as transportFetch,
} from "@statewalker/vcs-transport";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type EnrouteServer, recordOutcome } from "../src/index.js";
import {
  addNativeCommits,
  cloneAndFsck,
  commitFiles,
  describeEnroute,
  fsckExport,
  nativeCommits,
  nativeGit,
  nativeGitEnv,
  nativeHistory,
  ourCommits,
  ourRepo,
  requireNativeGit,
  START_TIMEOUT,
  settlesWithin,
  standIn,
  startServer,
  tempDirs,
} from "./helpers.js";
import { CLEANUP_TIMEOUT } from "./temp-dir-support.js";

/**
 * Enroute as a smart-HTTP server oracle (statewalker/webrun-vcs#946; the predictions are the
 * table in statewalker/statewalker-root#607's note, `enroute-and-webrun-vcs.md` §1): our
 * vcs-transport client fetches (v2 and v0) and pushes (v0) against `enroute dev`, and native
 * git judges the result: fresh native clones (the CI git may predate the 2.50 that Enroute's
 * thin packs need, so no native fetch) and `git fsck --strict`, on Enroute's side and on an
 * export of ours. Every outcome is recorded (`ENROUTE_RESULTS`, the workflow's job summary).
 */
describeEnroute("Enroute oracle · SHA-1 over smart HTTP (enroute dev)", () => {
  const tmp = tempDirs();
  let server: EnrouteServer;
  let env: NodeJS.ProcessEnv;
  let root: string;

  beforeAll(async () => {
    server = await startServer({ mode: "dev" });
    root = tmp.make();
    env = nativeGitEnv(tmp.make("enroute-home-"));
  }, START_TIMEOUT);
  afterAll(async () => {
    await server?.stop();
    await tmp.cleanup();
  }, CLEANUP_TIMEOUT);

  requireNativeGit();

  /** A native repository of `count` commits plus a branch and an annotated tag, pushed to `key`. */
  function seed(key: string, count = 6): { work: string; tip: string } {
    const work = join(tmp.make(), "w");
    const tip = nativeHistory(env, work, count);
    nativeGit(env, work, ["branch", "feature", "HEAD~2"]);
    nativeGit(env, work, ["tag", "-a", "v1", "-m", "release", "HEAD~1"]);
    nativeGit(env, work, ["push", "-q", server.repoUrl(key), "main", "feature", "v1"]);
    return { work, tip };
  }

  for (const version of [2, 0] as const) {
    it(`clones and fetches incrementally over protocol v${version}`, async () => {
      const key = `fetch-v${version}`;
      const { work, tip } = seed(key);
      const ours = await ourRepo();
      try {
        const local = { repository: ours.facade, refStore: ours.refStore };
        const url = server.repoUrl(key);
        const first = await transportFetch({ url, protocolVersion: version, ...local });
        expect(first.protocolVersion).toBe(version);
        expect(first.refUpdates.every((u) => u.status === "new")).toBe(true);
        expect(await ours.refStore.get("refs/heads/main")).toBe(tip);
        expect(await ours.refStore.get("refs/heads/feature")).toBe(
          nativeGit(env, work, ["rev-parse", "feature"]).trim(),
        );
        expect(await ours.refStore.get("refs/tags/v1")).toBe(
          nativeGit(env, work, ["rev-parse", "refs/tags/v1"]).trim(),
        );
        expect(await ourCommits(ours, tip)).toEqual(nativeCommits(env, work));
        await fsckExport(env, root, ours);

        const tip2 = addNativeCommits(env, work, 2, 100);
        nativeGit(env, work, ["push", "-q", url, "main"]);
        const second = await transportFetch({ url, protocolVersion: version, ...local });
        expect(await ours.refStore.get("refs/heads/main")).toBe(tip2);
        expect(second.refUpdates.find((u) => u.localRef === "refs/heads/main")?.status).toBe(
          "fast-forward",
        );
        expect(second.stats.haves).toBeGreaterThan(0);
        // incremental: fewer objects than the whole history, at least the new ones
        const fresh = nativeGit(env, work, ["rev-list", "--objects", `${tip}..${tip2}`])
          .trim()
          .split("\n").length;
        expect(second.packObjects).toBeLessThan(first.packObjects);
        expect(second.packObjects).toBeGreaterThanOrEqual(fresh);
        expect(await ourCommits(ours, tip2)).toEqual(nativeCommits(env, work));
        await fsckExport(env, root, ours);
        recordOutcome({
          feature: `Clone and fetch, v${version}`,
          predicted: "Works",
          observed: `works: ${first.packObjects} objects, then ${second.packObjects} (native rev-list: ${fresh} new)`,
          held: true,
        });
      } finally {
        await ours.close();
      }
    });
  }

  it("our v0 push creates a repository, fast-forwards, pushes atomically with options and deletes; native clones pass fsck --strict", async () => {
    const key = "push-ours";
    const url = server.repoUrl(key);
    const ours = await ourRepo();
    try {
      const local = { repository: ours.facade, refStore: ours.refStore };
      await commitFiles(ours, "ours 1", { "a.txt": "ours\n" });
      const tip = await commitFiles(ours, "ours 2", { "a.txt": "ours 2\n", "b.txt": "b\n" });
      const pushed = await push({ url, ...local, refspecs: ["main"] });
      expect(pushed.ok, JSON.stringify(pushed.updates)).toBe(true);
      expect(pushed.updates.map((u) => u.summary)).toEqual(["[new branch]"]);
      let clone = cloneAndFsck(env, root, url);
      expect(nativeGit(env, clone, ["rev-parse", "HEAD"]).trim()).toBe(tip);
      expect(nativeCommits(env, clone)).toEqual(await ourCommits(ours, tip));

      // a fast-forward: thin against the remote tip
      const tip2 = await commitFiles(ours, "ours 3", { "a.txt": "ours 3\n", "b.txt": "b\n" });
      const again = await push({ url, ...local, refspecs: ["refs/heads/main:refs/heads/main"] });
      expect(again.ok, JSON.stringify(again.updates)).toBe(true);
      expect(again.updates[0]?.summary).toBe(`${tip.slice(0, 7)}..${tip2.slice(0, 7)}`);

      // atomic, with a push option, two refs at once
      const both = await push({
        url,
        ...local,
        refspecs: ["refs/heads/main:refs/heads/topic", "refs/heads/main:refs/heads/other"],
        atomic: true,
        pushOptions: ["ci.skip"],
      });
      expect(both.ok, JSON.stringify(both.updates)).toBe(true);
      expect(both.capabilities).toEqual(expect.arrayContaining(["atomic", "push-options"]));

      const deleted = await push({ url, ...local, refspecs: [":refs/heads/other"] });
      expect(deleted.ok, JSON.stringify(deleted.updates)).toBe(true);
      expect(deleted.updates[0]?.summary).toBe("[deleted]");

      clone = cloneAndFsck(env, root, url);
      expect(nativeGit(env, clone, ["rev-parse", "HEAD"]).trim()).toBe(tip2);
      const remote = nativeGit(env, clone, ["ls-remote", "origin"]);
      expect(remote).toContain(`${tip2}\trefs/heads/topic`);
      expect(remote).not.toContain("refs/heads/other");
      recordOutcome({
        feature: "Push (v0): new repository, fast-forward, atomic, -o, delete",
        predicted: "Works",
        observed: `works; advertised: ${both.capabilities.join(" ")}`,
        held: true,
      });
    } finally {
      await ours.close();
    }
  });

  it("shallow: depth 1, deepen to 3, unshallow", async () => {
    const key = "shallow";
    const { work, tip } = seed(key, 10);
    const ours = await ourRepo();
    try {
      const base = {
        url: server.repoUrl(key),
        repository: ours.facade,
        refStore: ours.refStore,
        refspecs: ["+refs/heads/main:refs/remotes/origin/main"],
      };
      const shallow = await transportFetch({ ...base, depth: 1 });
      expect(shallow.shallow).toEqual({ before: [], after: [tip] });
      expect(await ours.facade.has(nativeGit(env, work, ["rev-parse", "HEAD~1"]).trim())).toBe(
        false,
      );
      await fsckExport(env, root, ours);

      const deeper = await transportFetch({ ...base, depth: 3 });
      expect(deeper.shallow.after).toEqual([nativeGit(env, work, ["rev-parse", "HEAD~2"]).trim()]);
      await fsckExport(env, root, ours);

      const full = await transportFetch({ ...base, unshallow: true });
      expect(full.shallow.after).toEqual([]);
      expect(await ourCommits(ours, tip)).toEqual(nativeCommits(env, work));
      await fsckExport(env, root, ours);
      recordOutcome({
        feature: "`depth`, deepen, unshallow",
        predicted: "Works",
        observed: "works",
        held: true,
      });
    } finally {
      await ours.close();
    }
  });

  it("partial clone (filter=blob:none), then a promisor fetch of one blob by id", async () => {
    const key = "partial";
    const { work, tip } = seed(key, 4);
    const ours = await ourRepo();
    try {
      const url = server.repoUrl(key);
      const filtered = await transportFetch({
        url,
        repository: ours.facade,
        refStore: ours.refStore,
        refspecs: ["+refs/heads/main:refs/heads/main"],
        filter: "blob:none",
      });
      expect(await ours.refStore.get("refs/heads/main")).toBe(tip);
      expect(await ourCommits(ours, tip)).toEqual(nativeCommits(env, work));
      const tree = nativeGit(env, work, ["rev-parse", "HEAD^{tree}"]).trim();
      const blob = nativeGit(env, work, ["rev-parse", "HEAD:f0.txt"]).trim();
      expect(await ours.facade.has(tree)).toBe(true);
      expect(await ours.facade.has(blob)).toBe(false);

      const connection = await openHttpConnection({ url });
      try {
        await fetchPromisedObjects(connection, {
          repository: ours.facade,
          ids: [blob],
          filter: "blob:none",
          url,
        });
      } finally {
        await connection.close();
      }
      expect(await ours.facade.has(blob)).toBe(true);
      const bytes: Uint8Array[] = [];
      const content = await ours.history.blobs.load(blob);
      expect(content).toBeDefined();
      for await (const chunk of content ?? []) bytes.push(chunk);
      expect(Buffer.concat(bytes).toString()).toBe(
        nativeGit(env, work, ["cat-file", "blob", blob]),
      );
      recordOutcome({
        feature: "`filter=blob:none`, promisor lazy fetch",
        predicted: "Works",
        observed: `works: ${filtered.packObjects} objects filtered, then the blob by id`,
        held: true,
      });
    } finally {
      await ours.close();
    }
  });

  const refusals: [string, { deepenSince?: Date; deepenNot?: string[] }][] = [
    ["`--shallow-since` (deepen-since)", { deepenSince: new Date("2026-01-01T00:02:00Z") }],
    ["`--shallow-exclude` (deepen-not)", { deepenNot: ["feature"] }],
  ];
  for (const [feature, option] of refusals) {
    it(`${feature} fails cleanly, leaving both repositories intact`, async (ctx) => {
      if (standIn) ctx.skip(); // git http-backend serves these: Enroute's refusal is the point
      const key = `refuse-${"deepenSince" in option ? "since" : "not"}`;
      const { tip } = seed(key);
      const ours = await ourRepo();
      try {
        const url = server.repoUrl(key);
        const outcome = await settlesWithin(60_000, (signal) =>
          transportFetch({
            url,
            repository: ours.facade,
            refStore: ours.refStore,
            refspecs: ["+refs/heads/main:refs/heads/main"],
            signal,
            ...option,
          }),
        );
        const observed = outcome.ok ? "succeeded" : `refused: ${outcome.error.message}`;
        recordOutcome({
          feature,
          predicted: "Server error",
          observed,
          held: !outcome.ok && !/^HANG/.test(outcome.error.message),
        });
        expect(outcome.ok, observed).toBe(false);
        if (!outcome.ok) {
          expect(outcome.error.message).not.toMatch(/^HANG/);
          expect(outcome.error.message.length).toBeGreaterThan(0);
        }
        // nothing half-written on our side, nothing changed on Enroute's
        expect(await ours.refStore.get("refs/heads/main")).toBeUndefined();
        const clone = cloneAndFsck(env, root, url);
        expect(nativeGit(env, clone, ["rev-parse", "HEAD"]).trim()).toBe(tip);
      } finally {
        await ours.close();
      }
    });
  }

  it("a signed push (--signed) is refused as git refuses it, and nothing moves", async () => {
    const key = "signed";
    const url = server.repoUrl(key);
    const ours = await ourRepo();
    try {
      const local = { repository: ours.facade, refStore: ours.refStore };
      const tip = await commitFiles(ours, "base", { "a.txt": "a\n" });
      expect((await push({ url, ...local, refspecs: ["main"] })).ok).toBe(true);
      await commitFiles(ours, "signed", { "a.txt": "signed\n" });
      let signerAsked = false;
      const outcome = await settlesWithin(60_000, (signal) =>
        push({
          url,
          ...local,
          refspecs: ["main"],
          signed: "always",
          pushCertSigner: {
            pusher: async () => "Ada <ada@example.com>",
            date: () => ({ timestamp: 1767225600, tzOffset: "+0000" }),
            sign: async () => {
              signerAsked = true;
              throw new Error("no certificate expected");
            },
          },
          signal,
        }),
      );
      const observed = outcome.ok ? "pushed" : `refused: ${outcome.error.message}`;
      const held =
        !outcome.ok && /does not support --signed push/.test(outcome.error.message) && !signerAsked;
      recordOutcome({
        feature: "Signed push (`--signed`)",
        predicted: "Refused, as git refuses (no `push-cert`)",
        observed,
        held,
      });
      expect(outcome.ok, observed).toBe(false);
      if (!outcome.ok) expect(outcome.error.message).toMatch(/does not support --signed push/);
      expect(signerAsked).toBe(false);
      const clone = cloneAndFsck(env, root, url);
      expect(nativeGit(env, clone, ["rev-parse", "HEAD"]).trim()).toBe(tip);
    } finally {
      await ours.close();
    }
  });

  it("an OPTIONS preflight: Enroute's CORS answer", async (ctx) => {
    if (standIn) ctx.skip();
    seed("cors", 3);
    const answers: string[] = [];
    let held = true;
    for (const path of [
      "info/refs?service=git-upload-pack",
      "git-upload-pack",
      "git-receive-pack",
    ]) {
      const response = await fetch(`${server.repoUrl("cors")}/${path}`, {
        method: "OPTIONS",
        headers: {
          Origin: "https://app.example",
          "Access-Control-Request-Method": path.includes("info/refs") ? "GET" : "POST",
          "Access-Control-Request-Headers": "git-protocol,content-type",
        },
      });
      await response.arrayBuffer();
      const cors = [...response.headers.keys()].filter((h) => h.startsWith("access-control-"));
      answers.push(
        `${path}: ${response.status}${cors.length ? ` with ${cors.join(", ")}` : ", no Access-Control-*"}`,
      );
      if (response.status !== 405 || cors.length > 0) held = false;
    }
    recordOutcome({
      feature: "CORS preflight (`OPTIONS`)",
      predicted: "405, no `Access-Control-*` header",
      observed: answers.join("; "),
      held,
    });
    expect(held, answers.join("\n")).toBe(true);
  });
});

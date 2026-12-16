import { push, fetch as transportFetch } from "@statewalker/vcs-transport";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type EnrouteServer, recordOutcome } from "../src/index.js";
import {
  cloneAndFsck,
  commitFiles,
  describeEnroute,
  fsckExport,
  nativeCommits,
  nativeGit,
  nativeGitEnv,
  ourCommits,
  ourRepo,
  requireNativeGit,
  START_TIMEOUT,
  startServer,
  tempDirs,
} from "./helpers.js";
import { CLEANUP_TIMEOUT } from "./temp-dir-support.js";

/**
 * A SHA-256 repository on Enroute (statewalker/webrun-vcs#946). `enroute dev` cannot allow
 * SHA-256, so the node runs as `enroute serve` with the dev configuration plus
 * `[ledger] allow_sha256 = true`, and the repository is made with
 * `enroute repo create <key> --object-format sha256` before our client pushes to it.
 */
describeEnroute("Enroute oracle · SHA-256 (enroute serve, allow_sha256)", () => {
  const tmp = tempDirs();
  let server: EnrouteServer;
  let env: NodeJS.ProcessEnv;
  let root: string;

  beforeAll(async () => {
    server = await startServer({ mode: "serve" });
    root = tmp.make();
    env = nativeGitEnv(tmp.make("enroute-home-"));
  }, START_TIMEOUT);
  afterAll(async () => {
    await server?.stop();
    await tmp.cleanup();
  }, CLEANUP_TIMEOUT);

  requireNativeGit();

  it("a repository created SHA-256 round-trips: our push, native clone and fsck, our fetch v2 and v0", async () => {
    const key = "sha256-roundtrip";
    const created = await server.createRepo(key, "sha256");
    const url = server.repoUrl(key);
    const ours = await ourRepo("sha256");
    try {
      await commitFiles(ours, "s1", { "a.txt": "one\n" });
      const tip = await commitFiles(ours, "s2", { "a.txt": "two\n", "b.txt": "b\n" });
      expect(tip).toHaveLength(64);
      const pushed = await push({
        url,
        repository: ours.facade,
        refStore: ours.refStore,
        refspecs: ["main"],
      });
      expect(pushed.ok, JSON.stringify(pushed.updates)).toBe(true);
      expect(pushed.capabilities).toContain("object-format=sha256");

      const clone = cloneAndFsck(env, root, url);
      expect(nativeGit(env, clone, ["rev-parse", "--show-object-format"]).trim()).toBe("sha256");
      expect(nativeGit(env, clone, ["rev-parse", "HEAD"]).trim()).toBe(tip);
      expect(nativeCommits(env, clone)).toEqual(await ourCommits(ours, tip));

      const versions: string[] = [];
      for (const version of [2, 0] as const) {
        const back = await ourRepo("sha256");
        try {
          const fetched = await transportFetch({
            url,
            protocolVersion: version,
            repository: back.facade,
            refStore: back.refStore,
            refspecs: ["+refs/heads/*:refs/heads/*"],
          });
          expect(fetched.protocolVersion).toBe(version);
          expect(await back.refStore.get("refs/heads/main")).toBe(tip);
          expect(await ourCommits(back, tip)).toEqual(nativeCommits(env, clone));
          await fsckExport(env, root, back, { objectFormat: "sha256" });
          versions.push(`v${version}: ${fetched.packObjects} objects`);
        } finally {
          await back.close();
        }
      }
      recordOutcome({
        feature: "SHA-256 repository (`repo create --object-format sha256`, `allow_sha256`)",
        predicted: "Works if created SHA-256 first",
        observed: `works: push, native clone + fsck --strict, fetch ${versions.join(", ")}${created.trim() ? `; repo create said: ${created.trim()}` : ""}`,
        held: true,
      });
    } finally {
      await ours.close();
    }
  });

  it("a SHA-1 push to the SHA-256 repository is refused cleanly", async () => {
    const key = "sha256-mismatch";
    await server.createRepo(key, "sha256");
    const url = server.repoUrl(key);
    const ours = await ourRepo("sha1");
    try {
      await commitFiles(ours, "s1", { "a.txt": "one\n" });
      // git's send-pack refuses before sending anything (`ObjectFormatMismatchError`)
      const refused = await push({
        url,
        repository: ours.facade,
        refStore: ours.refStore,
        refspecs: ["main"],
      }).then(
        () => undefined,
        (e: Error) => e,
      );
      recordOutcome({
        feature: "SHA-1 push into a SHA-256 repository",
        predicted: "Refused (the format is fixed per repository)",
        observed: refused ? `refused: ${refused.message}` : "pushed",
        held: refused !== undefined,
      });
      expect(refused?.message).toMatch(/does not support this repository's hash algorithm/);
    } finally {
      await ours.close();
    }
  });
});

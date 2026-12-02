/**
 * The server's side-band messages as a git client writes them to stderr (sideband.c's
 * `demultiplex_sideband`: `remote: <line>` plus eight spaces, its own CR or LF, a line split
 * across packets held until its end), against native git: `FetchResult.remoteStderr` beside
 * native `git fetch`'s stderr from native upload-pack (`git daemon` over TCP, protocol v0 and
 * v2, with and without `--progress`), and `PushResult.remoteStderr` beside native `git push`'s
 * for a local push whose receive hooks print (control characters, a line split across writes,
 * a CR, a last line without its newline). git 2.55+ masks control characters
 * (`sideband.allowControlCharacters`, URL-matched by transport.c's `sideband_apply_url_config`),
 * 2.43 writes them raw; the versions in between follow neither, so the twins skip there.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultTransports, remoteStderrOf } from "@statewalker/vcs-transport";
import {
  createNodeGitHostEnvironment,
  createNodeHookRunner,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Git } from "../src/index.js";
import { openOurs } from "./merge-native-helpers.js";
import { gitAsync, openTcpSocket } from "./native-connect-support.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { nativeAtLeast } from "./plumbing-native-support.js";
import { gitOut, gitRun, testEnv } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

/** git 2.43 writes control characters raw, 2.55+ masks them; 2.44 to 2.54 do neither alike. */
const relayCompatibility: "2.43" | "2.56" | undefined = !nativeGitAvailable()
  ? undefined
  : nativeAtLeast(2, 55)
    ? "2.56"
    : nativeAtLeast(2, 44)
      ? undefined
      : "2.43";

const describeGit =
  relayCompatibility !== undefined && process.platform === "linux" ? describe : describe.skip;
const compatibility = relayCompatibility ?? "2.43";

let root: string;
let counter = 0;
let daemon: ChildProcess | undefined;
let port = 0;
/** The global config the daemon's upload-pack reads (its pack-objects hook) */
let globalConfig: string;

const git = (cwd: string, ...args: string[]) => gitOut(root, cwd, args);
const fresh = (name: string) => join(root, `${name}-${counter++}`);

/** The `remote: ` pieces of a stderr, each with its own CR or LF (a held one without). */
function remotePieces(stderr: string): string[] {
  return (stderr.match(/[^\r\n]*(?:[\r\n]|$)/g) ?? []).filter((p) => p.startsWith("remote: "));
}

/** A free TCP port on 127.0.0.1. */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const p = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(p));
    });
  });
}

/** Waits until something listens on `127.0.0.1:<p>`. */
async function listening(p: number): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const ok = await new Promise<boolean>((resolve) => {
      const s = new Socket();
      s.once("connect", () => {
        s.destroy();
        resolve(true);
      });
      s.once("error", () => resolve(false));
      s.connect(p, "127.0.0.1");
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("git daemon does not listen");
}

/** Our working copy of the repository at `dir` (below `root`). */
function oursAt(dir: string): Promise<Git> {
  return openOurs(
    root,
    createNodeGitHostEnvironment({
      env: testEnv(root),
      hookRunner: createNodeHookRunner({ compatibility }),
    }),
    undefined,
    dir.slice(root.length + 1),
  );
}

describeGit("side-band messages as git writes them (remote: lines)", () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "sideband-stderr-"));
    const src = join(root, "src.git");
    const work = join(root, "work");
    mkdirSync(work);
    git(work, "init", "-q", "-b", "main");
    for (let i = 0; i < 5; i++) {
      writeFileSync(join(work, `f${i}.txt`), `${"line\n".repeat(20 * (i + 1))}${i}\n`);
      git(work, "add", ".");
      git(work, "commit", "-q", "-m", `c${i}`);
    }
    git(root, "clone", "-q", "--bare", work, src);
    git(root, "clone", "-q", "--bare", work, join(root, "fail.git"));
    // pack-objects' stderr reaches the client on band 2 whether or not it asked for progress
    const hook = join(root, "pack-hook");
    writeFileSync(
      hook,
      [
        "#!/bin/sh",
        // a repository named fail.git: pack-objects dies, upload-pack aborts on band 3
        "case \"$PWD\" in *fail.git) printf 'dying \\033[31mnow\\n' >&2; exit 1;; esac",
        "printf 'hook: \\033[31mred\\033[m bell\\007 del\\177 \\033[2Kerase\\n' >&2",
        "printf 'split ' >&2",
        "sleep 0.2",
        "printf 'line\\n' >&2",
        "printf 'half\\rway\\r' >&2",
        'exec "$@"',
        "",
      ].join("\n"),
    );
    chmodSync(hook, 0o755);
    globalConfig = join(root, "gitconfig");
    writeFileSync(globalConfig, `[uploadpack]\n\tpackObjectsHook = ${hook}\n`);
    port = await freePort();
    daemon = spawn(
      "git",
      [
        "daemon",
        "--reuseaddr",
        "--listen=127.0.0.1",
        `--port=${port}`,
        "--export-all",
        `--base-path=${root}`,
        root,
      ],
      { env: testEnv(root, { GIT_CONFIG_GLOBAL: globalConfig }), stdio: "ignore" },
    );
    await listening(port);
  }, 60_000);

  afterAll(async () => {
    daemon?.kill();
    await removeTempDir(root);
  }, CLEANUP_TIMEOUT);

  const url = () => `git://127.0.0.1:${port}/src.git`;

  /** Config both twins get: `protocol.version`, and any `sideband.*` keys. */
  function twin(version: 0 | 2, config: [string, string][]): string {
    const dir = fresh(`v${version}`);
    git(root, "init", "-q", dir);
    git(dir, "config", "protocol.version", String(version));
    for (const [key, value] of config) git(dir, "config", key, value);
    return dir;
  }

  const cases: { label: string; progress: boolean; config: (u: string) => [string, string][] }[] = [
    { label: "--progress", progress: true, config: () => [] },
    { label: "no progress", progress: false, config: () => [] },
    {
      label: "--progress, allowControlCharacters=true",
      progress: true,
      config: () => [["sideband.allowControlCharacters", "true"]],
    },
    {
      label: "sideband.<url>.allowControlCharacters=false over a plain true",
      progress: false,
      config: (u) => [
        ["sideband.allowControlCharacters", "true"],
        [`sideband.${u}.allowControlCharacters`, "false"],
      ],
    },
    {
      label: "allowControlCharacters=color,erase",
      progress: false,
      config: () => [["sideband.allowControlCharacters", "color,erase"]],
    },
  ];

  for (const version of [0, 2] as const) {
    for (const c of cases) {
      it(`t5702-protocol-v2.sh: "fetch with git:// using protocol v2" remote lines (v${version}, ${c.label})`, async () => {
        const config = c.config(url());
        const nativeDir = twin(version, config);
        const native = await gitAsync(root, nativeDir, [
          "fetch",
          ...(c.progress ? ["--progress"] : []),
          url(),
          "+refs/heads/*:refs/remotes/origin/*",
        ]);
        expect(native.status, native.stderr).toBe(0);
        const mineDir = twin(version, config);
        const mine = await oursAt(mineDir);
        const command = mine
          .fetch()
          .setRemote(url())
          .setRefSpecs("+refs/heads/*:refs/remotes/origin/*")
          .setCompatibility(compatibility)
          .setTransports(createDefaultTransports({ openSocket: openTcpSocket }));
        if (c.progress) command.setProgressMessageCallback(() => {});
        const result = await command.call();
        expect(remotePieces(native.stderr).length).toBeGreaterThan(0);
        expect(remotePieces(result.remoteStderr ?? "")).toEqual(remotePieces(native.stderr));
        // nothing but the relay's pieces
        expect(remotePieces(result.remoteStderr ?? "").join("")).toBe(result.remoteStderr);
      }, 60_000);
    }
  }

  for (const version of [0, 2] as const) {
    it(`a band-3 abort after band-2 lines: remoteStderrOf(error) (v${version})`, async () => {
      const failUrl = `git://127.0.0.1:${port}/fail.git`;
      // a v0 upload-pack dies while the client may still be writing: the reset can drop its
      // last packets (native git then says only "unexpected disconnect"), so the native run is
      // retried until they come, as lostRefusal does in upload-pack-config-native
      let native = { status: 0 as number | null, stdout: "", stderr: "" };
      for (let attempt = 0; attempt < 10; attempt++) {
        native = await gitAsync(root, twin(version, []), [
          "fetch",
          failUrl,
          "+refs/heads/*:refs/remotes/origin/*",
        ]);
        if (native.stderr.includes("remote: aborting")) break;
      }
      expect(native.status).not.toBe(0);
      // ours meets the same race: retried alike
      let error: unknown;
      for (let attempt = 0; attempt < 10; attempt++) {
        const mine = await oursAt(twin(version, []));
        error = await mine
          .fetch()
          .setRemote(failUrl)
          .setRefSpecs("+refs/heads/*:refs/remotes/origin/*")
          .setCompatibility(compatibility)
          .setTransports(createDefaultTransports({ openSocket: openTcpSocket }))
          .call()
          .then(
            () => undefined,
            (e: unknown) => e,
          );
        if (remoteStderrOf(error)?.includes("remote: aborting")) break;
      }
      expect(error).toBeDefined();
      // the hook's line on band 2, upload-pack's abort on band 3
      expect(native.stderr).toContain("remote: aborting due to possible repository corruption");
      expect(remotePieces(remoteStderrOf(error) ?? "")).toEqual(remotePieces(native.stderr));
    }, 60_000);
  }

  // ── push: receive hooks printing ────────────────────────────────────────────────────

  const hookScript = (name: string) =>
    [
      "#!/bin/sh",
      `printf '${name}: \\033[31mred\\033[m bell\\007 del\\177 \\033[1Aup\\n'`,
      "printf 'split '",
      "sleep 0.2",
      "printf 'line\\n'",
      "printf 'progress 50%%\\rprogress 100%%\\n'",
      "printf 'no newline at the end'",
      "",
    ].join("\n");

  /** A pusher and its bare remote, the remote's hooks printing. */
  function pushTwin(config: [string, string][]): string {
    const dir = fresh("push");
    mkdirSync(dir);
    const bare = join(dir, "bare.git");
    git(root, "clone", "-q", "--bare", join(root, "src.git"), bare);
    for (const hook of ["pre-receive", "post-receive"]) {
      writeFileSync(join(bare, "hooks", hook), hookScript(hook));
      chmodSync(join(bare, "hooks", hook), 0o755);
    }
    const work = join(dir, "work");
    git(root, "clone", "-q", bare, work);
    for (const [key, value] of config) git(work, "config", key, value);
    writeFileSync(join(work, "new.txt"), "new\n");
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "new");
    return work;
  }

  const pushCases: { label: string; config: (u: string) => [string, string][] }[] = [
    { label: "defaults", config: () => [] },
    {
      label: "allowControlCharacters=true",
      config: () => [["sideband.allowControlCharacters", "true"]],
    },
    {
      label: "allowControlCharacters=cursor",
      config: () => [["sideband.allowControlCharacters", "cursor"]],
    },
  ];

  for (const c of pushCases) {
    it(`t5401-update-hooks.sh: "send-pack stderr contains hook messages" (${c.label})`, async () => {
      const nativeWork = pushTwin(c.config(""));
      const native = gitRun(root, nativeWork, ["push", "origin", "main"]);
      expect(native.status, native.stderr).toBe(0);
      const mineWork = pushTwin(c.config(""));
      const mine = await oursAt(mineWork);
      const result = await mine
        .push()
        .setRemote("origin")
        .setRefSpecs("main")
        .setCompatibility(compatibility)
        .call();
      expect(remotePieces(native.stderr).length).toBeGreaterThan(0);
      expect(remotePieces(result.remoteStderr ?? "")).toEqual(remotePieces(native.stderr));
    }, 60_000);
  }
});

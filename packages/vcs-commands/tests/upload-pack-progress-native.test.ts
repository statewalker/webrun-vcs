/**
 * upload-pack's progress (band 2) against native git: pack-objects' phases as progress.c
 * writes them through upload-pack (`create_pack_file`'s `--progress` unless the client sent
 * `no-progress`): `Enumerating objects: N, done.`, `Counting objects: P% (k/n)` per percent
 * change then `..., done.`, `Compressing objects: ...` over `nr_deltas`, and `Total N (delta D),
 * reused R (delta RD), pack-reused P` (` (from M)` from 2.44). A native client fetches with
 * `--progress` from native upload-pack (file://) and from ours (git://), protocol v0 and v2,
 * from a repository of loose objects (`pack.threads=1`, so native's delta search is ours); the
 * `remote: ` text of both is compared. Without `--progress` neither sends any.
 */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBasePathResolver, serveGitConnection } from "@statewalker/vcs-transport";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
  createNodeHookRunner,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openLocalRemote } from "../src/commands/local-transport.js";
import { type Git, servedRepositoryOf } from "../src/index.js";
import { openOurs } from "./merge-native-helpers.js";
import { gitAsync, startTcpServer } from "./native-connect-support.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { nativeCompatibility } from "./plumbing-native-support.js";
import { gitOut, testEnv } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

let root: string;
let host: Git;
let server: { port: number; close(): Promise<void> } | undefined;
let counter = 0;
const git = (cwd: string, ...args: string[]) => gitOut(root, cwd, args);

/** The `remote: ` pieces of a stderr, each with its own CR or LF. */
function remotePieces(stderr: string): string[] {
  return (stderr.match(/[^\r\n]*(?:[\r\n]|$)/g) ?? []).filter((p) => p.startsWith("remote: "));
}

describeGit("upload-pack progress (band 2)", () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "upload-pack-progress-"));
    const work = join(root, "work");
    mkdirSync(work);
    git(work, "init", "-q", "-b", "main");
    let date = 1112911993;
    for (let i = 0; i < 6; i++) {
      // files that delta against their earlier versions, and some that do not
      writeFileSync(join(work, "grow.txt"), `${"line of text\n".repeat(40 + 10 * i)}`);
      writeFileSync(join(work, `new${i}.txt`), `${String(i).repeat(120)}\n`);
      git(work, "add", ".");
      date += 60;
      gitOut(root, work, ["commit", "-q", "-m", `c${i}`], {
        GIT_AUTHOR_DATE: `${date} +0000`,
        GIT_COMMITTER_DATE: `${date} +0000`,
      });
    }
    // a bare copy of loose objects only (clone --no-local packs; copy the objects instead)
    const src = join(root, "src.git");
    git(root, "init", "-q", "--bare", src);
    git(work, "push", "-q", src, "main");
    git(src, "config", "pack.threads", "1");
    mkdirSync(join(root, "host"));
    git(join(root, "host"), "init", "-q");
    host = await openOurs(
      root,
      createNodeGitHostEnvironment({
        env: testEnv(root),
        hookRunner: createNodeHookRunner({ compatibility: nativeCompatibility() }),
      }),
      undefined,
      "host",
    );
    const resolveRepository = createBasePathResolver({
      files: createNodeFilesApi({ rootDir: root }),
      exportAll: true,
      openRepository: async (gitDir) => {
        const opened = await openLocalRemote(host.workingCopy, `..${gitDir}`).catch(
          () => undefined,
        );
        return opened
          ? servedRepositoryOf(opened, { host: { compatibility: nativeCompatibility() } })
          : undefined;
      },
    });
    server = await startTcpServer(async (duplex) => {
      await serveGitConnection({ duplex, resolveRepository });
    });
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    await removeTempDir(root);
  }, CLEANUP_TIMEOUT);

  /** A native fetch of `main` from `url` into a fresh repository: its stderr. */
  async function nativeFetch(url: string, version: 0 | 2, progress: boolean): Promise<string> {
    const dir = join(root, `d${counter++}`);
    git(root, "init", "-q", dir);
    const r = await gitAsync(root, dir, [
      "-c",
      `protocol.version=${version}`,
      "fetch",
      ...(progress ? ["--progress"] : []),
      url,
      "+refs/heads/main:refs/remotes/origin/main",
    ]);
    expect(r.status, r.stderr).toBe(0);
    return r.stderr;
  }

  for (const version of [0, 2] as const) {
    it(`t5702-protocol-v2.sh: "fetch with git:// using protocol v2" progress (v${version})`, async () => {
      const native = remotePieces(
        await nativeFetch(`file://${join(root, "src.git")}`, version, true),
      );
      const ours = remotePieces(
        await nativeFetch(`git://127.0.0.1:${server?.port}/src.git`, version, true),
      );
      expect(native.some((p) => p.includes("Total "))).toBe(true);
      // the phases' final lines and the Total line
      const done = (pieces: string[]) => pieces.filter((p) => p.endsWith("\n"));
      expect(done(ours)).toEqual(done(native));
      // the percent updates too: they follow the counts
      expect(ours).toEqual(native);
    }, 60_000);

    it(`no-progress: no band-2 text (v${version})`, async () => {
      expect(
        remotePieces(await nativeFetch(`git://127.0.0.1:${server?.port}/src.git`, version, false)),
      ).toEqual([]);
      expect(
        remotePieces(await nativeFetch(`file://${join(root, "src.git")}`, version, false)),
      ).toEqual([]);
    }, 60_000);
  }
});

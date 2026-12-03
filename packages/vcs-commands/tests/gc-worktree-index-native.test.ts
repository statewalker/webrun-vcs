/**
 * gc, repack and prune read the index of every worktree (pack-objects' `--indexed-objects`,
 * prune's `mark_reachable_objects`): an index they cannot read is git's death, named as
 * `worktree_git_path` names it, with gc's own line after it (2.43's `fatal: failed to run
 * repack`, 2.5x's `error: failed to run (null)`); what gc did before its repack stays done
 * (statewalker/webrun-vcs#837). Twins are `cp -a` copies of one fixture (`copyTwin`).
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRepositoryFromEnvironment } from "@statewalker/vcs-store-files";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
  createNodeHookRunner,
} from "@statewalker/vcs-utils-node/files";
import type { WorkingCopy } from "@statewalker/vcs-working-tree";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Git } from "../src/index.js";
import {
  copyTwin,
  gcEnv,
  gcSnapshot,
  NativeRepo,
  newCase,
  REFLOG_EXPIRY_DEFAULTS,
} from "./gc-native-twins-support.js";
import { nativeIs25x } from "./hooks-native-support.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

describeGit("gc, repack and prune with a worktree's unreadable index, as native git", () => {
  let home: string;
  let n = 0;
  beforeAll(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "gc-wt-index-")));
  });
  afterAll(() => removeTempDir(home), CLEANUP_TIMEOUT);

  /**
   * `<case>/src`: `repo` with two commits, a branch, loose refs and objects, and a linked
   * worktree `wt`; with `bare`, also `b.git` (a bare clone) with a linked worktree `bwt`.
   */
  function fixture(bare = false): string {
    const caseDir = newCase(home, `c${n++}`);
    const src = join(caseDir, "src");
    const repo = new NativeRepo(home, join(src, "repo"));
    new NativeRepo(home, src).git(["init", "-q", "-b", "main", "repo"]);
    repo.commit("one", { f: "a\n", "d/g": "g\n" });
    repo.git(["branch", "side"]);
    repo.git(["worktree", "add", "-q", join(src, "wt"), "-b", "w"]);
    repo.commit("two", { h: "h\n" });
    repo.blob("unreachable\n");
    if (bare) {
      new NativeRepo(home, src).git(["clone", "-q", "--bare", join(src, "repo"), "b.git"]);
      new NativeRepo(home, join(src, "b.git")).git(["worktree", "add", "-q", join(src, "bwt")], {
        env: { GIT_DIR: join(src, "b.git") },
      });
    }
    return caseDir;
  }

  /** Native `git <args>` in `cwd` (gc's reflog expiry pinned to the documented defaults). */
  function native(cwd: string, args: string[], env: Record<string, string> = {}) {
    const r = spawnSync("git", [...REFLOG_EXPIRY_DEFAULTS, ...args], {
      cwd,
      env: gcEnv(home, env),
    });
    return { status: r.status ?? 1, stderr: r.stderr.toString() };
  }

  /** Our Git as git started in `cwd` with `env` opens the repository there. */
  async function ours(cwd: string, env: Record<string, string> = {}): Promise<Git> {
    const files = createNodeFilesApi({ rootDir: "/" });
    const fullEnv = gcEnv(home, env);
    const environment = createNodeGitHostEnvironment({
      env: fullEnv,
      hookRunner: createNodeHookRunner({
        env: fullEnv,
        compatibility: nativeIs25x ? "2.56" : "2.43",
      }),
    });
    const { admin, setup } = await openRepositoryFromEnvironment({
      files,
      cwd: realpathSync(cwd).slice(1),
      environment,
    });
    return setup.workTree === undefined
      ? Git.fromWorktreeAdmin(admin)
      : Git.fromWorkingCopy(admin as WorkingCopy);
  }

  /** What a failed command left: its exit code and stderr, the twin's path as `<twin>`. */
  async function oursOutcome(run: () => Promise<unknown>, twin: string) {
    try {
      await run();
      return { status: 0, stderr: "" };
    } catch (e) {
      const error = e as { exitCode?: number; message: string };
      return {
        status: error.exitCode ?? -1,
        stderr: `${error.message}\n`.split(twin).join("<twin>"),
      };
    }
  }

  const tooSmall = (path: string) => `fatal: ${path}: index file smaller than expected\n`;
  const gcLine = nativeIs25x ? "error: failed to run (null)\n" : "fatal: failed to run repack\n";

  /**
   * gc in both twins of `caseDir` from `cwd` (relative to a twin) after `corrupt` (a path
   * relative to a twin, written `DIRC\0\0`): both die alike and leave the same repository.
   */
  async function gcTwins(
    caseDir: string,
    corrupt: string,
    cwd: string,
    gitDir: string,
    env: (twin: string) => Record<string, string> = () => ({}),
  ): Promise<string> {
    const nativeTwin = copyTwin(caseDir, "native");
    const oursTwin = copyTwin(caseDir, "ours");
    for (const twin of [nativeTwin, oursTwin]) writeFileSync(join(twin, corrupt), "DIRC\0\0");
    const theirs = native(join(nativeTwin, cwd), ["gc"], env(nativeTwin));
    const mine = await oursOutcome(
      async () => (await ours(join(oursTwin, cwd), env(oursTwin))).gc().call(),
      oursTwin,
    );
    expect(mine).toEqual({
      status: theirs.status,
      stderr: theirs.stderr.split(nativeTwin).join("<twin>"),
    });
    expect(gcSnapshot(join(oursTwin, gitDir), oursTwin)).toEqual(
      gcSnapshot(join(nativeTwin, gitDir), nativeTwin),
    );
    expect(existsSync(join(oursTwin, gitDir, "gc.pid"))).toBe(false);
    return theirs.stderr.split(nativeTwin).join("<twin>");
  }

  it("a linked worktree's too-small index, gc from the main worktree's top", async () => {
    const stderr = await gcTwins(fixture(), "repo/.git/worktrees/wt/index", "repo", "repo/.git");
    expect(stderr).toBe(tooSmall(".git/worktrees/wt/index") + gcLine);
  });

  it("the same, gc from a subdirectory of the main worktree", async () => {
    const stderr = await gcTwins(fixture(), "repo/.git/worktrees/wt/index", "repo/d", "repo/.git");
    expect(stderr).toBe(tooSmall(".git/worktrees/wt/index") + gcLine);
  });

  it("gc from the linked worktree: its own index named by its absolute path", async () => {
    const stderr = await gcTwins(fixture(), "repo/.git/worktrees/wt/index", "wt", "repo/.git");
    expect(stderr).toBe(tooSmall("<twin>/repo/.git/worktrees/wt/index") + gcLine);
  });

  it("the main worktree's too-small index, gc from the linked worktree: absolute path", async () => {
    const stderr = await gcTwins(fixture(), "repo/.git/index", "wt", "repo/.git");
    expect(stderr).toBe(tooSmall("<twin>/repo/.git/index") + gcLine);
  });

  it("a bare repository with a linked worktree: in place and through GIT_DIR", async () => {
    const caseDir = fixture(true);
    const inPlace = await gcTwins(caseDir, "b.git/worktrees/bwt/index", "b.git", "b.git", (t) => ({
      GIT_DIR: join(t, "b.git"),
    }));
    expect(inPlace).toBe(tooSmall(`<twin>/b.git/worktrees/bwt/index`) + gcLine);
    rmSync(join(caseDir, "native"), { recursive: true, force: true });
    rmSync(join(caseDir, "ours"), { recursive: true, force: true });
    const relative = await gcTwins(caseDir, "b.git/worktrees/bwt/index", ".", "b.git", () => ({
      GIT_DIR: "b.git",
    }));
    expect(relative).toBe(tooSmall("b.git/worktrees/bwt/index") + gcLine);
  });

  it("a bare repository found in the current directory: `worktrees/<id>/index`", async () => {
    const caseDir = fixture(true);
    // git 3.0 refuses to discover a bare repository (safe.bareRepository=explicit)
    const env = () => ({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.bareRepository",
      GIT_CONFIG_VALUE_0: "all",
    });
    const stderr = await gcTwins(caseDir, "b.git/worktrees/bwt/index", "b.git", "b.git", env);
    expect(stderr).toBe(tooSmall("worktrees/bwt/index") + gcLine);
  });

  it("a linked worktree's index with a wrong trailer does not stop gc", async () => {
    const caseDir = fixture();
    const nativeTwin = copyTwin(caseDir, "native");
    const oursTwin = copyTwin(caseDir, "ours");
    for (const twin of [nativeTwin, oursTwin]) {
      const file = join(twin, "repo/.git/worktrees/wt/index");
      const bytes = readFileSync(file);
      bytes[bytes.length - 1] = (bytes[bytes.length - 1] as number) ^ 0x55;
      writeFileSync(file, bytes);
    }
    expect(native(join(nativeTwin, "repo"), ["gc"])).toEqual({ status: 0, stderr: "" });
    const result = await (await ours(join(oursTwin, "repo"))).gc().call();
    expect(result.errors ?? []).toEqual([]);
    expect(gcSnapshot(join(oursTwin, "repo/.git"), oursTwin)).toEqual(
      gcSnapshot(join(nativeTwin, "repo/.git"), nativeTwin),
    );
  });

  it("repack -ad and prune: the index line alone", async () => {
    const caseDir = fixture();
    const nativeTwin = copyTwin(caseDir, "native");
    const oursTwin = copyTwin(caseDir, "ours");
    for (const twin of [nativeTwin, oursTwin])
      writeFileSync(join(twin, "repo/.git/worktrees/wt/index"), "DIRC\0\0");
    const line = tooSmall(".git/worktrees/wt/index");
    const repack = native(join(nativeTwin, "repo"), ["repack", "-ad"]);
    expect(repack).toEqual({ status: 128, stderr: line });
    const git = await ours(join(oursTwin, "repo"));
    expect(
      await oursOutcome(() => git.repack().setAll(true).setDeleteRedundant(true).call(), oursTwin),
    ).toEqual(repack);
    const prune = native(join(nativeTwin, "repo"), ["prune"]);
    expect(prune).toEqual({ status: 128, stderr: line });
    const pruned = await (await ours(join(oursTwin, "repo"))).prune().callOutput();
    expect({ status: pruned.exitCode, stderr: pruned.stderr }).toEqual(prune);
    expect(gcSnapshot(join(oursTwin, "repo/.git"), oursTwin)).toEqual(
      gcSnapshot(join(nativeTwin, "repo/.git"), nativeTwin),
    );
  });

  it("gc --auto with nothing to do reads no index", async () => {
    const caseDir = fixture();
    const nativeTwin = copyTwin(caseDir, "native");
    const oursTwin = copyTwin(caseDir, "ours");
    for (const twin of [nativeTwin, oursTwin])
      writeFileSync(join(twin, "repo/.git/worktrees/wt/index"), "DIRC\0\0");
    expect(native(join(nativeTwin, "repo"), ["gc", "--auto"])).toEqual({ status: 0, stderr: "" });
    const result = await (await ours(join(oursTwin, "repo"))).gc().setAuto(true).call();
    expect(result.autoSkipped).toBe("not-needed");
  });
});

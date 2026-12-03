/**
 * `git fsck` reads the index of every worktree (fsck.c's loop over `get_worktrees`, each read
 * with `read_index_from(worktree_git_path(wt, "index"))`), whether or not the command was
 * given the repository's files: an index it cannot read is git's death, named as
 * `worktree_git_path` names it (`.git/worktrees/<id>/index` from the main worktree, absolute
 * paths from a linked one, `worktrees/<id>/index` in a bare repository), and a linked index's
 * entries are roots and checks as the current one's (statewalker/webrun-vcs#827).
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FsckCommand, FsckResult } from "../src/index.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { openOursFromEnvironment } from "./repo-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

describeGit("fsck reads every worktree's index, as native git", () => {
  let root: string;
  let n = 0;
  let noReferences: string[] = [];
  let compatibility: "2.43" | "2.56" = "2.43";

  function run(cwd: string, args: string[], env: Record<string, string> = {}) {
    const r = spawnSync("git", args, { cwd, env: { ...nativeGitEnv(root), ...env } });
    return { status: r.status ?? 1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
  }
  function ok(cwd: string, ...args: string[]): string {
    const r = run(cwd, args);
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  }

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "fsck-wt-index-")));
    const probe = join(root, "probe");
    ok(root, "init", "-q", probe);
    noReferences =
      run(probe, ["fsck", "--no-references"]).status === 129 ? [] : ["--no-references"];
    const version = /(\d+)\.(\d+)/.exec(run(probe, ["--version"]).stdout);
    if (version && (Number(version[1]) > 2 || Number(version[2]) >= 45)) compatibility = "2.56";
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  /** A repository `m` with one commit and a linked worktree `wt` (branch `w`). */
  function fixture(): { main: string; linked: string; gitDir: string } {
    const base = join(root, `r${n++}`);
    mkdirSync(base);
    const main = join(base, "m");
    ok(base, "init", "-q", "-b", "main", main);
    writeFileSync(join(main, "f"), "a\n");
    mkdirSync(join(main, "d"));
    writeFileSync(join(main, "d", "g"), "g\n");
    ok(main, "add", "-A");
    ok(main, "commit", "-q", "-m", "one");
    const linked = join(base, "wt");
    ok(main, "worktree", "add", "-q", linked, "-b", "w");
    return { main, linked, gitDir: join(main, ".git") };
  }

  type Outcome = { status: number; stdout: string; stderr: string };
  const outcomeOf = (r: FsckResult): Outcome => ({
    status: r.exitCode,
    stdout: r.output,
    stderr: r.errorOutput,
  });

  /**
   * Native `git fsck <args>` in `cwd`, and ours opened there as git opens it: without the
   * repository's files, and with them (`files` rooted at `/`, the common directory `gitDir`).
   */
  async function twins(
    cwd: string,
    gitDir: string,
    args: string[] = [],
    configure: (c: FsckCommand) => FsckCommand = (c) => c,
    env: Record<string, string> = {},
  ): Promise<{ native: Outcome; ours: Outcome; oursWithFiles: Outcome }> {
    const native = run(cwd, ["fsck", ...noReferences, ...args], env);
    const open = async () =>
      configure((await openOursFromEnvironment(root, cwd, env)).git.fsck()).setCompatibility(
        compatibility,
      );
    const ours = outcomeOf(await (await open()).call());
    const oursWithFiles = outcomeOf(
      await (await open())
        .setRepositoryFiles({
          files: createNodeFilesApi({ rootDir: "/" }),
          gitDir: gitDir.slice(1),
        })
        .call(),
    );
    return { native, ours, oursWithFiles };
  }

  function expectSame(r: { native: Outcome; ours: Outcome; oursWithFiles: Outcome }): void {
    expect(r.ours).toEqual(r.native);
    expect(r.oursWithFiles).toEqual(r.native);
  }

  const tooSmall = (path: string) => `fatal: ${path}: index file smaller than expected\n`;

  // t1450-fsck.sh: "detect corrupt index file in fsck" (an index fsck cannot read is its death)
  it("a linked worktree's too-small index, fsck from the main worktree (top and subdirectory)", async () => {
    const { main, gitDir } = fixture();
    writeFileSync(join(gitDir, "worktrees", "wt", "index"), "DIRC\0\0");
    for (const cwd of [main, join(main, "d")]) {
      const r = await twins(cwd, gitDir);
      expect(r.native).toEqual({
        status: 128,
        stdout: "",
        stderr: tooSmall(".git/worktrees/wt/index"),
      });
      expectSame(r);
      const c = await twins(cwd, gitDir, ["--connectivity-only"], (f) =>
        f.setConnectivityOnly(true),
      );
      expect(c.native.status).toBe(128);
      expectSame(c);
    }
  });

  it("the main worktree's too-small index, fsck from the linked worktree: absolute paths", async () => {
    const { linked, gitDir } = fixture();
    writeFileSync(join(gitDir, "index"), "DIRC\0\0");
    const r = await twins(linked, gitDir);
    expect(r.native).toEqual({ status: 128, stdout: "", stderr: tooSmall(join(gitDir, "index")) });
    expectSame(r);
  });

  it("a linked worktree's own too-small index, fsck from that worktree: absolute paths", async () => {
    const { linked, gitDir } = fixture();
    writeFileSync(join(gitDir, "worktrees", "wt", "index"), "DIRC\0\0");
    const r = await twins(linked, gitDir);
    expect(r.native).toEqual({
      status: 128,
      stdout: "",
      stderr: tooSmall(join(gitDir, "worktrees", "wt", "index")),
    });
    expectSame(r);
  });

  it("a bare repository with a linked worktree: `worktrees/<id>/index`, `<git-dir>/...`", async () => {
    const { main } = fixture();
    const base = join(main, "..");
    ok(base, "clone", "-q", "--bare", main, "b.git");
    const bare = join(base, "b.git");
    ok(bare, "worktree", "add", "-q", join(base, "bwt"));
    writeFileSync(join(bare, "worktrees", "bwt", "index"), "DIRC\0\0");
    const r = await twins(bare, bare);
    expect(r.native).toEqual({ status: 128, stdout: "", stderr: tooSmall("worktrees/bwt/index") });
    expectSame(r);
    const g = await twins(base, bare, [], undefined, { GIT_DIR: "b.git" });
    expect(g.native).toEqual({
      status: 128,
      stdout: "",
      stderr: tooSmall("b.git/worktrees/bwt/index"),
    });
    expectSame(g);
  });

  // t1450-fsck.sh: "detect corrupt index file in fsck" (fsck alone checks the trailer)
  it("a linked worktree's index with a wrong trailer: git's two lines", async () => {
    const { main, gitDir } = fixture();
    const file = join(gitDir, "worktrees", "wt", "index");
    const bytes = spawnSync("cat", [file]).stdout;
    bytes[bytes.length - 1] ^= 0x55;
    writeFileSync(file, bytes);
    const r = await twins(main, gitDir);
    expect(r.native).toEqual({
      status: 128,
      stdout: "",
      stderr: "error: bad index file sha1 signature\nfatal: index file corrupt\n",
    });
    expectSame(r);
  });

  it('t1450-fsck.sh: "fsck detects problems in worktree index"', async () => {
    const { main, linked, gitDir } = fixture();
    writeFileSync(join(linked, "file"), "this will be removed to break the worktree index\n");
    ok(linked, "add", "file");
    const blob = ok(linked, "rev-parse", ":file");
    rmSync(join(gitDir, "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
    const r = await twins(main, gitDir);
    expect(r.native).toEqual({ status: 2, stdout: `missing blob ${blob}\n`, stderr: "" });
    expectSame(r);
    const named = await twins(main, gitDir, ["--name-objects"], (c) => c.setNameObjects(true));
    expect(named.native.stdout).toBe(`missing blob ${blob} (.git/worktrees/wt/index:file)\n`);
    expectSame(named);
  });

  it("a linked worktree without an index file is skipped", async () => {
    const { main, gitDir } = fixture();
    rmSync(join(gitDir, "worktrees", "wt", "index"));
    expect(readdirSync(join(gitDir, "worktrees", "wt"))).not.toContain("index");
    const r = await twins(main, gitDir);
    expect(r.native.status).toBe(0);
    expectSame(r);
  });
});

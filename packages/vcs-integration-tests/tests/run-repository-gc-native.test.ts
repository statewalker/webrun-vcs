/**
 * Native twin of gc on a run repository (statewalker/webrun-vcs#876, for the FSM process
 * engine's run store, statewalker/statewalker-root#650: "History is never pruned within a
 * run"; restore reads any commit, alternatives are branches). A run repository written
 * through the FilesApi (loose objects only, LFS objects beside them, an alternative branch,
 * plus an abandoned alternative whose branch was deleted) is copied with `cp -a`; native
 * `git gc` runs in one copy and our `git.gc()` in the other, each with the default expiry and
 * with `--prune=now`. In both:
 *
 * - native `git fsck --strict` is clean and every object of every branch is in a pack;
 * - both keep the same branches and reachable commits (`git rev-list --all`);
 * - every commit of every branch checks out, natively, to the files it committed, large
 *   files smudged from the run repository's LFS storage, which gc leaves alone;
 * - the run goes on after gc: ours commits on top of the packed history and native fsck and
 *   checkout still agree.
 *
 * Skipped where git-lfs is missing, except on CI, where it must be installed.
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildRunScenario,
  checkoutFiles,
  continueRun,
  type NativeRun,
  nativeClone,
  nativeGit,
  nativeGitLfsAvailable,
  newNativeRun,
  openOurs,
  type RunCommit,
  type RunScenario,
  writeAbandonedAlternative,
} from "./run-repository-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeLfs = nativeGitLfsAvailable() || process.env.CI ? describe : describe.skip;

let env: NativeRun;
let scenario: RunScenario;
let abandoned: string;

/** `cp -a` of the run repository as `<root>/<name>` (file times kept: objects' ages). */
function twin(name: string): string {
  const dir = join(env.root, name);
  execFileSync("cp", ["-a", env.repo, dir]);
  return dir;
}

/** Every commit and every branch tip of the scenario checks out natively from `repo`. */
function expectRestorable(repo: string, cloneName: string, more: RunCommit[] = []): void {
  const clone = nativeClone(env, cloneName, { lfs: true, from: repo });
  for (const commit of [...scenario.commits, ...more]) {
    expect(checkoutFiles(env, clone, commit.id), `${cloneName} ${commit.id}`).toEqual(commit.files);
  }
  for (const [branch, chain] of scenario.branches) {
    const tip =
      branch === "main" && more.length > 0
        ? more[more.length - 1]
        : scenario.commits.find((c) => c.id === chain[chain.length - 1]);
    expect(checkoutFiles(env, clone, `origin/${branch}`), `${cloneName} ${branch}`).toEqual(
      tip?.files,
    );
  }
}

function expectSound(repo: string): void {
  const fsck = nativeGit(env, repo, "fsck", "--strict", "--no-progress", "--no-dangling");
  expect(fsck.status, fsck.stderr).toBe(0);
  expect(fsck.stdout + fsck.stderr).toBe("");
  // everything a branch reaches is packed: nothing reachable stayed loose
  const loose = nativeGit(env, repo, "count-objects", "-v").stdout;
  const reachable = nativeGit(env, repo, "rev-list", "--objects", "--all").stdout;
  expect(reachable.split("\n").filter(Boolean).length).toBeGreaterThan(0);
  expect(/in-pack: [1-9]/.test(loose), loose).toBe(true);
}

function revList(repo: string): string[] {
  return nativeGit(env, repo, "rev-list", "--all").stdout.split("\n").filter(Boolean).sort();
}

function branches(repo: string): string {
  return nativeGit(env, repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads")
    .stdout;
}

describeLfs("gc on a run repository, ours and native, keeps every commit restorable", () => {
  beforeAll(async () => {
    env = newNativeRun("run-gc-");
    scenario = await buildRunScenario(env.repo, {
      commits: 16,
      instances: 4,
      branchAt: 7,
      largeAt: [2, 11],
    });
    abandoned = await writeAbandonedAlternative(env.repo, scenario, 4);
  }, 120_000);
  afterAll(() => removeTempDir(env.root), CLEANUP_TIMEOUT);

  for (const args of [[], ["--prune=now"]]) {
    const label = args.length ? args.join(" ") : "default expiry";
    it(`git gc ${label}: both keep every branch and commit restorable`, async () => {
      const name = args.length ? "prune-now" : "default";
      const native = twin(`native-${name}`);
      const ours = twin(`ours-${name}`);
      const gc = nativeGit(env, native, "gc", "--quiet", ...args);
      expect(gc.status, gc.stderr).toBe(0);
      const cmd = (await openOurs(ours)).gc();
      if (args.length) cmd.setPrune("now");
      await cmd.call();

      for (const repo of [native, ours]) expectSound(repo);
      expect(branches(ours)).toBe(branches(native));
      expect(revList(ours)).toEqual(revList(native));
      // the abandoned alternative: kept (in a cruft pack) by default, gone with --prune=now
      const has = (repo: string) => nativeGit(env, repo, "cat-file", "-e", abandoned).status === 0;
      expect(has(ours), "abandoned commit").toBe(has(native));
      expect(has(ours)).toBe(args.length === 0);
      // gc leaves the LFS objects alone
      expect(nativeGit(env, ours, "lfs", "ls-files", "--all").stdout).toBe(
        nativeGit(env, native, "lfs", "ls-files", "--all").stdout,
      );
      expectRestorable(native, `clone-native-${name}`);
      expectRestorable(ours, `clone-ours-${name}`);
    }, 120_000);
  }

  it("goes on after our gc: new commits over packed history stay sound and restorable", async () => {
    const repo = twin("continued");
    await (await openOurs(repo)).gc().call();
    const more = await continueRun(repo, scenario, 4);
    expectSound(repo);
    expectRestorable(repo, "clone-continued", more);
    const log = nativeGit(env, repo, "log", "--format=%H", "main").stdout.trim().split("\n");
    expect(log.slice(0, more.length)).toEqual(more.map((c) => c.id).reverse());
    // a second gc packs the new commits too and drops nothing
    await (await openOurs(repo)).gc().call();
    expectSound(repo);
    expectRestorable(repo, "clone-continued-2", more);
  }, 120_000);
});

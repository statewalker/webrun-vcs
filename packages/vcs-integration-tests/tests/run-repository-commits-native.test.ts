/**
 * Native twin of a run repository's commits (statewalker/webrun-vcs#876, for the FSM process
 * engine's run store, statewalker/statewalker-root#650): a repository created by our `init`
 * over a FilesApi receives many small run commits written with the History API, each
 * rewriting only the trees on changed paths and reusing the ids of the others, plus an
 * alternative (a branch from a middle commit). Native git must agree with ours:
 *
 * - `git fsck --strict` is clean and `git log` of each branch is our chain;
 * - native git builds the same trees and commits from the same files (`git add -A`,
 *   `git write-tree`, `git commit-tree` with our dates), so ours wrote git's bytes;
 * - every commit and every branch checks out (in a native clone) to exactly the files we
 *   committed;
 * - a commit wrote only the trees on its changed paths: `git diff-tree -t` lists them, and
 *   every other subtree keeps its parent's id.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildRunScenario,
  checkoutFiles,
  type NativeRun,
  nativeClone,
  nativeGit,
  nativeTwinCommit,
  newNativeRun,
  type RunScenario,
} from "./run-repository-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

let env: NativeRun;
let scenario: RunScenario;

describe("run repository commits written through a FilesApi, against native git", () => {
  beforeAll(async () => {
    env = newNativeRun("run-commits-");
    scenario = await buildRunScenario(env.repo, { commits: 30, instances: 6, branchAt: 12 });
  }, 120_000);
  afterAll(() => removeTempDir(env.root), CLEANUP_TIMEOUT);

  it("passes native fsck --strict, and git log of each branch is our chain", () => {
    const fsck = nativeGit(env, env.repo, "fsck", "--strict", "--no-progress");
    expect(fsck.status, fsck.stderr).toBe(0);
    expect(fsck.stdout + fsck.stderr).toBe("");
    for (const [branch, chain] of scenario.branches) {
      const log = nativeGit(env, env.repo, "log", "--format=%H", `refs/heads/${branch}`);
      expect(log.stdout.trim().split("\n")).toEqual([...chain].reverse());
    }
    expect(nativeGit(env, env.repo, "symbolic-ref", "HEAD").stdout.trim()).toBe("refs/heads/main");
  });

  it("writes the trees and commits native git builds from the same files", () => {
    for (const commit of scenario.commits) {
      const twin = nativeTwinCommit(env, commit);
      expect(twin.tree, `tree of ${commit.id}`).toBe(commit.tree);
      expect(twin.commit, `commit ${commit.id}`).toBe(commit.id);
    }
  });

  it("checks out every commit and every branch, natively, to the files we committed", () => {
    const clone = nativeClone(env, "clone");
    for (const commit of scenario.commits) {
      expect(checkoutFiles(env, clone, commit.id), commit.id).toEqual(commit.files);
    }
    for (const [branch, chain] of scenario.branches) {
      const tip = scenario.commits.find((c) => c.id === chain[chain.length - 1]);
      expect(checkoutFiles(env, clone, branch), branch).toEqual(tip?.files);
    }
  });

  it("rewrites only the trees on changed paths and reuses every other subtree", () => {
    for (const commit of scenario.commits) {
      if (!commit.parent) continue;
      // the trees native git sees added or modified: exactly the ones ours rewrote
      const raw = nativeGit(
        env,
        env.repo,
        "diff-tree",
        "-r",
        "-t",
        "--no-commit-id",
        commit.parent,
        commit.id,
      );
      const changedTrees = raw.stdout
        .split("\n")
        .filter((line) => /^:\d+ 040000 /.test(line))
        .map((line) => line.slice(line.indexOf("\t") + 1))
        .sort();
      expect(changedTrees, commit.id).toEqual(commit.rewrittenDirs);
      // and ours wrote no other tree: each tree it stored is one of those, or the root
      expect(commit.treesWritten, commit.id).toBe(commit.rewrittenDirs.length + 1);
      // an instance folder the commit did not touch keeps its parent's tree id
      for (const instance of scenario.instances) {
        if (commit.touched.includes(instance)) continue;
        const path = `instances/${instance}`;
        const mine = nativeGit(env, env.repo, "rev-parse", `${commit.id}:${path}`).stdout.trim();
        const parents = nativeGit(
          env,
          env.repo,
          "rev-parse",
          `${commit.parent}:${path}`,
        ).stdout.trim();
        expect(mine, `${commit.id}:${path}`).toBe(parents);
      }
    }
  });
});

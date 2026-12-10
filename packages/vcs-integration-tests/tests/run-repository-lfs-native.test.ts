/**
 * Native twin of a run repository's large files (statewalker/webrun-vcs#876, for the FSM
 * process engine's run store, statewalker/statewalker-root#650: "Files above 1 MiB are
 * committed as LFS pointers"). Ours writes the pointer blobs (`createLfsPointer`,
 * `formatLfsPointer`) and the objects (`createFilesLfsStore(files, ".git")`) through the
 * FilesApi; native git-lfs must read them:
 *
 * - each pointer is the one `git lfs pointer --file` writes for the same content;
 * - `git lfs ls-files` lists exactly the large files of each branch, with our oids;
 * - `git lfs fsck` finds every object and pointer sound;
 * - a native checkout of every commit and branch smudges the full content back, and a file of
 *   exactly 1 MiB stays a plain blob.
 *
 * Skipped where git-lfs is missing, except on CI, where it must be installed.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildRunScenario,
  checkoutFiles,
  digest,
  LFS_THRESHOLD,
  type NativeRun,
  nativeClone,
  nativeGit,
  nativeGitLfsAvailable,
  newNativeRun,
  type RunScenario,
} from "./run-repository-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeLfs = nativeGitLfsAvailable() || process.env.CI ? describe : describe.skip;

let env: NativeRun;
let scenario: RunScenario;

describeLfs("run repository large files as LFS pointers, against native git-lfs", () => {
  beforeAll(async () => {
    env = newNativeRun("run-lfs-");
    scenario = await buildRunScenario(env.repo, {
      commits: 12,
      instances: 3,
      branchAt: 6,
      largeAt: [3, 9],
    });
  }, 120_000);
  afterAll(() => removeTempDir(env.root), CLEANUP_TIMEOUT);

  it("commits each file above 1 MiB as the pointer git-lfs writes for it", () => {
    const tip = scenario.commits[scenario.commits.length - 1];
    let pointers = 0;
    for (const commit of scenario.commits) {
      for (const [path, blob] of commit.blobs) {
        const content = scenario.large.get(commit.files.get(path) ?? "");
        if (!content) continue;
        const file = join(env.root, "large.bin");
        writeFileSync(file, content);
        const native = nativeGit(env, env.root, "lfs", "pointer", `--file=${file}`);
        expect(native.status, native.stderr).toBe(0);
        expect(new TextDecoder().decode(blob), `${commit.id}:${path}`).toBe(native.stdout);
        pointers++;
      }
    }
    expect(pointers).toBeGreaterThan(0);
    // exactly 1 MiB is not above the threshold: a plain blob
    const plain = tip.blobs.get("shared/exactly-1mib.bin");
    expect(plain?.length).toBe(LFS_THRESHOLD);
  });

  it("lists the large files of each branch with our oids (git lfs ls-files)", () => {
    for (const [branch, chain] of scenario.branches) {
      const tip = scenario.commits.find((c) => c.id === chain[chain.length - 1]);
      if (!tip) throw new Error(branch);
      const expected = [...tip.files]
        .filter(([, d]) => scenario.large.has(d))
        .map(([path, d]) => `${d} - ${path}`)
        .sort();
      const listed = nativeGit(env, env.repo, "lfs", "ls-files", "--long", branch);
      expect(listed.status, listed.stderr).toBe(0);
      expect(listed.stdout.split("\n").filter(Boolean).sort(), branch).toEqual(expected);
      expect(expected.length, branch).toBeGreaterThan(0);
    }
  });

  it("passes git fsck --strict and git lfs fsck in a clone reading our LFS storage", () => {
    const fsck = nativeGit(env, env.repo, "fsck", "--strict", "--no-progress");
    expect(fsck.status, fsck.stderr).toBe(0);
    const clone = nativeClone(env, "fsck-clone", { lfs: true });
    for (const branch of scenario.branches.keys()) {
      nativeGit(env, clone, "checkout", "-q", "-f", "-B", branch, `origin/${branch}`);
      const lfsFsck = nativeGit(env, clone, "lfs", "fsck");
      expect(lfsFsck.status, lfsFsck.stdout + lfsFsck.stderr).toBe(0);
      expect(lfsFsck.stdout, branch).toContain("Git LFS fsck OK");
    }
  });

  it("smudges the full content back on a native checkout of every commit and branch", () => {
    const clone = nativeClone(env, "clone", { lfs: true });
    for (const commit of scenario.commits) {
      expect(checkoutFiles(env, clone, commit.id), commit.id).toEqual(commit.files);
    }
    for (const [branch, chain] of scenario.branches) {
      const tip = scenario.commits.find((c) => c.id === chain[chain.length - 1]);
      expect(checkoutFiles(env, clone, `origin/${branch}`), branch).toEqual(tip?.files);
    }
    // the large file on disk is the content itself, byte for byte
    const tip = scenario.commits[scenario.commits.length - 1];
    checkoutFiles(env, clone, tip.id);
    const model = readFileSync(join(clone, "instances/i0/data/model-0.bin"));
    expect(digest(model)).toBe(tip.files.get("instances/i0/data/model-0.bin"));
    expect(model.length).toBeGreaterThan(LFS_THRESHOLD);
  });
});

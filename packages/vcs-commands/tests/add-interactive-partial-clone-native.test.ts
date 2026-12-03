/**
 * `git add -i`'s file lists in a partial clone (statewalker/webrun-vcs#822). add-interactive.c
 * collects them through `run_diff_index`/`run_diff_files` with a `DIFF_FORMAT_CALLBACK`
 * consumer, for which diffcore_std prefetches nothing: each blob the diffstat counts is read
 * on its own, one lazy fetch per absent blob, and a blob still absent dies as
 * `diff_populate_filespec` does, `fatal: unable to read <id>` (exit 128). `git diff --stat`
 * (a text format) prefetches the queue's blobs in one batch.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitApiError } from "../src/index.js";
import { nativeIs25x, openOursGc } from "./gc-native-twins-support.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "add-i-partial-"));
});
afterEach(() => removeTempDir(root), CLEANUP_TIMEOUT);

const env = (extra: Record<string, string> = {}) => ({
  ...nativeGitEnv(root),
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
  GIT_PAGER: "cat",
  ...extra,
});

function sh(cwd: string, script: string): string {
  return execFileSync("sh", ["-ec", script], { cwd, env: env(), encoding: "utf8" });
}

/** Native `git add -i` in `dir` answering `answers`. */
function nativeAddI(dir: string, answers: string[], extra: Record<string, string> = {}) {
  const r = spawnSync(
    "git",
    ["-c", "color.ui=false", "-c", "interactive.singleKey=false", "add", "-i"],
    {
      cwd: dir,
      env: env(extra),
      input: answers.map((a) => `${a}\n`).join(""),
      encoding: "utf8",
    },
  );
  return { exitCode: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Ours, in the copy `name` of the twin, as a process outcome (a death: its line, 128). */
async function oursAddI(name: string, answers: string[], extra: Record<string, string> = {}) {
  const git = await openOursGc(root, root, name, env(extra));
  const queue = [...answers];
  const promisor = git.workingCopy.history.objects?.promisor;
  const before = promisor?.fetchCount ?? 0;
  try {
    const result = await git
      .add()
      .setInteractive(true)
      .setPatchSelector(() => queue.shift())
      .call();
    return {
      exitCode: 0,
      stdout: result.interactive?.output ?? "",
      stderr: result.interactive?.errors ?? "",
      fetches: (promisor?.fetchCount ?? 0) - before,
    };
  } catch (error) {
    if (!(error instanceof GitApiError)) throw error;
    return {
      exitCode: error.exitCode,
      stdout: "",
      stderr: `${error.message}\n`,
      fetches: (promisor?.fetchCount ?? 0) - before,
    };
  }
}

/** The #787 setup: a `blob:none` clone whose index names a blob no promisor pack names. */
function unknownBlobClone(name: string): string {
  sh(
    root,
    `git init -q -b main src
cd src
mkdir d
echo x >d/x
git add .
git commit -q -m one
git config uploadpack.allowFilter true
cd ..
git clone -q --filter=blob:none "file://${root}/src" ${name}
cd ${name}
git update-index --add --cacheinfo 100644,${"1".repeat(40)},d/new
cp -a . ../${name}-ours`,
  );
  return join(root, name);
}

/**
 * A `blob:none --no-checkout` clone of `main` (a.txt and b.txt changed by its second
 * commit) whose index is the first commit's tree: `add -i`'s status compares HEAD with the
 * index (two modified paths, four absent blobs) and the index with an empty worktree.
 */
function twoChangedPathsClone(name: string): string {
  sh(
    root,
    `git init -q -b main src
cd src
printf 'a\\n' >a.txt
printf 'b\\n' >b.txt
git add .
git commit -q -m one
printf 'a\\na2\\n' >a.txt
printf 'b\\nb2\\nb3\\n' >b.txt
git commit -q -am two
git config uploadpack.allowFilter true
cd ..
git clone -q --filter=blob:none --no-checkout "file://${root}/src" ${name}
cd ${name}
git read-tree HEAD~1
cp -a . ../${name}-ours`,
  );
  return join(root, name);
}

/** The lazy fetches native git ran (its trace's child `git fetch` lines). */
function nativeFetches(trace: string): number {
  return trace.split("\n").filter((l) => /run_command: .*git .*fetch .*--filter=blob:none/.test(l))
    .length;
}

describeGit("add -i reads each blob on its own in a partial clone (#822)", () => {
  // GIT_NO_LAZY_FETCH is 2.45+ (Ubuntu's 2.43 backports it differently)
  it.runIf(nativeIs25x)(
    "a blob no remote may send under GIT_NO_LAZY_FETCH: fatal: unable to read <id>",
    async () => {
      const dir = unknownBlobClone("u");
      const native = nativeAddI(dir, ["1", "q"], { GIT_NO_LAZY_FETCH: "1" });
      const ours = await oursAddI("u-ours", ["1", "q"], { GIT_NO_LAZY_FETCH: "1" });
      expect(native.exitCode).toBe(128);
      expect(native.stderr).toBe(`fatal: unable to read ${"1".repeat(40)}\n`);
      expect(native.stderr).not.toContain("lazy fetching disabled");
      expect({ ...ours, fetches: undefined }).toEqual({ ...native, fetches: undefined });
      expect(ours.fetches).toBe(0);
    },
  );

  // a `diff` attribute answers "text" without probing the blob: the read itself must die
  it.runIf(nativeIs25x)("with a diff attribute too, fatal: unable to read <id>", async () => {
    const dir = unknownBlobClone("a");
    for (const d of [dir, join(root, "a-ours")]) sh(d, "printf 'd/* diff\\n' >.gitattributes");
    const native = nativeAddI(dir, ["1", "q"], { GIT_NO_LAZY_FETCH: "1" });
    const ours = await oursAddI("a-ours", ["1", "q"], { GIT_NO_LAZY_FETCH: "1" });
    expect(native.exitCode).toBe(128);
    expect(native.stderr).toBe(`fatal: unable to read ${"1".repeat(40)}\n`);
    expect({ ...ours, fetches: undefined }).toEqual({ ...native, fetches: undefined });
  });

  it("one lazy fetch per absent blob, as native add -i (status, then quit)", async () => {
    const dir = twoChangedPathsClone("c");
    const r = spawnSync(
      "git",
      ["-c", "color.ui=false", "-c", "interactive.singleKey=false", "add", "-i"],
      { cwd: dir, env: env({ GIT_TRACE: "1" }), input: "1\nq\n", encoding: "utf8" },
    );
    expect(r.status, r.stderr).toBe(0);
    const native = nativeFetches(r.stderr);
    expect(native).toBe(4);
    const ours = await oursAddI("c-ours", ["1", "q"]);
    expect(ours.exitCode, ours.stderr).toBe(0);
    expect(ours.stdout).toBe(r.stdout);
    expect(ours.fetches).toBe(native);
  });

  it("callDiffstat asks no prefetch; diff --cached --stat prefetches once", async () => {
    twoChangedPathsClone("p");
    const git = await openOursGc(root, root, "p-ours", env());
    const blobs = git.workingCopy.history.blobs;
    const prefetch = vi.spyOn(blobs, "prefetch");
    const promisor = git.workingCopy.history.objects?.promisor;
    const files = await git.diff().setCached(true).setRenames(false).callDiffstat();
    expect(files.map((f) => [f.name, f.added, f.deleted])).toEqual([
      ["a.txt", 0, 1],
      ["b.txt", 0, 2],
    ]);
    expect(prefetch).not.toHaveBeenCalled();
    expect(promisor?.fetchCount).toBe(4);

    twoChangedPathsClone("q");
    const other = await openOursGc(root, root, "q-ours", env());
    const otherPromisor = other.workingCopy.history.objects?.promisor;
    const text = await other.diff().setCached(true).callText("stat");
    expect(text).toContain("2 files changed");
    expect(otherPromisor?.fetchCount).toBe(1);
  });
});

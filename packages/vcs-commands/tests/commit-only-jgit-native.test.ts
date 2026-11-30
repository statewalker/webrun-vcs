/**
 * JGit's CommitOnlyTest as native twins of `git commit --only <paths>` (builtin/commit.c's
 * partial commit: `list_paths` over HEAD and the index, `add_remove_files`, the temporary
 * index committed and the real index updated for the named paths only).
 *
 * JGit gives the inputs: f1.txt in one of its fourteen HEAD/index/worktree states, alone or
 * beside f2.txt in state 14, and f3.txt (never named) in one of five HEAD/index states. Each
 * state is built with native git, the repository copied, `git commit -m commit -o <paths>`
 * run in one copy and ours (`CommitCommand.setOnly`) in the other; native git decides every
 * result: the exit status and refusal lines, HEAD's id (dates are pinned, so the commits
 * must be the same objects), the index (`ls-files -s`), the worktree and `status`. JGit's
 * expected values are not used.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { EmptyCommitError, GitApiError } from "../src/index.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { gitOut, gitRun, openRepo, putFile } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

const F1 = "f1.txt";
const F2 = "f2.txt";
const F3 = "f3.txt";
const MSG = "commit";

let root: string;
const git = (cwd: string, args: string[]) => gitOut(root, cwd, args);

/** JGit's writeTrashFile / write */
const write = (dir: string, path: string, content: string) => putFile(dir, path, content);
const remove = (dir: string, path: string) => rmSync(join(dir, path));

/** JGit's prepare_f1_<n>: f1.txt brought into state n with native git */
const prepareF1: Record<number, (dir: string) => void> = {
  1: (d) => write(d, F1, "c1"),
  2: (d) => {
    prepareF1[4](d);
    remove(d, F1);
  },
  3: (d) => {
    prepareF1[7](d);
    git(d, ["rm", "-q", F1]);
  },
  4: (d) => {
    prepareF1[1](d);
    git(d, ["add", F1]);
  },
  5: (d) => {
    prepareF1[7](d);
    remove(d, F1);
  },
  6: (d) => {
    prepareF1[3](d);
    write(d, F1, "c1");
  },
  7: (d) => {
    prepareF1[4](d);
    git(d, ["commit", "-q", "-m", MSG, "--only", F1]);
  },
  8: (d) => {
    prepareF1[4](d);
    write(d, F1, "c1'");
  },
  9: (d) => {
    prepareF1[3](d);
    write(d, F1, "c1'");
  },
  10: (d) => {
    prepareF1[9](d);
    git(d, ["add", F1]);
    remove(d, F1);
  },
  11: (d) => {
    prepareF1[7](d);
    write(d, F1, "c1'");
  },
  12: (d) => {
    prepareF1[13](d);
    write(d, F1, "c1");
  },
  13: (d) => {
    prepareF1[11](d);
    git(d, ["add", F1]);
  },
  14: (d) => {
    prepareF1[13](d);
    write(d, F1, "c1''");
  },
};

/** JGit's prepare_f3_f2_14: f3.txt in state a..e, f2.txt in state 14 when `withF2` */
function prepareF3(dir: string, state: number, withF2: boolean) {
  if (withF2) {
    write(dir, F2, "c2");
    git(dir, ["add", F2]);
    git(dir, ["commit", "-q", "-m", MSG]);
  }
  if (state >= 1) {
    write(dir, F3, "c3");
    git(dir, ["add", F3]);
  }
  if (state >= 2) git(dir, ["commit", "-q", "-m", MSG]);
  if (state >= 3) git(dir, ["rm", "-q", F3]);
  if (state === 4) {
    write(dir, F3, "c3'");
    git(dir, ["add", F3]);
  }
  if (withF2) {
    write(dir, F2, "c2'");
    git(dir, ["add", F2]);
    write(dir, F2, "c2''");
  }
}

/** The worktree's files (`.git` left out), path to content */
function worktree(dir: string, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(join(dir, prefix)).sort()) {
    if (!prefix && name === ".git") continue;
    const path = prefix ? `${prefix}/${name}` : name;
    if (statSync(join(dir, path)).isDirectory()) Object.assign(out, worktree(dir, path));
    else out[path] = readFileSync(join(dir, path), "latin1");
  }
  return out;
}

/** What a twin compares: HEAD, the index, the worktree, status */
function state(dir: string) {
  const head = gitRun(root, dir, ["rev-parse", "-q", "--verify", "HEAD"]).stdout.trim();
  return {
    head,
    log: head ? git(dir, ["log", "--format=%H %P %T %s"]) : "",
    index: git(dir, ["ls-files", "-s"]),
    worktree: worktree(dir),
    status: git(dir, ["status", "--porcelain=v1", "-uall"]),
  };
}

/** Builds the case with `prepare`, then runs `commit --only <paths>` in both twins */
async function expectTwins(label: string, prepare: (dir: string) => void, paths: string[]) {
  const dir = join(root, label);
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  prepare(dir);
  const native = `${dir}-native`;
  const ours = `${dir}-ours`;
  for (const copy of [native, ours]) {
    execFileSync("cp", ["-a", dir, copy]);
    gitRun(root, copy, ["update-index", "-q", "--refresh"]);
  }

  const run = gitRun(root, native, ["commit", "-m", MSG, "--only", "--", ...paths]);

  const repo = await openRepo(root, ours);
  const command = repo
    .commit()
    .setMessage(MSG)
    .setOnly(...paths);
  let error: unknown;
  try {
    await command.call();
  } catch (e) {
    error = e;
  }

  const what = `${label}: commit --only ${paths.join(" ")}`;
  if (run.status === 0) {
    expect(error, `${what}: ours refused`).toBeUndefined();
  } else {
    expect(error, `${what}: native refused (${run.stderr}${run.stdout})`).toBeInstanceOf(
      GitApiError,
    );
    const refused = error as GitApiError;
    expect(refused.exitCode, what).toBe(run.status);
    if (refused instanceof EmptyCommitError) {
      expect(refused.stderr, what).toBe(run.stderr);
      if (refused.stdout !== undefined) expect(refused.stdout, `${what}: stdout`).toBe(run.stdout);
    } else {
      expect(`${refused.message}\n`, what).toBe(run.stderr);
    }
  }
  expect(state(ours), what).toEqual(state(native));
}

const STATES = ["a", "b", "c", "d", "e"];
/** The f1 states JGit also runs beside f2.txt in state 14 (those not ending in a commit alone) */
const WITH_F2 = [1, 2, 6, 7, 12];

describeGit("JGit CommitOnlyTest: commit --only as native git", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "commit-only-jgit-"));
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  for (let f1 = 1; f1 <= 14; f1++) {
    for (const [f3, letter] of STATES.entries()) {
      const method = `testOnlyOption_f1_${f1}_${letter}`;
      it(`JGit CommitOnlyTest#${method}`, async () => {
        await expectTwins(
          method,
          (d) => {
            prepareF3(d, f3, false);
            prepareF1[f1](d);
          },
          [F1],
        );
      });
    }
    if (!WITH_F2.includes(f1)) continue;
    for (const [f3, letter] of STATES.entries()) {
      const method = `testOnlyOption_f1_${f1}_f2_14_${letter}`;
      it(`JGit CommitOnlyTest#${method}`, async () => {
        await expectTwins(
          method,
          (d) => {
            prepareF3(d, f3, true);
            prepareF1[f1](d);
          },
          [F1, F2],
        );
      });
    }
  }

  it("JGit CommitOnlyTest#testOnlyOptionWithDirectory", async () => {
    await expectTwins(
      "testOnlyOptionWithDirectory",
      (d) => {
        for (const [path, content] of [
          ["d1/d2/f1.txt", "c1"],
          ["d1/d2/f2.txt", "c2"],
          ["d1/f3.txt", "c3"],
          ["d1/f4.txt", "c4"],
          ["d3/d4/f5.txt", "c5"],
          ["d3/d4/f6.txt", "c6"],
          ["d3/f7.txt", "c7"],
          ["d3/f8.txt", "c8"],
          ["d5/f9.txt", "c9"],
          ["d5/f10.txt", "c10"],
          ["d6/f11.txt", "c11"],
          ["d6/f12.txt", "c12"],
        ]) {
          write(d, path, content);
        }
        git(d, ["add", "."]);
        // modify the odd files, but do not stage the changes
        for (const path of [
          "d1/d2/f1.txt",
          "d1/f3.txt",
          "d3/d4/f5.txt",
          "d3/f7.txt",
          "d5/f9.txt",
          "d6/f11.txt",
        ]) {
          write(d, path, `${readFileSync(join(d, path), "latin1")}'`);
        }
      },
      ["d1", "d3/d4/", "d5", "d6/f11.txt"],
    );
  });
});

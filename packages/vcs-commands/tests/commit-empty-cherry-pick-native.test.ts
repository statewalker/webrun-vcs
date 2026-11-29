/**
 * `git commit` with nothing to commit while a cherry-pick or a rebase pick is in progress,
 * against native git (builtin/commit.c prepare_to_commit): refused with exit status 1,
 * run_status's text on stdout and, on stderr, `empty_cherry_pick_advice` followed by
 * `empty_cherry_pick_advice_single` or `empty_rebase_pick_advice` as
 * `sequencer_determine_whence` decides. Its `FROM_CHERRY_PICK_MULTI` is overwritten by the
 * `else` that follows it, so a sequence of picks gets the single advice too (git 2.43 and
 * 2.5x alike: the multi text is never printed). A rebase stopped at a conflicted pick has no
 * CHERRY_PICK_HEAD (the sequencer removes it), so its refusal is a plain commit's; so is an
 * `edit` stop, `--no-edit` included though it has no message source (statewalker/webrun-vcs#586:
 * the status comes first, the empty message is aborted only with something to commit). Nothing is written: HEAD, the refs, CHERRY_PICK_HEAD, `sequencer/` and
 * `rebase-merge/` stay as native git leaves them. statewalker/webrun-vcs#506.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { type CommitCommand, EmptyCommitError, NoMessageError } from "../src/index.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { gitOut, gitRun, openRepo, putFile } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

let root: string;
const git = (cwd: string, args: string[], env?: Record<string, string>) =>
  gitOut(root, cwd, args, env);
/** native git where it may fail (a stopped cherry-pick or rebase) */
const tryGit = (cwd: string, args: string[], env?: Record<string, string>) =>
  gitRun(root, cwd, args, env);

const commitFile = (dir: string, path: string, content: string, message: string) => {
  putFile(dir, path, content);
  git(dir, ["add", path]);
  git(dir, ["commit", "-qm", message]);
};

/**
 * main: `base` (f = a), `c` (f = c); side (from base): `b` (f = b, conflicting with c),
 * `g` (adds g.txt).
 */
function history(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  commitFile(dir, "f", "a\n", "base");
  git(dir, ["checkout", "-qb", "side"]);
  commitFile(dir, "f", "b\n", "b");
  commitFile(dir, "g.txt", "g\n", "g");
  git(dir, ["checkout", "-q", "main"]);
  commitFile(dir, "f", "c\n", "c");
}

/** The conflicted path resolved to HEAD's version, so the pick records nothing. */
function resolveToHead(dir: string): void {
  putFile(dir, "f", "c\n");
  git(dir, ["add", "f"]);
}

/** Two copies of `dir`: native git works in one, ours in the other. */
function twins(dir: string): [string, string] {
  const out: [string, string] = [`${dir}-native`, `${dir}-ours`];
  for (const copy of out) {
    rmSync(copy, { recursive: true, force: true });
    execFileSync("cp", ["-a", dir, copy]);
    gitRun(root, copy, ["update-index", "-q", "--refresh"]);
  }
  return out;
}

const gitFile = (d: string, path: string) => {
  const at = join(d, ".git", path);
  return existsSync(at) ? readFileSync(at).toString("latin1") : undefined;
};

/** Every file below `.git/<dir>`, by path, with its content. */
function stateDir(d: string, dir: string): Record<string, string> | undefined {
  const at = join(d, ".git", dir);
  if (!existsSync(at)) return undefined;
  const out: Record<string, string> = {};
  for (const name of readdirSync(at, { recursive: true, encoding: "utf8" }).sort()) {
    const content = gitFile(d, `${dir}/${name}`);
    if (content !== undefined && !existsSync(join(at, name, "."))) out[name] = content;
  }
  return out;
}

/** What a refused commit must leave as native git left it. */
function expectSameState(mine: string, theirs: string, label: string): void {
  for (const args of [
    ["rev-parse", "HEAD"],
    ["for-each-ref", "--format=%(refname) %(objectname)"],
    ["ls-files", "-s"],
    ["status", "--porcelain"],
  ]) {
    expect(git(mine, args), `${label}: git ${args.join(" ")}`).toBe(git(theirs, args));
  }
  for (const path of ["CHERRY_PICK_HEAD", "REBASE_HEAD", "ORIG_HEAD", "MERGE_MSG", "HEAD"]) {
    expect(gitFile(mine, path), `${label}: ${path}`).toBe(gitFile(theirs, path));
  }
  for (const dir of ["sequencer", "rebase-merge"]) {
    expect(stateDir(mine, dir), `${label}: ${dir}/`).toEqual(stateDir(theirs, dir));
  }
  expect(existsSync(join(mine, ".git/index.lock")), `${label}: index.lock`).toBe(false);
}

/** A sequence editor duplicating the first `pick` line (t3404's FAKE_LINES="1 1"). */
const DUPLICATE_FIRST_PICK = "sed -i -e '1{p}'";

describeGit(
  "commit with nothing to commit during a cherry-pick or rebase pick: as native git",
  () => {
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "commit-empty-cherry-pick-"));
    });
    afterEach(() => removeTempDir(root), CLEANUP_TIMEOUT);

    const identity = async (_path: string, text: string) => text;

    const states: [string, (d: string) => void][] = [
      [
        // t3510-cherry-pick-sequence.sh: 'skip "empty" commit'
        "a single cherry-pick resolved to nothing",
        (d) => {
          tryGit(d, ["cherry-pick", "side~1"]);
          resolveToHead(d);
        },
      ],
      [
        // t3507-cherry-pick-conflict.sh: "failed commit does not clear CHERRY_PICK_HEAD"
        "the first of two cherry-picks resolved to nothing",
        (d) => {
          tryGit(d, ["cherry-pick", "side~1", "side"]);
          resolveToHead(d);
        },
      ],
      [
        // t3404-rebase-interactive.sh: "correct error message for partial commit after empty pick"
        "a rebase -i pick that became empty",
        (d) => {
          git(d, ["checkout", "-q", "side"]);
          tryGit(d, ["rebase", "-i", "main~1"], { GIT_SEQUENCE_EDITOR: DUPLICATE_FIRST_PICK });
        },
      ],
      [
        "a rebase stopped at a conflicted pick resolved to nothing",
        (d) => {
          git(d, ["checkout", "-q", "side"]);
          tryGit(d, ["rebase", "main"]);
          resolveToHead(d);
        },
      ],
      [
        "a rebase -i stopped at an edit",
        (d) => {
          git(d, ["checkout", "-q", "side"]);
          tryGit(d, ["rebase", "-i", "main~1"], {
            GIT_SEQUENCE_EDITOR: "sed -i -e '$s/^pick/edit/'",
          });
        },
      ],
    ];

    it("refused with git's advice for the whence, exit 1, the status on stdout, nothing written", async () => {
      const ways: [string, string[], (c: CommitCommand) => CommitCommand][] = [
        ["an editor", [], (c) => c.setEditor(identity)],
        ["--no-edit", ["--no-edit"], (c) => c.setEdit(false)],
        ["-m", ["-m", "x"], (c) => c.setMessage("x")],
      ];
      for (const [stateLabel, setup] of states) {
        const dir = join(root, "r");
        rmSync(dir, { recursive: true, force: true });
        history(dir);
        setup(dir);
        for (const [wayLabel, args, ours] of ways) {
          const label = `${stateLabel}, ${wayLabel}`;
          const [theirs, mine] = twins(dir);
          const native = tryGit(theirs, ["commit", ...args], { GIT_EDITOR: "true" });
          expect(native.status, `${label}: ${native.stderr}`).toBe(1);
          const error = await ours((await openRepo(root, mine, { GIT_EDITOR: "true" })).commit())
            .call()
            .then(
              () => undefined,
              (e: Error) => e,
            );
          expect(error, label).toBeInstanceOf(EmptyCommitError);
          const refused = error as EmptyCommitError;
          expect(refused.exitCode, label).toBe(1);
          expect(refused.stderr, label).toBe(native.stderr);
          if (native.stderr) expect(`${refused.message}\n`, label).toBe(native.stderr);
          expect(refused.stdout, `${label}: stdout`).toBe(native.stdout);
          expectSameState(mine, theirs, label);
        }
      }
    }, 180_000);

    it("--no-edit at an edit stop with something staged: aborted for the empty message", async () => {
      const dir = join(root, "r");
      history(dir);
      states[4][1](dir);
      putFile(dir, "f", "staged\n");
      git(dir, ["add", "f"]);
      const [theirs, mine] = twins(dir);
      const native = tryGit(theirs, ["commit", "--no-edit"], { GIT_EDITOR: "true" });
      expect(native.status, native.stderr).toBe(1);
      const error = await (await openRepo(root, mine, { GIT_EDITOR: "true" }))
        .commit()
        .setEdit(false)
        .call()
        .then(
          () => undefined,
          (e: Error) => e,
        );
      expect(error).toBeInstanceOf(NoMessageError);
      expect((error as NoMessageError).exitCode).toBe(1);
      expect(`${(error as NoMessageError).message}\n`).toBe(native.stderr);
      expect(native.stdout).toBe("");
      expectSameState(mine, theirs, "edit stop, staged, --no-edit");
    }, 60_000);

    it("--allow-empty still commits", async () => {
      for (const [label, setup] of states.slice(0, 3)) {
        const dir = join(root, "r");
        rmSync(dir, { recursive: true, force: true });
        history(dir);
        setup(dir);
        const [theirs, mine] = twins(dir);
        const env = {
          GIT_AUTHOR_DATE: "1700000000 +0000",
          GIT_COMMITTER_DATE: "1700000000 +0000",
        };
        const native = tryGit(theirs, ["commit", "-q", "--allow-empty", "--no-edit"], env);
        expect(native.status, `${label}: ${native.stderr}`).toBe(0);
        await (await openRepo(root, mine, env)).commit().setAllowEmpty(true).setEdit(false).call();
        expectSameState(mine, theirs, label);
      }
    }, 120_000);
  },
);

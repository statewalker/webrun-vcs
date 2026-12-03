/**
 * `cherry-pick --strategy=resolve` (and rebase's) against native git: git's sequencer runs
 * git-merge-resolve as builtin/merge.c does (`try_merge_command`: `git merge-resolve
 * --<xopt>... <parent> -- <head> <commit>`), so `-X` reaches the script's read-tree and
 * directory/file paths are left to git-merge-one-file and write-tree
 * (statewalker/webrun-vcs#807). Each history is built twice by native git (fixed dates),
 * native git runs the command in one twin and ours in the other, then the exit status, git's
 * stdout lines, its stderr (read-tree's usage text left out), the index, every worktree file
 * and the state files are compared.
 */

import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createNodeGitHostEnvironment,
  createNodeHookRunner,
} from "@statewalker/vcs-utils-node/files";
import type { GitHostEnvironment } from "@statewalker/vcs-working-tree";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  CherryPickStatus,
  GitApiError,
  MergeStrategy,
  RebaseStatus,
  RevertStatus,
} from "../src/index.js";
import {
  git,
  gitOk,
  normalizeState,
  openOurs,
  put,
  type Snapshot,
  snapshot,
} from "./merge-native-helpers.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { gitAtLeast } from "./native-git-working-copy.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

let root: string;
let counter = 0;
/** native git is 2.5x (else 2.43) */
let modern = true;

/**
 * Ours with nativeGitEnv's variables (author, committer and their dates resolved as native
 * git resolves them) and the native version's compatibility.
 */
function ourEnvironment(): GitHostEnvironment {
  const env = nativeGitEnv(root);
  return createNodeGitHostEnvironment({
    env,
    hookRunner: createNodeHookRunner({ env, compatibility: modern ? "2.56" : "2.43" }),
  });
}

/** git-merge-one-file labels its markers with random temporary names (`.merge_file_XXXXXX`) */
const evenOut = (s: Snapshot): Snapshot => {
  const files: Record<string, string> = {};
  for (const [k, v] of Object.entries(s.files))
    files[k] = v.replace(/\.merge_file_\w{6}/g, ".merge_file_X");
  return { ...s, files };
};

/** What git-merge-resolve and git-merge-one-file print on stdout (no commit summary). */
const STRATEGY_LINE =
  /^(Trying |Simple merge|Auto-merging|Added |Adding |Removing |Error: Your local| {4}\S)/;
const strategyLines = (text: string) => text.split("\n").filter((l) => STRATEGY_LINE.test(l));

/** read-tree's usage text, printed after an unknown option: left out (statewalker/webrun-vcs#753) */
const withoutUsage = (text: string) =>
  text.replace(/^usage: git read-tree [\s\S]*?suppress feedback messages\n\n/m, "");

/** stderr as lines: usage text and rebase's `Rebasing (n/m)\r` progress left out */
const stderrLines = (text: string) =>
  withoutUsage(text)
    .replace(/Rebasing \(\d+\/\d+\)\r?/g, "")
    .split("\n")
    .filter((l) => l !== "");

type Run = (...args: string[]) => string;
type Build = (run: Run, write: (path: string, content: string) => void) => void;

function twins(build: Build): { native: string; ours: string } {
  const n = counter++;
  const out = { native: join(root, `native-${n}`), ours: join(root, `ours-${n}`) };
  for (const dir of [out.native, out.ours]) {
    mkdirSync(dir, { recursive: true });
    const run: Run = (...args) => gitOk(root, dir, ...args);
    run("init", "-q", "-b", "master");
    run("config", "advice.detachedHead", "false");
    build(run, (path, content) => put(dir, path, content));
  }
  return out;
}

const commitAll = (run: Run, message: string) => {
  run("add", "-A");
  run("commit", "-q", "--allow-empty", "-m", message);
};

function compareRepos(ours: string, native: string): void {
  expect(evenOut(snapshot(root, ours, normalizeState))).toEqual(
    evenOut(snapshot(root, native, normalizeState)),
  );
  const log = (dir: string) => git(root, dir, "log", "-3", "--format=%H %P%n%B").stdout;
  expect(log(ours)).toBe(log(native));
}

interface Outcome {
  status: number;
  stdout: string[];
  stderr: string[];
}

/** Ours given git's `cherry-pick`/`revert`/`rebase` options (`-s`, `-X`, `-n`, the rest named). */
async function ours(dir: string, args: string[]): Promise<Outcome> {
  const [name, ...rest] = args;
  const g = await openOurs(dir, ourEnvironment());
  const compatibility = modern ? "2.56" : "2.43";
  const strategy = (value: string) =>
    ({ resolve: MergeStrategy.RESOLVE, ort: MergeStrategy.ORT })[value] as MergeStrategy;
  const xopts: string[] = [];
  let chosen: MergeStrategy | undefined;
  let noCommit = false;
  const names: string[] = [];
  for (let k = 0; k < rest.length; k++) {
    const arg = rest[k] as string;
    if (arg.startsWith("--strategy=")) chosen = strategy(arg.slice("--strategy=".length));
    else if (arg === "-X") xopts.push(rest[++k] as string);
    else if (arg === "-n") noCommit = true;
    else names.push(arg);
  }
  try {
    if (name === "rebase") {
      const command = g.rebase().setCompatibility(compatibility);
      if (chosen) command.setStrategy(chosen);
      command.setStrategyOptions(xopts).setUpstream(names[0] as string);
      const r = await command.call();
      const stdout = r.output ?? [];
      const stderr = stderrLines(r.message ?? "");
      const ok = r.status === RebaseStatus.OK || r.status === RebaseStatus.FAST_FORWARD;
      return { status: ok ? 0 : 1, stdout, stderr };
    }
    const command = name === "revert" ? g.revert() : g.cherryPick();
    command.setCompatibility(compatibility);
    if (chosen) command.setStrategy(chosen);
    command.setStrategyOptions(xopts);
    if (noCommit) command.setNoCommit(true);
    if (name === "revert") (command as ReturnType<typeof g.revert>).setEdit(false);
    for (const n of names) {
      // a range is the commits rev-list lists, oldest first (ours takes commits one by one)
      const picks = n.includes("..")
        ? gitOk(root, dir, "rev-list", "--reverse", n).trim().split("\n")
        : [n];
      for (const p of picks) command.include(p);
    }
    const r = await command.call();
    const message = r.message ?? "";
    const ok = r.status === CherryPickStatus.OK || r.status === RevertStatus.OK;
    const conflicting =
      r.status === CherryPickStatus.CONFLICTING || r.status === RevertStatus.CONFLICTING;
    // the sequencer's exit: 0, 1 at a stop, 128 after `fatal:`, 2 when the strategy gave up
    // (do_pick_commit returns git-merge-resolve's 2; 2.43 prints no `fatal:` then)
    const status = ok
      ? 0
      : conflicting
        ? 1
        : /(^|\n)fatal: [^\n]*$/.test(message.trimEnd())
          ? 128
          : /^error: could not (apply|revert) /m.test(message)
            ? 2
            : 1;
    return { status, stdout: r.output ?? [], stderr: stderrLines(message) };
  } catch (error) {
    if (!(error instanceof GitApiError)) throw error;
    return { status: error.exitCode, stdout: [], stderr: stderrLines(error.message) };
  }
}

/** Native git and ours run `args`: exit status, stdout, stderr and the repositories compared. */
async function both(dirs: { native: string; ours: string }, args: string[]): Promise<Outcome> {
  const expected = git(root, dirs.native, ...args);
  const actual = await ours(dirs.ours, args);
  const context = `${args.join(" ")}\n--- native\n${expected.stdout}${expected.stderr}`;
  expect(actual.status, context).toBe(expected.status);
  expect(
    actual.stdout.filter((l) => STRATEGY_LINE.test(l)),
    context,
  ).toEqual(strategyLines(expected.stdout));
  expect(actual.stderr, context).toEqual(stderrLines(expected.stderr));
  compareRepos(dirs.ours, dirs.native);
  return actual;
}

const lines = (n: number, edit: Record<number, string> = {}) =>
  Array.from({ length: n }, (_, i) => `${edit[i + 1] ?? `line ${i + 1}`}\n`).join("");

/** master and side change one file at either end; side also adds `h`. */
const contentBuild: Build = (run, write) => {
  write("f", lines(10));
  write("g", "g\n");
  commitAll(run, "base");
  run("checkout", "-q", "-b", "side");
  write("f", lines(10, { 9: "side" }));
  write("h", "h\n");
  commitAll(run, "side");
  run("checkout", "-q", "master");
  write("f", lines(10, { 2: "master" }));
  commitAll(run, "master");
};

/** #754's histories: `side` and `master` each add paths, files and directories of one name. */
const fileFolderBuild =
  (side: Record<string, string>, master: Record<string, string>): Build =>
  (run, write) => {
    write("a", "1\na\n3\n");
    write("b", "1\nb\n3\n");
    commitAll(run, "initial");
    run("checkout", "-q", "-b", "side");
    for (const [path, content] of Object.entries(side)) write(path, content);
    commitAll(run, "side");
    run("checkout", "-q", "master");
    for (const [path, content] of Object.entries(master)) write(path, content);
    commitAll(run, "main");
  };

describeGit("cherry-pick --strategy=resolve as native git (git-merge-resolve)", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "pick-resolve-"));
    modern = gitAtLeast(gitOk(root, root, "--version"), 2, 50);
  });
  afterAll(async () => {
    await removeTempDir(root);
  }, CLEANUP_TIMEOUT);

  describe("-X reaches git-merge-resolve's read-tree", () => {
    for (const options of [
      ["bogus"],
      ["trivial"],
      ["aggressive"],
      ["aggr"],
      ["no-aggressive"],
      ["ours"],
      ["q", "trivial"],
    ]) {
      const args = options.flatMap((x) => ["-X", x]);
      it(`cherry-pick --strategy=resolve ${args.join(" ")}`, async () => {
        await both(twins(contentBuild), ["cherry-pick", "--strategy=resolve", ...args, "side"]);
      });
    }

    it("rebase --strategy=resolve -X bogus stops as native git", async () => {
      const dirs = twins((run, write) => {
        contentBuild(run, write);
        run("checkout", "-q", "side");
      });
      await both(dirs, ["rebase", "--strategy=resolve", "-X", "bogus", "master"]);
    });

    it("a revert ignores --strategy=resolve -X bogus (merge-ort)", async () => {
      const dirs = twins(contentBuild);
      await both(dirs, ["revert", "--strategy=resolve", "-X", "bogus", "HEAD"]);
    });

    it("an unborn branch: git-merge-resolve's index check fails on HEAD", async () => {
      const dirs = twins((run, write) => {
        contentBuild(run, write);
        run("checkout", "-q", "--orphan", "unborn");
        run("rm", "-rqf", ".");
      });
      await both(dirs, ["cherry-pick", "--strategy=resolve", "side"]);
    });
  });

  describe("directory/file paths (statewalker/webrun-vcs#754)", () => {
    for (const [label, side, master] of [
      [
        "JGit testMergeConflictFileFolder",
        { "c/c/c": "1\nc(side)\n3\n", d: "1\nd(side)\n3\n" },
        { c: "1\nc(main)\n3\n", "d/d/d": "1\nd(main)\n3\n" },
      ],
      ["mirror", { c: "cs\n", "d/d/d": "ds\n" }, { "c/c/c": "cm\n", d: "dm\n" }],
      ["a file on side", { c: "cs\n" }, { "c/c/c": "cm\n" }],
      ["a file on master", { "c/c/c": "cs\n" }, { c: "cm\n" }],
    ] as const) {
      it(`cherry-pick --strategy=resolve: ${label}`, async () => {
        await both(twins(fileFolderBuild(side, master)), [
          "cherry-pick",
          "--strategy=resolve",
          "side",
        ]);
      });
    }

    /** t3509's nick-testcase and simple branches */
    const wasADir: Build = (run, write) => {
      write("empty", "");
      commitAll(run, "Empty file");
      run("checkout", "-q", "-b", "simple");
      run("rm", "-q", "empty");
      write("empty/file", "");
      commitAll(run, "Empty file under empty dir");
      write("newfile", "content\n");
      commitAll(run, "New file");
      run("checkout", "-q", "master^0");
    };
    it('t3509-cherry-pick-merge-df.sh: "Cherry-pick succeeds with was_a_dir/file -> was_a_dir (resolve)"', async () => {
      await both(twins(wasADir), ["cherry-pick", "--strategy=resolve", "simple"]);
    });

    /** t3509's mergeme and newhead branches */
    const renameToDir: Build = (run, write) => {
      write("sub/file", "content\n");
      write("othersub/whatever", "foo\n");
      commitAll(run, "Common commit");
      run("rm", "-rq", "othersub");
      run("mv", "sub/file", "othersub");
      run("commit", "-q", "-m", "Commit to merge");
      run("checkout", "-q", "-b", "newhead", "master~1");
      write("independent-change", "");
      commitAll(run, "Completely unrelated change");
      run("checkout", "-q", "newhead^0");
    };
    it('t3509-cherry-pick-merge-df.sh: "Cherry-pick with rename to different D/F conflict succeeds (resolve)"', async () => {
      await both(twins(renameToDir), ["cherry-pick", "--strategy=resolve", "master"]);
    });
  });

  describe("the sequencer around git-merge-resolve", () => {
    /** t3508's history: first, then second..fourth each changing `foo`; other at fourth */
    const manyCommits: Build = (run, write) => {
      for (const [k, name] of ["first", "second", "third", "fourth"].entries()) {
        write("foo", `${Array.from({ length: k + 1 }, (_, i) => i + 1).join("\n")}\n`);
        commitAll(run, name);
        run("tag", name);
      }
      run("checkout", "-q", "-b", "other");
      run("checkout", "-q", "master");
      run("reset", "-q", "--hard", "first");
    };
    it('t3508-cherry-pick-many-commits.sh: "cherry-pick --strategy resolve first..fourth works"', async () => {
      await both(twins(manyCommits), ["cherry-pick", "--strategy=resolve", "first..fourth"]);
    });

    it('t3507-cherry-pick-conflict.sh: "cherry-pick --strategy=resolve w/dirty tree does not set CHERRY_PICK_HEAD"', async () => {
      const dirs = twins((run, write) => {
        write("foo", "foo\n");
        commitAll(run, "initial");
        run("tag", "initial");
        write("unrelated", "x\n");
        commitAll(run, "base");
        run("tag", "base");
        run("checkout", "-q", "initial^0");
        write("foo", "dirty\n");
        run("add", "foo");
      });
      await both(dirs, ["cherry-pick", "--strategy=resolve", "base"]);
    });

    it("cherry-pick -n --strategy=resolve merges onto the index's tree", async () => {
      await both(twins(contentBuild), ["cherry-pick", "-n", "--strategy=resolve", "side"]);
    });
  });
});

/**
 * JGit's `DirCacheCheckoutTest` as native twins: every `@Test` method of
 * `org.eclipse.jgit.test/tst/org/eclipse/jgit/lib/DirCacheCheckoutTest.java` (eclipse-jgit/jgit
 * at 6c454443717799c824e01893aea85d38465a36ac) is a case named
 * `JGit DirCacheCheckoutTest#<method>`; methods made of several independent scenarios get one
 * case per scenario. Only JGit's inputs are taken: native git decides every expected result.
 *
 * JGit's `DirCacheCheckout(head, index, merge).checkout()` (and its `preScanTwoTrees()`,
 * which only computes what the checkout would do) is `git read-tree -m -u <head> <merge>`;
 * without a head (`resetHard`, `resetHardAndCount`) it is the one-way `git read-tree --reset
 * -u <tree>`; `git.checkout().setName(b)` and `checkoutBranch(b)` are `git checkout b`, a
 * path checkout `git checkout HEAD -- <paths>`, `git.reset()` `git reset --hard`.
 * `setupCase(head, merge, index)` becomes two commits (main and merge, built with native
 * plumbing, HEAD at main) and an index of exactly `index`'s entries, its files written; a
 * `null` index leaves no index file at all (JGit then writes none), so git reads it unborn.
 * Every such scenario runs twice: as `read-tree -m -u main merge`, and as the branch switch
 * `git checkout merge` (JGit's CheckoutCommand runs DirCacheCheckout for it; our checkout has
 * a two-way merge of its own), the latter named `... [git checkout]`.
 *
 * Each case builds its repository with native git, copies it twice (`cp -a`, then
 * `update-index --refresh`: read-tree trusts the stat data), runs native git in one copy and
 * ours in the other, step by step, and compares after each operation: the exit status and
 * stderr, HEAD, `ls-files -s` and `-t` (flags), whether the index file exists, `status`,
 * and every worktree file with its mode, links and empty directories.
 *
 * Not ported (JGit-only API, no git counterpart): the `ChangeRecorder` working-tree events
 * of the porcelain tests, `resetHardAndCount`'s count of directories JGit's tree iterator
 * entered (testIgnoredDirectory, testIgnoredDirectoryWithTrackedContent,
 * testResetWithChangeInGitignore keep their resets, compared by result), and the
 * `getUpdated()`/`getRemoved()`/`getConflicts()` lists of a prescan (the checkout itself is
 * compared instead).
 */

import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitFilesBackend, openGitLinkedWorktrees } from "@statewalker/vcs-store-files";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CheckoutStatus, Git, MergeStatus, ResetMode } from "../src/index.js";
import { snapshot } from "./merge-native-helpers.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

let root = "";
let home = "";
let counter = 0;

function sh(
  cwd: string,
  args: string[],
  options: { env?: Record<string, string>; input?: string } = {},
) {
  const r = spawnSync("git", args, {
    cwd,
    env: { ...nativeGitEnv(home), ...options.env },
    input: options.input,
    encoding: "latin1",
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

type Files = Record<string, string> | null;

/** A repository native git builds; the twins' setup steps run on it too. */
class Repo {
  constructor(readonly dir: string) {}

  git(...args: string[]): string {
    const r = sh(this.dir, args);
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout;
  }

  put(path: string, content: string): void {
    const full = join(this.dir, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }

  rm(path: string): void {
    rmSync(join(this.dir, path), { recursive: true, force: true });
  }

  mkdir(path: string): void {
    mkdirSync(join(this.dir, path), { recursive: true });
  }

  link(path: string, target: string): void {
    symlinkSync(target, join(this.dir, path));
  }

  exec(path: string, on: boolean): void {
    chmodSync(join(this.dir, path), on ? 0o755 : 0o644);
  }

  /** A tree of regular files (null: the empty tree), through a temporary index. */
  tree(files: Files): string {
    const env = { GIT_INDEX_FILE: join(this.dir, ".git", "tree-index") };
    rmSync(env.GIT_INDEX_FILE, { force: true });
    for (const [path, content] of Object.entries(files ?? {})) {
      const id = sh(this.dir, ["hash-object", "-w", "--stdin"], { input: content }).stdout.trim();
      sh(this.dir, ["update-index", "--add", "--cacheinfo", `100644,${id},${path}`], { env });
    }
    const tree = sh(this.dir, ["write-tree"], { env }).stdout.trim();
    rmSync(env.GIT_INDEX_FILE, { force: true });
    return tree;
  }

  /** A commit of `files` (fixed dates: the same id in every repository). */
  commit(files: Files, message: string, parent?: string): string {
    const args = ["commit-tree", this.tree(files), "-m", message];
    if (parent) args.push("-p", parent);
    return this.git(...args).trim();
  }

  /** The worktree emptied (`.git` kept). */
  clearWorktree(): void {
    for (const name of readdirSync(this.dir)) if (name !== ".git") this.rm(name);
  }

  /**
   * JGit's `setupCase(head, merge, index)`: main at a commit of `head`, merge at one of
   * `merge`, HEAD at main; the index holds exactly `index` (its files written, nothing
   * else in the worktree), `null` leaving no index file.
   */
  setupCase(head: Files, merge: Files, index: Files): void {
    this.git("update-ref", "refs/heads/main", this.commit(head, "head"));
    this.git("update-ref", "refs/heads/merge", this.commit(merge, "merge"));
    this.git("symbolic-ref", "HEAD", "refs/heads/main");
    rmSync(join(this.dir, ".git", "index"), { force: true });
    this.clearWorktree();
    if (index === null) return;
    this.git("read-tree", "--empty");
    for (const [path, content] of Object.entries(index)) this.put(path, content);
    const paths = Object.keys(index);
    if (paths.length) this.git("update-index", "--add", "--", ...paths);
  }

  /** RepositoryTestCase.commitFile: `filename` committed on `branch`, back on the first branch. */
  commitFile(filename: string, contents: string, branch: string): void {
    const born = sh(this.dir, ["rev-parse", "-q", "--verify", "HEAD"]).status === 0;
    const original = sh(this.dir, ["symbolic-ref", "-q", "HEAD"]).stdout.trim();
    if (born) {
      if (sh(this.dir, ["rev-parse", "-q", "--verify", `refs/heads/${branch}`]).status !== 0) {
        this.git("branch", branch);
      }
      this.git("checkout", "-q", branch);
    }
    this.put(filename, contents);
    this.git("add", filename);
    this.git("commit", "-q", "-m", `${branch}: ${filename}`);
    if (original) this.git("checkout", "-q", original.replace(/^refs\/heads\//, ""));
  }
}

/** An operation run by native git on one twin and by our commands on the other. */
type Op =
  | { readTree: string[] }
  | { checkout: string; createBranch?: boolean; startPoint?: string }
  | { checkoutPaths: string[] }
  | { resetHard: string }
  | { merge: string };

type Step = { setup: (r: Repo) => void } | { op: Op };

interface Case {
  name: string;
  steps: Step[];
}

function nativeArgs(op: Op): string[] {
  if ("readTree" in op) return ["read-tree", ...op.readTree];
  if ("checkoutPaths" in op) return ["checkout", "-q", "HEAD", "--", ...op.checkoutPaths];
  if ("checkout" in op) {
    return op.createBranch
      ? ["checkout", "-q", "-b", op.checkout, ...(op.startPoint ? [op.startPoint] : [])]
      : ["checkout", "-q", op.checkout];
  }
  if ("resetHard" in op) return ["reset", "-q", "--hard", op.resetHard];
  return ["merge", "-q", op.merge];
}

async function open(dir: string): Promise<Git> {
  const files = createNodeFilesApi({ rootDir: dir });
  const environment = createNodeGitHostEnvironment({ env: nativeGitEnv(home) });
  const { history } = await createGitFilesBackend({ files, gitDir: ".git", environment });
  const worktrees = await openGitLinkedWorktrees({ files, gitDir: ".git", history, environment });
  return Git.fromWorkingCopy(await worktrees.openCurrent());
}

interface Outcome {
  status: number;
  stderr: string;
}

async function runOurs(dir: string, op: Op): Promise<Outcome> {
  const git = await open(dir);
  try {
    if ("readTree" in op) {
      const cmd = git.readTree();
      for (const arg of op.readTree) {
        if (arg === "-m") cmd.setMerge(true);
        else if (arg === "--reset") cmd.setReset(true);
        else if (arg === "-u") cmd.setUpdate(true);
        else cmd.addTree(arg);
      }
      const result = await cmd.call();
      return { status: 0, stderr: result.warnings.join("\n") };
    }
    if ("checkoutPaths" in op) {
      const cmd = git.checkout().setStartPoint("HEAD");
      for (const path of op.checkoutPaths) cmd.addPath(path);
      const result = await cmd.call();
      return checkoutOutcome(result);
    }
    if ("checkout" in op) {
      const cmd = git.checkout().setName(op.checkout);
      if (op.createBranch) cmd.setCreateBranch(true);
      if (op.startPoint) cmd.setStartPoint(op.startPoint);
      return checkoutOutcome(await cmd.call());
    }
    if ("resetHard" in op) {
      await git.reset().setMode(ResetMode.HARD).setRef(op.resetHard).call();
      return { status: 0, stderr: "" };
    }
    const result = await git.merge().include(op.merge).call();
    // only the status is compared: merge-ort's lines are another twin's subject
    return { status: result.status === MergeStatus.CONFLICTING ? 1 : 0, stderr: "" };
  } catch (error) {
    const e = error as Error & { exitCode?: number };
    return { status: e.exitCode ?? 128, stderr: e.message };
  }
}

function checkoutOutcome(result: {
  status: CheckoutStatus;
  message?: string;
  warnings?: string[];
  exitCode?: number;
}): Outcome {
  const status = result.exitCode ?? (result.status === CheckoutStatus.OK ? 0 : 1);
  const lines = [...(result.warnings ?? []), ...(result.message ? [result.message] : [])];
  return { status, stderr: lines.join("\n") };
}

function runNative(dir: string, op: Op): Outcome {
  const r = sh(dir, nativeArgs(op));
  if ("merge" in op) return { status: r.status, stderr: "" };
  return { status: r.status, stderr: r.stderr.replace(/\n$/, "") };
}

/**
 * Every worktree file and directory dated in the past and the index refreshed: no entry is
 * racily clean, and a file a step wrote differs from its entry by content alone.
 */
function settle(dir: string): void {
  const paths = execFileSync("find", [".", "-path", "./.git", "-prune", "-o", "-print"], {
    cwd: dir,
    encoding: "utf8",
  })
    .split("\n")
    .filter((p) => p && p !== ".");
  const past = new Date("2020-01-01T00:00:00Z");
  for (const p of paths) {
    try {
      utimesSync(join(dir, p), past, past);
    } catch {
      // a dangling link: its own date is left
    }
  }
  if (existsSync(join(dir, ".git", "index"))) sh(dir, ["update-index", "-q", "--refresh"]);
}

function state(dir: string) {
  return {
    ...snapshot(home, dir),
    flags: sh(dir, ["ls-files", "-s", "-t"]).stdout,
    indexFile: existsSync(join(dir, ".git", "index")),
  };
}

async function runCase(c: Case): Promise<void> {
  const n = counter++;
  const fixture = join(root, `f${n}`);
  sh(root, ["init", "-q", "-b", "master", fixture]);
  const firstOp = c.steps.findIndex((s) => "op" in s);
  for (const step of c.steps.slice(0, firstOp)) if ("setup" in step) step.setup(new Repo(fixture));
  settle(fixture);
  const native = join(root, `n${n}`);
  const ours = join(root, `o${n}`);
  for (const dir of [native, ours]) {
    execFileSync("cp", ["-a", fixture, dir]);
    if (existsSync(join(dir, ".git", "index"))) sh(dir, ["update-index", "-q", "--refresh"]);
  }
  for (const [k, step] of c.steps.slice(firstOp).entries()) {
    if ("setup" in step) {
      for (const dir of [native, ours]) {
        step.setup(new Repo(dir));
        settle(dir);
      }
      continue;
    }
    const expected = runNative(native, step.op);
    const actual = await runOurs(ours, step.op);
    const label = `step ${k + firstOp}: git ${nativeArgs(step.op).join(" ")}`;
    expect([label, actual]).toEqual([label, expected]);
    expect([label, state(ours)]).toEqual([label, state(native)]);
  }
}

/** JGit's `mk(a)`: one entry, its content its name. */
const mk = (a: string): Record<string, string> => ({ [a]: a });

/** JGit's `mkmap(path, content, ...)`. */
function mkmap(...args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) out[args[i] as string] = args[i + 1] as string;
  return out;
}

const TWO_WAY: Op = { readTree: ["-m", "-u", "main", "merge"] };

/** setupCase(head, merge, index), `dirty` applied, then the two-way checkout. */
function twoWay(head: Files, merge: Files, index: Files, dirty?: (r: Repo) => void): Step[] {
  return [
    {
      setup: (r) => {
        r.setupCase(head, merge, index);
        dirty?.(r);
      },
    },
    { op: TWO_WAY },
  ];
}

const T = "JGit DirCacheCheckoutTest#";

const cases: Case[] = [];
const add = (name: string, steps: Step[]) => cases.push({ name: `${T}${name}`, steps });

// testResetHard: a branch switch, one-way resets over an untracked file, a conflicted merge
add("testResetHard", [
  {
    setup: (r) => {
      r.put("f", "f()");
      r.put("D/g", "g()");
      r.git("add", ".");
      r.git("commit", "-q", "-m", "inital");
      r.git("branch", "topic");
      r.put("f", "f()\nmaster");
      r.put("D/g", "g()\ng2()");
      r.put("E/h", "h()");
      r.git("add", ".");
      r.git("commit", "-q", "-m", "master-1");
    },
  },
  { op: { checkout: "topic" } },
  {
    setup: (r) => {
      r.put("f", "f()\nside");
      r.rm("D/g");
      r.put("G/i", "i()");
      r.git("add", ".");
      r.git("add", "-u", ".");
      r.git("commit", "-q", "-m", "topic-1");
      r.put("untracked", "untracked");
    },
  },
  { op: { readTree: ["--reset", "-u", "master"] } },
  { op: { readTree: ["--reset", "-u", "topic"] } },
  { op: { merge: "master" } },
  { op: { readTree: ["--reset", "-u", "master"] } },
]);

add("testResetHardFromIndexEntryWithoutFileToTreeWithoutFile", [
  {
    setup: (r) => {
      r.put("x", "x");
      r.git("add", "x");
      r.git("commit", "-q", "-m", "c1");
      r.git("tag", "c1");
      r.put("f/g", "f/g");
      r.git("rm", "-q", "x");
      r.git("add", "f/g");
      r.git("commit", "-q", "-m", "c2");
      r.rm("f");
    },
  },
  { op: { resetHard: "c1" } },
]);

/** Commits made without a worktree (TestRepository's branch builder): no index file. */
function commitsOnly(...trees: Record<string, string>[]): (r: Repo) => void {
  return (r) => {
    let parent: string | undefined;
    for (const [k, files] of trees.entries()) parent = r.commit(files, `m${k}`, parent);
    r.git("update-ref", "refs/heads/master", parent as string);
  };
}

add("testInitialCheckout", [
  { setup: commitsOnly(mkmap("f", "1")) },
  { op: { checkout: "master" } },
]);

const lineEndings: [string, string, string | null][] = [
  ["testCheckoutWithCRLF", "first line\r\nsecond line\r\n", null],
  ["testCheckoutWithCRLFAuto", "first line\r\nsecond line\r\n", "f text=auto"],
  ["testCheckoutWithCRLFAutoEolLf", "first line\r\nsecond line\r\n", "f text=auto eol=lf"],
  ["testCheckoutWithCRLFAutoEolNative", "first line\r\nsecond line\r\n", "f text=auto eol=native"],
  ["testCheckoutWithCRLFAutoEolCrLf", "first line\r\nsecond line\r\n", "f text=auto eol=crlf"],
  ["testCheckoutWithLF", "first line\nsecond line\n", null],
  ["testCheckoutWithLFAuto", "first line\nsecond line\n", "f text=auto"],
  ["testCheckoutWithLFAutoEolLf", "first line\nsecond line\n", "f text=auto eol=lf"],
  ["testCheckoutWithLFAutoEolNative", "first line\nsecond line\n", "f text=auto eol=native"],
  ["testCheckoutWithLFAutoEolCrLf", "first line\nsecond line\n", "f text=auto eol=crlf"],
  ["testCheckoutMixedAutoEolCrLf", "first line\nsecond line\r\n", "f text=auto eol=crlf"],
  ["testCheckoutMixedAutoEolLf", "first line\nsecond line\r\n", "f text=auto eol=lf"],
  ["testCheckoutMixedTextCrLf", "first line\nsecond line\r\n", "f text eol=crlf"],
  ["testCheckoutMixedTextLf", "first line\nsecond line\r\nfoo", "f text eol=lf"],
];
for (const [name, inIndex, attributes] of lineEndings) {
  const trees = [mkmap("f", inIndex)];
  if (attributes) trees.push(mkmap("f", inIndex, ".gitattributes", attributes));
  add(name, [{ setup: commitsOnly(...trees) }, { op: { checkout: "master" } }]);
}

// testRules1thru3_NoIndexEntry: no index file (a fresh repository)
add("testRules1thru3_NoIndexEntry (head foo, merge empty)", twoWay(mk("foo"), null, null));
add("testRules1thru3_NoIndexEntry (head empty, merge foo)", twoWay(null, mk("foo"), null));
add(
  "testRules1thru3_NoIndexEntry (head foo, merge foo changed)",
  twoWay(mk("foo"), mkmap("foo", "a"), null),
);

{
  const idx = mkmap("foo", "foo");
  const merge = mkmap("foo", "merge");
  const head = mkmap("foo", "head");
  const dirty = (r: Repo) => r.put("foo", "bar");
  const rules: [string, Step[]][] = [
    ["rules 4 and 5", twoWay(null, null, idx)],
    ["rules 6 and 7", twoWay(null, idx, idx)],
    ["rules 8 and 9", twoWay(null, merge, idx)],
    ["rule 10", twoWay(idx, null, idx)],
    ["rule 11", twoWay(idx, null, idx, dirty)],
    ["rules 12 and 13", twoWay(head, null, idx)],
    ["rules 14 and 15", twoWay(head, head, idx)],
    ["rules 16 and 17", twoWay(head, merge, idx)],
    ["rules 18 and 19", twoWay(head, idx, idx)],
    ["rule 20", twoWay(idx, merge, idx)],
    ["rule 21", twoWay(idx, merge, idx, dirty)],
  ];
  for (const [rule, steps] of rules) add(`testRules4thru13_IndexEntryNotInHead (${rule})`, steps);
}

add(
  "testDirectoryFileSimple (file to directory)",
  twoWay(mkmap("DF", "DF"), mkmap("DF/DF", "DF/DF"), mkmap("DF", "DF")),
);
add(
  "testDirectoryFileSimple (directory to file)",
  twoWay(mkmap("DF/DF", "DF/DF"), mkmap("DF", "DF"), mkmap("DF/DF", "DF/DF")),
);

const dfConflicts: [string, Step[]][] = [
  ["1", twoWay(mk("DF/DF"), mk("DF"), mk("DF/DF"))],
  ["2", twoWay(mk("DF/DF"), mk("DF"), mk("DF/DF"), (r) => r.put("DF/DF", "different"))],
  ["3", twoWay(mk("DF/DF"), mk("DF/DF"), mk("DF"))],
  ["4", twoWay(mk("DF/DF"), mkmap("DF/DF", "foo"), mk("DF"))],
  ["5", twoWay(mk("DF/DF"), mk("DF"), mk("DF"))],
  ["5b", twoWay(mk("DF/DF"), mkmap("DF", "different"), mk("DF"))],
  ["6", twoWay(mk("DF/DF"), mk("DF"), mk("DF"), (r) => r.put("DF", "different"))],
  [
    "6b",
    twoWay(mk("DF/DF"), mk("DF"), mkmap("DF", "different"), (r) => r.put("DF", "again different")),
  ],
  ["7 (index a directory)", twoWay(mk("DF"), mk("DF"), mk("DF/DF"))],
  ["7 (index a deeper directory)", twoWay(mk("DF/DF"), mk("DF/DF"), mk("DF/DF/DF/DF/DF"))],
  [
    "7 (index a deeper directory, dirty)",
    twoWay(mk("DF/DF"), mk("DF/DF"), mk("DF/DF/DF/DF/DF"), (r) => r.put("DF/DF/DF/DF/DF", "diff")),
  ],
  [
    "8",
    twoWay(mk("DF"), mk("DF"), mk("DF/DF"), (r) => {
      r.rm("DF");
      r.put("DF", "xy");
    }),
  ],
  ["9", twoWay(mkmap("DF", "QP"), mkmap("DF", "QP"), mkmap("DF/DF", "DF/DF"))],
  ["10", twoWay(mk("DF"), mk("DF/DF"), mk("DF/DF"))],
  ["11", twoWay(mk("DF"), mk("DF/DF"), mkmap("DF/DF", "asdf"))],
  ["12", twoWay(mk("DF"), mk("DF/DF"), mk("DF"))],
  ["13", twoWay(mk("DF"), mk("DF/DF"), mk("DF"), (r) => r.put("DF", "asdfsdf"))],
  ["14", twoWay(mk("DF"), mk("DF/DF"), mkmap("DF", "Foo"))],
  ["15", twoWay({}, mk("DF/DF"), mk("DF"))],
  ["15b", twoWay({}, mk("DF/DF/DF/DF"), mk("DF"))],
  ["16", twoWay({}, mk("DF"), mk("DF/DF/DF"))],
  ["17", twoWay({}, mk("DF"), mk("DF/DF/DF"), (r) => r.put("DF/DF/DF", "asdf"))],
  ["18", twoWay(mk("DF/DF"), mk("DF/DF/DF/DF"), null)],
  ["19", twoWay(mk("DF/DF/DF/DF"), mk("DF/DF/DF"), null)],
];
for (const [number, steps] of dfConflicts) {
  const [method, scenario] = number.split(" (") as [string, string | undefined];
  add(`testDirectoryFileConflicts_${method}${scenario ? ` (${scenario}` : ""}`, steps);
}

add(
  "testUntrackedConflicts (no head, no index, untracked file in the way)",
  twoWay(null, mk("foo"), null, (r) => r.put("foo", "foo")),
);
add(
  "testUntrackedConflicts (untracked file in the way with a head)",
  twoWay(mk("other"), mkmap("other", "other", "foo", "foo"), mk("other"), (r) =>
    r.put("foo", "bar"),
  ),
);
// JGit's setupCase(null, mk("foo"), null) keeps the previous index ("other"), whose file
// the test deleted
add(
  "testUntrackedConflicts (untracked file in the way, no head)",
  twoWay(null, mk("foo"), mk("other"), (r) => {
    r.rm("other");
    r.put("foo", "bar");
  }),
);
add(
  "testUntrackedConflicts (untracked directory in the way)",
  twoWay(null, mk("foo"), mk("other"), (r) => {
    r.rm("other");
    r.put("foo/bar/baz", "");
    r.put("foo/blahblah", "");
  }),
);
add(
  "testUntrackedConflicts (tracked directory replaced by a file)",
  twoWay(mkmap("foo/bar", "", "foo/baz", ""), mk("foo"), mkmap("foo/bar", "", "foo/baz", "")),
);

add("testCloseNameConflictsX0", [
  ...twoWay(
    mkmap("a/a", "a/a-c"),
    mkmap("a/a", "a/a", "b.b/b.b", "b.b/b.bs"),
    mkmap("a/a", "a/a-c"),
  ),
  { op: TWO_WAY },
]);
add("testCloseNameConflicts1", [
  ...twoWay(
    mkmap("a/a", "a/a-c"),
    mkmap("a/a", "a/a", "a.a/a.a", "a.a/a.a"),
    mkmap("a/a", "a/a-c"),
  ),
  { op: TWO_WAY },
]);

add(
  "testCheckoutHierarchy",
  twoWay(
    mkmap("a", "a", "b/c", "b/c", "d", "d", "e/f", "e/f", "e/g", "e/g"),
    mkmap("a", "a2", "b/c", "b/c", "d", "d", "e/f", "e/f", "e/g", "e/g2"),
    mkmap("a", "a", "b/c", "b/c", "d", "d", "e/f", "e/f", "e/g", "e/g3"),
  ),
);

add("testCheckoutOutChanges (file to directory)", twoWay(mk("foo"), mk("foo/bar"), mk("foo")));
add("testCheckoutOutChanges (directory to file)", twoWay(mk("foo/bar"), mk("foo"), mk("foo/bar")));
add(
  "testCheckoutOutChanges (staged change)",
  twoWay(mk("foo"), mkmap("foo", "qux"), mkmap("foo", "bar")),
);

/** A file and a link to it committed, the link (or file) then replaced by a directory. */
function replacedByDirectory(
  fname: string,
  withLink: boolean,
  dirs: (r: Repo, at: string) => void,
): (r: Repo) => void {
  return (r) => {
    r.put(fname, "a");
    r.git("add", fname);
    if (withLink) {
      r.link("link", fname);
      r.git("add", "link");
    }
    r.git("commit", "-q", "-m", withLink ? "Added file and link" : "Added file");
    const at = withLink ? "link" : fname;
    r.rm(at);
    dirs(r, at);
  };
}

add("testCheckoutChangeLinkToEmptyDir", [
  {
    setup: replacedByDirectory("was_file", true, (r, at) => {
      r.mkdir(at);
      r.put("was_file", "b");
    }),
  },
  { op: { checkoutPaths: ["was_file", "link"] } },
]);
add("testCheckoutChangeLinkToEmptyDirs", [
  {
    setup: replacedByDirectory("was_file", true, (r, at) => {
      r.mkdir(`${at}/dummyDir`);
      r.put("was_file", "b");
    }),
  },
  { op: { checkoutPaths: ["was_file", "link"] } },
]);

const nonEmptyDirs = (track: boolean) => (r: Repo, at: string) => {
  r.put(`${at}/dir1/file1`, "c");
  if (track) r.git("add", `${at}/dir1/file1`);
  r.put(`${at}/dir2/file2`, "d");
};

add("testCheckoutChangeLinkToNonEmptyDirs", [
  { setup: replacedByDirectory("file", true, nonEmptyDirs(false)) },
  { op: { checkoutPaths: ["link"] } },
]);
add("testCheckoutChangeLinkToNonEmptyDirsAndNewIndexEntry", [
  { setup: replacedByDirectory("file", true, nonEmptyDirs(true)) },
  { op: { checkoutPaths: ["link"] } },
]);
add("testCheckoutChangeFileToEmptyDir", [
  { setup: replacedByDirectory("was_file", false, (r, at) => r.mkdir(at)) },
  { op: { checkoutPaths: ["was_file"] } },
]);
add("testCheckoutChangeFileToEmptyDirs", [
  { setup: replacedByDirectory("was_file", false, (r, at) => r.mkdir(`${at}/dummyDir`)) },
  { op: { checkoutPaths: ["was_file"] } },
]);
add("testCheckoutChangeFileToNonEmptyDirs", [
  { setup: replacedByDirectory("was_file", false, nonEmptyDirs(false)) },
  { op: { checkoutPaths: ["was_file"] } },
]);
add("testCheckoutChangeFileToNonEmptyDirsAndNewIndexEntry", [
  {
    setup: replacedByDirectory("was_file", false, (r, at) => {
      r.put(`${at}/dir/file1`, "c");
      r.git("add", `${at}/dir/file1`);
      r.put(`${at}/dir/file2`, "d");
    }),
  },
  { op: { checkoutPaths: ["was_file"] } },
]);

const autoCrlf: [string, string | null, string][] = [
  ["testCheckoutOutChangesAutoCRLFfalse", null, "foo\nbar"],
  ["testCheckoutOutChangesAutoCRLFInput", "input", "foo\nbar"],
  ["testCheckoutOutChangesAutoCRLFtrue", "true", "foo\nbar"],
  ["testCheckoutOutChangesAutoCRLFtrueBinary", "true", "foo\nb\u0000ar"],
];
for (const [name, value, content] of autoCrlf) {
  add(
    name,
    twoWay(mk("foo"), mkmap("foo/bar", content), mk("foo"), (r) => {
      if (value) r.git("config", "core.autocrlf", value);
    }),
  );
}

add(
  "testCheckoutUncachedChanges",
  twoWay(mk("foo"), mk("foo"), mk("foo"), (r) => r.put("foo", "otherData")),
);
add(
  "testDontOverwriteDirtyFile",
  twoWay(mk("foo"), mk("other"), mk("foo"), (r) => r.put("foo", "different")),
);
add(
  "testDontOverwriteEmptyFolder",
  twoWay(mk("foo"), mk("foo"), mk("foo"), (r) => r.mkdir("d")),
);

add("testOverwriteUntrackedIgnoredFile", [
  {
    setup: (r) => {
      r.put("file.txt", "a");
      r.git("add", "file.txt");
      r.git("commit", "-q", "-m", "create file");
      r.git("branch", "side");
      r.put("file.txt", "b");
      r.git("add", "file.txt");
      r.git("commit", "-q", "-m", "modify file");
    },
  },
  { op: { checkout: "side" } },
  {
    setup: (r) => {
      r.git("rm", "-q", "file.txt");
      r.put(".gitignore", "file.txt");
      r.git("add", ".gitignore");
      r.git("commit", "-q", "-m", "delete and ignore file");
      r.put("file.txt", "Something different");
    },
  },
  { op: { checkout: "master" } },
]);

/** testOverwriteUntracked*ModeChange: on side (master's commit), the path made a directory. */
function modeChange(withLink: boolean): Step[] {
  return [
    {
      setup: (r) => {
        r.put("file.txt", "a");
        r.git("add", "file.txt");
        if (withLink) {
          r.link("link", "file.txt");
          r.git("add", "link");
        }
        r.git("commit", "-q", "-m", withLink ? "Added file and link" : "create file");
        r.git("branch", "side");
      },
    },
    { op: { checkout: "side" } },
    {
      setup: (r) => {
        const at = withLink ? "link" : "file.txt";
        r.rm(at);
        nonEmptyDirs(true)(r, at);
      },
    },
    { op: { checkout: "master" } },
  ];
}
add("testOverwriteUntrackedFileModeChange", modeChange(false));
add("testOverwriteUntrackedLinkModeChange", modeChange(true));

/** commit1 with file.txt "a", branch b1 there. */
const commit1 = (r: Repo) => {
  r.put("file.txt", "a");
  r.git("add", "file.txt");
  r.git("commit", "-q", "-m", "commit1");
  r.git("branch", "b1");
};

add("testFileModeChangeWithNoContentChangeUpdate", [
  {
    setup: (r) => {
      commit1(r);
      r.exec("file.txt", true);
      r.git("add", "file.txt");
      r.git("commit", "-q", "-m", "commit2");
    },
  },
  { op: { checkout: "b1" } },
]);
add("testFileModeChangeAndContentChangeConflict", [
  {
    setup: (r) => {
      commit1(r);
      r.exec("file.txt", true);
      r.git("add", "file.txt");
      r.git("commit", "-q", "-m", "commit2");
      r.put("file.txt", "b");
    },
  },
  { op: { checkout: "b1" } },
]);
add("testDirtyFileModeEqualHeadMerge", [
  {
    setup: (r) => {
      commit1(r);
      r.put("file2.txt", "");
      r.git("add", "file2.txt");
      r.git("commit", "-q", "-m", "commit2");
      r.put("file.txt", "a");
      r.exec("file.txt", true);
      r.git("add", "file.txt");
      r.put("file.txt", "b");
    },
  },
  { op: { checkout: "b1" } },
]);
add("testDirtyFileModeEqualIndexMerge", [
  {
    setup: (r) => {
      commit1(r);
      r.put("file.txt", "b");
      r.exec("file.txt", true);
      r.git("add", "file.txt");
      r.git("commit", "-q", "-m", "commit2");
      r.put("file.txt", "a");
      r.exec("file.txt", false);
      r.git("add", "file.txt");
      r.put("file.txt", "c");
      r.exec("file.txt", true);
    },
  },
  { op: { checkout: "b1" } },
]);
add("testFileModeChangeAndContentChangeNoConflict", [
  {
    setup: (r) => {
      r.put("file1.txt", "a");
      r.git("add", "file1.txt");
      r.git("commit", "-q", "-m", "commit1");
      r.put("file2.txt", "b");
      r.git("add", "file2.txt");
      r.git("commit", "-q", "-m", "commit2");
    },
  },
  { op: { checkout: "b1", createBranch: true, startPoint: "HEAD~1" } },
  {
    setup: (r) => {
      r.put("file1.txt", "c");
      r.exec("file1.txt", true);
      r.git("add", "file1.txt");
    },
  },
  { op: { checkout: "master" } },
]);

add("testFolderFileConflict", [
  {
    setup: (r) => {
      r.commitFile("f/a", "initial content", "master");
      r.commitFile("f/a", "side content", "side");
      r.rm("f");
      r.put("f", "file instead of folder");
    },
  },
  { op: { readTree: ["-m", "-u", "master", "side"] } },
]);
add("testMultipleContentConflicts", [
  {
    setup: (r) => {
      r.commitFile("a", "initial content", "master");
      r.commitFile("b", "initial content", "master");
      r.commitFile("a", "side content", "side");
      r.commitFile("b", "side content", "side");
      r.put("a", "changed content");
      r.put("b", "changed content");
    },
  },
  { op: { readTree: ["-m", "-u", "master", "side"] } },
]);
add("testFolderFileAndContentConflicts", [
  {
    setup: (r) => {
      r.commitFile("f/a", "initial content", "master");
      r.commitFile("b", "side content", "side");
      r.commitFile("f/a", "side content", "side");
      r.rm("f");
      r.put("f", "file instead of a folder");
      r.put("b", "changed content");
    },
  },
  { op: { readTree: ["-m", "-u", "master", "side"] } },
]);

{
  const long = "f".repeat(253);
  const long2 = "ф".repeat(126);
  add(
    "testLongFilename",
    twoWay(
      mkmap(long, "a", long2, "a"),
      mkmap(long, "b", long2, "b"),
      mkmap(long, "a", long2, "a"),
    ),
  );
}

add("testIgnoredDirectory", [
  {
    setup: (r) => {
      r.put(".gitignore", "src/ignored");
      r.put("src/ignored/sub/foo.txt", "1");
      r.git("add", ".");
      r.git("commit", "-q", "-m", "adding .gitignore");
      r.git("tag", "commit");
      r.put("foo.txt", "2");
      r.put("zzz.txt", "3");
      r.git("add", "foo.txt");
      r.git("commit", "-q", "-m", "add file");
    },
  },
  { op: { readTree: ["--reset", "-u", "commit"] } },
]);
add("testIgnoredDirectoryWithTrackedContent", [
  {
    setup: (r) => {
      r.put("src/ignored/sub/foo.txt", "1");
      r.git("add", ".");
      r.git("commit", "-q", "-m", "adding foo.txt");
      r.put(".gitignore", "src/ignored");
      r.put("src/ignored/sub/foo.txt", "2");
      r.put("src/ignored/other/bar.txt", "3");
      r.git("add", ".");
      r.git("commit", "-q", "-m", "adding .gitignore");
      r.git("tag", "commit");
      r.put("foo.txt", "2");
      r.put("zzz.txt", "3");
      r.git("add", "foo.txt");
      r.git("commit", "-q", "-m", "add file");
      r.put("src/ignored/sub/foo.txt", "3");
    },
  },
  { op: { readTree: ["--reset", "-u", "commit"] } },
]);
add("testResetWithChangeInGitignore", [
  {
    setup: (r) => {
      r.put(".gitignore", "src/ignored");
      r.put("src/ignored/sub/foo.txt", "1");
      r.git("add", ".");
      r.git("commit", "-q", "-m", "initial");
      r.git("tag", "initial");
      r.put("src/newignored/foo.txt", "2");
      r.put("src/.gitignore", "newignored");
      r.git("add", ".");
      r.git("commit", "-q", "-m", "newignored");
      r.git("tag", "commit");
    },
  },
  { op: { readTree: ["--reset", "-u", "initial"] } },
  { op: { readTree: ["--reset", "-u", "commit"] } },
  {
    setup: (r) => {
      r.rm("src/.gitignore");
      r.git("rm", "-q", "src/.gitignore");
      r.git("commit", "-q", "-m", "Unignore newignore");
      r.git("tag", "top");
    },
  },
  { op: { readTree: ["--reset", "-u", "initial"] } },
  { op: { readTree: ["--reset", "-u", "commit"] } },
  { op: { readTree: ["--reset", "-u", "top"] } },
]);

add("testCheckoutWithEmptyIndexDoesntOverwrite", [
  {
    setup: (r) => {
      commitsOnly(mkmap("p/x", "headContent"), mkmap("p/x", "headContent"))(r);
      r.git("tag", "m0", "master~1");
    },
  },
  { op: { checkout: "master" } },
  {
    setup: (r) => {
      r.git("rm", "-q", "-r", "p");
      r.put("p", "important data");
    },
  },
  // JGit checks the commit out by id: HEAD detached there
  { op: { checkout: "m0^0" } },
]);

// every setupCase scenario once more through the branch switch (`git checkout merge`, which
// JGit's CheckoutCommand runs DirCacheCheckout for): our checkout has a two-way merge of its own
for (const c of [...cases]) {
  if (!c.steps.some((s) => "op" in s && s.op === TWO_WAY)) continue;
  cases.push({
    name: `${c.name} [git checkout]`,
    steps: c.steps.map((s) => ("op" in s && s.op === TWO_WAY ? { op: { checkout: "merge" } } : s)),
  });
}

describeGit("JGit DirCacheCheckoutTest as native twins (two-way checkout, read-tree -m -u)", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "dircache-checkout-jgit-native-"));
    home = join(root, "home");
    mkdirSync(home);
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  for (const c of cases) {
    it(c.name, async () => {
      await runCase(c);
    });
  }
});

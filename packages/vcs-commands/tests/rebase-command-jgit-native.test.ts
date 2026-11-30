/**
 * JGit's RebaseCommandTest as native twins of `git rebase`. JGit gives each case's history,
 * its rebase options, the todo edits of its interactive handler and its messages; native git
 * decides every result. Each history is built twice by native git (dates are pinned, so both
 * twins hold the same commits); every step runs as native `git rebase` in one twin (a
 * sequence editor writing the edited todo list, a message editor writing the message) and as
 * our `RebaseCommand` in the other (an interactive handler playing both editors). Compared:
 * HEAD, status, index, every worktree file and the state files (`rebase-merge/` normalized as
 * the merge-family twins do), every ref, the reflogs of HEAD and of each branch, the history,
 * what the message editor was given, and whether the step failed (exit status of a refusal).
 * JGit's expected values are not used.
 *
 * Options map onto git's: `setUpstream(x)` is `git rebase x`, `setOperation(CONTINUE | SKIP |
 * ABORT)` `--continue | --skip | --abort`, `runInteractively` `-i` with the todo list the
 * handler's step edits give, `setPreserveMerges(true)` `--rebase-merges` (git dropped
 * `--preserve-merges` in 2.34, `--rebase-merges` replaces it), `rebase.autostash`; a JGit
 * `git.commit()`/`git.add()` between steps is the same native command in both twins. JGit's
 * todo-file parsing cases (`readRebaseTodo`) are run as the todo list handed to the sequence
 * editor, their placeholder ids replaced by the history's commits.
 *
 * Not portable (JGit internals with no git command to compare with):
 * - JGit RebaseCommandTest#testAuthorScriptConverter: `toAuthorScript`/`parseAuthor`
 *   (the `author-script` git writes is compared by every stopped case's state files);
 * - #testRebaseTodoLineSetComment: the `RebaseTodoLine` object's comment API;
 * - #testParseSquashFixupSequenceCount: `parseSquashFixupSequenceCount`.
 * #testRebaseWithAutoStashAndSubdirs's working-tree-modified events are JGit's listener API;
 * its rebase is ported.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeGitHostEnvironment } from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  GitApiError,
  type RebaseCommand,
  RebaseOperation,
  type RebaseResult,
  RebaseStatus,
} from "../src/index.js";
import {
  gitOk,
  INTEROP_IDENT,
  normalizeState,
  openOurs,
  put,
  snapshot,
} from "./merge-native-helpers.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

const FILE1 = "file1";

let root: string;
let counter = 0;
let modern = true;

/** normalizeState, and 2.43's message without the `# ` subjects of 2.5x */
function normalize(name: string, text: string): string {
  if (name === "rebase-merge/message") return normalizeState(name, text).replace(/\n\n$/, "\n");
  return normalizeState(name, text);
}

type Run = (...args: string[]) => string;
type Write = (path: string, content: string) => void;
/** Builds a case's history (native git, branch master) or changes it between steps */
type Build = (run: Run, write: Write, dir: string) => void;

/** One commit of the rebased range: what a todo list names */
interface TodoCommit {
  id: string;
  subject: string;
}

interface Step {
  /** native `git rebase` arguments */
  args: string[];
  /** our rebase set up (the operation, the upstream) */
  ours: (command: RebaseCommand) => unknown;
  /** The todo list handed to the sequence editor (`-i`), from the range's commits */
  todo?: (commits: TodoCommit[]) => string;
  /** The range `todo` reads (`<upstream>..HEAD`) */
  range?: string;
  /** What the message editor writes (else it keeps the text) */
  message?: string;
  /** Native git in both twins before this step (a resolution, a commit, a config) */
  before?: Build;
}

/** JGit's writeFileAndCommit / writeFileAndAdd: lines each ended by a newline */
const lines = (...l: string[]) => l.map((x) => `${x}\n`).join("");
const commitFile = (run: Run, write: Write, path: string, message: string, content: string) => {
  write(path, content);
  run("add", "--", path);
  // JGit's commit makes an empty commit too
  run("commit", "-q", "--allow-empty", "-m", message);
};

function twins(build: Build): { native: string; ours: string } {
  const n = counter++;
  const out = { native: join(root, `native-${n}`), ours: join(root, `ours-${n}`) };
  for (const dir of [out.native, out.ours]) {
    mkdirSync(dir, { recursive: true });
    const run: Run = (...args) => gitOk(root, dir, ...args);
    run("init", "-q", "-b", "master");
    build(run, (p, c) => put(dir, p, c), dir);
  }
  return out;
}

/** Native git with the editors (the todo, the message); what the message editor was given */
function nativeRebase(dir: string, args: string[], todo?: string, message?: string) {
  const n = counter++;
  const seen = join(root, `seen-msg-${n}`);
  writeFileSync(seen, "");
  const env: Record<string, string> = {
    ...nativeGitEnv(root),
    GIT_SEQUENCE_EDITOR: join(root, "seq-editor.sh"),
    GIT_EDITOR: join(root, "msg-editor.sh"),
    SEEN_MSG: seen,
  };
  if (todo !== undefined) {
    env.NEW_TODO = join(root, `todo-${n}`);
    writeFileSync(env.NEW_TODO, todo);
  }
  if (message !== undefined) {
    env.NEW_MSG = join(root, `msg-${n}`);
    writeFileSync(env.NEW_MSG, message);
  }
  const r = spawnSync("git", ["rebase", ...args], { cwd: dir, env, encoding: "utf8" });
  return {
    status: r.status ?? 1,
    stderr: r.stderr ?? "",
    stdout: r.stdout ?? "",
    messages: readFileSync(seen, "utf8").split("\x1e").slice(0, -1).map(editorText),
  };
}

/**
 * The text the message editor got, without the commit template git adds below it (`# It
 * looks like you may be committing a merge.`, `# Please enter the commit message...` and the
 * status), which our handler is not given
 */
const editorText = (text: string) =>
  text
    .replace(/\n*(\S+\n)?\S+ It looks like you may be committing a merge\.[\s\S]*$/, "")
    .replace(/\n*\S+ Please enter the commit message[\s\S]*$/, "")
    .replace(/\n+$/, "");

const refs = (dir: string) => gitOk(root, dir, "for-each-ref", "--format=%(refname) %(objectname)");
function reflogs(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const names = gitOk(root, dir, "for-each-ref", "--format=%(refname)", "refs/heads").split("\n");
  for (const name of ["HEAD", ...names.filter(Boolean)]) {
    out[name] = gitOk(root, dir, "reflog", "show", "--format=%H %gs", name, "--");
  }
  return out;
}
const history = (dir: string) =>
  gitOk(root, dir, "log", "--all", "--format=%H %P %an %s%n%b", "--");

function expectSame(native: string, mine: string, label: string) {
  expect(history(mine), `${label}: history`).toBe(history(native));
  expect(snapshot(root, mine, normalize), label).toEqual(snapshot(root, native, normalize));
  expect(refs(mine), `${label}: refs`).toBe(refs(native));
  expect(reflogs(mine), `${label}: reflogs`).toEqual(reflogs(native));
}

/** Builds the history twice and runs each step in both twins, comparing after each */
async function expectRebase(build: Build, ...steps: Step[]) {
  const dirs = twins(build);
  for (const [k, step] of steps.entries()) {
    if (step.before) {
      for (const dir of [dirs.native, dirs.ours]) {
        step.before(
          (...args) => gitOk(root, dir, ...args),
          (p, c) => put(dir, p, c),
          dir,
        );
      }
    }
    let todo: string | undefined;
    if (step.todo) {
      const listed = gitOk(
        root,
        dirs.native,
        "log",
        "--reverse",
        "--format=%h %s",
        step.range ?? "",
      );
      const commits = listed
        .split("\n")
        .filter(Boolean)
        .map((l) => ({ id: l.slice(0, l.indexOf(" ")), subject: l.slice(l.indexOf(" ") + 1) }));
      todo = step.todo(commits);
    }
    const native = nativeRebase(dirs.native, step.args, todo, step.message);

    // native git's variables (identities, pinned dates: the autostash commit's too)
    const command = (
      await openOurs(dirs.ours, createNodeGitHostEnvironment({ env: nativeGitEnv(root) }))
    )
      .rebase()
      .setCommitter(INTEROP_IDENT)
      .setCompatibility(modern ? "2.56" : "2.43");
    const messages: string[] = [];
    // the editors of `-i`, and of a stopped rebase's --continue (git's editor runs then)
    const begins = !step.args[0]?.startsWith("--") || step.args.includes("--rebase-merges");
    if (!begins || step.args.includes("-i"))
      command.runInteractively({
        ...(todo !== undefined ? { editTodo: () => todo as string } : {}),
        modifyCommitMessage: (text) => {
          messages.push(editorText(text));
          return step.message ?? text;
        },
      });
    let result: RebaseResult | undefined;
    let error: unknown;
    try {
      await step.ours(command);
      result = await command.call();
    } catch (e) {
      error = e;
    }
    const label = `step ${k + 1}: git rebase ${step.args.join(" ")}\n${native.stderr}${native.stdout}`;
    if (error) {
      expect(error, label).toBeInstanceOf(GitApiError);
      expect(native.status, label).not.toBe(0);
      expect((error as GitApiError).exitCode, label).toBe(native.status);
    } else if (native.status === 0) {
      expect(result?.status, `${label}${result?.message ?? ""}`).not.toBe(RebaseStatus.FAILED);
      expect(result?.status, label).not.toBe(RebaseStatus.UNCOMMITTED_CHANGES);
    } else {
      expect(
        [RebaseStatus.STOPPED, RebaseStatus.FAILED, RebaseStatus.UNCOMMITTED_CHANGES],
        `${label}: ours ${result?.status}`,
      ).toContain(result?.status);
    }
    expect(messages, `${label}: the message editor's text`).toEqual(native.messages);
    expectSame(dirs.native, dirs.ours, label);
  }
  return dirs;
}

/** `git rebase <upstream>` */
const rebase = (upstream: string, extra: Partial<Step> = {}): Step => ({
  args: [upstream],
  ours: (c) => c.setUpstream(upstream),
  ...extra,
});
/** `git rebase -i <upstream>` with `todo` */
const interactive = (
  upstream: string,
  todo: (commits: TodoCommit[]) => string,
  extra: Partial<Step> = {},
): Step => ({
  args: ["-i", upstream],
  ours: (c) => c.setUpstream(upstream),
  todo,
  range: `${upstream}..HEAD`,
  ...extra,
});
const operation = (op: "continue" | "skip" | "abort", extra: Partial<Step> = {}): Step => ({
  args: [`--${op}`],
  ours: (c) =>
    c.setOperation(
      op === "continue"
        ? RebaseOperation.CONTINUE
        : op === "skip"
          ? RebaseOperation.SKIP
          : RebaseOperation.ABORT,
    ),
  ...extra,
});
/** A todo list: each commit with its action (`drop` leaves it out) */
const todoOf =
  (...actions: string[]) =>
  (commits: TodoCommit[]) =>
    commits
      .map((c, i) =>
        actions[i] === "drop" ? "" : `${actions[i] ?? "pick"} ${c.id} ${c.subject}\n`,
      )
      .join("");

describeGit("JGit RebaseCommandTest: git rebase as native git", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "rebase-jgit-"));
    const version = gitOk(root, root, "--version").match(/(\d+)\.(\d+)/);
    modern = !!version && (Number(version[1]) > 2 || Number(version[2]) >= 50);
    writeFileSync(
      join(root, "seq-editor.sh"),
      '#!/bin/sh\nif [ -n "$NEW_TODO" ]; then cp "$NEW_TODO" "$1"; fi\nexit 0\n',
    );
    writeFileSync(
      join(root, "msg-editor.sh"),
      '#!/bin/sh\ncat "$1" >> "$SEEN_MSG"\nprintf "\\036" >> "$SEEN_MSG"\nif [ -n "$NEW_MSG" ]; then cp "$NEW_MSG" "$1"; fi\nexit 0\n',
    );
    chmodSync(join(root, "seq-editor.sh"), 0o755);
    chmodSync(join(root, "msg-editor.sh"), 0o755);
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  it("JGit RebaseCommandTest#testFastForwardWithNewFile", async () => {
    await expectRebase((run, write) => {
      commitFile(run, write, FILE1, "Add file1", FILE1);
      run("branch", "topic");
      commitFile(run, write, "file2", "Add file2", "file2");
      run("checkout", "-q", "topic");
    }, rebase("refs/heads/master"));
  });

  it("JGit RebaseCommandTest#testFastForwardWithMultipleCommits", async () => {
    await expectRebase((run, write) => {
      commitFile(run, write, FILE1, "Add file1", FILE1);
      run("branch", "topic");
      commitFile(run, write, "file2", "Add file2", "file2");
      commitFile(run, write, "file2", "Change content of file2", "file2 new content");
      run("checkout", "-q", "topic");
    }, rebase("refs/heads/master"));
  });

  it("JGit RebaseCommandTest#testRebaseRootCommit", async () => {
    await expectRebase((run, write) => {
      write(FILE1, FILE1);
      write("file2", "file2");
      run("add", FILE1, "file2");
      run("commit", "-q", "-m", "Add files");
      run("checkout", "-q", "--orphan", "orphan");
      run("rm", "-q", "-f", FILE1, "file2");
      commitFile(run, write, FILE1, "Orphan base", "something else");
      commitFile(run, write, FILE1, "Same file1", FILE1);
      run("checkout", "-q", "master");
    }, rebase("refs/heads/orphan"));
  });

  it("JGit RebaseCommandTest#testRebaseNoMergeBase", async () => {
    await expectRebase((run, write) => {
      write(FILE1, FILE1);
      write("file2", "file2");
      run("add", FILE1, "file2");
      run("commit", "-q", "-m", "Add files");
      commitFile(run, write, "file3", "File3", "file3");
      run("checkout", "-q", "--orphan", "orphan");
      run("rm", "-q", "-f", FILE1, "file2", "file3");
      commitFile(run, write, FILE1, "Orphan base", "something else");
      commitFile(run, write, FILE1, "Same file1", FILE1);
      run("checkout", "-q", "master");
    }, rebase("refs/heads/orphan"));
  });

  const noMergeBaseConflict =
    (diff3: boolean): Build =>
    (run, write) => {
      commitFile(run, write, FILE1, "Add file", FILE1);
      run("checkout", "-q", "--orphan", "orphan");
      run("rm", "-q", "-f", FILE1);
      commitFile(run, write, FILE1, "Orphan", "something else");
      run("checkout", "-q", "master");
      if (diff3) run("config", "merge.conflictStyle", "diff3");
    };
  it("JGit RebaseCommandTest#testRebaseNoMergeBaseConflict", async () => {
    await expectRebase(noMergeBaseConflict(false), rebase("refs/heads/orphan"));
  });
  it("JGit RebaseCommandTest#testRebaseNoMergeBaseConflictDiff3", async () => {
    await expectRebase(noMergeBaseConflict(true), rebase("refs/heads/orphan"));
  });

  it("JGit RebaseCommandTest#testRebaseShouldIgnoreMergeCommits", async () => {
    await expectRebase((run, write) => {
      commitFile(run, write, FILE1, "Add file1", FILE1);
      run("branch", "topic");
      commitFile(run, write, FILE1, "updated file1 on master", "blah");
      run("checkout", "-q", "topic");
      commitFile(run, write, "file3", "update file3 on topic", "more changess");
      run("branch", "side");
      commitFile(run, write, "file2", "Add file2", "file2");
      run("checkout", "-q", "side");
      commitFile(run, write, "file3", "update file2 on side", "more change");
      const e = run("rev-parse", "HEAD").trim();
      run("checkout", "-q", "topic");
      run("merge", "-q", "-s", "resolve", "--no-edit", e);
    }, rebase("refs/heads/master"));
  });

  /** doTestRebasePreservingMerges' history */
  const preservingMerges =
    (conflict: boolean): Build =>
    (run, write, dir) => {
      commitFile(run, write, FILE1, "commit a", FILE1);
      run("branch", "topic");
      write(FILE1, "blah");
      write("conflict", "b");
      run("add", ".");
      run("commit", "-q", "-m", "commit b");
      run("checkout", "-q", "topic");
      commitFile(run, write, "file3", "commit c", "more changess");
      run("branch", "side");
      write("file2", "file2");
      if (conflict) write("conflict", "d");
      run("add", ".");
      run("commit", "-q", "-m", "commit d");
      run("checkout", "-q", "side");
      write("file3", "more change");
      if (conflict) write("conflict", "e");
      run("add", ".");
      run("commit", "-q", "-m", "commit e");
      const e = run("rev-parse", "HEAD").trim();
      run("checkout", "-q", "topic");
      const merged = spawnSync("git", ["merge", "-q", "-s", "resolve", "--no-edit", e], {
        cwd: dir,
        env: nativeGitEnv(root),
      });
      if (conflict) {
        expect(merged.status).not.toBe(0);
        write("conflict", "f resolved");
        run("add", "conflict");
        run("commit", "-q", "-m", "commit f");
      }
    };
  const resolveWith =
    (content: string): Build =>
    (run, write) => {
      write("conflict", content);
      run("add", "conflict");
    };
  const rebaseMerges = (upstream: string): Step => ({
    args: ["--rebase-merges", upstream],
    ours: (c) => c.setUpstream(upstream).setRebaseMerges(true),
  });
  it("JGit RebaseCommandTest#testRebasePreservingMerges1", async () => {
    await expectRebase(
      preservingMerges(true),
      rebaseMerges("refs/heads/master"),
      operation("continue", { before: resolveWith("d new") }),
      operation("continue", { before: resolveWith("e new") }),
      operation("continue", { before: resolveWith("f new resolved") }),
    );
  });
  it("JGit RebaseCommandTest#testRebasePreservingMerges2", async () => {
    await expectRebase(preservingMerges(false), rebaseMerges("refs/heads/master"));
  });

  const preservingMergesUnrelatedSide =
    (conflict: boolean): Build =>
    (run, write, dir) => {
      commitFile(run, write, FILE1, "commit a", FILE1);
      const a = run("rev-parse", "HEAD").trim();
      commitFile(run, write, "file2", "commit b", "blah");
      run("checkout", "-q", "-b", "topic");
      write("file3", "more changess");
      write(FILE1, "preparing conflict");
      run("add", "file3", FILE1);
      run("commit", "-q", "-m", "commit c");
      run("checkout", "-q", "-b", "side", a);
      write("conflict", "e");
      write(FILE1, `${FILE1}\nline 2`);
      run("add", ".");
      run("commit", "-q", "-m", "commit e");
      const e = run("rev-parse", "HEAD").trim();
      run("checkout", "-q", "topic");
      spawnSync("git", ["merge", "-q", "-s", "resolve", "--no-edit", e], {
        cwd: dir,
        env: nativeGitEnv(root),
      });
      write(FILE1, "merge resolution");
      run("add", FILE1);
      run("commit", "-q", "-m", "commit d");
      commitFile(run, write, "file2", "commit f", "new content two");
      run("checkout", "-q", "master");
      write("fileg", "fileg");
      if (conflict) write("conflict", "g");
      run("add", ".");
      run("commit", "-q", "-m", "commit g");
      run("checkout", "-q", "topic");
    };
  it("JGit RebaseCommandTest#testRebasePreservingMergesWithUnrelatedSide1", async () => {
    await expectRebase(
      preservingMergesUnrelatedSide(true),
      rebaseMerges("refs/heads/master"),
      operation("continue", { before: resolveWith("e") }),
    );
  });
  it("JGit RebaseCommandTest#testRebasePreservingMergesWithUnrelatedSide2", async () => {
    await expectRebase(preservingMergesUnrelatedSide(false), rebaseMerges("refs/heads/master"));
  });

  it("JGit RebaseCommandTest#testRebaseParentOntoHeadShouldBeUptoDate", async () => {
    await expectRebase((run, write) => {
      commitFile(run, write, FILE1, "parent comment", FILE1);
      commitFile(run, write, FILE1, "head commit", "another change");
    }, rebase("HEAD~1"));
  });

  it("JGit RebaseCommandTest#testUpToDate", async () => {
    await expectRebase((run, write) => {
      commitFile(run, write, FILE1, "Add file1", FILE1);
    }, rebase("HEAD"));
  });

  it("JGit RebaseCommandTest#testUnknownUpstream", async () => {
    await expectRebase((run, write) => {
      commitFile(run, write, FILE1, "Add file1", FILE1);
    }, rebase("refs/heads/xyz"));
  });

  const singleFile =
    (detached: boolean): Build =>
    (run, write) => {
      commitFile(run, write, FILE1, "Add file1", "1\n2\n3\n");
      run("branch", "topic");
      commitFile(run, write, FILE1, "change file1 in master", "1master\n2\n3\n");
      run("checkout", "-q", "topic");
      commitFile(run, write, FILE1, "change file1 in topic", "1\n2\n3\ntopic\n");
      if (detached) {
        const topic = run("rev-parse", "HEAD").trim();
        run("checkout", "-q", "master");
        run("checkout", "-q", "--detach", topic);
      }
    };
  it("JGit RebaseCommandTest#testConflictFreeWithSingleFile", async () => {
    await expectRebase(singleFile(false), rebase("refs/heads/master"));
  });
  it("JGit RebaseCommandTest#testDetachedHead", async () => {
    await expectRebase(singleFile(true), rebase("refs/heads/master"));
  });

  it("JGit RebaseCommandTest#testFilesAddedFromTwoBranches", async () => {
    await expectRebase(
      (run, write) => {
        commitFile(run, write, FILE1, "Add file1 to master", FILE1);
        run("checkout", "-q", "-b", "file2");
        commitFile(run, write, "file2", "Add file2 to branch file2", "file2");
        run("checkout", "-q", "-b", "file3", "master");
        commitFile(run, write, "file3", "Add file3 to branch file3", "file3");
      },
      rebase("refs/heads/file2"),
      { args: ["--abort"], ours: (c) => c.setOperation(RebaseOperation.ABORT) },
    );
  });

  /** The conflict histories (testStopOnConflict*): master changes line 1, topic too */
  const conflictHistory =
    (
      topic: [string, string[]][],
      master: [string[], string[]] = [
        ["1", "2", "3"],
        ["1master", "2", "3"],
      ],
    ): Build =>
    (run, write) => {
      commitFile(run, write, FILE1, "Add file1", lines(...master[0]));
      run("branch", "topic");
      commitFile(run, write, FILE1, "change file1 in master", lines(...master[1]));
      run("checkout", "-q", "topic");
      for (const [message, content] of topic)
        commitFile(run, write, FILE1, message, lines(...content));
    };
  const stopOnConflictTopic: [string, string[]][] = [
    ["add a line to file1 in topic", ["1", "2", "3", "topic4"]],
    ["change file1 in topic", ["1topic", "2", "3", "topic4"]],
    ["change file1 in topic again", ["1topic", "2", "3", "topic4"]],
  ];
  it("JGit RebaseCommandTest#testStopOnConflict", async () => {
    await expectRebase(
      conflictHistory(stopOnConflictTopic),
      rebase("refs/heads/master"),
      rebase("refs/heads/master"),
      operation("abort"),
    );
  });
  it("JGit RebaseCommandTest#testStopOnConflictAndAbortWithDetachedHEAD", async () => {
    const build = conflictHistory(stopOnConflictTopic);
    await expectRebase(
      (run, write, dir) => {
        build(run, write, dir);
        run("checkout", "-q", "--detach", "HEAD");
      },
      rebase("refs/heads/master"),
      rebase("refs/heads/master"),
      operation("abort"),
    );
  });

  const conflictingTopic: [string, string[]][] = [
    ["add a line to file1 in topic", ["1", "2", "3", "4topic"]],
    ["change file1 in topic\n\nThis is conflicting", ["1topic", "2", "3", "4topic"]],
    ["change file1 in topic again", ["1topic", "2topic", "3", "4topic"]],
  ];
  const addLines =
    (...content: string[]): Build =>
    (run, write) => {
      write(FILE1, lines(...content));
      run("add", FILE1);
    };

  // not a JGit case: the conflict list of MERGE_MSG and rebase-merge/message commented with
  // core.commentChar (append_conflicts_hint), then --continue's editor
  it("testStopOnConflictAndContinue with core.commentChar=;", async () => {
    const build = conflictHistory(conflictingTopic);
    await expectRebase(
      (run, write, dir) => {
        build(run, write, dir);
        run("config", "core.commentChar", ";");
      },
      rebase("refs/heads/master"),
      operation("continue", { before: addLines("1topic", "2", "3", "4topic") }),
    );
  });

  it("JGit RebaseCommandTest#testStopOnConflictAndContinue", async () => {
    await expectRebase(
      conflictHistory(conflictingTopic),
      rebase("refs/heads/master"),
      operation("continue"),
      operation("continue", { before: addLines("1topic", "2", "3", "4topic") }),
    );
  });

  it("JGit RebaseCommandTest#testStopOnConflictAndContinueWithNoDeltaToMaster", async () => {
    await expectRebase(
      conflictHistory([conflictingTopic[1] as [string, string[]]]),
      rebase("refs/heads/master"),
      operation("continue"),
      operation("continue", { before: addLines("1master", "2", "3") }),
      operation("skip"),
    );
  });

  it("JGit RebaseCommandTest#testStopOnConflictAndFailContinueIfFileIsDirty", async () => {
    await expectRebase(
      conflictHistory(conflictingTopic),
      rebase("refs/heads/master"),
      operation("continue", {
        before: (run, write) => {
          run("add", FILE1);
          write(FILE1, "Some local change");
        },
      }),
    );
  });

  const lastConflict = conflictingTopic.slice(0, 2) as [string, string[]][];
  it("JGit RebaseCommandTest#testStopOnLastConflictAndContinue", async () => {
    await expectRebase(
      conflictHistory(lastConflict),
      rebase("refs/heads/master"),
      operation("continue", { before: addLines("1topic", "2", "3", "4topic") }),
    );
  });
  it("JGit RebaseCommandTest#testStopOnLastConflictAndSkip", async () => {
    await expectRebase(
      conflictHistory(lastConflict),
      rebase("refs/heads/master"),
      operation("skip", { before: addLines("1topic", "2", "3", "4topic") }),
    );
  });

  it("JGit RebaseCommandTest#testMergeFirstStopOnLastConflictAndSkip", async () => {
    await expectRebase(
      conflictHistory([
        ["add a line to file1 in topic", ["1topic", "2", "3", "4topic"]],
        ["change file1 in topic\n\nThis is conflicting", ["1topicagain", "2", "3", "4topic"]],
      ]),
      rebase("refs/heads/master"),
      operation("continue", { before: addLines("merged") }),
      operation("skip"),
    );
  });

  it("JGit RebaseCommandTest#testStopOnConflictAndSkipNoConflict", async () => {
    await expectRebase(
      conflictHistory([
        conflictingTopic[0] as [string, string[]],
        conflictingTopic[1] as [string, string[]],
        ["change file1 in topic again", ["1topic", "2", "3topic", "4topic"]],
      ]),
      rebase("refs/heads/master"),
      operation("skip"),
    );
  });

  it("JGit RebaseCommandTest#testStopOnConflictAndSkipWithConflict", async () => {
    await expectRebase(
      conflictHistory(
        [
          ["add a line to file1 in topic", ["1", "2", "3", "4", "5topic"]],
          ["change file1 in topic\n\nThis is conflicting", ["1topic", "2", "3", "4", "5topic"]],
          ["change file1 in topic again", ["1topic", "2", "3topic", "4", "5topic"]],
        ],
        [
          ["1", "2", "3", "4"],
          ["1master", "2", "3master", "4"],
        ],
      ),
      rebase("refs/heads/master"),
      operation("skip"),
    );
  });

  it("JGit RebaseCommandTest#testStopOnConflictCommitAndContinue", async () => {
    await expectRebase(
      conflictHistory([
        conflictingTopic[0] as [string, string[]],
        conflictingTopic[1] as [string, string[]],
        ["change file1 in topic again", ["1topic", "2", "3topic", "4topic"]],
      ]),
      rebase("refs/heads/master"),
      operation("continue"),
      operation("continue", {
        before: (run, write) =>
          commitFile(
            run,
            write,
            FILE1,
            "A different commit message",
            lines("1topic", "2", "3", "4topic"),
          ),
      }),
      operation("skip"),
    );
  });

  it("JGit RebaseCommandTest#testStopOnConflictFileCreationAndDeletion", async () => {
    await expectRebase(
      (run, write) => {
        write(FILE1, "Hello World");
        write("file2", "Hello World 2");
        write("file3", "Hello World 3");
        run("add", FILE1, "file2", "file3");
        run("commit", "-q", "-m", "Add file 1, 2 and 3");
        run("branch", "topic");
        write("file4", "Hello World 4");
        run("add", "file4");
        run("rm", "-q", "file2");
        write("folder6/file1", "Hello World folder6");
        run("add", "folder6/file1");
        run("commit", "-q", "-m", "Add file 4 and folder folder6, delete file2 on master");
        run("checkout", "-q", "topic");
        run("rm", "-q", "file3");
        write("file5", "Hello World 5");
        run("add", "file5");
        run("commit", "-q", "-m", "Delete file3 and add file5 in topic");
        write("folder6", "Hello World 6");
        run("add", "folder6");
        write("file7", "Hello World 7");
        run("add", "file7");
        run("rm", "-q", "file5");
        run("commit", "-q", "-m", "Delete file5, add file folder6 and file7 in topic");
      },
      rebase("refs/heads/master"),
      operation("abort"),
    );
  });

  it("JGit RebaseCommandTest#testRepositoryStateChecks", async () => {
    await expectRebase(
      (run, write) => commitFile(run, write, FILE1, "Add file1", FILE1),
      operation("abort"),
      operation("skip"),
      operation("continue"),
    );
  });

  /** The testRebaseWith*Change histories: topic adds file2, master changes file1 */
  const changeHistory =
    (withFile0: "none" | "base" | "other", dirty: Build, config?: [string, string]): Build =>
    (run, write, dir) => {
      if (config) run("config", ...config);
      if (withFile0 === "other") commitFile(run, write, "file0", "commit0", "file0");
      if (withFile0 === "base") {
        write("file0", "file0");
        run("add", "file0");
      }
      commitFile(run, write, FILE1, "commit1", "file1");
      run("checkout", "-q", "-b", "topic");
      commitFile(run, write, "file2", "commit2", "file2");
      run("checkout", "-q", "master");
      commitFile(run, write, FILE1, "commit3", "modified file1");
      run("checkout", "-q", "topic");
      dirty(run, write, dir);
    };
  const dirtyCases: [string, "none" | "base" | "other", Build][] = [
    ["testRebaseWithUntrackedFile", "none", (_r, w) => w("file3", "untracked file3")],
    ["testRebaseWithUnstagedTopicChange", "none", (_r, w) => w("file2", "unstaged file2")],
    [
      "testRebaseWithUncommittedTopicChange",
      "none",
      (r, w) => {
        w("file2", "uncommitted file2");
        r("add", "file2");
      },
    ],
    ["testRebaseWithUnstagedMasterChange", "none", (_r, w) => w(FILE1, "unstaged modified file1")],
    [
      "testRebaseWithUncommittedMasterChange",
      "none",
      (r, w) => {
        w(FILE1, "uncommitted modified file1");
        r("add", FILE1);
      },
    ],
    [
      "testRebaseWithUnstagedMasterChangeBaseCommit",
      "base",
      (_r, w) => w("file0", "unstaged modified file0"),
    ],
    [
      "testRebaseWithUncommittedMasterChangeBaseCommit",
      "base",
      (r, w) => {
        w("file0", "unstaged modified file0");
        r("add", "file0");
      },
    ],
    [
      "testRebaseWithUnstagedMasterChangeOtherCommit",
      "other",
      (_r, w) => w("file0", "unstaged modified file0"),
    ],
    [
      "testRebaseWithUncommittedMasterChangeOtherCommit",
      "other",
      (r, w) => {
        w("file0", "unstaged modified file0");
        r("add", "file0");
      },
    ],
  ];
  for (const [method, file0, dirty] of dirtyCases) {
    it(`JGit RebaseCommandTest#${method}`, async () => {
      await expectRebase(changeHistory(file0, dirty), rebase("refs/heads/master"));
    });
  }

  /** testFastForwardRebaseWithModification's and its neighbours' history */
  const fastForwardHistory =
    (topicCommit: boolean, dirty: Build): Build =>
    (run, write, dir) => {
      write("file0", "file0");
      write(FILE1, "file1");
      run("add", "file0", FILE1);
      run("commit", "-q", "-m", "commit1");
      run("branch", "topic");
      commitFile(run, write, FILE1, "commit2", "modified file1");
      run("checkout", "-q", "topic");
      if (topicCommit) commitFile(run, write, FILE1, "commit3", "modified file1 on topic");
      dirty(run, write, dir);
    };
  it("JGit RebaseCommandTest#testFastForwardRebaseWithModification", async () => {
    await expectRebase(
      fastForwardHistory(false, (run, write) => {
        write("file0", "modified file0 in index");
        run("add", "file0", FILE1);
        write("file0", "modified file0");
      }),
      rebase("refs/heads/master"),
    );
  });
  it("JGit RebaseCommandTest#testRebaseWithModificationShouldNotDeleteData", async () => {
    // JGit aborts when the rebase stopped; an abort with none in progress fails alike
    await expectRebase(
      fastForwardHistory(true, (_run, write) => write("file0", "modified file0")),
      rebase("refs/heads/master"),
      operation("abort"),
    );
  });
  it("JGit RebaseCommandTest#testRebaseWithUncommittedDelete", async () => {
    await expectRebase(
      fastForwardHistory(false, (run) => run("rm", "-q", "file0")),
      rebase("refs/heads/master"),
    );
  });

  const autostash: [string, string] = ["rebase.autostash", "true"];
  it("JGit RebaseCommandTest#testRebaseWithAutoStash", async () => {
    await expectRebase(
      changeHistory("other", (_r, w) => w("file0", "unstaged modified file0"), autostash),
      rebase("refs/heads/master"),
    );
  });
  it("JGit RebaseCommandTest#testRebaseWithAutoStashAndSubdirs", async () => {
    await expectRebase((run, write, dir) => {
      run("config", ...autostash);
      commitFile(run, write, "sub/file0", "commit0", "file0");
      changeHistory("none", (_r, w) => w("sub/file0", "unstaged modified file0"))(run, write, dir);
    }, rebase("refs/heads/master"));
  });
  it("JGit RebaseCommandTest#testRebaseWithAutoStashConflictOnApply", async () => {
    await expectRebase(
      changeHistory("other", (_r, w) => w(FILE1, "unstaged modified file1"), autostash),
      rebase("refs/heads/master"),
    );
  });

  const fastForwardAutostash =
    (dirtyFile1: boolean): Build =>
    (run, write) => {
      run("config", ...autostash);
      commitFile(run, write, "file0", "commit0", "file0");
      commitFile(run, write, FILE1, "commit1", "file1");
      run("branch", "topic");
      commitFile(run, write, FILE1, "commit2", "modified file1");
      run("checkout", "-q", "topic");
      write("file0", "unstaged modified file0");
      if (dirtyFile1) write(FILE1, "unstaged modified file1");
    };
  it("JGit RebaseCommandTest#testFastForwardRebaseWithAutoStash", async () => {
    await expectRebase(fastForwardAutostash(false), rebase("refs/heads/master"));
  });
  it("JGit RebaseCommandTest#testFastForwardRebaseWithAutoStashConflict", async () => {
    await expectRebase(fastForwardAutostash(true), rebase("refs/heads/master"));
  });

  it("JGit RebaseCommandTest#testFastForwardWithMultipleCommitsOnDifferentBranches", async () => {
    await expectRebase((run, write) => {
      commitFile(run, write, FILE1, "Add file1", FILE1);
      run("branch", "topic");
      commitFile(run, write, "file2", "Add file2", "file2");
      run("branch", "side");
      commitFile(run, write, FILE1, "updated file1 on master", "blah");
      run("checkout", "-q", "side");
      commitFile(run, write, "file2", "update file2 on side", "more change");
      const fourth = run("rev-parse", "HEAD").trim();
      run("checkout", "-q", "master");
      run("merge", "-q", "-s", "resolve", "--no-edit", fourth);
      run("checkout", "-q", "topic");
    }, rebase("refs/heads/master"));
  });

  it("JGit RebaseCommandTest#testRebaseShouldLeaveWorkspaceUntouchedWithUnstagedChangesConflict", async () => {
    await expectRebase((run, write) => {
      commitFile(run, write, FILE1, "initial commit", "initial file");
      run("branch", "side");
      commitFile(run, write, FILE1, "updated FILE1 on master", "updated file");
      run("checkout", "-q", "side");
      commitFile(run, write, FILE1, "updated FILE1 on side", "side update");
      write(FILE1, "dirty the file");
    }, rebase("refs/heads/master"));
  });

  it("JGit RebaseCommandTest#testAbortShouldAlsoAbortNonInteractiveRebaseWithRebaseApplyDir", async () => {
    await expectRebase((run, write, dir) => {
      commitFile(run, write, FILE1, "initial commit", "initial file");
      put(dir, ".git/rebase-apply/head-name", "master");
      run("update-ref", "ORIG_HEAD", "HEAD");
    }, operation("abort"));
  });

  /** The todo-file cases: two commits (Commit 1, Commit 2) on master to rebase on HEAD~2 */
  const twoCommits: Build = (run, write) => {
    commitFile(run, write, FILE1, "base", "base");
    commitFile(run, write, FILE1, "Commit 1", "1");
    commitFile(run, write, "file2", "Commit 2", "2");
  };
  const withIds = (text: (a: string, b: string) => string) => (commits: TodoCommit[]) =>
    text((commits[0] as TodoCommit).id, (commits[1] as TodoCommit).id);
  const todoCases: [string, (a: string, b: string) => string, string?][] = [
    [
      "testRebaseShouldBeAbleToHandleEmptyLinesInRebaseTodoFile",
      (a, b) => `pick ${a} Commit 1\n\npick ${b} Commit 2\n\n# Comment line at end\n`,
    ],
    [
      "testRebaseShouldBeAbleToHandleLinesWithoutCommitMessageInRebaseTodoFile",
      (a, b) => `pick ${a} \npick ${b} Commit 2\n# Comment line at end\n`,
    ],
    [
      "testParseRewordCommand",
      (a, b) => `pick ${a} Commit 1\nreword ${b} Commit 2\n`,
      "reworded\n",
    ],
    ["testEmptyRebaseTodo", () => ""],
    ["testOnlyCommentRebaseTodo", () => "# a b c d e\n# e f"],
    ["testOnlyCommentRebaseTodo (newline at the end)", () => "# a b c d e\n# e f\n"],
    ["testOnlyCommentRebaseTodo (blanks, CRLF)", () => " \t \r\n# a b c d e\r\n# e f\r\n#"],
    [
      "testLeadingSpacesRebaseTodo",
      (a, b) => `  \t\t pick ${a} Commit 1\n\t\n\treword ${b} Commit 2\n`,
      "reworded\n",
    ],
    [
      "testRebaseShouldTryToParseValidLineMarkedAsComment",
      (a, b) =>
        `# pick ${a} Valid line commented out with space\n#edit ${b} Valid line commented out without space\n# pick invalidLine Comment line at end\n`,
    ],
  ];
  for (const [method, text, message] of todoCases) {
    it(`JGit RebaseCommandTest#${method}`, async () => {
      await expectRebase(
        twoCommits,
        interactive("HEAD~2", withIds(text), message ? { message } : {}),
      );
    });
  }

  it("JGit RebaseCommandTest#testRebaseShouldNotFailIfUserAddCommentLinesInPrepareSteps", async () => {
    await expectRebase(
      (run, write) => {
        commitFile(run, write, FILE1, "commit file1", FILE1);
        commitFile(run, write, "file2", "commit file2", "file2");
        commitFile(run, write, FILE1, "commit file1 again", "blah");
        commitFile(run, write, "file2", "commit file2 again", "more change");
      },
      interactive("HEAD~2", (c) => `# Comment that should not be processed\n${todoOf()(c)}`),
      interactive("HEAD~2", (c) => todoOf()(c).replace(/^/, "# ")),
    );
  });

  /** Four commits: file1, file2, file1 changed, file2 changed (messages with `suffix`) */
  const fourCommits =
    (suffix: string, file0 = false): Build =>
    (run, write) => {
      if (file0) commitFile(run, write, "file0", `Add file0${suffix}`, "file0");
      commitFile(run, write, FILE1, `Add file1${suffix}`, FILE1);
      commitFile(run, write, "file2", `Add file2${suffix}`, "file2");
      commitFile(run, write, FILE1, `updated file1 on master${suffix}`, "blah");
      commitFile(
        run,
        write,
        "file2",
        `update file2 on ${suffix ? "master" : "side"}${suffix}`,
        "more change",
      );
    };

  it("JGit RebaseCommandTest#testRebaseInteractiveReword", async () => {
    await expectRebase(
      fourCommits(""),
      interactive("HEAD~2", todoOf("reword"), { message: "rewritten commit message" }),
    );
  });

  it("JGit RebaseCommandTest#testRebaseInteractiveEdit", async () => {
    await expectRebase(
      fourCommits(""),
      interactive("HEAD~2", todoOf("edit")),
      operation("continue", {
        before: (run, write) => {
          write(FILE1, "edited");
          run("commit", "-q", "-a", "--amend", "-m", "edited commit message");
        },
      }),
    );
  });

  it("JGit RebaseCommandTest#testRebaseInteractiveSingleSquashAndModifyMessage", async () => {
    await expectRebase(
      fourCommits("\nnew line"),
      interactive("HEAD~3", todoOf("pick", "squash"), { message: "changed" }),
    );
  });

  it("JGit RebaseCommandTest#testRebaseInteractiveMultipleSquash", async () => {
    await expectRebase(
      fourCommits("\nnew line", true),
      interactive("HEAD~4", todoOf("pick", "squash", "squash"), {
        message:
          "# This is a combination of 3 commits.\n# The first commit's message is:\nAdd file1\nnew line\n# This is the 2nd commit message:\nAdd file2\nnew line\n# This is the 3rd commit message:\nupdated file1 on master\nnew line",
      }),
    );
  });

  it("JGit RebaseCommandTest#testRebaseInteractiveMixedSquashAndFixup", async () => {
    await expectRebase(
      fourCommits("\nnew line", true),
      interactive("HEAD~4", todoOf("pick", "fixup", "squash"), { message: "changed" }),
    );
  });

  it("JGit RebaseCommandTest#testRebaseInteractiveSingleFixup", async () => {
    await expectRebase(fourCommits("\nnew line"), interactive("HEAD~3", todoOf("pick", "fixup")));
  });

  const simpleFixup =
    (first: string, second: string): Build =>
    (run, write) => {
      commitFile(run, write, FILE1, "Add file1\nnew line", FILE1);
      commitFile(run, write, "file2", first, "file2");
      commitFile(run, write, FILE1, second, "blah");
    };
  for (const [method, first, second] of [
    [
      "testRebaseInteractiveFixupWithBlankLines",
      "Add file2",
      "updated file1 on master\n\nsome text",
    ],
    [
      "testRebaseInteractiveFixupWithBlankLines2",
      "Add file2\n\nBody\n",
      "updated file1 on master\n\nsome text",
    ],
    ["testRebaseInteractiveFixupWithHash", "#Add file2", "updated file1 on master"],
    [
      "testRebaseInteractiveFixupWithHash2",
      "#Add file2\n\nHeader has hash\n",
      "#updated file1 on master",
    ],
  ] as const) {
    it(`JGit RebaseCommandTest#${method}`, async () => {
      await expectRebase(
        simpleFixup(first, second),
        interactive("HEAD~2", todoOf("pick", "fixup")),
      );
    });
  }

  const twoFiles: Build = (run, write) => {
    commitFile(run, write, FILE1, "Add file1\nnew line", FILE1);
    commitFile(run, write, "file2", "Add file2\nnew line", "file2");
  };
  it("JGit RebaseCommandTest#testRebaseInteractiveFixupFirstCommitShouldFail", async () => {
    await expectRebase(twoFiles, interactive("HEAD~1", todoOf("fixup")));
  });
  it("JGit RebaseCommandTest#testRebaseInteractiveSquashFirstCommitShouldFail", async () => {
    await expectRebase(twoFiles, interactive("HEAD~1", todoOf("squash")));
  });

  it("JGit RebaseCommandTest#testRebaseEndsIfLastStepIsEdit", async () => {
    await expectRebase(
      twoFiles,
      interactive("HEAD~1", todoOf("edit")),
      operation("continue", {
        before: (run) => run("commit", "-q", "--amend", "-m", "Add file2\nnew line\nanother line"),
      }),
    );
  });

  const changeFile1Twice: Build = (run, write) => {
    commitFile(run, write, FILE1, "Add file1\nnew line", FILE1);
    commitFile(run, write, FILE1, "Change file1", `${FILE1}a`);
    commitFile(run, write, FILE1, "Change file1", `${FILE1}b`);
  };
  it("JGit RebaseCommandTest#testRebaseShouldStopForEditInCaseOfConflict", async () => {
    await expectRebase(
      changeFile1Twice,
      interactive("HEAD~2", todoOf("drop", "edit")),
      operation("continue", { before: (run) => run("add", FILE1) }),
    );
  });
  it("JGit RebaseCommandTest#testRebaseShouldStopForRewordInCaseOfConflict", async () => {
    const message = "rewritten commit message";
    await expectRebase(
      changeFile1Twice,
      interactive("HEAD~2", todoOf("drop", "reword"), { message }),
      operation("continue", { before: (run) => run("add", FILE1), message }),
    );
  });

  const conflictSquashHistory =
    (fixup: boolean): Build =>
    (run, write) => {
      commitFile(run, write, FILE1, fixup ? "Add file1" : "Add file1\nnew line", FILE1);
      commitFile(run, write, "file2", "Change file2", "file2");
      commitFile(run, write, FILE1, "Change file1", `${FILE1}a`);
      write(FILE1, `${FILE1}b`);
      run("add", FILE1);
      if (fixup) {
        write("file3", "file3");
        run("add", "file3");
      }
      run("commit", "-q", "-m", fixup ? "Change file1, add file3" : "Change file1");
    };
  it("JGit RebaseCommandTest#testRebaseShouldSquashInCaseOfConflict", async () => {
    const message = "squashed message";
    await expectRebase(
      conflictSquashHistory(false),
      interactive("HEAD~3", todoOf("pick", "drop", "squash"), { message }),
      operation("continue", { before: (run) => run("add", FILE1), message }),
    );
  });
  it("JGit RebaseCommandTest#testRebaseShouldFixupInCaseOfConflict", async () => {
    await expectRebase(
      conflictSquashHistory(true),
      interactive("HEAD~3", todoOf("pick", "drop", "fixup")),
      operation("continue", { before: (run) => run("add", FILE1), message: "commit" }),
    );
  });

  it("JGit RebaseCommandTest#testInteractiveRebaseWithModificationShouldNotDeleteDataOnAbort", async () => {
    await expectRebase(
      (run, write) => {
        write("file0", "file0");
        write(FILE1, "file1");
        run("add", "file0", FILE1);
        run("commit", "-q", "-m", "commit1");
        commitFile(run, write, FILE1, "commit2", "modified file1");
        commitFile(run, write, FILE1, "commit3", "modified file1 a second time");
        write("file0", "modified file0 in index");
        run("add", "file0", FILE1);
        write("file0", "modified file0");
      },
      interactive("HEAD~2", todoOf("edit", "pick")),
      // JGit aborts when the rebase stopped at the edit; an abort with none fails alike
      operation("abort"),
    );
  });

  it("JGit RebaseCommandTest#testInteractiveRebaseSquashFixupSequence", async () => {
    await expectRebase(
      (run, write) => {
        commitFile(run, write, FILE1, "commit1", "file1");
        commitFile(run, write, FILE1, "commit2", "modified file1");
        commitFile(run, write, FILE1, "#commit3", "modified file1 a second time");
        commitFile(run, write, FILE1, "@commit4", "modified file1 a third time");
        commitFile(run, write, FILE1, ";commit5", "modified file1 a fourth time");
        run("config", "core.commentChar", "auto");
      },
      interactive("HEAD~4", todoOf("pick", "squash", "fixup", "squash")),
    );
  });
});

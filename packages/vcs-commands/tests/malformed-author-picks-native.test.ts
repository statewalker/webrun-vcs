/**
 * Picks of commits whose author line git's `split_ident_line` reads only in part
 * (statewalker/webrun-vcs#697): no email (`Bad Author`) or no date (`Bad <b@x>`). Native git
 * copies such a line byte for byte where it takes the raw header (sequencer.c `get_author` →
 * `commit_tree_extended`: cherry-pick, the merge backend's picks and fixups; replay.c and
 * `git history`, which build the commit from the original's header), and refuses it with its
 * own words where it parses it: `--committer-date-is-author-date` and `--ignore-date`
 * (try_to_commit's `invalid author identity`, `corrupt author: missing date information`; an
 * ident without email under `--ignore-date` prints the error and goes on as if committed),
 * `git commit --amend` run for a squash or a reword (`commit 'HEAD' has malformed author
 * line`, or the date of the environment for an ident without one) and am's `--rebasing`
 * (`invalid ident line`, or the date 0 for an ident without one).
 *
 * Each twin builds the same repository twice with native git, runs native git on one and ours
 * on the other, and compares HEAD, the index, the worktree, the state files, the commits'
 * bytes and what was printed.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  type Git,
  GitApiError,
  type RebaseCommand,
  RebaseOperation,
  type RebaseResult,
} from "../src/index.js";
import {
  git,
  gitOk,
  INTEROP_AUTHOR_ENV,
  INTEROP_IDENT,
  normalizeState,
  openOurs,
  put,
  snapshot,
} from "./merge-native-helpers.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

const MINOR = Number(
  /^git version 2\.(\d+)/.exec(
    spawnSync("git", ["--version"], { encoding: "utf8" }).stdout ?? "",
  )?.[1] ?? "0",
);
const COMPAT: "2.43" | "2.56" = MINOR === 43 ? "2.43" : "2.56";
const itReplay = MINOR >= 44 ? it : it.skip;
const itHistory = MINOR >= 54 ? it : it.skip;

let root: string;
let counter = 0;

/** Native git's author and committer variables as a host gives them. */
const IDENT_ENV = { ...INTEROP_AUTHOR_ENV, committer: INTEROP_AUTHOR_ENV.author };

/** The two shapes: a line without `<...>` and one without a date. */
const SHAPES: Array<[string, string]> = [
  ["no email", "Bad Author"],
  ["no date", "Bad <b@x>"],
];

/**
 * main: `f` = base; other: `o` added; topic: `bad` (the malformed author, `f` = bad) then
 * `two` (`g` added); checked out on topic.
 */
function build(dir: string, author: string): void {
  gitOk(root, root, "init", "-q", "-b", "main", dir);
  put(dir, "f", "base\n");
  gitOk(root, dir, "add", "f");
  gitOk(root, dir, "commit", "-q", "-m", "base");
  gitOk(root, dir, "checkout", "-q", "-b", "other");
  put(dir, "o", "o\n");
  gitOk(root, dir, "add", "o");
  gitOk(root, dir, "commit", "-q", "-m", "other");
  gitOk(root, dir, "checkout", "-q", "main");
  put(dir, "f", "bad\n");
  gitOk(root, dir, "add", "f");
  const tree = gitOk(root, dir, "write-tree").trim();
  const main = gitOk(root, dir, "rev-parse", "main").trim();
  const r = spawnSync("git", ["hash-object", "-t", "commit", "-w", "--literally", "--stdin"], {
    cwd: dir,
    input: `tree ${tree}\nparent ${main}\nauthor ${author}\ncommitter C O Mitter <c@x> 1112911993 -0700\n\nbad\n`,
    encoding: "utf8",
  });
  const bad = r.stdout.trim();
  gitOk(root, dir, "update-ref", "refs/heads/topic", bad);
  gitOk(root, dir, "checkout", "-q", "-f", "topic");
  put(dir, "g", "two\n");
  gitOk(root, dir, "add", "g");
  gitOk(root, dir, "commit", "-q", "-m", "two");
}

function twins(author: string): { native: string; ours: string } {
  const n = counter++;
  const dirs = { native: join(root, `native-${n}`), ours: join(root, `ours-${n}`) };
  build(dirs.native, author);
  build(dirs.ours, author);
  return dirs;
}

/** Native git with extra variables. */
function run(cwd: string, env: Record<string, string>, ...args: string[]) {
  const r = spawnSync("git", args, {
    cwd,
    env: {
      ...nativeGitEnv(root),
      GIT_EDITOR: "true",
      GIT_SEQUENCE_EDITOR: "true",
      ...env,
    },
    encoding: "utf8",
  });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** The raw bytes of every commit HEAD reaches. */
function commitBytes(dir: string): string[] {
  return git(root, dir, "rev-list", "HEAD")
    .stdout.trim()
    .split("\n")
    .map((id) => git(root, dir, "cat-file", "commit", id).stdout);
}

function compare(dirs: { native: string; ours: string }): void {
  expect(snapshot(root, dirs.ours, normalizeState)).toEqual(
    snapshot(root, dirs.native, normalizeState),
  );
  expect(commitBytes(dirs.ours)).toEqual(commitBytes(dirs.native));
}

/**
 * 2.43 shows a todo command's subject without the `# ` ours writes in every version, and
 * its advice's empty lines as `hint: ` (the rescheduled advice is not this change's).
 */
const evenOut = (line: string) =>
  line
    .replace(/^(Could not apply [0-9a-f]+\.\.\. )# /, "$1")
    .replace(/^(hint: +pick [0-9a-f]+ )# /, "$1")
    .replace(/^(Stopped at [0-9a-f]+\.\.\. {2})# /, "$1")
    .replace(/^hint: $/, "hint:");

/** What native git printed, without the progress and the `git commit` children's summaries. */
function printed(r: { stdout: string; stderr: string }): string[] {
  return (
    `${r.stdout}\n${r.stderr}`
      .split(/[\r\n]/)
      // the terminal's clear-line sequence after the progress
      .map((l) => l.replaceAll("\u001b[K", ""))
      .filter(
        (l) =>
          l.trim() !== "" &&
          !/^(Rebasing \(|Successfully rebased and updated|First, rewinding head|Applying: )/.test(
            l,
          ) &&
          !/^\[.+ [0-9a-f]{7,}\] /.test(l) &&
          !/^ (Author: |Date: |\d+ files? changed|(create|delete) mode )/.test(l),
      )
      .map((l) => evenOut(l.replace(/^Rebasing \(\d+\/\d+\)/, "")))
      .filter((l) => l.trim() !== "")
  );
}

function oursPrinted(result: RebaseResult): string[] {
  return printed({
    stdout: "",
    stderr: [...(result.output ?? []), ...(result.message ? [result.message] : [])].join("\n"),
  });
}

/** `git rebase <args>` natively and ours configured by `configure`; compared. */
async function rebaseTwins(
  dirs: { native: string; ours: string },
  args: string[],
  configure: (r: RebaseCommand) => RebaseCommand,
  env: Record<string, string> = {},
): Promise<number> {
  const expected = run(dirs.native, env, "rebase", ...args);
  const ours = await openOurs(dirs.ours, INTEROP_AUTHOR_ENV);
  let result: RebaseResult | undefined;
  let error: GitApiError | undefined;
  try {
    result = await configure(
      ours.rebase().setCommitter(INTEROP_IDENT).setCompatibility(COMPAT),
    ).call();
  } catch (e) {
    if (!(e instanceof GitApiError)) throw e;
    error = e;
  }
  if (error) {
    expect({
      status: error.exitCode,
      printed: printed({ stdout: "", stderr: error.message }),
    }).toEqual({
      status: expected.status,
      printed: printed(expected),
    });
  } else {
    const ok = ["ok", "fast-forward", "up-to-date", "edit"].includes(result?.status ?? "");
    expect({ ok, printed: oursPrinted(result as RebaseResult).sort() }).toEqual({
      ok: expected.status === 0,
      printed: printed(expected).sort(),
    });
  }
  compare(dirs);
  return expected.status;
}

const sequenceEditor = (expression: string) => `sed -i -e '${expression}'`;

describeGit("picks of commits with malformed author lines against native git", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "malformed-author-picks-"));
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  for (const [shape, author] of SHAPES) {
    describe(shape, () => {
      it("cherry-pick copies the author line as it is stored", async () => {
        const dirs = twins(author);
        const expected = run(dirs.native, {}, "checkout", "-q", "--detach", "other");
        expect(expected.status).toBe(0);
        gitOk(root, dirs.ours, "checkout", "-q", "--detach", "other");
        const pick = run(dirs.native, {}, "cherry-pick", "topic~1");
        expect(pick.status).toBe(0);
        const ours = await openOurs(dirs.ours);
        const result = await ours
          .cherryPick()
          .setCommitter(INTEROP_IDENT)
          .include("topic~1")
          .call();
        expect(result.status).toBe("ok");
        compare(dirs);
        expect(gitOk(root, dirs.ours, "cat-file", "commit", "HEAD")).toContain(
          `\nauthor ${author}\n`,
        );
      });

      it("rebase (merge backend) copies the author line", async () => {
        const dirs = twins(author);
        await rebaseTwins(dirs, ["other"], (r) => r.setUpstream("other"));
      });

      it("rebase -i with the next commit a fixup keeps the author line", async () => {
        const dirs = twins(author);
        await rebaseTwins(
          dirs,
          ["-i", "other"],
          (r) => r.setUpstream("other").runInteractively({ editTodo: (t) => fixupSecond(t) }),
          { GIT_SEQUENCE_EDITOR: sequenceEditor("2s/^pick/fixup/") },
        );
      });

      it("rebase -i with the next commit a squash: git commit --amend reads the author", async () => {
        const dirs = twins(author);
        await rebaseTwins(
          dirs,
          ["-i", "other"],
          (r) =>
            r.setUpstream("other").runInteractively({
              editTodo: (t) => t.replace(/^(pick [0-9a-f]+ .*\n)pick/m, "$1squash"),
            }),
          { GIT_SEQUENCE_EDITOR: sequenceEditor("2s/^pick/squash/") },
        );
      });

      it("rebase -i rewording the commit: git commit --amend reads the author", async () => {
        const dirs = twins(author);
        await rebaseTwins(
          dirs,
          ["-i", "other"],
          (r) =>
            r.setUpstream("other").runInteractively({
              editTodo: (t) => t.replace(/^pick/, "reword"),
            }),
          { GIT_SEQUENCE_EDITOR: sequenceEditor("1s/^pick/reword/") },
        );
      });

      it("rebase --committer-date-is-author-date parses the author line", async () => {
        const dirs = twins(author);
        await rebaseTwins(dirs, ["--committer-date-is-author-date", "other"], (r) =>
          r.setUpstream("other").setCommitterDateIsAuthorDate(true),
        );
      });

      it("rebase --continue after a conflicted pick: git commit reads the author-script", async () => {
        const dirs = twins(author);
        for (const d of [dirs.native, dirs.ours]) {
          gitOk(root, d, "checkout", "-q", "other");
          put(d, "f", "other\n");
          gitOk(root, d, "commit", "-q", "-am", "other f");
          gitOk(root, d, "checkout", "-q", "topic");
        }
        expect(await rebaseTwins(dirs, ["other"], (r) => r.setUpstream("other"))).toBe(1);
        for (const d of [dirs.native, dirs.ours]) {
          put(d, "f", "resolved\n");
          gitOk(root, d, "add", "f");
        }
        // write_author_script's `GIT_AUTHOR_DATE='@'`: fmt_ident dies on it
        await rebaseTwins(dirs, ["--continue"], (r) => r.setOperation(RebaseOperation.CONTINUE));
      });

      it("rebase --continue after an edit with staged changes: git commit --amend", async () => {
        const dirs = twins(author);
        expect(
          await rebaseTwins(
            dirs,
            ["-i", "other"],
            (r) =>
              r.setUpstream("other").runInteractively({
                editTodo: (t) => t.replace(/^pick/, "edit"),
              }),
            { GIT_SEQUENCE_EDITOR: sequenceEditor("1s/^pick/edit/") },
          ),
        ).toBe(0);
        for (const d of [dirs.native, dirs.ours]) {
          put(d, "e", "edited\n");
          gitOk(root, d, "add", "e");
        }
        await rebaseTwins(dirs, ["--continue"], (r) => r.setOperation(RebaseOperation.CONTINUE));
      });

      it("rebase --apply: am --rebasing parses the author line", async () => {
        const dirs = twins(author);
        await rebaseTwins(dirs, ["--apply", "other"], (r) =>
          r.setUpstream("other").setBackend("apply"),
        );
      });

      itReplay("git replay copies the author line", async () => {
        const dirs = twins(author);
        const expected = run(dirs.native, {}, "replay", "--onto", "other", "main..topic");
        const ours = await openOurs(dirs.ours, IDENT_ENV);
        const out = await ours
          .replay()
          .setCompatibility(MINOR >= 56 ? "2.56" : (`2.${MINOR}` as never))
          .setOnto("other")
          .addRevision("main..topic")
          .callOutput();
        expect({
          status: out.exitCode,
          stdout: new TextDecoder().decode(out.stdout),
          stderr: out.stderr,
        }).toEqual(expected);
        compare(dirs);
        expect(commitBytes(dirs.ours)).toContain(
          `${commitBytes(dirs.native).find((c) => c.includes(`author ${author}\n`))}`,
        );
      });

      itHistory("git history reword of a later commit replays the author line", async () => {
        const dirs = twins(author);
        await historyTwins(dirs, (g) => g.historyReword().addArgument("HEAD"), ["reword", "HEAD"]);
      });

      itHistory("git history drop replays the author line", async () => {
        const dirs = twins(author);
        // drop `two` from a third commit's history: `bad` stays, its descendant replays
        for (const d of [dirs.native, dirs.ours]) {
          put(d, "h", "three\n");
          gitOk(root, d, "add", "h");
          gitOk(root, d, "commit", "-q", "-m", "three");
        }
        await historyTwins(dirs, (g) => g.historyDrop().addArgument("HEAD~1"), ["drop", "HEAD~1"]);
      });

      itHistory("git history fixup of the commit keeps its author line", async () => {
        const dirs = twins(author);
        for (const d of [dirs.native, dirs.ours]) {
          put(d, "z", "z\n");
          gitOk(root, d, "add", "z");
        }
        await historyTwins(dirs, (g) => g.historyFixup().addArgument("HEAD~1"), [
          "fixup",
          "HEAD~1",
        ]);
      });
    });
  }

  it("rebase --ignore-date: an ident without date is dated now, one without email refused", async () => {
    for (const [, author] of SHAPES) {
      const dirs = twins(author);
      const since = Math.floor(Date.now() / 1000) - 1;
      const expected = run(dirs.native, {}, "rebase", "--ignore-date", "other");
      const ours = await openOurs(dirs.ours, INTEROP_AUTHOR_ENV);
      const result = await ours
        .rebase()
        .setCommitter(INTEROP_IDENT)
        .setCompatibility(COMPAT)
        .setUpstream("other")
        .setIgnoreDate(true)
        .call();
      const ok = ["ok", "fast-forward", "up-to-date"].includes(result.status);
      expect({ ok, printed: oursPrinted(result).sort() }).toEqual({
        ok: expected.status === 0,
        printed: printed(expected).sort(),
      });
      const now = (dir: string) =>
        git(
          root,
          dir,
          "log",
          "--format=%T %an <%ae> %ad%n%cn <%ce> %cd%n%B--",
          "--date=raw",
          "HEAD",
        ).stdout.replace(/> (\d+) ([+-]\d{4})$/gm, (all, s: string, tz: string) =>
          Number(s) >= since ? `> <now> ${tz}` : all,
        );
      expect(now(dirs.ours)).toBe(now(dirs.native));
      const strip = (s: ReturnType<typeof snapshot>) => ({
        ...s,
        head: s.head.replace(/ [0-9a-f]+$/, ""),
        state: Object.fromEntries(
          Object.entries(s.state).map(([k, v]) => [k, v.replace(/\b[0-9a-f]{40}\b/g, "<id>")]),
        ),
      });
      expect(strip(snapshot(root, dirs.ours, normalizeState))).toEqual(
        strip(snapshot(root, dirs.native, normalizeState)),
      );
    }
  });
});

/** The todo list with its second command a fixup. */
function fixupSecond(todo: string): string {
  let n = 0;
  return todo.replace(/^pick/gm, (m) => (++n === 2 ? "fixup" : m));
}

/** `git history <argv>` natively and ours; compared. */
async function historyTwins(
  dirs: { native: string; ours: string },
  command: (g: Git) => { call(): Promise<{ exitCode: number; stdout: string; stderr: string }> },
  argv: string[],
): Promise<void> {
  const expected = run(dirs.native, {}, "history", ...argv);
  const ours = await openOurs(dirs.ours, IDENT_ENV);
  const result = await command(ours).call();
  expect({ status: result.exitCode, stdout: result.stdout, stderr: result.stderr }).toEqual(
    expected,
  );
  compare(dirs);
}

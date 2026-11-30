/**
 * JGit's `BlameGeneratorTest`, ported as native `git blame` twins (statewalker/webrun-vcs#715;
 * its reverse cases were twinned first in `blame-reverse-native.test.ts`, its ignore-rev
 * histories in `blame-ignore-revs-native.test.ts`). Each case rebuilds JGit's history with
 * native git (commits one tick apart; JGit's `TestRepository` commits through `commit-tree`),
 * then `git blame` (`--porcelain`, `--line-porcelain` and the default format) and our
 * `BlameCommand` are compared byte for byte. Native git decides every result; JGit's expected
 * values are not used.
 *
 * JGit's generator settings become git's options: `setIgnoreRevs` is `--ignore-rev` (an empty
 * set or null: none, and an empty `--ignore-revs-file`), `reverse(start, end)` is
 * `--reverse start..end`, `setFollowFileRenames(true)` git's default. A merge JGit's
 * `MergeCommand` leaves conflicted, then resolved and committed, is `git merge` plus `git
 * commit`; a merge it completes is git's merge commit, and the commit JGit makes after it with
 * the same content an empty `git commit --allow-empty`.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { compareBlame, git as nativeGit, open, tickEnv } from "./blame-native-support.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

const FILE = "file.txt";
const FORMATS = [["--porcelain"], ["--line-porcelain"], []];

let root: string | undefined;
afterAll(async () => {
  if (root) await removeTempDir(root);
}, CLEANUP_TIMEOUT);
const tmp = () => {
  root ??= mkdtempSync(join(tmpdir(), "jgit-blame-generator-"));
  return root;
};

/** JGit's `join`: every line followed by a newline. */
const join_ = (...lines: string[]) => lines.map((l) => `${l}\n`).join("");

let repos = 0;

/** A repository on `master` driven as JGit's tests drive theirs, each commit a tick later. */
function history() {
  const dir = join(tmp(), `repo-${repos++}`);
  mkdirSync(dir, { recursive: true });
  const git = (args: string[], input?: string, env?: Record<string, string>) =>
    nativeGit(tmp(), dir, args, input, env);
  git(["init", "-q", "-b", "master"]);
  // Marked lines make an ignored revision visible in the output (`?`/`*` before the id), so a
  // twin whose blame is the same with and without `--ignore-rev` still checks the option.
  git(["config", "blame.markUnblamableLines", "true"]);
  git(["config", "blame.markIgnoredLines", "true"]);
  let tick = 0;
  const env = () => tickEnv("A U Thor", ++tick);
  return {
    dir,
    git,
    write(path: string, ...lines: string[]) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), join_(...lines));
    },
    /** `git add -A` and a commit (empty when nothing changed, as JGit's commit allows) */
    commit(message: string): string {
      git(["add", "-A"]);
      git(["commit", "-q", "--allow-empty", "-m", message], undefined, env());
      return git(["rev-parse", "HEAD"]);
    },
    /** JGit's `MergeCommand`: git's merge, left conflicted when it conflicts */
    merge(rev: string): void {
      try {
        git(["merge", "-q", "--no-edit", rev], undefined, env());
      } catch {
        // conflicted: resolved by the next write and commit, as JGit's test does
      }
    },
    /** JGit's TestRepository commit: one file's content over `parents` */
    plumbingCommit(parents: string[], content: string): string {
      const blob = git(["hash-object", "-w", "--stdin"], content);
      const tree = git(["mktree"], `100644 blob ${blob}\t${FILE}\n`);
      const args = ["commit-tree", tree];
      for (const p of parents) args.push("-p", p);
      return git(args, "c\n", env());
    },
    /** The number of parents of `rev` */
    parents(rev: string): number {
      return git(["rev-list", "--parents", "-n1", rev]).split(" ").length - 1;
    },
    async compare(args: string[], rev = "HEAD", path = FILE): Promise<void> {
      const mismatches = await compareBlame(tmp(), dir, await open(dir), path, args, {
        rev,
        formats: FORMATS,
      });
      for (const m of mismatches.slice(0, 2)) console.log(m);
      expect(mismatches).toEqual([]);
    },
  };
}

describeGit("JGit BlameGeneratorTest, against native git blame", () => {
  it("JGit BlameGeneratorTest#testBoundLineDelete", async () => {
    const h = history();
    h.write(FILE, "first", "second");
    const c1 = h.commit("create file");
    h.write(FILE, "third", "first", "second");
    h.commit("create file");
    await h.compare([]);
    await h.compare(["-L2,3"]);
    await h.compare([], c1);
  });

  it("JGit BlameGeneratorTest#testRenamedBoundLineDelete", async () => {
    const h = history();
    const file1 = "subdir/file1.txt";
    const file2 = "subdir/file2.txt";
    h.write(file1, "first", "second");
    h.commit("create file1");
    h.git(["mv", file1, file2]);
    h.commit("rename file1.txt to file2.txt");
    h.write(file2, "third", "first", "second");
    h.commit("change file2");
    await h.compare([], "HEAD", file2);
    await h.compare(["-M"], "HEAD", file2);
  });

  it("JGit BlameGeneratorTest#testLinesAllDeletedShortenedWalk", async () => {
    const h = history();
    h.write(FILE, "first", "second", "third");
    h.commit("create file");
    h.write(FILE, "");
    h.commit("create file");
    h.write(FILE, "first", "second", "third");
    h.commit("create file");
    await h.compare([]);
  });

  it("JGit BlameGeneratorTest#testBlameIgnoreSingleRevision", async () => {
    const h = history();
    h.write(FILE, "a");
    h.commit("c1");
    h.write(FILE, "a", "b");
    const c2 = h.commit("c2");
    h.write(FILE, "a", "b", "c");
    h.commit("c3");
    await h.compare(["--ignore-rev", c2]);
  });

  it("JGit BlameGeneratorTest#testBlameIgnoreMultipleRevisions", async () => {
    const h = history();
    h.write(FILE, "1");
    h.commit("c1");
    h.write(FILE, "1", "2");
    const c2 = h.commit("c2");
    h.write(FILE, "1", "2", "3");
    const c3 = h.commit("c3");
    h.write(FILE, "1", "2", "3", "4");
    h.commit("c4");
    await h.compare(["--ignore-rev", c2, "--ignore-rev", c3]);
  });

  it("JGit BlameGeneratorTest#testBlameIgnoreNonModifyingRevision", async () => {
    const h = history();
    h.write(FILE, "A");
    h.commit("c1");
    h.write(FILE, "A", "B");
    const c2 = h.commit("c2");
    h.write(FILE, "A prime", "B");
    const c3 = h.commit("c3");
    await h.compare(["--ignore-rev", c2]);
    await h.compare(["--ignore-rev", c3]);
  });

  it("JGit BlameGeneratorTest#testBlameIgnoreMergeCommit", async () => {
    const h = history();
    h.write(FILE, "base");
    h.commit("c1");
    h.git(["checkout", "-q", "-b", "a"]);
    h.write(FILE, "base", "a");
    const c2 = h.commit("c2");
    h.git(["checkout", "-q", "master"]);
    h.write(FILE, "base", "b");
    const c3 = h.commit("c3");
    h.merge(c2);
    h.write(FILE, "base", "a");
    const c4 = h.commit("c4");
    // the conflicted merge, resolved
    expect(h.parents(c4)).toBe(2);
    for (const ignored of [c2, c3, c4]) await h.compare(["--ignore-rev", ignored]);
  });

  it("JGit BlameGeneratorTest#testBlameIgnoreWithEmptySet", async () => {
    const h = history();
    h.write(FILE, "a");
    h.commit("c1");
    writeFileSync(join(h.dir, "empty-ignore-revs"), "");
    await h.compare([]);
    await h.compare(["--ignore-revs-file", "empty-ignore-revs"]);
  });

  it("JGit BlameGeneratorTest#testBlameIgnoreWithNull", async () => {
    const h = history();
    h.write(FILE, "a");
    h.commit("c1");
    await h.compare([]);
  });

  it("JGit BlameGeneratorTest#testBlameIgnoreMergeCommitMultipleRegions", async () => {
    const h = history();
    h.write(FILE, "1", "2", "3", "4", "5");
    h.commit("c1");
    h.git(["checkout", "-q", "-b", "a"]);
    h.write(FILE, "1_mod", "2", "3", "4", "5");
    h.commit("c2");
    h.git(["checkout", "-q", "master"]);
    h.write(FILE, "1", "2", "3", "4", "5_mod");
    h.commit("c3");
    h.merge("a");
    h.write(FILE, "1_mod", "2", "3", "4", "5_mod");
    const c4 = h.commit("c4");
    // a clean merge, then JGit's commit of the same content
    expect([h.parents(c4), h.parents(`${c4}^`)]).toEqual([1, 2]);
    await h.compare(["--ignore-rev", c4]);
    // the merge commit itself ignored
    await h.compare(["--ignore-rev", h.git(["rev-parse", `${c4}^`])]);
  });

  it("JGit BlameGeneratorTest#testBlameIgnoreWithRename", async () => {
    const h = history();
    h.write("OldFile.txt", "line1", "line2", "line3", "line4", "line5");
    h.commit("c1: create OldFile");
    h.git(["rm", "-q", "OldFile.txt"]);
    h.write("NewFile.txt", "line1 formatted", "line2", "line3", "line4", "line5");
    const c2 = h.commit("c2: rename and format");
    h.write("NewFile.txt", "line1 formatted", "line2 modified", "line3", "line4", "line5");
    h.commit("c3: edit line2");
    await h.compare(["--ignore-rev", c2], "HEAD", "NewFile.txt");
  });

  it("JGit BlameGeneratorTest#testBlameIgnoreWithLineCountChange", async () => {
    const h = history();
    h.write(FILE, "body1", "body2");
    h.commit("c1: initial");
    h.write(FILE, "// Header 1", "// Header 2", "// Header 3", "body1 formatted", "body2");
    const c2 = h.commit("c2: add header and format");
    h.write(
      FILE,
      "// Header 1",
      "// Header 2",
      "// Header 3",
      "body1 formatted",
      "body2",
      "footer",
    );
    h.commit("c3: add footer");
    await h.compare(["--ignore-rev", c2]);
  });

  it("JGit BlameGeneratorTest#testBlameCommandWithIgnoreRevs", async () => {
    const h = history();
    h.write(FILE, "a");
    h.commit("c1");
    h.write(FILE, "a", "b");
    const c2 = h.commit("c2");
    h.write(FILE, "a", "b", "c");
    const c3 = h.commit("c3");
    // BlameCommand.setStartCommit(c3).setIgnoreRevs({c2})
    await h.compare(["--ignore-rev", c2], c3);
  });

  it("JGit BlameGeneratorTest#testBlameIgnoreMergeCommitBothBranches", async () => {
    const h = history();
    h.write(FILE, "header", "body", "footer");
    const c1 = h.commit("c1: base");
    h.git(["checkout", "-q", "-b", "branch1", c1]);
    h.write(FILE, "header branch1", "body", "footer");
    const c2 = h.commit("c2: header branch1");
    h.git(["checkout", "-q", "-b", "branch2", c1]);
    h.write(FILE, "header", "body", "footer branch2");
    const c3 = h.commit("c3: footer branch2");
    h.git(["checkout", "-q", "master"]);
    h.merge(c2);
    h.merge(c3);
    h.write(FILE, "header branch1", "body", "footer branch2");
    const c4 = h.commit("c4: merge branch1 and branch2");
    // branch1 fast-forwarded, branch2 merged cleanly, then the same content committed
    expect([h.parents(c4), h.parents(`${c4}^`)]).toEqual([1, 2]);
    await h.compare(["--ignore-rev", c4]);
    await h.compare(["--ignore-rev", h.git(["rev-parse", `${c4}^`])]);
  });

  it("JGit BlameGeneratorTest#testBlameIgnoreLargeInsertion", async () => {
    const h = history();
    const ins = Array.from({ length: 10 }, (_, i) => `ins${i + 1}`);
    h.write(FILE, "line1", "line2");
    h.commit("c1: base");
    h.write(FILE, "line1", ...ins, "line2");
    const c2 = h.commit("c2: insert 10 lines");
    h.write(FILE, "line1", ...ins, "line2 modified");
    h.commit("c3: edit line2");
    await h.compare(["--ignore-rev", c2]);
  });

  it("JGit BlameGeneratorTest#testBlameIgnoreRootCommit", async () => {
    const h = history();
    h.write(FILE, "root line");
    const c1 = h.commit("c1: root");
    await h.compare(["--ignore-rev", c1]);
  });

  it("JGit BlameGeneratorTest#testBlameIgnoreMergeCommitWithConflictResolution", async () => {
    const h = history();
    h.write(FILE, "line1", "line2");
    const c1 = h.commit("c1: base");
    h.git(["checkout", "-q", "-b", "branch1", c1]);
    h.write(FILE, "line1 branch1", "line2");
    const c2 = h.commit("c2: branch1");
    h.git(["checkout", "-q", "-b", "branch2", c1]);
    h.write(FILE, "line1 branch2", "line2");
    const c3 = h.commit("c3: branch2");
    h.git(["checkout", "-q", "master"]);
    h.merge(c2);
    h.merge(c3);
    h.write(FILE, "line1 conflict resolved", "line2");
    const c4 = h.commit("c4: merge with resolution");
    expect(h.parents(c4)).toBe(2);
    await h.compare(["--ignore-rev", c4]);
  });

  it("JGit BlameGeneratorTest#testBlameIgnoreContiguousBlockReformat", async () => {
    const h = history();
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`);
    h.write(FILE, ...lines);
    h.commit("c1: initial 10 lines");
    const formatted = lines.map((l, i) => (i >= 2 && i <= 6 ? `  ${l} formatted` : l));
    h.write(FILE, ...formatted);
    const c2 = h.commit("c2: reformat 5 lines");
    h.write(FILE, ...formatted.slice(0, 9), "line 10 modified");
    h.commit("c3: edit line 10");
    await h.compare(["--ignore-rev", c2]);
  });

  it("JGit BlameGeneratorTest#testBlameIgnoreLineWrappedByIgnoredCommit", async () => {
    const h = history();
    h.write(FILE, "line 1", "line 2", "line 3");
    h.commit("c1: initial");
    h.write(FILE, "line 1", "line 2 changed by c2", "line 3");
    h.commit("c2: change line 2");
    h.write(FILE, "line 1", "line 2 changed", "    by c2", "line 3");
    const c3 = h.commit("c3: wrap line 2");
    await h.compare(["--ignore-rev", c3]);
  });

  it("JGit BlameGeneratorTest#testBlameIgnoreInsertionBeforeLastLineOfHunk", async () => {
    const h = history();
    h.write(FILE, "line 1", "line 2", "line 3");
    h.commit("c1: initial");
    h.write(FILE, "line 1 by c2", "line 2 by c2", "line 3");
    h.commit("c2: rewrite two lines");
    h.write(FILE, "line 1 by c2", "inserted", "line 2 by c2", "line 3");
    const c3 = h.commit("c3: insert a line");
    await h.compare(["--ignore-rev", c3]);
  });

  it("JGit BlameGeneratorTest#testBlameMergeBaseReachedInDifferentLineOrder", async () => {
    const h = history();
    const c1 = h.plumbingCommit([], join_("a", "b", "c"));
    const c2 = h.plumbingCommit([c1], join_("x", "b", "c"));
    const left = h.plumbingCommit([c2], join_("c", "left"));
    const right = h.plumbingCommit([c2], join_("x", "right"));
    const merge = h.plumbingCommit([left, right], join_("c", "x"));
    h.git(["update-ref", "refs/heads/master", merge]);
    await h.compare([], merge);
  });

  it("JGit BlameGeneratorTest#testReverseBlameAcrossMerge", async () => {
    const h = history();
    const start = h.plumbingCommit([], join_("a", "b"));
    const left = h.plumbingCommit([start], join_("a", "b"));
    const right = h.plumbingCommit([start], join_("a", "b"));
    const merge = h.plumbingCommit([left, right], join_("a", "b"));
    const d1 = h.plumbingCommit([merge], join_("b"));
    const d2 = h.plumbingCommit([d1], join_("c"));
    h.git(["update-ref", "refs/heads/master", d2]);
    // reverse(start, d2): git blame --reverse start..d2 (the start revision given by the range)
    const mismatches = await compareBlame(
      tmp(),
      h.dir,
      await open(h.dir),
      FILE,
      ["--reverse", `${start}..${d2}`],
      { formats: FORMATS },
    );
    for (const m of mismatches.slice(0, 2)) console.log(m);
    expect(mismatches).toEqual([]);
  });
});

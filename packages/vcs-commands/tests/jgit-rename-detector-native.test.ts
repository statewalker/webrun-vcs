/**
 * JGit's `RenameDetectorTest`, ported as native twins (statewalker/webrun-vcs#714; its copy
 * inputs were twinned first in `diff-copies-breaks-native.test.ts`). JGit feeds DiffEntry
 * lists to its RenameDetector; here each case's old and new trees are built with native git
 * (the deleted and modified entries in the old tree, the added and modified ones in the new),
 * and `git diff-tree -r -z <flags> <old> <new>` (raw output with scores) is compared byte for
 * byte with our `DiffTreeCommand` given the same argv. Native git decides every result; JGit's
 * expected values are not used.
 *
 * JGit's knobs become git's options: rename detection runs as `-M`, `-C` and `-C -C` (JGit
 * detects copies from a source it already renamed); `setRenameScore(n)` is `-M<n>%`;
 * `setBreakScore(s)` (a pair is broken below similarity `s`) is `-B<100-s>%`, `-B0%` for
 * JGit's 101 (break everything) and no `-B` for its -1; `setRenameLimit(n)` is `-l<n>`;
 * `setBigFileThreshold(n)` is `core.bigFileThreshold`.
 *
 * Not portable:
 * - `testInexactRenameForBinaryFile_notIdentifiedIfSkipParameterSet`: JGit's
 *   `setSkipContentRenamesForBinaryFiles` has no git counterpart (git scores binary content
 *   like any other); its inputs run as `testInexactRenameForBinaryFile_identifiedByDefault`.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runNative, runOurs } from "./diff-plumbing-native-support.js";
import { openOurs } from "./merge-native-helpers.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

/**
 * git 2.43.2 and later count a file's last span without a newline (diffcore-delta's "avoid
 * ignoring final 'line' of file"); 2.43.0 and 2.43.1 leave it out of the similarity
 */
const COUNT_LAST_SPAN = (() => {
  const [, ma, mi, pa] = (
    /(\d+)\.(\d+)\.(\d+)/.exec(
      nativeGitAvailable() ? execFileSync("git", ["--version"], { encoding: "utf8" }) : "",
    ) ?? []
  ).map(Number) as [number, number, number, number];
  return ma > 2 || (ma === 2 && (mi > 43 || (mi === 43 && pa >= 2)));
})();

const PATH_A = "src/A";
const PATH_B = "src/B";
const PATH_H = "src/H";
const PATH_Q = "src/Q";

/** A tree entry: its path, its blob's content (or a given id) and its mode. */
interface Entry {
  path: string;
  content?: string;
  id?: string;
  mode?: "100644" | "120000" | "160000";
}

/** JGit's rename detection, as git's three: renames, copies, copies from unmodified files. */
const DETECT: string[][] = [["-M"], ["-C"], ["-C", "-C"]];

describeGit("JGit RenameDetectorTest, against native git diff-tree", () => {
  let root = "";
  let n = 0;
  const env = () => nativeGitEnv(root);

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "jgit-rename-"));
  });
  afterAll(async () => {
    if (root) await removeTempDir(root);
  }, CLEANUP_TIMEOUT);

  const git = (dir: string, args: string[], input?: string | Buffer, extra = {}) =>
    execFileSync("git", args, {
      cwd: dir,
      env: { ...env(), ...extra },
      input: input ?? "",
      encoding: "latin1",
    }).trim();

  /** A repository holding the old and new trees of a case; returns their ids. */
  function trees(
    oldEntries: Entry[],
    newEntries: Entry[],
    config: Record<string, string> = {},
  ): { dir: string; a: string; b: string } {
    const dir = join(root, `repo-${n++}`);
    execFileSync("git", ["init", "-q", dir], { env: env() });
    for (const [key, value] of Object.entries(config)) git(dir, ["config", key, value]);
    const write = (entries: Entry[], index: string) => {
      const indexFile = join(dir, ".git", index);
      for (const e of entries) {
        const id =
          e.id ??
          git(dir, ["hash-object", "-w", "--stdin"], Buffer.from(e.content ?? "", "latin1"));
        git(
          dir,
          ["update-index", "--add", "--cacheinfo", `${e.mode ?? "100644"},${id},${e.path}`],
          "",
          {
            GIT_INDEX_FILE: indexFile,
          },
        );
      }
      return git(dir, ["write-tree", "--missing-ok"], "", { GIT_INDEX_FILE: indexFile });
    };
    return { dir, a: write(oldEntries, "index-old"), b: write(newEntries, "index-new") };
  }

  /** `git diff-tree -r -z <flags> a b` from native git and from ours, for each flag set. */
  async function twin(
    t: { dir: string; a: string; b: string },
    flagSets: string[][] = DETECT,
  ): Promise<string[]> {
    const outputs: string[] = [];
    for (const flags of flagSets) {
      const args = ["diff-tree", "-r", "-z", ...flags, t.a, t.b];
      const native = runNative(t.dir, env(), args);
      const ours = await runOurs(await openOurs(t.dir), args, undefined, {
        renameCountLastSpan: COUNT_LAST_SPAN,
      });
      expect({ args, status: ours.status, stdout: ours.stdout }).toEqual({
        args,
        status: native.status,
        stdout: native.stdout,
      });
      outputs.push(native.stdout);
    }
    return outputs;
  }

  /** The raw lines of a `-z` output, NULs shown as tabs */
  const shown = (raw: string) => raw.replaceAll("\0", "\t");

  // ---- exact renames ----

  it("JGit RenameDetectorTest#testExactRename_OneRename", async () => {
    const out = await twin(
      trees([{ path: PATH_Q, content: "foo" }], [{ path: PATH_A, content: "foo" }]),
    );
    expect(shown(out[0] as string)).toContain("R100");
  });

  it("JGit RenameDetectorTest#testExactRename_DifferentObjects", async () => {
    await twin(
      trees(
        [{ path: PATH_Q, content: "bar" }],
        [
          { path: PATH_A, content: "foo" },
          { path: PATH_H, content: "foo" },
        ],
      ),
    );
  });

  it("JGit RenameDetectorTest#testExactRename_OneRenameOneModify", async () => {
    // JGit's modify of src/H keeps its object (old id = new id): a tree entry both sides share
    await twin(
      trees(
        [
          { path: PATH_Q, content: "foo" },
          { path: PATH_H, content: "bar" },
        ],
        [
          { path: PATH_A, content: "foo" },
          { path: PATH_H, content: "bar" },
        ],
      ),
    );
  });

  it("JGit RenameDetectorTest#testExactRename_ManyRenames", async () => {
    await twin(
      trees(
        [
          { path: PATH_Q, content: "foo" },
          { path: PATH_B, content: "bar" },
        ],
        [
          { path: PATH_A, content: "foo" },
          { path: PATH_H, content: "bar" },
        ],
      ),
    );
  });

  it("JGit RenameDetectorTest#testExactRename_MultipleIdenticalDeletes", async () => {
    await twin(
      trees(
        [
          { path: PATH_A, content: "foo" },
          { path: PATH_B, content: "foo" },
          { path: PATH_H, content: "foo" },
        ],
        [{ path: PATH_Q, content: "foo" }],
      ),
    );
  });

  it("JGit RenameDetectorTest#testExactRename_PathBreaksTie", async () => {
    await twin(
      trees(
        [
          { path: "src/com/foo/b.java", content: "foo" },
          { path: "d.txt", content: "foo" },
        ],
        [
          { path: "src/com/foo/a.java", content: "foo" },
          { path: "c.txt", content: "foo" },
          { path: "the_e_file.txt", content: "foo" },
        ],
      ),
    );
  });

  it("JGit RenameDetectorTest#testExactRename_OneDeleteManyAdds", async () => {
    await twin(
      trees(
        [{ path: "d.txt", content: "foo" }],
        [
          { path: "src/com/foo/a.java", content: "foo" },
          { path: "src/com/foo/b.java", content: "foo" },
          { path: "c.txt", content: "foo" },
        ],
      ),
    );
  });

  it("JGit RenameDetectorTest#testExactRename_UnstagedFile", async () => {
    await twin(trees([{ path: PATH_A, content: "foo" }], [{ path: PATH_B, content: "foo" }]));
  });

  // ---- inexact renames ----

  it("JGit RenameDetectorTest#testInexactRename_OnePair", async () => {
    await twin(
      trees(
        [{ path: PATH_Q, content: "foo\nbar\nbaz\nblah\n" }],
        [{ path: PATH_A, content: "foo\nbar\nbaz\nblarg\n" }],
      ),
    );
  });

  it("JGit RenameDetectorTest#testInexactRename_OneRenameTwoUnrelatedFiles", async () => {
    await twin(
      trees(
        [
          { path: PATH_Q, content: "foo\nbar\nbaz\nblah\n" },
          { path: PATH_H, content: "completely\nunrelated\ntext\n" },
        ],
        [
          { path: PATH_A, content: "foo\nbar\nbaz\nblarg\n" },
          { path: PATH_B, content: "some\nsort\nof\ntext\n" },
        ],
      ),
    );
  });

  it("JGit RenameDetectorTest#testInexactRename_LastByteDifferent", async () => {
    await twin(
      trees([{ path: PATH_Q, content: "foo\nbar\nb" }], [{ path: PATH_A, content: "foo\nbar\na" }]),
    );
  });

  it("JGit RenameDetectorTest#testInexactRename_NewlinesOnly", async () => {
    await twin(
      trees([{ path: PATH_Q, content: "\n\n\n\n" }], [{ path: PATH_A, content: "\n\n\n" }]),
    );
  });

  it("JGit RenameDetectorTest#testInexactRename_SameContentMultipleTimes", async () => {
    await twin(
      trees([{ path: PATH_Q, content: "a\na\na\n" }], [{ path: PATH_A, content: "a\na\na\na\n" }]),
    );
  });

  it("JGit RenameDetectorTest#testInexactRenames_OnePair2", async () => {
    const t = trees(
      [{ path: PATH_Q, content: "ac\nab\nab\nab\naa\na0\na1\n" }],
      [{ path: PATH_A, content: "ab\nab\nab\nac\nad\nae\n" }],
    );
    // setRenameScore(50)
    await twin(t, [["-M50%"], ["-C50%"], ["-C50%", "-C50%"], ...DETECT]);
  });

  // ---- no renames ----

  it("JGit RenameDetectorTest#testNoRenames_SingleByteFiles", async () => {
    await twin(trees([{ path: PATH_Q, content: "b" }], [{ path: PATH_A, content: "a" }]));
  });

  it("JGit RenameDetectorTest#testNoRenames_EmptyFile1", async () => {
    await twin(trees([], [{ path: PATH_A, content: "" }]));
  });

  it("JGit RenameDetectorTest#testNoRenames_EmptyFile2", async () => {
    await twin(trees([{ path: PATH_Q, content: "blah" }], [{ path: PATH_A, content: "" }]));
  });

  it("JGit RenameDetectorTest#testNoRenames_SymlinkAndFile", async () => {
    await twin(
      trees(
        [{ path: PATH_Q, content: "src/dest", mode: "120000" }],
        [{ path: PATH_A, content: "src/dest" }],
      ),
    );
  });

  it("JGit RenameDetectorTest#testNoRenames_GitlinkAndFile", async () => {
    const t = trees([], [{ path: PATH_A, content: "src/dest" }]);
    const blob = git(t.dir, ["rev-parse", `${t.b}:${PATH_A}`]);
    await twin({ ...t, a: trees([{ path: PATH_Q, id: blob, mode: "160000" }], []).a, dir: t.dir });
  });

  it("JGit RenameDetectorTest#testNoRenames_SymlinkAndFileSamePath", async () => {
    const t = trees(
      [{ path: PATH_A, content: "src/dest", mode: "120000" }],
      [{ path: PATH_A, content: "src/dest" }],
    );
    // a type change at one path: git breaks it into a deletion and an addition only with -B
    await twin(t, [...DETECT, ["-B", "-M"]]);
  });

  it("JGit RenameDetectorTest#testNoRenames_UntrackedFile", async () => {
    // the added entry names an object the repository does not have
    await twin(
      trees(
        [{ path: PATH_A, content: "foo" }],
        [{ path: PATH_B, id: "3049eb6eee7e1318f4e78e799bf33f1e54af9cbf" }],
      ),
    );
  });

  // ---- break rewrites ----

  /** JGit's break cases: src/A modified foo → bar, src/B added with foo. */
  const breakTrees = () =>
    trees(
      [{ path: PATH_A, content: "foo" }],
      [
        { path: PATH_A, content: "bar" },
        { path: PATH_B, content: "foo" },
      ],
    );

  it("JGit RenameDetectorTest#testBreakModify_BreakAll", async () => {
    // setBreakScore(101): every modification broken
    await twin(breakTrees(), [
      ["-B0%", "-M"],
      ["-B0%", "-C"],
      ["-B0%", "-C", "-C"],
    ]);
  });

  it("JGit RenameDetectorTest#testBreakModify_BreakNone", async () => {
    // setBreakScore(-1): no -B
    await twin(breakTrees());
  });

  it("JGit RenameDetectorTest#testBreakModify_BreakBelowScore", async () => {
    // setBreakScore(20): broken below similarity 20, git's -B80%
    await twin(breakTrees(), [
      ["-B80%", "-M"],
      ["-B80%", "-C"],
    ]);
  });

  it("JGit RenameDetectorTest#testBreakModify_DontBreakAboveScore", async () => {
    const t = trees(
      [{ path: PATH_A, content: "blah\nblah\nfoo" }],
      [
        { path: PATH_A, content: "blah\nblah\nbar" },
        { path: PATH_B, content: "blah\nblah\nfoo" },
      ],
    );
    await twin(t, [
      ["-B80%", "-M"],
      ["-B80%", "-C"],
    ]);
  });

  it("JGit RenameDetectorTest#testBreakModify_RejoinIfUnpaired", async () => {
    const t = trees([{ path: PATH_A, content: "foo" }], [{ path: PATH_A, content: "bar" }]);
    await twin(t, [["-B0%", "-M"], ["-B0%"], ["-B", "-M"]]);
  });

  // ---- big files, binary files ----

  it("JGit RenameDetectorTest#testExactRename_LargeFile", async () => {
    const t = trees(
      [{ path: PATH_Q, content: "blah\nblah\nfoo" }],
      [{ path: PATH_A, content: "blah\nblah\nfoo" }],
      { "core.bigFileThreshold": "10" },
    );
    await twin(t);
  });

  it("JGit RenameDetectorTest#testInexactRename_LargeFile", async () => {
    const t = trees(
      [{ path: PATH_Q, content: "bla\nblah\nfoo" }],
      [{ path: PATH_A, content: "blah\nblah\nfoo" }],
      { "core.bigFileThreshold": "10" },
    );
    await twin(t);
  });

  it("JGit RenameDetectorTest#testExactRenameForBinaryFile_isIdentified", async () => {
    await twin(
      trees(
        [{ path: PATH_Q, content: "a\nb\nc\n\0\0\0\0d\n" }],
        [{ path: PATH_A, content: "a\nb\nc\n\0\0\0\0d\n" }],
      ),
    );
  });

  it("JGit RenameDetectorTest#testInexactRenameForBinaryFile_identifiedByDefault", async () => {
    const t = trees(
      [{ path: PATH_Q, content: "a\nb\nc\n\0\0\0d\n" }],
      [{ path: PATH_A, content: "a\nb\nc\n\0\0\0\0d\n" }],
    );
    // setRenameScore(40)
    await twin(t, [["-M40%"], ["-C40%"], ...DETECT]);
  });

  // ---- options ----

  it("JGit RenameDetectorTest#testSetRenameScore_IllegalArgs", async () => {
    // JGit refuses scores below 0 and above 100; git takes what parse_rename_score reads
    const t = trees(
      [{ path: PATH_Q, content: "foo\nbar\nbaz\nblah\n" }],
      [{ path: PATH_A, content: "foo\nbar\nbaz\nblarg\n" }],
    );
    await twin(t, [["-M101%"], ["-M100%"], ["-M0%"], ["-M0"], ["-M9"], ["-M95"]]);
  });

  it("JGit RenameDetectorTest#testRenameLimit", async () => {
    const t = trees(
      [
        { path: PATH_B, content: "foo\nbar\nbaz\nblah\n" },
        { path: PATH_Q, content: "a\nb\nc\n" },
      ],
      [
        { path: PATH_A, content: "foo\nbar\nbaz\nblarg\n" },
        { path: PATH_H, content: "a\nb\nc\nd\n" },
      ],
    );
    await twin(t, [
      ["-M", "-l1"],
      ["-C", "-l1"],
      ["-M", "-l2"],
      ["-M", "-l0"],
    ]);
    // the same over one commit (diff-tree <commit>, each commit's diff against its parent)
    const parent = git(t.dir, ["commit-tree", t.a], "old\n");
    const commit = git(t.dir, ["commit-tree", t.b, "-p", parent], "new\n");
    for (const flags of [
      ["-M", "-l1"],
      ["-M", "-l2"],
    ]) {
      const args = ["diff-tree", "-r", "-z", ...flags, commit];
      const native = runNative(t.dir, env(), args);
      const ours = await runOurs(await openOurs(t.dir), args, undefined, {
        renameCountLastSpan: COUNT_LAST_SPAN,
      });
      expect({ args, status: ours.status, stdout: ours.stdout }).toEqual({
        args,
        status: native.status,
        stdout: native.stdout,
      });
    }
  });
});

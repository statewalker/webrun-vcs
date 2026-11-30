/**
 * JGit's `MergeAlgorithmTest` (org.eclipse.jgit.test/tst/org/eclipse/jgit/merge) ported as
 * twins of `git merge-file -p`. Each JGit `merge(base, ours, theirs)` call writes its three
 * texts (one line per character, JGit's `t()`, with and without a newline after the last line:
 * the class's `newlineAtEnd` theory) to files, and native `git merge-file -p -L O -L B -L T`
 * and our line merge (`mergeLines` as `git merge-file` drives xdiff: Myers,
 * `XDL_MERGE_ZEALOUS_ALNUM`, as merge-one-file calls it) merge them in each conflict style
 * (`merge`, `--diff3`, `--zdiff3`). The output must be equal byte for byte, and git's exit
 * status (the number of conflicts) equal to ours. JGit's expected texts are not used: JGit
 * only asserts the `merge` and `diff3` styles, native git decides all three.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ConflictStyle, mergeLines } from "@statewalker/vcs-utils";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

/** One JGit `merge(commonBase, ours, theirs, ...)` call's texts. */
type Merge = [base: string, ours: string, theirs: string];

interface Case {
  merges: Merge[];
  /** JGit's `Assume.assumeTrue(newlineAtEnd)` / `assumeFalse`: the theory values it runs */
  newlineAtEnd?: boolean;
}

/** JGit's `t()` of an input text: each character a line. */
function lines(text: string, newlineAtEnd: boolean): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    out += text[i];
    if (newlineAtEnd || i < text.length - 1) out += "\n";
  }
  return out;
}

const CASES: Record<string, Case> = {
  testTwoConflictingModifications: { merges: [["abcdefghij", "abZdefghij", "aZZdefghij"]] },
  testOneAgainstTwoConflictingModifications: {
    merges: [["abcdefghij", "aZZZefghij", "aZcZefghij"]],
  },
  testNoAgainstOneModification: { merges: [["abcdefghij", "abcdefghij", "aZcZefghij"]] },
  testTwoNonConflictingModifications: { merges: [["abcdefghij", "abZdefghij", "Ybcdefghij"]] },
  testTwoComplicatedModifications: { merges: [["abcdefghij", "aZZZZfZhZj", "abYdYYYYiY"]] },
  testTwoModificationsWithSharedDelete: { merges: [["ab}n}n}", "ab}n}", "Cb}n}"]] },
  testModificationsWithMiddleInsert: {
    merges: [["abcd123uvwxpq", "aBcd123123uvwxPq", "abcd123123uvwxpq"]],
  },
  testModificationsWithMiddleDelete: { merges: [["abz}z}z123q", "Abz}z123Q", "abz}z123q"]] },
  testInsertionAfterDeletion: { merges: [["abd", "ad", "abcd"]] },
  testInsertionBeforeDeletion: { merges: [["abd", "ad", "acbd"]] },
  testConflictAtStart: { merges: [["abcdefghij", "Zbcdefghij", "Ybcdefghij"]] },
  testConflictAtEnd: { merges: [["abcdefghij", "abcdefghiZ", "abcdefghiY"]] },
  testSameModification: { merges: [["abcdefghij", "abZdefghij", "abZdefghij"]] },
  testDeleteVsModify: { merges: [["abcdefghij", "abdefghij", "abZdefghij"]] },
  testInsertVsModify: { merges: [["ab", "abZ", "aXY"]] },
  testAdjacentModifications: { merges: [["abcd", "aZcd", "abYd"]] },
  testSeparateModifications: { merges: [["abcde", "aZcde", "abcYe"]] },
  testBlankLines: { merges: [["abc\nde", "aZc\nde", "abc\nYe"]] },
  testTwoSimilarModsAndOneInsert: {
    merges: [
      ["abcde", "aBcde", "aBcDde"],
      ["iACAB", "IACAB", "IAAAJCAB"],
      ["HiACAB", "HIACAB", "HIAAAJCAB"],
      ["AGADEFHiACAB", "AGADEFHIACAB", "AGADEFHIAAAJCAB"],
    ],
  },
  testTwoSimilarModsAndOneInsertAtEnd: {
    newlineAtEnd: true,
    merges: [
      ["iA", "IA", "IAAJ"],
      ["iA", "IA", "IAJ"],
      ["iA", "IA", "IAAAJ"],
    ],
  },
  testTwoSimilarModsAndOneInsertAtEndNoNewlineAtEnd: {
    newlineAtEnd: false,
    merges: [
      ["iA", "IA", "IAAJ"],
      ["iA", "IA", "IAJ"],
      ["iA", "IA", "IAAAJ"],
    ],
  },
  testEmptyTexts: {
    merges: [
      ["A", "AB", ""],
      ["A", "", "AB"],
      ["AB", "AB", ""],
      ["AB", "", "AB"],
      ["AB", "", ""],
    ],
  },
};

const STYLES: { style: ConflictStyle; args: string[] }[] = [
  { style: "merge", args: [] },
  { style: "diff3", args: ["--diff3"] },
  { style: "zdiff3", args: ["--zdiff3"] },
];

describe("JGit MergeAlgorithmTest: every method is ported", () => {
  it("covers the class", () => {
    // MergeAlgorithmTest's 22 @Test methods
    expect(Object.keys(CASES).length).toBe(22);
  });
});

describeGit("JGit MergeAlgorithmTest twins (git merge-file -p)", () => {
  let root = "";
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "jgit-merge-algorithm-"));
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  let n = 0;
  for (const [method, c] of Object.entries(CASES)) {
    it(`JGit MergeAlgorithmTest#${method}`, () => {
      const env = nativeGitEnv(join(root, "home"));
      for (const newlineAtEnd of c.newlineAtEnd === undefined ? [false, true] : [c.newlineAtEnd]) {
        for (const [base, ours, theirs] of c.merges) {
          const dir = join(root, `m${n++}`);
          mkdirSync(dir, { recursive: true });
          const texts = { base, ours, theirs };
          const bytes: Record<string, Uint8Array> = {};
          for (const [name, text] of Object.entries(texts)) {
            bytes[name] = new TextEncoder().encode(lines(text, newlineAtEnd));
            writeFileSync(join(dir, name), bytes[name] as Uint8Array);
          }
          for (const { style, args } of STYLES) {
            const label = `${method} ${JSON.stringify([base, ours, theirs])} newlineAtEnd=${newlineAtEnd} ${style}`;
            const r = spawnSync(
              "git",
              [
                "merge-file",
                "-p",
                ...args,
                "-L",
                "O",
                "-L",
                "B",
                "-L",
                "T",
                "ours",
                "base",
                "theirs",
              ],
              { cwd: dir, env },
            );
            const native = { status: r.status, stdout: r.stdout.toString("latin1") };
            const merged = mergeLines(
              bytes.base as Uint8Array,
              bytes.ours as Uint8Array,
              bytes.theirs as Uint8Array,
              {
                oursLabel: "O",
                baseLabel: "B",
                theirsLabel: "T",
                style,
                algorithm: "myers",
                level: "zealous-alnum",
              },
            );
            const result = {
              status: Math.min(merged.conflicts, 127),
              stdout: Buffer.from(merged.content).toString("latin1"),
            };
            expect(result, label).toEqual(native);
          }
        }
      }
    });
  }
});

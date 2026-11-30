/**
 * JGit's `ConfigTest` (org.eclipse.jgit.test/tst/org/eclipse/jgit/lib/ConfigTest.java) ported as
 * twins of `git config -f <file>`: each JGit method's config text is written to `cfg` in two
 * twin repositories, and the `git config` steps that ask what JGit's assertions ask (`--get`,
 * `--get-all`, `--list`, `--bool`, `--int`, `--path`, `--includes`, writes) run in native git
 * and in ours (`ConfigCommand`). Exit status, stdout, stderr and the bytes of `cfg` must be
 * equal after every step. JGit only supplies the inputs: native git decides every result, so a
 * case keeps JGit's input even where git reads it differently (an `[include]` without a path
 * is no error to git, `~/` and relative include paths are followed).
 *
 * Run with the system git (2.43) and with a 2.5x first on `PATH` (CI's); ours takes the
 * version's compatibility from `git --version`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitFilesBackend, openGitLinkedWorktrees } from "@statewalker/vcs-store-files";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { type ConfigCommand, Git } from "../src/index.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { gitAtLeast } from "./native-git-working-copy.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

/** A non-ASCII whitespace character (JGit's `WS`: U+2002 EN QUAD). */
const WS = " ";

/** One `git config -f cfg <args>` run; `text` replaces `cfg` in both twins first. */
interface Step {
  args: string[];
  text?: string;
}

interface Case {
  /** `cfg` before the first step (absent when undefined) */
  cfg?: string;
  /** Other files written into both twins (`{dir}` is the twin's directory) */
  files?: Record<string, string>;
  steps: (string[] | Step)[];
}

/** Steps reading one value as a string and as a boolean. */
const getBool = (key: string): string[][] => [
  ["--get", key],
  ["--bool", "--get", key],
];

/** JGit's `parseEscapedValue`: `[foo]\nbar=<value>`, read back. */
const escapedValue = (value: string): Step[] => [
  { text: `[foo]\nbar=${value}`, args: ["--get", "foo.bar"] },
  { args: ["--list"] },
];

/** JGit's `parseEscapedSubsection`: `[foo <subsection>]\nbar = value`, listed. */
const escapedSubsection = (subsection: string): Step[] => [
  { text: `[foo ${subsection}]\nbar = value`, args: ["--list"] },
  { args: ["--get-regexp", "^foo\\."] },
];

/** JGit's `assertValueRoundTrip`: the value written by `git config`, the file, the read. */
const roundTrip = (value: string): Step[] => [
  { text: "", args: ["foo.bar", value] },
  { args: ["--get", "foo.bar"] },
];

/** JGit's `assertSubsectionRoundTrip` as a write of `foo.<subsection>.bar`. */
const subsectionRoundTrip = (subsection: string): Step[] => [
  { text: "", args: [`foo.${subsection}.bar`, "value"] },
  { args: ["--list"] },
];

/** JGit's `createAllTypesSampleContent`. */
function allTypes(
  name: string,
  fileMode: boolean,
  cache: number,
  packed: number,
  expire: number,
  autocrlf: string,
  fetch: string,
): string {
  return (
    `[user]\nname=${name}\n[core]\nfileMode=${fileMode}\ndeltaBaseCacheLimit=${cache}\n` +
    `packedGitLimit=${packed}\nrepositoryCacheExpireAfter=${expire}\nautocrlf=${autocrlf}\n` +
    `[remote "origin"]\nfetch=${fetch}\n`
  );
}

const REFS_ORIGIN = "+refs/heads/*:refs/remotes/origin/*";
const REFS_UPSTREAM = "+refs/heads/*:refs/remotes/upstream/*";
const REFS_BACKUP = "+refs/heads/*:refs/remotes/backup/*";

/** JGit's `createAllTypesIncludedContent`. */
const INCLUDED = allTypes("Alice Muller", true, 10, 20, 30, "TRUE", REFS_UPSTREAM);
const SAMPLE = allTypes("Alice Parker", false, 11, 21, 31, "FALSE", REFS_ORIGIN);

/** JGit's `setAllValuesNew`, then what its assertions read (with and without includes). */
const SET_ALL_NEW: string[][] = [
  ["user.name", "Alice Bauer"],
  ["--bool", "core.fileMode", "false"],
  ["--int", "core.deltaBaseCacheLimit", "12"],
  ["--int", "core.packedGitLimit", "22"],
  ["--int", "core.repositoryCacheExpireAfter", "32"],
  ["core.autocrlf", "false"],
  ["remote.origin.fetch", REFS_BACKUP],
  ["--list"],
  ["--list", "--includes"],
  ["--includes", "--get", "user.name"],
  ["--includes", "--bool", "--get", "core.fileMode"],
  ["--includes", "--int", "--get", "core.deltaBaseCacheLimit"],
  ["--includes", "--get-all", "remote.origin.fetch"],
];

const INCLUDE_FILES = { included: INCLUDED };

/** `[branch "keep"]...` of testRemoveBranchSection and testUnsetBranchSection. */
const BRANCHES =
  '[branch "keep"]\n' +
  "  merge = master.branch.to.keep.in.the.file\n" +
  "\n" +
  '[branch "remove"]\n' +
  "  merge = this.will.get.deleted\n" +
  "  remote = origin-for-some-long-gone-place\n" +
  "\n" +
  "\n" +
  "[core-section-not-to-remove-in-test]\n" +
  "  packedGitLimit = 14\n" +
  "\n" +
  "[other]\n" +
  "  foo = bar\n";

const TEMPLATE_FILES = { "testCommitTemplate-": "content of the template" };

/** JGit's `assertReadLong`: `[s]\na = <value>` read as an integer. */
const readLong = (value: string): Step => ({ text: `[s]\na = ${value}\n`, args: ["--int", "s.a"] });

const CASES: Record<string, Case> = {
  test001_ReadBareKey: { cfg: "[foo]\nbar\n", steps: [...getBool("foo.bar"), ["--list"]] },
  test002_ReadWithSubsection: {
    cfg: '[foo "zip"]\nbar\n[foo "zap"]\nbar=false\nn=3\n',
    steps: [
      ...getBool("foo.zip.bar"),
      ...getBool("foo.zap.bar"),
      ["--int", "foo.zap.n"],
      ["--int", "foo.zap.m"],
    ],
  },
  test003_PutRemote: {
    steps: [
      ["sec.ext.name", "value"],
      ["sec.ext.name2", "value2"],
    ],
  },
  test004_PutGetSimple: {
    steps: [
      ["my.somename", "false"],
      ["--get", "my.somename"],
    ],
  },
  test005_PutGetStringList: {
    steps: [
      ["--add", "my.somename", "value1"],
      ["--add", "my.somename", "value2"],
      ["--get-all", "my.somename"],
    ],
  },
  test006_readCaseInsensitive: { cfg: "[Foo]\nBar\n", steps: [...getBool("foo.bar"), ["--list"]] },
  testReadUserConfigWithInvalidCharactersStripped: {
    steps: [
      ["user.name", "foo<bar"],
      ["user.email", "baz>\nqux@example.com"],
      ["--get", "user.name"],
      ["--get", "user.email"],
    ],
  },
  testReadBoolean_TrueFalse1: {
    cfg: "[s]\na = true\nb = false\n",
    steps: [...getBool("s.a"), ...getBool("s.b")],
  },
  testReadBoolean_TrueFalse2: {
    cfg: "[s]\na = TrUe\nb = fAlSe\n",
    steps: [...getBool("s.a"), ...getBool("s.b")],
  },
  testReadBoolean_YesNo1: {
    cfg: "[s]\na = yes\nb = no\n",
    steps: [...getBool("s.a"), ...getBool("s.b")],
  },
  testReadBoolean_YesNo2: {
    cfg: "[s]\na = yEs\nb = NO\n",
    steps: [...getBool("s.a"), ...getBool("s.b")],
  },
  testReadBoolean_OnOff1: {
    cfg: "[s]\na = on\nb = off\n",
    steps: [...getBool("s.a"), ...getBool("s.b")],
  },
  testReadBoolean_OnOff2: {
    cfg: "[s]\na = ON\nb = OFF\n",
    steps: [...getBool("s.a"), ...getBool("s.b")],
  },
  testGetEnum: {
    cfg: "[s]\na = ON\nb = input\nc = true\nd = off\n",
    steps: [
      ...getBool("s.a"),
      ...getBool("s.b"),
      ...getBool("s.c"),
      ...getBool("s.d"),
      { text: '[s "b"]\n\tc = one two\n', args: ["--get", "s.b.c"] },
      { text: '[s "b"]\n\tc = one-two\n', args: ["--get", "s.b.c"] },
    ],
  },
  testGetInvalidEnum: {
    cfg: "[a]\n\tb = invalid\n",
    steps: [...getBool("a.b"), { text: '[a "b"]\n\tc = invalid\n', args: ["--bool", "a.b.c"] }],
  },
  testSetEnum: { steps: [["s.b.c", "one two"]] },
  testGetFastForwardMergeoptions: {
    steps: [
      { text: "", args: ["--get", "branch.side.mergeoptions"] },
      { text: '[branch "side"]\n\tmergeoptions = --ff-only\n', args: ["branch.side.mergeoptions"] },
      { text: '[branch "side"]\n\tmergeoptions = --ff\n', args: ["branch.side.mergeoptions"] },
      { text: '[branch "side"]\n\tmergeoptions = --no-ff\n', args: ["branch.side.mergeoptions"] },
    ],
  },
  testSetFastForwardMergeoptions: {
    steps: [
      ["branch.side.mergeoptions", "--ff"],
      ["branch.side.mergeoptions", "--ff-only"],
      ["branch.side.mergeoptions", "--no-ff"],
    ],
  },
  testGetFastForwardMerge: {
    steps: [
      { text: "", args: ["--get", "merge.ff"] },
      { text: "[merge]\n\tff = only\n", args: ["--get", "merge.ff"] },
      { args: ["--bool", "merge.ff"] },
      { args: ["--bool-or-str", "merge.ff"] },
      { text: "[merge]\n\tff = true\n", args: ["--bool-or-str", "merge.ff"] },
      { text: "[merge]\n\tff = false\n", args: ["--bool-or-str", "merge.ff"] },
    ],
  },
  testCombinedMergeOptions: {
    steps: [
      { text: "", args: ["--list"] },
      {
        text: '[merge]\n\tff = false\n[branch "side"]\n\tmergeoptions = --ff-only\n',
        args: ["--list"],
      },
      {
        text: '[merge]\n\tff = only\n[branch "side"]\n\tmergeoptions = --squash\n',
        args: ["--list"],
      },
      {
        text: '[merge]\n\tff = false\n[branch "side"]\n\tmergeoptions = --ff-only --no-commit\n',
        args: ["--get-regexp", "merge"],
      },
    ],
  },
  testSetFastForwardMerge: {
    steps: [
      ["merge.ff", "true"],
      ["merge.ff", "only"],
      ["merge.ff", "false"],
    ],
  },
  testReadLong: {
    steps: [
      readLong("1"),
      readLong("-1"),
      readLong("-9223372036854775808"),
      readLong("9223372036854775807"),
      readLong("4g"),
      readLong("3 m"),
      readLong("8 k"),
      readLong("1.5g"),
      // the same bounds on the way in (normalize_value)
      { text: "", args: ["--int", "s.a", "-9223372036854775808"] },
      { args: ["--int", "s.a", "-9223372036854775807"] },
    ],
  },
  testBooleanWithNoValue: {
    cfg: "[my]\n\tempty\n",
    steps: [...getBool("my.empty"), ["--get-all", "my.empty"], ["--list"]],
  },
  testRemoveBranchSection: {
    cfg: BRANCHES,
    steps: [
      ["--remove-section", "branch.does.not.exist"],
      ["--remove-section", "branch.remove"],
    ],
  },
  testUnsetBranchSection: {
    cfg: BRANCHES,
    steps: [
      ["--unset-all", "branch.does.not.exist.merge"],
      ["--unset-all", "branch.remove.merge"],
      ["--unset-all", "branch.remove.remote"],
    ],
  },
  testUnsetSingleSection: {
    cfg:
      '[branch "keep"]\n' +
      "  merge = master.branch.to.keep.in.the.file\n" +
      "\n" +
      "[single]\n" +
      "  merge = this.will.get.deleted\n" +
      "  remote = origin-for-some-long-gone-place\n" +
      "\n" +
      "[core-section-not-to-remove-in-test]\n" +
      "  packedGitLimit = 14\n",
    steps: [
      ["--unset-all", "single.merge"],
      ["--unset-all", "single.remote"],
    ],
  },
  test008_readSectionNames: {
    cfg: "[a]\n [B]\n",
    steps: [["--list"], ["b.x", "1"], ["a.y", "2"], ["--list"]],
  },
  test009_readNamesInSection: {
    cfg: "[core]\nrepositoryFormatVersion = 0\nfilemode = false\nlogAllRefUpdates = true\n",
    steps: [
      ["--list", "--name-only"],
      ["--get-regexp", "--name-only", "^core\\."],
      ["--get", "core.repositoryformatversion"],
    ],
  },
  test_ReadNamesInSectionRecursive: {
    files: { base: "[core]\nlogAllRefUpdates = true\n" },
    cfg: "[include]\n\tpath = base\n[core]\nrepositoryFormatVersion = 0\nfilemode = false\n",
    steps: [
      ["--list", "--name-only"],
      ["--includes", "--list", "--name-only"],
      ["--includes", "--get-regexp", "--name-only", "^core\\."],
    ],
  },
  test010_readNamesInSubSection: {
    cfg: '[a "sub1"]\nx = 0\ny = false\nz = true\n[a "sub2"]\na=0\nb=1\n',
    steps: [
      ["--get-regexp", "--name-only", "^a\\.sub1\\."],
      ["--get-regexp", "--name-only", "^a\\.sub2\\."],
    ],
  },
  readNamesInSubSectionRecursive: {
    files: { base: '[a "sub1"]\nx = 0\ny = false\n[a "sub2"]\nA=0\n' },
    cfg: '[include]\n\tpath = base\n[a "sub1"]\nz = true\n[a "sub2"]\nB=1\n',
    steps: [
      ["--includes", "--get-regexp", "--name-only", "^a\\.sub1\\."],
      ["--includes", "--get-regexp", "--name-only", "^a\\.sub2\\."],
      ["--get-regexp", "--name-only", "^a\\.sub2\\."],
    ],
  },
  testNoFinalNewline: {
    cfg: "[a]\nx = 0\ny = 1",
    steps: [
      ["--get", "a.x"],
      ["--get", "a.y"],
      ["a.z", "2"],
    ],
  },
  testExplicitlySetEmptyString: {
    steps: [
      ["a.x", "0"],
      ["a.y", ""],
      ["--get", "a.x"],
      ["--int", "a.x"],
      ["--get", "a.y"],
      ["--get-all", "a.y"],
      ["--int", "a.y"],
      ["--get", "a.z"],
      ["--get-all", "a.z"],
    ],
  },
  testParsedEmptyString: {
    cfg: "[a]\nx = 0\ny =\n",
    steps: [
      ["--get", "a.x"],
      ["--int", "a.x"],
      ["--get", "a.y"],
      ["--get-all", "a.y"],
      ["--int", "a.y"],
      ["--bool", "a.y"],
      ["--get", "a.z"],
    ],
  },
  testSetStringListWithEmptyValue: {
    steps: [
      ["--add", "a.x", ""],
      ["--get-all", "a.x"],
    ],
  },
  testEmptyValueAtEof: {
    steps: [
      { text: "[a]\nx =", args: ["--get", "a.x"] },
      { args: ["--get-all", "a.x"] },
      { text: "[a]\nx =\n", args: ["--get", "a.x"] },
      { args: ["--get-all", "a.x"] },
    ],
  },
  testReadMultipleValuesForName: {
    cfg: "[foo]\nbar=false\nbar=true\n",
    steps: [...getBool("foo.bar"), ["--get-all", "foo.bar"]],
  },
  testIncludeInvalidName: {
    cfg: "[include]\nbar\n",
    steps: [["--list"], ["--includes", "--list"]],
  },
  testIncludeNoValue: {
    cfg: "[include]\npath\n",
    steps: [["--list"], ["--includes", "--list"]],
  },
  testIncludeEmptyValue: {
    cfg: "[include]\npath=\n",
    steps: [["--list"], ["--includes", "--list"]],
  },
  testIncludeValuePathNotFound: {
    cfg: "[include]\npath=/not/found\n",
    steps: [
      ["--includes", "--list"],
      ["--includes", "--get", "include.path"],
    ],
  },
  testIncludeValuePathWithTilde: {
    files: { "home/someFile": "[foo]\nbar=true\n" },
    cfg: "[include]\npath=~/someFile\n",
    steps: [["--list"], ["--includes", "--list"], ["--includes", "--path", "include.path"]],
  },
  testIncludeValuePathRelative: {
    files: { someRelativeFile: "[foo]\nbar=true\n" },
    cfg: "[include]\npath=someRelativeFile\n",
    steps: [["--list"], ["--includes", "--list"]],
  },
  testIncludeTooManyRecursions: {
    cfg: "[include]\npath={dir}/cfg\n",
    steps: [["--list"], ["--includes", "--list"]],
  },
  testIncludeIsNoop: {
    files: { config: "[foo]\nbar=true\n" },
    cfg: "[include]\npath={dir}/config\n",
    steps: [
      ["--bool", "foo.bar"],
      ["--includes", "--bool", "foo.bar"],
    ],
  },
  testIncludeCaseInsensitiveSection: {
    files: { included: "[foo]\nbar=true\n" },
    cfg: "[Include]\npath={dir}/included\n",
    steps: [["--includes", "--bool", "foo.bar"]],
  },
  testIncludeCaseInsensitiveKey: {
    files: { included: "[foo]\nbar=true\n" },
    cfg: "[include]\nPath={dir}/included\n",
    steps: [["--includes", "--bool", "foo.bar"]],
  },
  testIncludeExceptionContainsLine: {
    cfg: "[include]\npath=\n",
    steps: [
      ["--includes", "--get", "include.path"],
      ["--includes", "--path", "include.path"],
    ],
  },
  testIncludeExceptionContainsFile: {
    files: { included: "[include]\npath=\n" },
    cfg: "[include]\npath={dir}/included\n",
    steps: [
      ["--includes", "--list"],
      ["--includes", "--list", "--show-origin"],
    ],
  },
  testIncludeSetValueMustNotTouchIncludedLines1: {
    files: INCLUDE_FILES,
    cfg: `${SAMPLE}\n[include]\npath={dir}/included`,
    steps: SET_ALL_NEW,
  },
  testIncludeSetValueMustNotTouchIncludedLines2: {
    files: INCLUDE_FILES,
    cfg: `[include]\npath={dir}/included\n${SAMPLE}`,
    steps: SET_ALL_NEW,
  },
  testIncludeSetValueOnFileWithJustContainsInclude: {
    files: INCLUDE_FILES,
    cfg: "[include]\npath={dir}/included",
    steps: SET_ALL_NEW,
  },
  testIncludeSetValueOnFileWithJustEmptySection1: {
    files: INCLUDE_FILES,
    cfg: "[user]\n[include]\npath={dir}/included",
    steps: SET_ALL_NEW,
  },
  testIncludeSetValueOnFileWithJustEmptySection2: {
    files: INCLUDE_FILES,
    cfg: "[include]\npath={dir}/included\n[user]",
    steps: SET_ALL_NEW,
  },
  testIncludeSetValueOnFileWithJustExistingSection1: {
    files: INCLUDE_FILES,
    cfg: "[user]\nemail=alice@home\n[include]\npath={dir}/included",
    steps: SET_ALL_NEW,
  },
  testIncludeSetValueOnFileWithJustExistingSection2: {
    files: INCLUDE_FILES,
    cfg: "[include]\npath={dir}/included\n[user]\nemail=alice@home\n",
    steps: SET_ALL_NEW,
  },
  testIncludeUnsetSectionMustNotTouchIncludedLines: {
    files: { included: `[remote "origin"]\nfetch=${REFS_UPSTREAM}` },
    cfg: `[include]\npath={dir}/included\n[remote "origin"]\nfetch=${REFS_ORIGIN}`,
    steps: [
      ["--includes", "--get-all", "remote.origin.fetch"],
      ["--remove-section", "remote.origin"],
      ["--includes", "--get-all", "remote.origin.fetch"],
    ],
  },
  testTimeUnitInvalid: {
    steps: [
      { text: "[a]\na=test\n", args: ["--expiry-date", "a.a"] },
      { text: "[a]\na=1 monttthhh\n", args: ["--expiry-date", "a.a"] },
    ],
  },
  testTimeUnitInvalidWithSection: {
    cfg: '[a "b"]\na=1 monttthhh\n',
    steps: [["--expiry-date", "a.b.a"]],
  },
  testEscapeSpacesOnly: { steps: [...roundTrip(""), ...roundTrip(" "), ...roundTrip("  ")] },
  testEscapeLeadingSpace: { steps: [...roundTrip("x"), ...roundTrip(" x"), ...roundTrip("  x")] },
  testEscapeTrailingSpace: { steps: [...roundTrip("x"), ...roundTrip("x  "), ...roundTrip("x ")] },
  testEscapeLeadingAndTrailingSpace: {
    steps: [...roundTrip(" x "), ...roundTrip("  x "), ...roundTrip(" x  "), ...roundTrip("  x  ")],
  },
  testNoEscapeInternalSpaces: {
    steps: [
      ...roundTrip("x y"),
      ...roundTrip("x  y"),
      ...roundTrip("x  y   z"),
      ...roundTrip(`x ${WS} y`),
    ],
  },
  testNoEscapeSpecialCharacters: {
    steps: [
      ...roundTrip("x\\y"),
      ...roundTrip('x"y'),
      ...roundTrip("x\ny"),
      ...roundTrip("x\ty"),
      ...roundTrip("x\by"),
    ],
  },
  testParseLiteralBackspace: { steps: escapedValue("x\by") },
  testEscapeCommentCharacters: { steps: [...roundTrip("x#y"), ...roundTrip("x;y")] },
  testEscapeSubsectionInvalidCharacters: { steps: subsectionRoundTrip("x\ny") },
  testParseMultipleQuotedRegions: { steps: escapedValue('b" a"" z; \\n"') },
  testParseComments: {
    steps: [
      "baz; comment",
      "baz# comment",
      "baz ; comment",
      "baz # comment",
      `baz ${WS} ; comment`,
      `baz ${WS} # comment`,
      '"baz "; comment',
      '"baz "# comment',
      '"baz " ; comment',
      '"baz " # comment',
    ].flatMap(escapedValue),
  },
  testEscapeSubsection: {
    steps: ["", "x", " x", "x ", " x ", "x y", "x  y", "x\\y", 'x"y', "x\by", "x\ty"].flatMap(
      subsectionRoundTrip,
    ),
  },
  testParseInvalidValues: {
    steps: ['x"\n"y', "x\\", "x\\q"].flatMap(escapedValue),
  },
  testParseInvalidSubsections: { steps: escapedSubsection('"x\ny"') },
  testDropBackslashFromInvalidEscapeSequenceInSubsectionName: {
    steps: ['"x\\0"', '"x\\q"', '"x\\b"', '"x\\n"', '"x\\t"'].flatMap(escapedSubsection),
  },
  testInvalidGroupHeader: {
    cfg: '[foo "bar" ]\nfoo=bar\n',
    steps: [["--list"], ["--get", "foo.bar.foo"]],
  },
  testCrLf: { steps: escapedValue("true\r\n") },
  testLfContinuation: { steps: escapedValue("tr\\\nue") },
  testCrCharContinuation: { steps: escapedValue("tr\\\rue") },
  testCrEOFContinuation: { steps: escapedValue("tr\\\r") },
  testCrLfContinuation: { steps: escapedValue("tr\\\r\nue") },
  testWhitespaceContinuation: {
    steps: [...escapedValue("tr \\\n  ue"), ...escapedValue("tr \\\r\n  ue")],
  },
  testCommitTemplateEmptyConfig: {
    steps: [
      ["--get", "commit.template"],
      ["--path", "commit.template"],
    ],
  },
  testCommitTemplateConfig: {
    files: TEMPLATE_FILES,
    cfg: "[commit]\n\ttemplate = {dir}/testCommitTemplate-\n",
    steps: [
      ["--get", "commit.template"],
      ["--path", "commit.template"],
      ["--get", "i18n.commitEncoding"],
    ],
  },
  testCommitTemplateConfigRelativePath: {
    files: TEMPLATE_FILES,
    cfg: "[commit]\n\ttemplate = ../testCommitTemplate-\n",
    steps: [
      ["--get", "commit.template"],
      ["--path", "commit.template"],
      ["--get", "i18n.commitEncoding"],
    ],
  },
  testCommitTemplateEncoding: {
    files: TEMPLATE_FILES,
    cfg: "[i18n]\n\tcommitEncoding = utf-8\n[commit]\n\ttemplate = {dir}/testCommitTemplate-\n",
    steps: [
      ["--path", "commit.template"],
      ["--get", "i18n.commitEncoding"],
    ],
  },
  testCommitTemplateWithInvalidEncoding: {
    files: TEMPLATE_FILES,
    cfg: "[i18n]\n\tcommitEncoding = invalidEcoding\n[commit]\n\ttemplate = {dir}/testCommitTemplate-\n",
    steps: [
      ["--path", "commit.template"],
      ["--get", "i18n.commitEncoding"],
    ],
  },
  testCommitTemplateWithInvalidPath: {
    cfg: "[commit]\n\ttemplate = ~/nonExistingTemplate\n",
    steps: [
      ["--get", "commit.template"],
      ["--path", "commit.template"],
    ],
  },
  testCoreCommitGraphConfig: {
    steps: [
      ["--bool", "core.commitGraph"],
      ["--bool", "core.commitGraph", "true"],
      ["--bool", "core.commitGraph"],
      ["--bool", "core.commitGraph", "false"],
      ["--bool", "core.commitGraph"],
    ],
  },
  testGetNoDefaultBoolean: {
    steps: [
      ["--bool", "foo.bar"],
      ["--bool", "foo.bar.baz"],
    ],
  },
  testGetNoDefaultEnum: { steps: [["--get", "foo.bar.baz"]] },
  testGetNoDefaultInt: {
    steps: [
      ["--int", "foo.bar"],
      ["--int", "foo.bar.baz"],
    ],
  },
  testGetNoDefaultIntInRange: {
    steps: [
      ["--int", "foo.bar"],
      ["--int", "foo.bar.baz"],
    ],
  },
  testGetNoDefaultLong: {
    steps: [
      ["--int", "foo.bar"],
      ["--int", "foo.bar.baz"],
    ],
  },
  testGetNoDefaultTimeUnit: { steps: [["--expiry-date", "foo.bar.baz"]] },
};

/** JGit methods with no `git config` counterpart, and why. */
const NOT_PORTABLE: Record<string, string> = {
  test007_readUserConfig:
    "JGit's UserConfig resolves identities from MockSystemReader properties; git's ident.c " +
    "order is twinned by the commit-identity twins (resolveAuthorIdent), not by git config",
  testTimeUnit:
    "git has no duration-typed config: getTimeUnit is JGit's; git's nearest, --expiry-date, " +
    "reads these values as dates relative to now (no stable expected output)",
  testTimeUnitDefaultValue:
    "a default for a missing or blank duration is JGit's getTimeUnit API; git config has no " +
    "defaulted duration read (--expiry-date of a blank value is now)",
  testTimeUnitNegative:
    "--expiry-date reads -1 as a timestamp relative to now; JGit's negative-duration check " +
    "has no git counterpart",
  testEscapeValueInvalidCharacters: "the value holds a NUL, which no git config argument can carry",
};

const JGIT_METHODS = [...Object.keys(CASES), ...Object.keys(NOT_PORTABLE)];

/** Our command for `git config <args>` (the legacy syntax only). */
function configure(git: Git, args: string[], compatibility: "2.43" | "2.56"): ConfigCommand {
  const command = git.config().setCompatibility(compatibility).setLegacySyntax(true);
  command.setDumbTerminal(true);
  let action: string | undefined;
  const pos: string[] = [];
  const rest = [...args];
  const types: Record<string, string> = {
    "--bool": "bool",
    "--int": "int",
    "--bool-or-int": "bool-or-int",
    "--bool-or-str": "bool-or-str",
    "--path": "path",
    "--expiry-date": "expiry-date",
  };
  while (rest.length > 0) {
    const a = rest.shift() as string;
    // git config stops at the first non-option (PARSE_OPT_STOP_AT_NON_OPTION)
    if (pos.length > 0 || !a.startsWith("-")) pos.push(a);
    else if (a === "-f") command.setFile(rest.shift());
    else if (a in types) command.setType(types[a]);
    else if (a === "--show-origin") command.setShowOrigin(true);
    else if (a === "--name-only") command.setNameOnly(true);
    else if (a === "--includes") command.setIncludes(true);
    else if (a === "--unset-all" || a === "--get-all") {
      command.setAll(true);
      action = a;
    } else action = a;
  }
  // the legacy syntax infers the action from the argument count
  if (action === undefined) action = pos.length === 1 ? "--get" : "set";
  const [first = "", second] = pos;
  switch (action) {
    case "--list":
      return command.list();
    case "--get":
    case "--get-all":
      return command.get(first);
    case "--get-regexp":
      return command.getRegexp(first);
    case "set":
      return command.set(first, second ?? "");
    case "--add":
      return command.add(first, second ?? "");
    case "--unset-all":
      return command.unset(first);
    case "--remove-section":
      return command.removeSection(first);
    default:
      throw new Error(`unmapped git config action ${action}`);
  }
}

/**
 * The "now" `--expiry-date` steps read, in seconds, pinned on both sides: native git through
 * `GIT_TEST_DATE_NOW` (date.c's `get_time`), ours through a fake `Date` (statewalker/webrun-vcs#772).
 */
const EXPIRY_NOW = 1_700_000_000;

/** One twin's environment: no command-line config, its own HOME and global file. */
function envOf(dir: string): Record<string, string> {
  const e: Record<string, string> = {
    ...nativeGitEnv(join(dir, "home")),
    GIT_CONFIG_GLOBAL: join(dir, "global"),
  };
  for (const k of Object.keys(e))
    if (k.startsWith("GIT_CONFIG_KEY_") || k.startsWith("GIT_CONFIG_VALUE_")) delete e[k];
  delete e.GIT_CONFIG_COUNT;
  return e;
}

async function openOurs(dir: string, env: Record<string, string>): Promise<Git> {
  const files = createNodeFilesApi({ rootDir: dir });
  const environment = createNodeGitHostEnvironment({ env });
  const { history } = await createGitFilesBackend({ files, gitDir: ".git", environment });
  const worktrees = await openGitLinkedWorktrees({ files, gitDir: ".git", history, environment });
  return Git.fromWorkingCopy(await worktrees.openCurrent());
}

/** The twin's `cfg` as latin-1 text (null when absent). */
function cfgOf(dir: string): string | null {
  try {
    return readFileSync(join(dir, "cfg")).toString("latin1");
  } catch {
    return null;
  }
}

describe("JGit ConfigTest: every method is ported or listed as not portable", () => {
  it("covers the class", () => {
    // ConfigTest's 99 @Test methods
    expect(JGIT_METHODS.length).toBe(99);
    expect(new Set(JGIT_METHODS).size).toBe(JGIT_METHODS.length);
  });
});

describeGit("JGit ConfigTest twins (git config -f)", () => {
  let root = "";
  let version = "";
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "jgit-config-native-"));
    version = execFileSync("git", ["--version"], { encoding: "utf8" });
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  let n = 0;
  for (const [method, c] of Object.entries(CASES)) {
    it(`JGit ConfigTest#${method}`, async () => {
      const compatibility = gitAtLeast(version, 2, 45) ? "2.56" : "2.43";
      const base = join(root, `c${n++}`);
      const twins = { native: join(base, "native"), ours: join(base, "ours") };
      for (const dir of Object.values(twins)) {
        mkdirSync(join(dir, "home"), { recursive: true });
        execFileSync("git", ["init", "-q", "-b", "main", "."], { cwd: dir, env: envOf(dir) });
        const files = { ...c.files, ...(c.cfg !== undefined ? { cfg: c.cfg } : {}) };
        for (const [path, content] of Object.entries(files)) {
          writeFileSync(join(dir, path), content.replaceAll("{dir}", dir), "utf8");
        }
      }
      for (const raw of c.steps) {
        const step: Step = Array.isArray(raw) ? { args: raw } : raw;
        const label = `git config -f cfg ${JSON.stringify(step.args)}`;
        const outcome: Record<string, unknown> = {};
        for (const [name, dir] of Object.entries(twins)) {
          if (step.text !== undefined) writeFileSync(join(dir, "cfg"), step.text, "utf8");
          const pinNow = step.args.includes("--expiry-date");
          const env = pinNow
            ? { ...envOf(dir), GIT_TEST_DATE_NOW: String(EXPIRY_NOW) }
            : envOf(dir);
          const argv = ["-f", "cfg", ...step.args];
          const normalize = (text: string) =>
            text.replaceAll(dir, "<dir>").replace(/usage: git config[\s\S]*$/, "");
          if (name === "native") {
            const r = spawnSync("git", ["config", ...argv], { cwd: dir, env });
            outcome[name] = {
              exitCode: r.status,
              stdout: normalize(r.stdout.toString("latin1")),
              stderr: normalize(r.stderr.toString("latin1")),
              cfg: cfgOf(dir)?.replaceAll(dir, "<dir>"),
            };
          } else {
            const git = await openOurs(dir, env);
            if (pinNow) vi.useFakeTimers({ toFake: ["Date"], now: EXPIRY_NOW * 1000 });
            let result: Awaited<ReturnType<ConfigCommand["call"]>>;
            try {
              result = await configure(git, argv, compatibility).call();
            } finally {
              vi.useRealTimers();
            }
            outcome[name] = {
              exitCode: result.exitCode,
              stdout: normalize(Buffer.from(result.stdout, "utf8").toString("latin1")),
              stderr: normalize(Buffer.from(result.stderr, "utf8").toString("latin1")),
              cfg: cfgOf(dir)?.replaceAll(dir, "<dir>"),
            };
          }
        }
        expect(outcome.ours, `${method}: ${label}`).toEqual(outcome.native);
      }
    });
  }
});

/**
 * JGit's `RefDirectoryTest` (org.eclipse.jgit.test/tst/org/eclipse/jgit/internal/storage/
 * file/RefDirectoryTest.java at JGit 6c454443717799c824e01893aea85d38465a36ac) as native
 * twins of our files ref store.
 *
 * JGit gives the inputs only: each scenario's loose refs, packed-refs, symbolic, dangling and
 * garbage refs are written on disk as the JGit test writes them, in a repository native git
 * made (its commits A and B, annotated tags v1_0 and v2_0). Ours (one store, kept across a
 * scenario's steps, so a change on disk after a read must show in the next) and native git
 * then read the same directory, and every reading is compared: all refs and those under a
 * prefix (`for-each-ref`, HEAD through `symbolic-ref`/`rev-parse`), exact names (`rev-parse
 * --verify` of the full name, `symbolic-ref` for symbolic ones), the peeled values packed-refs
 * gives (`%(*objectname)`), and short names and `^{}` through our `revParse()` against native
 * `rev-parse`. Scenarios that write (pack-refs, locks) run in twins and compare packed-refs
 * bytes, the `refs/` tree and the refs.
 *
 * Where JGit and git disagree (native git decides):
 * - a loose ref whose id is followed by other text on its line (`<id>012345 . junk`) is a
 *   broken ref to git (`parse_loose_ref_contents` wants the end of line or whitespace);
 *   JGit reads the id (testFindRef_AnyHeadWithGarbage);
 * - `getRefs("refs/heads")` (no slash) lists nothing in JGit; `for-each-ref refs/heads`
 *   matches by path component, and our `list` by string prefix, both listing the heads;
 * - JGit's autoPeelAnyUnpeeledTags writes packed-refs without a final newline, which git
 *   refuses (`unterminated line`), and so does ours (statewalker/webrun-vcs#626);
 * - JGit deletes HEAD before two packed-only listings; git takes no directory without
 *   HEAD for a repository, so HEAD stays (it names the unborn master);
 * - JGit's "not peeled" packed entries are storage details: git peels any tag when asked,
 *   so only the peeled values packed-refs gives are compared.
 *
 * Runs against the git on PATH and `$GIT3`.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSymbolicRef, type Refs } from "@statewalker/vcs-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Git } from "../src/index.js";
import { git3, type NativeGit, PATH_GIT, RefTwins } from "./jgit-refs-native-support.js";
import { openOurs } from "./merge-native-helpers.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

/** Every `@Test` method of JGit's RefDirectoryTest at the pinned commit. */
const JGIT_METHODS = [
  "testCreate",
  "testVersioningNotImplemented_exactRef",
  "testVersioningNotImplemented_getRefs",
  "testGetRefs_EmptyDatabase",
  "testGetRefs_HeadOnOneBranch",
  "testGetRefs_DeatchedHead1",
  "testGetRefs_DeatchedHead2",
  "testGetRefs_DeeplyNestedBranch",
  "testGetRefs_HeadBranchNotBorn",
  "testGetRefs_LooseOverridesPacked",
  "testGetRefs_IgnoresGarbageRef1",
  "testGetRefs_IgnoresGarbageRef2",
  "testGetRefs_IgnoresGarbageRef3",
  "testGetRefs_IgnoresGarbageRef4",
  "testGetRefs_ExcludingPrefixes",
  "testFirstExactRef_IgnoresGarbageRef",
  "testExactRef_IgnoresGarbageRef",
  "testGetRefs_InvalidName",
  "testReadNotExistingBranchConfig",
  "testReadBranchConfig",
  "testGetRefs_HeadsOnly_AllLoose",
  "testGetRefs_HeadsOnly_AllPacked1",
  "testGetRefs_HeadsOnly_SymrefToPacked",
  "testGetRefs_HeadsOnly_Mixed",
  "testFirstExactRef_Mixed",
  "testGetRefs_TagsOnly_AllLoose",
  "testGetRefs_LooseSortedCorrectly",
  "testGetRefs_LooseSorting_Bug_348834",
  "testGetRefs_TagsOnly_AllPacked",
  "testGetRefs_DiscoversNewLoose1",
  "testGetRefs_DiscoversNewLoose2",
  "testGetRefs_DiscoversModifiedLoose",
  "testFindRef_DiscoversModifiedLoose",
  "testGetRefs_DiscoversDeletedLoose1",
  "testFindRef_DiscoversDeletedLoose",
  "testGetRefs_DiscoversDeletedLoose2",
  "testGetRefs_DiscoversDeletedLoose3",
  "testGetRefs_DiscoversDeletedLoose4",
  "testGetRefs_DiscoversDeletedLoose5",
  "testGetRefs_SkipsLockFiles",
  "testGetRefs_CycleInSymbolicRef",
  "testFindRef_CycleInSymbolicRef",
  "testGetRefs_PackedNotPeeled_Sorted",
  "testFindRef_PackedNotPeeled_WrongSort",
  "testGetRefs_PackedWithPeeled",
  "test_repack",
  "testNewPackFileHasAllTraits",
  "autoPeelAnyUnpeeledTags",
  "preservePeeledTraitIfPreviouslyPeeled",
  "testPackedRefsHeaderWithSorted",
  "testPackedRefsUnsortedGetsSorted",
  "preserveFullyPeeledTraitIfPreviouslyFullyPeeled",
  "testPackRefsPeelsTagOutsideTagsNamespace",
  "testFindRef_EmptyDatabase",
  "testExactRef_EmptyDatabase",
  "testGetAdditionalRefs_OrigHead",
  "testGetAdditionalRefs_OrigHeadBranch",
  "testFindRef_FetchHead",
  "testExactRef_FetchHead",
  "testFindRef_AnyHeadWithGarbage",
  "testGetRefs_CorruptSymbolicReference",
  "testFindRef_CorruptSymbolicReference",
  "testGetRefs_CorruptObjectIdReference",
  "testFindRef_CorruptObjectIdReference",
  "testIsNameConflicting",
  "testPeelLooseTag",
  "testPeelCommit",
  "testRefsChangedStackOverflow",
  "testPackedRefsLockFailure",
  "testCommonRefPrefix",
  "testPackDoesNotUnlockHeldLocks",
  "deleteEmptyParentDirsOfMultipleRefs",
];

/** JGit methods with no native counterpart, and why. */
const NOT_PORTABLE: Record<string, string> = {
  testCreate:
    "the layout JGit's own repository creation leaves; init's layout is twinned by init-layout-native.test.ts",
  testVersioningNotImplemented_exactRef:
    "JGit's Ref.getUpdateIndex() API (ref versioning); git has no reading of it for files refs",
  testVersioningNotImplemented_getRefs: "as testVersioningNotImplemented_exactRef",
  testRefsChangedStackOverflow:
    "re-entrancy of JGit's RefsChangedListener; git has no listeners (our repository events are twinned by repository-events-native.test.ts)",
  testCommonRefPrefix: "a unit test of JGit's StringUtils.commonPrefix, no ref storage involved",
  deleteEmptyParentDirsOfMultipleRefs:
    "JGit's internal RefDirectory.deleteEmptyParentDirs, called with refs that do not exist; no git command removes empty directories of refs it did not delete",
};

type Sym = "A" | "B" | "v1_0" | "v2_0";

/** What a read scenario can do: write and remove files, and compare readings. */
interface ReadContext {
  ids: Record<Sym, string>;
  /** A loose ref: an id, or the file's content as given */
  loose(name: string, value: Sym | string): void;
  /** packed-refs with this content, dated an hour back (JGit's writePackedRefs) */
  packed(content: string): void;
  del(name: string): void;
  check(what?: Check): Promise<void>;
}

interface Check {
  /** Listings under these prefixes (always: all refs) */
  prefixes?: string[];
  /** Full names resolved exactly (`refs.resolve`/`get`) */
  exact?: string[];
  /** Revisions through our `revParse()` (short names, `^{}`, FETCH_HEAD) */
  revs?: string[];
  /** for-each-ref --exclude patterns of one listing */
  exclude?: string[];
}

const READ_CASES: Record<string, (t: ReadContext) => Promise<void>> = {
  testGetRefs_EmptyDatabase: async (t) => {
    await t.check({ prefixes: ["refs/heads/", "refs/tags/"], exact: ["HEAD"] });
  },
  testGetRefs_HeadOnOneBranch: async (t) => {
    t.loose("refs/heads/master", "A");
    await t.check({ exact: ["HEAD", "refs/heads/master"] });
  },
  testGetRefs_DeatchedHead1: async (t) => {
    t.loose("HEAD", "A");
    await t.check({ exact: ["HEAD"] });
  },
  testGetRefs_DeatchedHead2: async (t) => {
    t.loose("HEAD", "A");
    t.loose("refs/heads/master", "B");
    await t.check({ exact: ["HEAD", "refs/heads/master"] });
  },
  testGetRefs_DeeplyNestedBranch: async (t) => {
    t.loose("refs/heads/a/b/c/d/e/f/g/h/i/j/k", "A");
    await t.check({ exact: ["refs/heads/a/b/c/d/e/f/g/h/i/j/k"] });
  },
  testGetRefs_HeadBranchNotBorn: async (t) => {
    t.loose("refs/heads/A", "A");
    t.loose("refs/heads/B", "B");
    await t.check({ exact: ["HEAD", "refs/heads/A", "refs/heads/B"] });
  },
  testGetRefs_LooseOverridesPacked: async (t) => {
    t.loose("refs/heads/master", "B");
    t.packed(`${t.ids.A} refs/heads/master\n`);
    await t.check({ prefixes: ["refs/heads/"], exact: ["refs/heads/master"] });
  },
  testGetRefs_IgnoresGarbageRef1: async (t) => {
    t.loose("refs/heads/A", "A");
    t.loose("refs/heads/bad", "FAIL\n");
    await t.check({ exact: ["refs/heads/A", "refs/heads/bad"] });
  },
  testGetRefs_IgnoresGarbageRef2: async (t) => {
    t.loose("refs/heads/A", "A");
    t.loose("refs/heads/bad", "");
    await t.check({ exact: ["refs/heads/A", "refs/heads/bad"] });
  },
  testGetRefs_IgnoresGarbageRef3: async (t) => {
    t.loose("refs/heads/A", "A");
    t.loose("refs/heads/bad", "\n");
    await t.check({ exact: ["refs/heads/A", "refs/heads/bad"] });
  },
  testGetRefs_IgnoresGarbageRef4: async (t) => {
    t.loose("refs/heads/A", "A");
    t.loose("refs/heads/B", "B");
    t.loose("refs/heads/C", "A");
    await t.check();
    t.loose("refs/heads/B", "FAIL\n");
    await t.check({ exact: ["refs/heads/A", "refs/heads/B", "refs/heads/C"] });
  },
  testGetRefs_ExcludingPrefixes: async (t) => {
    t.loose("refs/heads/A", "A");
    t.loose("refs/heads/B", "B");
    t.loose("refs/tags/tag", "A");
    t.loose("refs/something/something", "B");
    t.loose("refs/aaa/aaa", "A");
    await t.check({ exclude: ["refs/aaa/", "refs/heads/"] });
  },
  testFirstExactRef_IgnoresGarbageRef: async (t) => {
    t.loose("refs/heads/A", "A");
    t.loose("refs/heads/bad", "FAIL\n");
    await t.check({ exact: ["refs/heads/bad", "refs/heads/A"] });
  },
  testExactRef_IgnoresGarbageRef: async (t) => {
    t.loose("refs/heads/A", "A");
    t.loose("refs/heads/bad", "FAIL\n");
    await t.check({ exact: ["refs/heads/bad", "refs/heads/A"] });
  },
  testGetRefs_InvalidName: async (t) => {
    t.loose("refs/heads/A", "A");
    await t.check({ prefixes: ["refs/heads", "objects", "objects/"] });
  },
  testReadNotExistingBranchConfig: async (t) => {
    await t.check({ revs: ["config", "refs/heads/config"] });
  },
  testReadBranchConfig: async (t) => {
    t.loose("refs/heads/config", "A");
    await t.check({ revs: ["config"] });
  },
  testGetRefs_HeadsOnly_AllLoose: async (t) => {
    t.loose("refs/heads/A", "A");
    t.loose("refs/heads/B", "B");
    t.loose("refs/tags/v1.0", "v1_0");
    await t.check({ prefixes: ["refs/heads/"] });
  },
  testGetRefs_HeadsOnly_AllPacked1: async (t) => {
    // (JGit deletes HEAD first: git takes no directory without HEAD for a repository)
    t.packed(`${t.ids.A} refs/heads/A\n`);
    await t.check({ prefixes: ["refs/heads/"], exact: ["refs/heads/A"] });
  },
  testGetRefs_HeadsOnly_SymrefToPacked: async (t) => {
    t.loose("refs/heads/other", "ref: refs/heads/master\n");
    t.packed(`${t.ids.A} refs/heads/master\n`);
    await t.check({ prefixes: ["refs/heads/"], exact: ["refs/heads/other", "refs/heads/master"] });
  },
  testGetRefs_HeadsOnly_Mixed: async (t) => {
    t.loose("refs/heads/A", "A");
    t.loose("refs/heads/B", "B");
    t.packed(`${t.ids.v1_0} refs/tags/v1.0\n`);
    await t.check({ prefixes: ["refs/heads/"] });
  },
  testFirstExactRef_Mixed: async (t) => {
    t.loose("refs/heads/A", "A");
    t.packed(`${t.ids.v1_0} refs/tags/v1.0\n`);
    await t.check({ exact: ["refs/heads/A", "refs/tags/v1.0"] });
  },
  testGetRefs_TagsOnly_AllLoose: async (t) => {
    t.loose("refs/heads/A", "A");
    t.loose("refs/tags/v1.0", "v1_0");
    await t.check({ prefixes: ["refs/tags/"] });
  },
  testGetRefs_LooseSortedCorrectly: async (t) => {
    t.loose("refs/heads/project1/A", "A");
    t.loose("refs/heads/project1-B", "B");
    await t.check();
  },
  testGetRefs_LooseSorting_Bug_348834: async (t) => {
    // the listing half (JGit's RefsChangedEvent count has no git counterpart)
    t.loose("refs/heads/test", "A");
    await t.check();
    t.loose("refs/heads/my/a+b", "A");
    t.loose("refs/heads/my/a/b/c", "B");
    await t.check();
    await t.check();
  },
  testGetRefs_TagsOnly_AllPacked: async (t) => {
    // (JGit deletes HEAD first: git takes no directory without HEAD for a repository)
    t.packed(`${t.ids.v1_0} refs/tags/v1.0\n`);
    await t.check({ prefixes: ["refs/tags/"] });
  },
  testGetRefs_DiscoversNewLoose1: async (t) => {
    t.loose("refs/heads/master", "A");
    await t.check();
    t.loose("refs/heads/next", "B");
    await t.check({ exact: ["HEAD", "refs/heads/next"] });
  },
  testGetRefs_DiscoversNewLoose2: async (t) => {
    t.loose("refs/heads/pu", "A");
    await t.check();
    t.loose("refs/heads/new/B", "B");
    await t.check({ prefixes: ["refs/heads/new/"] });
  },
  testGetRefs_DiscoversModifiedLoose: async (t) => {
    t.loose("refs/heads/master", "A");
    await t.check({ exact: ["HEAD"] });
    t.loose("refs/heads/master", "B");
    await t.check({ exact: ["HEAD"] });
  },
  testFindRef_DiscoversModifiedLoose: async (t) => {
    t.loose("refs/heads/master", "A");
    await t.check({ exact: ["HEAD"] });
    t.loose("refs/heads/master", "B");
    await t.check({ exact: ["refs/heads/master"] });
  },
  testGetRefs_DiscoversDeletedLoose1: async (t) => {
    t.loose("refs/heads/B", "B");
    t.loose("refs/heads/master", "A");
    await t.check();
    t.del("refs/heads/B");
    await t.check({ exact: ["HEAD", "refs/heads/B"] });
  },
  testFindRef_DiscoversDeletedLoose: async (t) => {
    t.loose("refs/heads/master", "A");
    await t.check({ exact: ["HEAD"] });
    t.del("refs/heads/master");
    await t.check({ exact: ["refs/heads/master"] });
  },
  testGetRefs_DiscoversDeletedLoose2: async (t) => {
    t.loose("refs/heads/master", "A");
    t.loose("refs/heads/pu", "B");
    await t.check();
    t.del("refs/heads/pu");
    await t.check();
  },
  testGetRefs_DiscoversDeletedLoose3: async (t) => {
    t.loose("refs/heads/master", "A");
    t.loose("refs/heads/next", "B");
    t.loose("refs/heads/pu", "B");
    t.loose("refs/tags/v1.0", "v1_0");
    await t.check();
    t.del("refs/heads/pu");
    t.del("refs/heads/next");
    await t.check();
  },
  testGetRefs_DiscoversDeletedLoose4: async (t) => {
    t.loose("refs/heads/B", "B");
    t.loose("refs/heads/master", "A");
    await t.check();
    t.del("refs/heads/master");
    await t.check({ prefixes: ["refs/heads/"] });
  },
  testGetRefs_DiscoversDeletedLoose5: async (t) => {
    t.loose("refs/heads/master", "A");
    t.loose("refs/heads/pu", "B");
    await t.check();
    t.del("refs/heads/pu");
    t.loose("refs/tags/v1.0", "v1_0");
    await t.check();
  },
  testGetRefs_SkipsLockFiles: async (t) => {
    t.loose("refs/heads/master", "A");
    t.loose("refs/heads/pu.lock", "B");
    await t.check({ exact: ["refs/heads/pu.lock"] });
  },
  testGetRefs_CycleInSymbolicRef: async (t) => {
    t.loose("refs/1", "ref: refs/2\n");
    t.loose("refs/2", "ref: refs/3\n");
    t.loose("refs/3", "ref: refs/4\n");
    t.loose("refs/4", "ref: refs/5\n");
    t.loose("refs/5", "ref: refs/end\n");
    t.loose("refs/end", "A");
    await t.check({ exact: ["refs/1", "refs/2", "refs/5"] });
    t.loose("refs/5", "ref: refs/6\n");
    t.loose("refs/6", "ref: refs/end\n");
    await t.check({ exact: ["refs/1", "refs/2", "refs/6"] });
  },
  testFindRef_CycleInSymbolicRef: async (t) => {
    t.loose("refs/1", "ref: refs/2\n");
    t.loose("refs/2", "ref: refs/3\n");
    t.loose("refs/3", "ref: refs/4\n");
    t.loose("refs/4", "ref: refs/5\n");
    t.loose("refs/5", "ref: refs/end\n");
    t.loose("refs/end", "A");
    await t.check({ revs: ["1"] });
    t.loose("refs/5", "ref: refs/6\n");
    t.loose("refs/6", "ref: refs/end\n");
    await t.check({ revs: ["1"] });
    t.loose("refs/heads/1", "B");
    await t.check({ revs: ["1"] });
  },
  testGetRefs_PackedNotPeeled_Sorted: async (t) => {
    t.packed(
      `${t.ids.A} refs/heads/master\n${t.ids.B} refs/heads/other\n${t.ids.v1_0} refs/tags/v1.0\n`,
    );
    await t.check({ exact: ["HEAD", "refs/heads/master", "refs/heads/other", "refs/tags/v1.0"] });
  },
  testFindRef_PackedNotPeeled_WrongSort: async (t) => {
    t.packed(
      `${t.ids.v1_0} refs/tags/v1.0\n${t.ids.B} refs/heads/other\n${t.ids.A} refs/heads/master\n`,
    );
    await t.check({ exact: ["HEAD", "refs/heads/master", "refs/heads/other", "refs/tags/v1.0"] });
  },
  testGetRefs_PackedWithPeeled: async (t) => {
    t.packed(
      `# pack-refs with: peeled \n${t.ids.A} refs/heads/master\n${t.ids.B} refs/heads/other\n${t.ids.v1_0} refs/tags/v1.0\n^${t.ids.A}\n`,
    );
    await t.check({ exact: ["HEAD", "refs/heads/master", "refs/heads/other", "refs/tags/v1.0"] });
  },
  testFindRef_EmptyDatabase: async (t) => {
    await t.check({
      exact: ["HEAD", "refs/heads/master", "refs/tags/v1.0", "FETCH_HEAD"],
      revs: ["FETCH_HEAD", "NOT.A.REF.NAME", "master", "v1.0"],
    });
  },
  testExactRef_EmptyDatabase: async (t) => {
    await t.check({ exact: ["HEAD", "refs/heads/master", "refs/tags/v1.0", "FETCH_HEAD"] });
  },
  testGetAdditionalRefs_OrigHead: async (t) => {
    t.loose("ORIG_HEAD", "A");
    await t.check({ exact: ["ORIG_HEAD"], revs: ["ORIG_HEAD"] });
  },
  testGetAdditionalRefs_OrigHeadBranch: async (t) => {
    t.loose("refs/heads/ORIG_HEAD", "A");
    await t.check({ exact: ["ORIG_HEAD", "refs/heads/ORIG_HEAD"] });
  },
  testFindRef_FetchHead: async (t) => {
    t.loose(
      "FETCH_HEAD",
      `${t.ids.A}\tnot-for-merge\tbranch 'master' of git://egit.eclipse.org/jgit\n`,
    );
    await t.check({ revs: ["FETCH_HEAD"] });
  },
  testExactRef_FetchHead: async (t) => {
    t.loose(
      "FETCH_HEAD",
      `${t.ids.A}\tnot-for-merge\tbranch 'master' of git://egit.eclipse.org/jgit\n`,
    );
    await t.check({ revs: ["FETCH_HEAD"] });
  },
  testFindRef_AnyHeadWithGarbage: async (t) => {
    t.loose(
      "refs/heads/A",
      `${t.ids.A}012345 . this is not a standard reference\n#and even more junk\n`,
    );
    await t.check({ exact: ["refs/heads/A"] });
  },
  testGetRefs_CorruptSymbolicReference: async (t) => {
    t.loose("refs/heads/A", "ref: \n");
    await t.check();
  },
  testFindRef_CorruptSymbolicReference: async (t) => {
    t.loose("refs/heads/A", "ref: \n");
    await t.check({ exact: ["refs/heads/A"] });
  },
  testGetRefs_CorruptObjectIdReference: async (t) => {
    t.loose("refs/heads/A", `zoo${t.ids.A}\n`);
    await t.check();
  },
  testFindRef_CorruptObjectIdReference: async (t) => {
    t.loose("refs/heads/A", `zoo${t.ids.A}\n`);
    await t.check({ exact: ["refs/heads/A"] });
  },
  testPeelLooseTag: async (t) => {
    t.loose("refs/tags/v1_0", "v1_0");
    t.loose("refs/tags/current", "ref: refs/tags/v1_0\n");
    await t.check({
      exact: ["refs/tags/v1_0", "refs/tags/current"],
      revs: ["refs/tags/v1_0^{}", "refs/tags/current^{}"],
    });
  },
  testPeelCommit: async (t) => {
    t.loose("refs/heads/master", "A");
    await t.check({ exact: ["refs/heads/master"], revs: ["refs/heads/master^{}"] });
  },
};

/** pack-refs scenarios: the setup (in the base), then `git pack-refs --all` in each twin. */
interface PackCase {
  setup(t: RefTwins, ids: Record<Sym, string>): void;
  /** Native git updates applied in both twins after the split, before packing */
  before?: string[][];
  /** A lock file held while packing */
  lock?: string;
  /** A divergence filed in webrun-vcs: the case is skipped until it is fixed */
  skip?: string;
  /** Twinned with git 2.43 only (2.5x writes what ours deliberately does not) */
  only243?: boolean;
  /** git dies reading the refs: our `pack-refs` command must die with git's stderr */
  dies?: boolean;
}

const PACK_CASES: Record<string, PackCase> = {
  test_repack: {
    setup: (t, ids) =>
      writePacked(
        t,
        `# pack-refs with: peeled \n${ids.A} refs/heads/master\n${ids.B} refs/heads/other\n${ids.v1_0} refs/tags/v1.0\n^${ids.A}\n`,
      ),
    before: [
      ["update-ref", "refs/heads/master", "<B>"],
      ["update-ref", "refs/tags/v0.1", "<v2_0>"],
    ],
  },
  testNewPackFileHasAllTraits: {
    setup: (t, ids) => t.writeGitFile("refs/heads/master", `${ids.B}\n`),
  },
  autoPeelAnyUnpeeledTags: {
    // JGit's file has no newline after its last line, which git refuses (the case below);
    // the scenario it is about, with the line terminated. git 2.5x copies the unsettled
    // `refs/tags/unpeeled` as read under its fully-peeled header, 2.43 and ours peel it
    // (CLAUDE.md, "packed-refs as git writes it"): a 2.43 twin
    only243: true,
    setup: (t, ids) => {
      writePacked(
        t,
        `# pack-refs with: sorted \n${ids.v1_0} refs/tags/peeled\n^${ids.A}\n${ids.v2_0} refs/tags/unpeeled\n`,
      );
      t.writeGitFile("refs/tags/other", `${ids.B}\n`);
    },
  },
  "autoPeelAnyUnpeeledTags (packed-refs as JGit writes it, unterminated: git dies)": {
    dies: true,
    setup: (t, ids) => {
      writePacked(
        t,
        `# pack-refs with: sorted \n${ids.v1_0} refs/tags/peeled\n^${ids.A}\n${ids.v2_0} refs/tags/unpeeled`,
      );
      t.writeGitFile("refs/tags/other", `${ids.B}\n`);
    },
  },
  preservePeeledTraitIfPreviouslyPeeled: {
    setup: (t, ids) => {
      writePacked(t, `# pack-refs with: sorted peeled\n${ids.v1_0} refs/tags/peeled\n^${ids.A}\n`);
      t.writeGitFile("refs/tags/unpeeled-loose", `${ids.v2_0}\n`);
    },
  },
  testPackedRefsHeaderWithSorted: {
    setup: (t, ids) => {
      t.writeGitFile("refs/heads/master", `${ids.A}\n`);
      t.writeGitFile("refs/heads/other", `${ids.B}\n`);
      t.writeGitFile("refs/tags/v1.0", `${ids.v1_0}\n`);
    },
  },
  testPackedRefsUnsortedGetsSorted: {
    setup: (t, ids) => {
      writePacked(
        t,
        `# pack-refs with: peeled \n${ids.B} refs/heads/other\n${ids.v1_0} refs/tags/v1.0\n^${ids.A}\n${ids.A} refs/heads/master\n`,
      );
      t.writeGitFile("refs/heads/loose", `${ids.A}\n`);
    },
  },
  preserveFullyPeeledTraitIfPreviouslyFullyPeeled: {
    setup: (t, ids) => {
      writePacked(
        t,
        `# pack-refs with: sorted fully-peeled\n${ids.v1_0} refs/other/peeled\n^${ids.A}\n`,
      );
      t.writeGitFile("refs/other/unpeeled-loose", `${ids.v2_0}\n`);
    },
  },
  testPackRefsPeelsTagOutsideTagsNamespace: {
    setup: (t, ids) => t.writeGitFile("refs/other/tag-v1.0", `${ids.v1_0}\n`),
  },
  testPackedRefsLockFailure: {
    setup: (t, ids) => t.writeGitFile("refs/heads/master", `${ids.A}\n`),
    lock: "packed-refs.lock",
  },
  testPackDoesNotUnlockHeldLocks: {
    setup: (t, ids) => t.writeGitFile("refs/heads/master", `${ids.A}\n`),
    lock: "refs/heads/master.lock",
  },
};

/** JGit's writePackedRefs: packed-refs as given, dated an hour back. */
function writePacked(t: RefTwins, content: string): void {
  t.writeGitFile("packed-refs", content);
  const old = new Date(Date.now() - 3600_000);
  utimesSync(join(t.baseGitDir, "packed-refs"), old, old);
}

const gits = [PATH_GIT, git3()].filter((g): g is NativeGit => g !== undefined);

describe("JGit RefDirectoryTest: every method is ported or listed as not portable", () => {
  it("covers the class", () => {
    const ported = new Set([
      ...Object.keys(READ_CASES),
      ...Object.keys(PACK_CASES).map((m) => m.split(" ")[0] as string),
      "testIsNameConflicting",
    ]);
    for (const m of JGIT_METHODS) expect(ported.has(m) || m in NOT_PORTABLE, m).toBe(true);
    for (const m of [...ported, ...Object.keys(NOT_PORTABLE)]) expect(JGIT_METHODS, m).toContain(m);
  });
});

for (const git of gits) {
  describe(`JGit RefDirectoryTest twins (${git.label}, files)`, () => {
    let root = "";
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "jgit-refdir-"));
    });
    afterEach(() => removeTempDir(root), CLEANUP_TIMEOUT);

    for (const [method, scenario] of Object.entries(READ_CASES)) {
      it(`JGit RefDirectoryTest#${method}`, async () => {
        const twins = new RefTwins(root, git, "files");
        const ids = twins.objects();
        await scenario(readContext(twins, ids));
      });
    }

    for (const [method, c] of Object.entries(PACK_CASES)) {
      it.skipIf(c.skip !== undefined || (c.only243 === true && git.compatibility !== "2.43"))(
        `JGit RefDirectoryTest#${method}${c.skip ? ` (skipped: ${c.skip})` : ""}`,
        async () => {
          const twins = new RefTwins(root, git, "files");
          const ids = twins.objects();
          c.setup(twins, ids);
          twins.split();
          const sub = (arg: string) => arg.replace(/<(\w+)>/g, (_, s: Sym) => ids[s]);
          for (const args of c.before ?? []) {
            for (const dir of [twins.theirs, twins.ours]) twins.g(dir, args.map(sub));
          }
          twins.resetHookLogs();
          if (c.lock) {
            for (const dir of [twins.theirs, twins.ours]) {
              writeFileSync(join(dir, ".git", c.lock), "");
            }
          }
          const theirs = twins.run(twins.theirs, ["pack-refs", "--all"]);
          const refs = await twins.oursRefs();
          let ours: unknown;
          try {
            await refs.packRefs?.([], { all: true });
            ours = undefined;
          } catch (error) {
            ours = error;
          }
          expect(ours === undefined, `${theirs.stderr} / ${String(ours)}`).toBe(
            theirs.status === 0,
          );
          if (c.dies) {
            expect(theirs.status).toBe(128);
            const command = await (await openOurs(twins.ours))
              .packRefs()
              .setAll(true)
              .call()
              .catch((e: { message: string; exitCode?: number }) => e);
            expect(command).toMatchObject({ message: theirs.stderr.trim(), exitCode: 128 });
          }
          for (const dir of [twins.theirs, twins.ours]) {
            if (c.lock) {
              expect(existsSync(join(dir, ".git", c.lock)), "the lock is still held").toBe(true);
            }
          }
          expect(twins.packedRefs(twins.ours)).toBe(twins.packedRefs(twins.theirs));
          expect(twins.refsTree(twins.ours)).toEqual(twins.refsTree(twins.theirs));
          if (c.lock)
            for (const dir of [twins.theirs, twins.ours]) rmSync(join(dir, ".git", c.lock));
          // (a listing of a refused packed-refs dies alike in both twins)
          const listing = (dir: string) => {
            try {
              return twins.listing(dir);
            } catch (error) {
              return String(error);
            }
          };
          expect(listing(twins.ours)).toBe(listing(twins.theirs));
          expect(twins.ourHookLog).toEqual(twins.theirHookLog());
        },
      );
    }

    it("JGit RefDirectoryTest#testIsNameConflicting", async () => {
      // JGit asks whether a new ref of each name would conflict; git answers by refusing (or
      // not) to create it, ours by its batch: each name in a fresh twin pair
      const names = [
        "refs",
        "refs/heads",
        "refs/heads/a",
        "refs/heads/a/b",
        "refs/heads/a/d",
        "refs/heads/master",
        "refs/heads/a/b/c",
        "refs/heads/q/master",
      ];
      for (const [i, name] of names.entries()) {
        const dir = join(root, `n${i}`);
        mkdirSync(dir);
        const twins = new RefTwins(dir, git, "files");
        const ids = twins.objects();
        twins.writeGitFile("refs/heads/a/b", `${ids.A}\n`);
        twins.writeGitFile("packed-refs", `${ids.B} refs/heads/q\n`);
        twins.split();
        const r = twins.run(
          twins.theirs,
          ["update-ref", "--stdin"],
          `start\ncreate ${name} ${ids.A}\nprepare\nabort\n`,
        );
        const refs = await twins.oursRefs();
        const ours = await refs.batch([{ name, old: null, new: ids.A }]);
        // git dies on a conflicting (or invalid) name; a free one prepares and aborts
        expect(ours.ok, `${name}: ${r.stderr}`).toBe(r.status === 0);
      }
    });
  });
}

function readContext(twins: RefTwins, ids: Record<Sym, string>): ReadContext {
  const dir = twins.base;
  let refs: Refs | undefined;
  let git: Git | undefined;
  const open = async () => {
    if (!git) {
      git = await openOurs(dir);
      refs = git.history?.refs;
    }
    return { git, refs: refs as Refs };
  };
  return {
    ids,
    loose(name, value) {
      const content = value in ids ? `${ids[value as Sym]}\n` : value;
      twins.writeGitFile(name, content);
    },
    packed(content) {
      writePacked(twins, content);
    },
    del(name) {
      rmSync(join(twins.baseGitDir, name));
    },
    async check(what = {}) {
      const ours = await open();
      // all refs, and those under each prefix
      for (const prefix of [undefined, ...(what.prefixes ?? [])]) {
        const args = ["for-each-ref", "--format=%(refname) %(objectname) %(symref)"];
        const native = twins.run(dir, prefix === undefined ? args : [...args, prefix]).stdout;
        expect(await ourListing(ours.refs, prefix), `listing ${prefix ?? "all"}`).toBe(native);
      }
      if (what.exclude) {
        const args = [
          "for-each-ref",
          "--format=%(refname) %(objectname) %(symref)",
          ...what.exclude.map((p) => `--exclude=${p}`),
        ];
        const native = twins.run(dir, args).stdout;
        expect(await ourListing(ours.refs, undefined, what.exclude)).toBe(native);
      }
      // the peeled values packed-refs gives
      const peeled = new Map(
        twins
          .run(dir, ["for-each-ref", "--format=%(refname) %(*objectname)"])
          .stdout.split("\n")
          .filter(Boolean)
          .map((l) => l.split(" ") as [string, string]),
      );
      for await (const e of ours.refs.list()) {
        if (!isSymbolicRef(e) && e.peeledObjectId !== undefined) {
          expect(e.peeledObjectId, `${e.name} peeled`).toBe(peeled.get(e.name));
        }
      }
      // HEAD
      expect(await ourHead(ours.refs), "HEAD").toBe(nativeHead(twins, dir));
      // exact names
      for (const name of what.exact ?? []) {
        const native = twins.run(dir, ["rev-parse", "-q", "--verify", `${name}`]);
        const nativeSym = twins.run(dir, ["symbolic-ref", "-q", "--no-recurse", name]);
        const resolved = await ours.refs.resolve(name).catch(() => undefined);
        const raw = await ours.refs.get(name).catch(() => undefined);
        // rev-parse dwims: a full name only counts where it names the ref itself
        const nativeId =
          native.status === 0 &&
          (name.startsWith("refs/") || name === "HEAD" || existsSync(join(twins.baseGitDir, name)))
            ? native.stdout.trim()
            : undefined;
        expect(resolved?.objectId, `${name}`).toBe(nativeId);
        expect(raw && isSymbolicRef(raw) ? raw.target : undefined, `${name} symbolic`).toBe(
          nativeSym.status === 0 ? nativeSym.stdout.trim() : undefined,
        );
      }
      // revisions through our resolver
      for (const rev of what.revs ?? []) {
        const native = twins.run(dir, ["rev-parse", "-q", "--verify", rev]);
        const r = await ours.git
          .revParse()
          .setRevision(rev)
          .call()
          .catch(() => undefined);
        expect(r?.objectId, rev).toBe(native.status === 0 ? native.stdout.trim() : undefined);
      }
    },
  };
}

/** Our refs under `prefix` as `for-each-ref --format='%(refname) %(objectname) %(symref)'`. */
async function ourListing(refs: Refs, prefix?: string, exclude: string[] = []): Promise<string> {
  const lines: string[] = [];
  for await (const e of refs.list(prefix)) {
    if (!e.name.startsWith("refs/")) continue;
    if (exclude.some((p) => e.name.startsWith(p))) continue;
    if (isSymbolicRef(e)) {
      const to = await refs.resolve(e.name).catch(() => undefined);
      // (%(symref) names the ref the chain ends at)
      if (to?.objectId) lines.push(`${e.name} ${to.objectId} ${to.name}`);
    } else if (e.objectId) lines.push(`${e.name} ${e.objectId} `);
  }
  lines.sort();
  return lines.map((l) => `${l}\n`).join("");
}

async function ourHead(refs: Refs): Promise<string> {
  const raw = await refs.get("HEAD").catch(() => undefined);
  const resolved = await refs.resolve("HEAD").catch(() => undefined);
  return `${raw && isSymbolicRef(raw) ? raw.target : ""} ${resolved?.objectId ?? ""}`;
}

function nativeHead(twins: RefTwins, dir: string): string {
  const sym = twins.run(dir, ["symbolic-ref", "-q", "HEAD"]);
  const id = twins.run(dir, ["rev-parse", "-q", "--verify", "HEAD"]);
  return `${sym.status === 0 ? sym.stdout.trim() : ""} ${id.status === 0 ? id.stdout.trim() : ""}`;
}

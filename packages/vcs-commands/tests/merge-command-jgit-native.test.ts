/**
 * JGit's MergeCommandTest as native twins of `git merge`. JGit gives each case's history and
 * options; native git decides every result. Each history is built twice by native git (dates
 * are pinned, so both twins hold the same commits), `git merge` runs in one twin and our
 * `MergeCommand` in the other, then both are compared: HEAD, status, index, every worktree
 * file and the state files (`snapshot(..., normalizeState)`), git's merge lines, a refusal's
 * stderr, the last reflog entry of HEAD and of the branch, and the commits HEAD reaches.
 * JGit's expected values are not used.
 *
 * Options map onto git's flags: `setStrategy(RESOLVE | RECURSIVE | OURS)` is `-s resolve |
 * recursive | ours`, `setContentMergeStrategy(OURS | THEIRS)` is `-X ours | theirs`,
 * `setCommit(false)` `--no-commit`, `setSquash(true)` `--squash`, `setFastForward` `--ff-only`
 * or `--no-ff`, `setMessage` `-m`. git's resolve strategy takes no strategy option (its
 * read-tree refuses `--theirs`), so JGit's RESOLVE beside a content strategy runs as git's
 * default strategy with `-X`; the refusal itself is the case "-s resolve -X theirs".
 *
 * Not portable (no git flag or no git behaviour to compare with):
 * - JGit MergeCommandTest#testMergeSuccessAllStrategies and
 *   #testMergeSuccessAllStrategiesNoCommit for JGit's `theirs` and `simple-two-way-in-core`
 *   strategies: git ships neither (the other strategies, ours, resolve, recursive, are run);
 * - #testDeletionOnMasterTheirs, #testDeletionOnSideTheirs: JGit's `theirs` strategy;
 * - #testMergeWithChangeId, #testMergeWithMessageAndChangeId: JGit's `setInsertChangeId`
 *   (Gerrit's Change-Id), no git flag;
 * - #testMergeCaseInsensitiveRename, #testMergeCaseInsensitiveRenameConflict: JGit runs them
 *   only on a case-insensitive filesystem; the sandbox's and CI's are case-sensitive.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  ContentMergeStrategy,
  FastForwardMode,
  type Git,
  GitApiError,
  MergeStatus,
  MergeStrategy,
} from "../src/index.js";
import {
  git,
  gitOk,
  INTEROP_IDENT,
  normalizeState,
  openOurs,
  put,
  type Snapshot,
  snapshot,
} from "./merge-native-helpers.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { gitAtLeast } from "./native-git-working-copy.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

let root: string;
let counter = 0;
/** Whether native git's `recursive` is merge-ort (2.5x); 2.43's is merge-recursive */
let modern = true;
/** JGit's RECURSIVE: git 2.43's `recursive` is merge-recursive, which we do not port: `ort` */
const recursiveName = () => (modern ? "recursive" : "ort");
const recursiveStrategy = () => (modern ? MergeStrategy.RECURSIVE : MergeStrategy.ORT);

/** git-merge-one-file labels its markers with random temporary names (`.merge_file_XXXXXX`) */
const evenOut = (s: Snapshot): Snapshot => {
  const files: Record<string, string> = {};
  for (const [k, v] of Object.entries(s.files))
    files[k] = v.replace(/\.merge_file_\w{6}/g, ".merge_file_X");
  return { ...s, files };
};

/** The lines `git merge` prints that our `output` carries (no diffstat). */
const MERGE_LINE =
  /^(Trying |Nope\.|Wonderful\.|In-index merge|Simple merge|Auto-merging|Added |Adding |Removing |CONFLICT|Automatic merge failed|Merge made by|Error: Your local| {4}\S|Already up to date|Squash commit|Fast-forward only|Fast-forwarding to)/;
const mergeLines = (text: string) => text.split("\n").filter((l) => MERGE_LINE.test(l));

/**
 * read-tree's usage text, which git-merge-resolve's read-tree prints after an unknown or
 * ambiguous option (stderr, or stdout for an ambiguity): left out, as for every plumbing
 * command (statewalker/webrun-vcs#753)
 */
const withoutUsage = (text: string) =>
  text.replace(/^usage: git read-tree [\s\S]*?suppress feedback messages\n\n/m, "");

type Run = (...args: string[]) => string;
/** Builds a case's history in `dir` (native git, branch master) */
type Build = (run: Run, write: (path: string, content: string) => void, dir: string) => void;

/** One `git merge`: native argv after `merge`, and the same merge set up on ours */
interface Step {
  args: string[];
  configure: (merge: ReturnType<Git["merge"]>) => void;
  /** Native git run in both twins before this step */
  before?: string[][];
}

function twins(build: Build): { native: string; ours: string } {
  const n = counter++;
  const out = { native: join(root, `native-${n}`), ours: join(root, `ours-${n}`) };
  for (const dir of [out.native, out.ours]) {
    mkdirSync(dir, { recursive: true });
    const run: Run = (...args) => gitOk(root, dir, ...args);
    run("init", "-q", "-b", "master");
    build(run, (path, content) => put(dir, path, content), dir);
  }
  return out;
}

/** What JGit's checks read besides the snapshot: reflogs and the commits HEAD reaches */
function history(dir: string) {
  const branch = git(root, dir, "symbolic-ref", "-q", "HEAD").stdout.trim();
  const reflog = (ref: string) => git(root, dir, "reflog", "-n1", "--format=%gs", ref).stdout;
  return {
    head: reflog("HEAD"),
    branch: branch ? reflog(branch) : "",
    log: git(root, dir, "log", "--format=%H %P%n%B", "-5").stdout,
  };
}

/** Builds the history in two twins, runs each step in both and compares */
async function expectMerge(build: Build, ...steps: Step[]) {
  const dirs = twins(build);
  for (const step of steps) {
    for (const command of step.before ?? []) {
      gitOk(root, dirs.native, ...command);
      gitOk(root, dirs.ours, ...command);
    }
    const run = git(root, dirs.native, "merge", ...step.args);
    const expected = { ...run, stdout: withoutUsage(run.stdout), stderr: withoutUsage(run.stderr) };
    const command = (await openOurs(dirs.ours))
      .merge()
      .setAuthor(INTEROP_IDENT)
      .setCommitter(INTEROP_IDENT)
      .setCompatibility(modern ? "2.56" : "2.43");
    step.configure(command);
    let result: Awaited<ReturnType<typeof command.call>> | undefined;
    let error: unknown;
    try {
      result = await command.call();
    } catch (e) {
      error = e;
    }
    const what = `git merge ${step.args.join(" ")}: ${expected.stderr}${expected.stdout}`;
    if (error) {
      expect(error, what).toBeInstanceOf(GitApiError);
      expect(expected.status, what).not.toBe(0);
      expect((error as GitApiError).exitCode, what).toBe(expected.status);
      expect(`${(error as Error).message}\n`, what).toBe(expected.stderr);
    } else if (result?.status === MergeStatus.FAILED) {
      expect(expected.status, what).not.toBe(0);
      expect(result.message, what).toBe(expected.stderr.trim());
    } else {
      expect(result?.status === MergeStatus.CONFLICTING ? 1 : 0, what).toBe(expected.status);
      expect(mergeLines((result?.output ?? []).join("\n")), what).toEqual(
        mergeLines(expected.stdout),
      );
    }
    expect(evenOut(snapshot(root, dirs.ours, normalizeState)), what).toEqual(
      evenOut(snapshot(root, dirs.native, normalizeState)),
    );
    expect(history(dirs.ours), what).toEqual(history(dirs.native));
  }
}

const sideId = (dir: string, rev = "side") => gitOk(root, dir, "rev-parse", rev).trim();

/** `git add <paths>` then `git commit -m <message>` */
const commit = (run: Run, message: string, ...paths: string[]) => {
  if (paths.length) run("add", "--", ...paths);
  run("commit", "-q", "--allow-empty", "-m", message);
};

/** testContentMerge's history (also testMergeNonVersionedPaths, testContentMergeX*) */
function contentMergeBuild(
  sideTail = "",
  extra?: (run: Run, write: (p: string, c: string) => void) => void,
): Build {
  return (run, write) => {
    write("a", "1\na\n3\n");
    write("b", "1\nb\n3\n");
    write("c/c/c", "1\nc\n3\n");
    commit(run, "initial", "a", "b", "c/c/c");
    run("checkout", "-q", "-b", "side");
    write("a", `1\na(side)\n3\n${sideTail}`);
    write("b", `1\nb(side)\n3\n${sideTail}`);
    commit(run, "side", "a", "b");
    run("checkout", "-q", "master");
    write("a", "1\na(main)\n3\n");
    write("c/c/c", "1\nc(main)\n3\n");
    commit(run, "main", "a", "c/c/c");
    extra?.(run, write);
  };
}

/** testSuccessfulContentMerge's history */
function successfulContentBuild(extra?: (write: (p: string, c: string) => void) => void): Build {
  return (run, write) => {
    write("a", "1\na\n3\n");
    write("b", "1\nb\n3\n");
    write("c/c/c", "1\nc\n3\n");
    write("d", "1\nd\n3\n");
    commit(run, "initial", "a", "b", "c/c/c", "d");
    run("checkout", "-q", "-b", "side");
    write("a", "1(side)\na\n3\n");
    write("b", "1\nb(side)\n3\n");
    commit(run, "side", "a", "b");
    run("checkout", "-q", "master");
    write("a", "1\na\n3(main)\n");
    write("c/c/c", "1\nc(main)\n3\n");
    commit(run, "main", "a", "c/c/c");
    extra?.(write);
  };
}

/** A merge of the commit side names, by id */
const byId = (
  dir: string,
  extra: string[] = [],
  configure: (m: ReturnType<Git["merge"]>) => void = () => {},
): Step => {
  const id = sideId(dir);
  return { args: [...extra, id], configure: (m) => configure(m.include(id)) };
};

const resolve: Pick<Step, "args" | "configure"> = {
  args: ["-s", "resolve"],
  configure: (m) => m.setStrategy(MergeStrategy.RESOLVE),
};

/** A merge of `ref` with JGit's RESOLVE strategy (and more flags) */
function resolveMerge(
  ref: string,
  extra: string[] = [],
  configure: (m: ReturnType<Git["merge"]>) => void = () => {},
): Step {
  return {
    args: [...resolve.args, ...extra, ref],
    configure: (m) => {
      resolve.configure(m);
      configure(m);
      m.include(ref);
    },
  };
}

/** Each case's native history is built in the first twin to read ids from */
async function withIds(build: Build, steps: (dir: string) => Step[]) {
  const probe = twins(build).native;
  await expectMerge(build, ...steps(probe));
}

describeGit("JGit MergeCommandTest: git merge as native git", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "merge-jgit-"));
    modern = gitAtLeast(gitOk(root, root, "--version"), 2, 44);
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  it("JGit MergeCommandTest#testMergeInItself", async () => {
    await expectMerge((run) => commit(run, "initial commit"), {
      args: ["HEAD"],
      configure: (m) => m.include("HEAD"),
    });
  });

  it("JGit MergeCommandTest#testAlreadyUpToDate", async () => {
    await expectMerge(
      (run) => {
        commit(run, "initial commit");
        run("branch", "branch1");
        commit(run, "second commit");
      },
      { args: ["branch1"], configure: (m) => m.include("branch1") },
    );
  });

  const fastForwardBuild: Build = (run) => {
    commit(run, "initial commit");
    run("branch", "branch1");
    commit(run, "second commit");
    run("checkout", "-q", "branch1");
  };

  it("JGit MergeCommandTest#testFastForward", async () => {
    await expectMerge(fastForwardBuild, {
      args: ["master"],
      configure: (m) => m.include("master"),
    });
  });

  it("JGit MergeCommandTest#testFastForwardNoCommit", async () => {
    await expectMerge(fastForwardBuild, {
      args: ["--no-commit", "master"],
      configure: (m) => m.include("master").setCommit(false),
    });
  });

  it("JGit MergeCommandTest#testFastForwardWithFiles", async () => {
    await expectMerge(
      (run, write) => {
        write("file1", "file1");
        commit(run, "initial commit", "file1");
        run("branch", "branch1");
        write("file2", "file2");
        commit(run, "second commit", "file2");
        run("checkout", "-q", "branch1");
      },
      { args: ["master"], configure: (m) => m.include("master") },
    );
  });

  it("JGit MergeCommandTest#testMultipleHeads", async () => {
    const build: Build = (run, write) => {
      write("file1", "file1");
      commit(run, "initial commit", "file1");
      run("branch", "branch1");
      write("file2", "file2");
      commit(run, "second commit", "file2");
      write("file3", "file3");
      commit(run, "third commit", "file3");
      run("checkout", "-q", "branch1");
    };
    await withIds(build, (dir) => {
      const second = sideId(dir, "master~1");
      return [
        {
          args: [second, "master"],
          configure: (m) => m.include(second).include("master"),
        },
      ];
    });
  });

  const allStrategiesBuild: Build = (run, write) => {
    commit(run, "first");
    run("branch", "side");
    write("a", "a");
    commit(run, "second", "a");
    run("checkout", "-q", "side");
    write("b", "b");
    commit(run, "third", "b");
  };
  const strategies: [string, MergeStrategy][] = [
    ["ours", MergeStrategy.OURS],
    ["resolve", MergeStrategy.RESOLVE],
    ["recursive", MergeStrategy.RECURSIVE],
  ];
  for (const [label, given] of strategies) {
    const name = () => (label === "recursive" ? recursiveName() : label);
    const strategy = () => (label === "recursive" ? recursiveStrategy() : given);
    it(`JGit MergeCommandTest#testMergeSuccessAllStrategies (${label})`, async () => {
      await expectMerge(allStrategiesBuild, {
        args: ["-s", name(), "master"],
        configure: (m) => m.setStrategy(strategy()).include("master"),
      });
    });
    it(`JGit MergeCommandTest#testMergeSuccessAllStrategiesNoCommit (${label})`, async () => {
      await expectMerge(allStrategiesBuild, {
        args: ["-s", name(), "--no-commit", "master"],
        configure: (m) => m.setStrategy(strategy()).setCommit(false).include("master"),
      });
    });
  }

  it("JGit MergeCommandTest#testContentMerge", async () => {
    const build = contentMergeBuild();
    await withIds(build, (dir) => [byId(dir, resolve.args, resolve.configure)]);
  });

  for (const [x, strategy] of [
    ["theirs", ContentMergeStrategy.THEIRS],
    ["ours", ContentMergeStrategy.OURS],
  ] as const) {
    const method = x === "theirs" ? "testContentMergeXtheirs" : "testContentMergeXours";
    it(`JGit MergeCommandTest#${method}`, async () => {
      const build = contentMergeBuild("4\n");
      await withIds(build, (dir) => [
        byId(dir, ["-X", x], (m) => m.setContentMergeStrategy(strategy)),
      ]);
    });
  }

  // git-merge-resolve hands `--theirs` to read-tree (statewalker/webrun-vcs#753)
  it('JGit MergeCommandTest#testContentMergeXtheirs: "-s resolve -X theirs"', async () => {
    const build = contentMergeBuild("4\n");
    await withIds(build, (dir) => [
      byId(dir, ["-s", "resolve", "-X", "theirs"], (m) =>
        m.setStrategy(MergeStrategy.RESOLVE).setContentMergeStrategy(ContentMergeStrategy.THEIRS),
      ),
    ]);
  });

  /**
   * `-s resolve -X <option>`: read-tree's parse-options decides each `--<option>` (unknown,
   * ambiguous, abbreviated, negated, with a value it takes or not) and read-tree applies the
   * ones it knows (statewalker/webrun-vcs#753). Not `-X help` first: git runs
   * `git merge-resolve --help`, which git.c turns into `git help merge-resolve` (a man page).
   */
  for (const options of [
    ["trivial"],
    ["empty"],
    ["aggressive"],
    ["ag"],
    ["no-aggressive"],
    ["no-trivial"],
    ["tri"],
    ["v"],
    ["q", "trivial"],
    ["n"],
    ["r"],
    ["s"],
    ["no-"],
    ["aggressive=1"],
    ["no-prefix"],
    ["reset"],
    ["prefix=x/"],
    ["dry-run"],
    ["exclude-per-directory=.gi"],
    ["exclude-per-directory=.gitignore"],
    ["recurse-submodules=maybe"],
    ["no-recurse-submodules"],
    ["end-of-options"],
    [""],
    ["ours", "theirs"],
  ]) {
    const args = options.flatMap((x) => ["-X", x]);
    it(`git merge -s resolve ${args.join(" ")}`, async () => {
      await withIds(contentMergeBuild("4\n"), (dir) => [
        byId(dir, ["-s", "resolve", ...args], (m) =>
          m.setStrategy(MergeStrategy.RESOLVE).setStrategyOptions(options),
        ),
      ]);
    });
  }

  /**
   * `-X index-output[=<file>]`: git-merge-resolve's read-tree writes the merged index to the
   * file and leaves the real one alone, so write-tree succeeds on it and the merge commits
   * HEAD's tree (statewalker/webrun-vcs#798). The file's stat data differs between the twins:
   * it is compared through `ls-files -s`, then removed before the snapshots are compared.
   */
  for (const [label, xopt, file] of [
    ["index-output=alt", "index-output=alt", () => "alt"],
    // without `=` the first base is the file's name, and read-tree merges HEAD and the remote
    [
      "index-output (the base as the file)",
      "index-output",
      (dir: string) => gitOk(root, dir, "merge-base", "HEAD", "side").trim(),
    ],
    ["index-output= (empty)", "index-output=", () => ""],
  ] as const) {
    it(`git merge -s resolve -X ${label}`, async () => {
      const build = contentMergeBuild("4\n");
      const probe = twins(build).native;
      const name = file(probe);
      const altIndex = (dir: string) =>
        name && existsSync(join(dir, name))
          ? execFileSync("git", ["ls-files", "-s"], {
              cwd: dir,
              env: { ...nativeGitEnv(root), GIT_INDEX_FILE: join(dir, name) },
              encoding: "utf8",
            })
          : "(none)";
      const dirs = twins(build);
      const step = byId(probe, ["-s", "resolve", "-X", xopt], (m) =>
        m.setStrategy(MergeStrategy.RESOLVE).setStrategyOptions([xopt]),
      );
      const native = git(root, dirs.native, "merge", ...step.args);
      const command = (await openOurs(dirs.ours))
        .merge()
        .setAuthor(INTEROP_IDENT)
        .setCommitter(INTEROP_IDENT)
        .setCompatibility(modern ? "2.56" : "2.43");
      step.configure(command);
      const result = await command.call();
      const what = `git merge ${step.args.join(" ")}: ${native.stderr}${native.stdout}`;
      if (result.status === MergeStatus.FAILED) {
        expect(native.status, what).not.toBe(0);
        expect(result.message, what).toBe(native.stderr.trim());
      } else {
        expect(native.status, what).toBe(0);
        expect(mergeLines((result.output ?? []).join("\n")), what).toEqual(
          mergeLines(native.stdout),
        );
      }
      expect(altIndex(dirs.ours), what).toBe(altIndex(dirs.native));
      for (const dir of [dirs.native, dirs.ours]) {
        expect(existsSync(join(dir, ".git/index.lock")), what).toBe(false);
        if (name) rmSync(join(dir, name), { force: true });
      }
      expect(evenOut(snapshot(root, dirs.ours, normalizeState)), what).toEqual(
        evenOut(snapshot(root, dirs.native, normalizeState)),
      );
      expect(history(dirs.ours), what).toEqual(history(dirs.native));
    });
  }

  /**
   * `-X debug-unpack`: git-merge-resolve's read-tree prints unpack-trees' dump on stdout and
   * merges nothing, so the merge commits HEAD's tree (statewalker/webrun-vcs#815). The dump
   * and the merge's lines are compared in order.
   */
  it("git merge -s resolve -X debug-unpack", async () => {
    const DUMP_OR_MERGE = (l: string) => /^(\* |ent#\d|index )/.test(l) || MERGE_LINE.test(l);
    const build = contentMergeBuild("4\n");
    const probe = twins(build).native;
    const dirs = twins(build);
    const step = byId(probe, ["-s", "resolve", "-X", "debug-unpack"], (m) =>
      m.setStrategy(MergeStrategy.RESOLVE).setStrategyOptions(["debug-unpack"]),
    );
    const native = git(root, dirs.native, "merge", ...step.args);
    const command = (await openOurs(dirs.ours))
      .merge()
      .setAuthor(INTEROP_IDENT)
      .setCommitter(INTEROP_IDENT)
      .setCompatibility(modern ? "2.56" : "2.43");
    step.configure(command);
    const result = await command.call();
    const what = `git merge ${step.args.join(" ")}: ${native.stderr}${native.stdout}`;
    expect(native.status, what).toBe(0);
    expect(result.status, what).toBe(MergeStatus.MERGED);
    expect((result.output ?? []).filter(DUMP_OR_MERGE), what).toEqual(
      native.stdout.split("\n").filter(DUMP_OR_MERGE),
    );
    expect(
      result.output?.some((l) => l.startsWith("* unpack mask")),
      what,
    ).toBe(true);
    expect(evenOut(snapshot(root, dirs.ours, normalizeState)), what).toEqual(
      evenOut(snapshot(root, dirs.native, normalizeState)),
    );
    expect(history(dirs.ours), what).toEqual(history(dirs.native));
  });

  it("git merge -s resolve -X theirs --no-commit (no trivial in-index merge first)", async () => {
    await withIds(contentMergeBuild("4\n"), (dir) => [
      byId(dir, ["-s", "resolve", "-X", "aggressive", "--no-commit"], (m) =>
        m.setStrategy(MergeStrategy.RESOLVE).setStrategyOptions(["aggressive"]).setCommit(false),
      ),
    ]);
  });

  it("git merge -s resolve -X trivial --no-commit (read-tree --trivial --aggressive)", async () => {
    await withIds(contentMergeBuild("4\n"), (dir) => [
      byId(dir, ["-s", "resolve", "-X", "trivial", "--no-commit"], (m) =>
        m.setStrategy(MergeStrategy.RESOLVE).setStrategyOptions(["trivial"]).setCommit(false),
      ),
    ]);
  });

  /** A history of two roots: side shares no commit with master */
  const unrelatedBuild: Build = (run, write) => {
    write("a", "1\na\n3\n");
    commit(run, "initial", "a");
    run("checkout", "-q", "--orphan", "side");
    run("rm", "-q", "-rf", ".");
    write("b", "b\n");
    commit(run, "side", "b");
    run("checkout", "-q", "master");
  };

  for (const x of [[], ["theirs"], ["aggressive"]]) {
    const args = x.flatMap((o) => ["-X", o]);
    it(`git merge -s resolve ${args.join(" ")} --allow-unrelated-histories (no base)`, async () => {
      await withIds(unrelatedBuild, (dir) => [
        byId(dir, ["-s", "resolve", ...args, "--allow-unrelated-histories"], (m) =>
          m
            .setStrategy(MergeStrategy.RESOLVE)
            .setStrategyOptions(x)
            .setAllowUnrelatedHistories(true),
        ),
      ]);
    });
  }

  it("git merge -X theirs <two heads>: git-merge-octopus ignores its bases", async () => {
    await withIds(
      (run, write) => {
        write("a", "a\n");
        commit(run, "initial", "a");
        run("checkout", "-q", "-b", "one");
        write("b", "b\n");
        commit(run, "one", "b");
        run("checkout", "-q", "-b", "two", "master");
        write("c", "c\n");
        commit(run, "two", "c");
        run("checkout", "-q", "master");
        write("d", "d\n");
        commit(run, "master", "d");
      },
      (dir) => {
        const one = sideId(dir, "one");
        const two = sideId(dir, "two");
        return [
          {
            args: ["-X", "theirs", one, two],
            configure: (m) => m.setStrategyOptions(["theirs"]).include(one).include(two),
          },
        ];
      },
    );
  });

  const binaryBuild: Build = (run, write) => {
    write(".gitattributes", "a binary");
    write("a", "initial");
    commit(run, "initial", ".");
    run("checkout", "-q", "-b", "side");
    write("a", "side");
    commit(run, "side", "a");
    run("checkout", "-q", "master");
    write("a", "main");
    commit(run, "main", "a");
  };

  it("JGit MergeCommandTest#testBinaryContentMerge", async () => {
    await withIds(binaryBuild, (dir) => [byId(dir, resolve.args, resolve.configure)]);
  });

  for (const [x, strategy] of [
    ["theirs", ContentMergeStrategy.THEIRS],
    ["ours", ContentMergeStrategy.OURS],
  ] as const) {
    const method = x === "theirs" ? "testBinaryContentMergeXtheirs" : "testBinaryContentMergeXours";
    it(`JGit MergeCommandTest#${method}`, async () => {
      await withIds(binaryBuild, (dir) => [
        byId(dir, ["-X", x], (m) => m.setContentMergeStrategy(strategy)),
      ]);
    });
  }

  it("JGit MergeCommandTest#testMergeTag", async () => {
    await expectMerge((run, write) => {
      write("a", "a");
      commit(run, "initial", "a");
      run("checkout", "-q", "-b", "side");
      write("b", "b");
      commit(run, "side", "b");
      run("tag", "-a", "-m", "my tag 01", "tag01");
      run("checkout", "-q", "master");
      write("a", "a2");
      commit(run, "main", "a");
    }, resolveMerge("tag01"));
  });

  const conflictBuild =
    (config?: [string, string]): Build =>
    (run, write) => {
      write("a", "1\na\n3\n");
      commit(run, "initial", "a");
      run("checkout", "-q", "-b", "side");
      write("a", "1\na(side)\n3\n");
      commit(run, "side", "a");
      run("checkout", "-q", "master");
      write("a", "1\na(main)\n3\n");
      commit(run, "main", "a");
      if (config) run("config", ...config);
    };

  it("JGit MergeCommandTest#testMergeMessage", async () => {
    await expectMerge(conflictBuild(), resolveMerge("side"));
  });

  it("JGit MergeCommandTest#testMergeNonVersionedPaths", async () => {
    const build = contentMergeBuild("", (_run, write) => {
      write("d", "1\nd\n3\n");
    });
    await withIds(
      (run, write, dir) => {
        build(run, write, dir);
        mkdirSync(join(dir, "e"));
      },
      (dir) => [byId(dir, resolve.args, resolve.configure)],
    );
  });

  const creationsBuild =
    (main: string, side: string): Build =>
    (run, write) => {
      write("a", "1\na\n3\n");
      commit(run, "initial", "a");
      run("checkout", "-q", "-b", "side");
      write("b", side);
      commit(run, "side", "b");
      run("checkout", "-q", "master");
      write("b", main);
      commit(run, "main", "b");
    };

  it("JGit MergeCommandTest#testMultipleCreations", async () => {
    const build = creationsBuild("1\nb(main)\n3\n", "1\nb(side)\n3\n");
    await withIds(build, (dir) => [byId(dir, resolve.args, resolve.configure)]);
  });

  it("JGit MergeCommandTest#testMultipleCreationsSameContent", async () => {
    const build = creationsBuild("1\nb(1)\n3\n", "1\nb(1)\n3\n");
    await withIds(build, (dir) => [byId(dir, resolve.args, resolve.configure)]);
  });

  it("JGit MergeCommandTest#testSuccessfulContentMerge", async () => {
    const build = successfulContentBuild();
    await withIds(build, (dir) => [byId(dir, resolve.args, resolve.configure)]);
  });

  it("JGit MergeCommandTest#testSuccessfulContentMergeNoCommit", async () => {
    const build = successfulContentBuild();
    await withIds(build, (dir) => [
      byId(dir, [...resolve.args, "--no-commit"], (m) => resolve.configure(m.setCommit(false))),
    ]);
  });

  it("JGit MergeCommandTest#testSuccessfulContentMergeAndDirtyworkingTree", async () => {
    const build = successfulContentBuild((write) => write("d", "--- dirty ---"));
    await withIds(build, (dir) => [byId(dir, resolve.args, resolve.configure)]);
  });

  it("JGit MergeCommandTest#testSingleDeletion", async () => {
    const build: Build = (run, write) => {
      write("a", "1\na\n3\n");
      write("b", "1\nb\n3\n");
      write("d", "1\nd\n3\n");
      write("c/c/c", "1\nc\n3\n");
      commit(run, "initial", "a", "b", "c/c/c", "d");
      run("checkout", "-q", "-b", "side");
      run("rm", "-q", "b");
      commit(run, "side");
      run("checkout", "-q", "master");
      write("a", "1\na\n3(main)\n");
      write("c/c/c", "1\nc(main)\n3\n");
      commit(run, "main", "a", "c/c/c");
    };
    await withIds(build, (dir) => {
      const third = sideId(dir, "master");
      return [
        byId(dir, resolve.args, resolve.configure),
        // the other way: on side (b deleted), merge main's old commit
        {
          ...resolveMerge(third),
          before: [["checkout", "-q", "side"]],
        },
      ];
    });
  });

  it("JGit MergeCommandTest#testMultipleDeletions", async () => {
    const build: Build = (run, write) => {
      write("a", "1\na\n3\n");
      commit(run, "initial", "a");
      run("checkout", "-q", "-b", "side");
      run("rm", "-q", "a");
      commit(run, "side");
      run("checkout", "-q", "master");
      run("rm", "-q", "a");
      commit(run, "main");
    };
    await withIds(build, (dir) => [byId(dir, resolve.args, resolve.configure)]);
  });

  it("JGit MergeCommandTest#testDeletionAndConflict", async () => {
    const build: Build = (run, write) => {
      write("a", "1\na\n3\n");
      write("b", "1\nb\n3\n");
      write("d", "1\nd\n3\n");
      write("c/c/c", "1\nc\n3\n");
      commit(run, "initial", "a", "b", "c/c/c", "d");
      run("checkout", "-q", "-b", "side");
      run("rm", "-q", "b");
      write("a", "1\na\n3(side)\n");
      commit(run, "side", "a");
      run("checkout", "-q", "master");
      write("a", "1\na\n3(main)\n");
      write("c/c/c", "1\nc(main)\n3\n");
      commit(run, "main", "a", "c/c/c");
    };
    await withIds(build, (dir) => [byId(dir, resolve.args, resolve.configure)]);
  });

  /** testDeletionOn{Master,Side}*'s history: one side changes a, the other deletes it */
  const deletionBuild =
    (deleteOnMaster: boolean): Build =>
    (run, write) => {
      write("a", "1\na\n3\n");
      write("b", "1\nb\n3\n");
      commit(run, "initial", "a", "b");
      run("checkout", "-q", "-b", "side");
      if (deleteOnMaster) {
        write("a", "1\na(side)\n3\n");
        commit(run, "side", "a");
      } else {
        run("rm", "-q", "a");
        commit(run, "side");
      }
      run("checkout", "-q", "master");
      if (deleteOnMaster) {
        run("rm", "-q", "a");
        commit(run, "main");
      } else {
        write("a", "1\na(main)\n3\n");
        commit(run, "main", "a");
      }
    };

  for (const onMaster of [true, false]) {
    const where = onMaster ? "Master" : "Side";
    it(`JGit MergeCommandTest#testDeletionOn${where}Conflict`, async () => {
      const build = deletionBuild(onMaster);
      await withIds(build, (dir) => {
        const third = sideId(dir, "master");
        const reset = [["reset", "-q", "--hard", third]];
        return [
          byId(dir, resolve.args, resolve.configure),
          {
            ...byId(dir, ["-X", "ours"], (m) =>
              m.setContentMergeStrategy(ContentMergeStrategy.OURS),
            ),
            before: reset,
          },
          {
            ...byId(dir, ["-X", "theirs"], (m) =>
              m.setContentMergeStrategy(ContentMergeStrategy.THEIRS),
            ),
            before: reset,
          },
        ];
      });
    });
    it(`JGit MergeCommandTest#testDeletionOn${where}Ours`, async () => {
      const build = deletionBuild(onMaster);
      await withIds(build, (dir) => [
        byId(dir, ["-s", "ours"], (m) => m.setStrategy(MergeStrategy.OURS)),
      ]);
    });
  }

  it("JGit MergeCommandTest#testModifiedAndRenamed", async () => {
    await expectMerge(
      (run, write) => {
        write("x", "add x");
        commit(run, "add x", "x");
        run("branch", "d1");
        run("branch", "d2");
        run("checkout", "-q", "d1");
        run("mv", "x", "y");
        commit(run, "d1 rename x -> y");
        run("checkout", "-q", "d2");
        write("x", "d2 change");
        commit(run, "d2 change in x", "x");
        run("checkout", "-q", "master");
      },
      { args: ["d1"], configure: (m) => m.include("d1") },
      { args: ["d2"], configure: (m) => m.include("d2") },
    );
  });

  it("JGit MergeCommandTest#testMergeFailingWithDirtyWorkingTree", async () => {
    const build: Build = (run, write) => {
      write("a", "1\na\n3\n");
      write("b", "1\nb\n3\n");
      commit(run, "initial", "a", "b");
      run("checkout", "-q", "-b", "side");
      write("a", "1(side)\na\n3\n");
      write("b", "1\nb(side)\n3\n");
      commit(run, "side", "a", "b");
      run("checkout", "-q", "master");
      write("a", "1\na\n3(main)\n");
      commit(run, "main", "a");
      write("a", "--- dirty ---");
    };
    await withIds(build, (dir) => [byId(dir, resolve.args, resolve.configure)]);
  });

  // git-merge-one-file's directory/file failures (statewalker/webrun-vcs#754)
  it("JGit MergeCommandTest#testMergeConflictFileFolder", async () => {
    const build: Build = (run, write) => {
      write("a", "1\na\n3\n");
      write("b", "1\nb\n3\n");
      commit(run, "initial", "a", "b");
      run("checkout", "-q", "-b", "side");
      write("c/c/c", "1\nc(side)\n3\n");
      write("d", "1\nd(side)\n3\n");
      commit(run, "side", "c/c/c", "d");
      run("checkout", "-q", "master");
      write("c", "1\nc(main)\n3\n");
      write("d/d/d", "1\nd(main)\n3\n");
      commit(run, "main", "c", "d/d/d");
    };
    await withIds(build, (dir) => [byId(dir, resolve.args, resolve.configure)]);
  });

  /**
   * Directory/file paths under `-s resolve`: git-merge-resolve's aggressive read-tree leaves
   * them unmerged, and git-merge-one-file adds each with `update-index --add --cacheinfo`,
   * whose `has_dir_name` refuses or (2.43, a path after the index's last entry) lets through
   * the clash: the index git leaves may hold a file and a directory of one name
   * (statewalker/webrun-vcs#754)
   */
  const fileFolderBuild =
    (side: Record<string, string>, main: Record<string, string>): Build =>
    (run, write) => {
      write("a", "1\na\n3\n");
      write("b", "1\nb\n3\n");
      commit(run, "initial", "a", "b");
      run("checkout", "-q", "-b", "side");
      for (const [path, content] of Object.entries(side)) write(path, content);
      commit(run, "side", ...Object.keys(side));
      run("checkout", "-q", "master");
      for (const [path, content] of Object.entries(main)) write(path, content);
      commit(run, "main", ...Object.keys(main));
    };
  for (const [label, side, main] of [
    ["mirror", { c: "cs\n", "d/d/d": "ds\n" }, { "c/c/c": "cm\n", d: "dm\n" }],
    ["a file on side", { c: "cs\n" }, { "c/c/c": "cm\n" }],
    ["a file on master", { "c/c/c": "cs\n" }, { c: "cm\n" }],
  ] as const) {
    it(`git merge -s resolve: directory/file paths (${label})`, async () => {
      await withIds(fileFolderBuild(side, main), (dir) => [
        byId(dir, resolve.args, resolve.configure),
      ]);
    });
  }

  /** checkMergeFailedResult's histories: a changed on side, then dirty on master */
  const dirtyBuild =
    (conflicting: boolean, stage: boolean): Build =>
    (run, write) => {
      write("a", "a");
      commit(run, "message", ".");
      run("checkout", "-q", "-b", "side");
      write("a", "a(side)");
      write("b", "b");
      commit(run, "message", ".");
      run("checkout", "-q", "master");
      if (conflicting) write("a", "a(master)");
      write("c", "c");
      commit(run, "message", ".");
      write("a", "a(modified)");
      if (stage) run("add", "a");
    };
  for (const [method, conflicting, stage] of [
    ["testSuccessfulMergeFailsDueToDirtyIndex", false, true],
    ["testConflictingMergeFailsDueToDirtyIndex", true, true],
    ["testSuccessfulMergeFailsDueToDirtyWorktree", false, false],
    ["testConflictingMergeFailsDueToDirtyWorktree", true, false],
  ] as const) {
    it(`JGit MergeCommandTest#${method}`, async () => {
      const build = dirtyBuild(conflicting, stage);
      await withIds(build, (dir) => [byId(dir, resolve.args, resolve.configure)]);
    });
  }

  const foldersBuild =
    (withoutFastForward: boolean): Build =>
    (run, write) => {
      write("folder1/file1.txt", "folder1--file1.txt");
      write("folder1/file2.txt", "folder1--file2.txt");
      write("folder2/file1.txt", "folder--file1.txt");
      write("folder2/file2.txt", "folder2--file2.txt");
      commit(run, "adding folders", "folder1", "folder2");
      run("rm", "-q", "-r", "folder1", "folder2");
      commit(run, "removing folders on 'branch'");
      run("branch", "side");
      run("checkout", "-q", "HEAD~1");
      if (withoutFastForward) {
        write("folder2/file3.txt", "folder2--file3.txt");
        commit(run, "adding another file", "folder2");
      }
    };
  it("JGit MergeCommandTest#testMergeRemovingFolders", async () => {
    await withIds(foldersBuild(false), (dir) => [byId(dir, resolve.args, resolve.configure)]);
  });
  it("JGit MergeCommandTest#testMergeRemovingFoldersWithoutFastForward", async () => {
    await withIds(foldersBuild(true), (dir) => [byId(dir, resolve.args, resolve.configure)]);
  });

  it("JGit MergeCommandTest#testFileModeMerge", async () => {
    const build: Build = (run, write, dir) => {
      write("mergeableMode", "a");
      write("conflictingModeWithBase", "a");
      commit(run, "message", ".");
      run("checkout", "-q", "-b", "side");
      chmodSync(join(dir, "mergeableMode"), 0o755);
      write("conflictingModeNoBase", "b");
      chmodSync(join(dir, "conflictingModeNoBase"), 0o755);
      commit(run, "message", ".");
      run("checkout", "-q", "-b", "side2", "master");
      write("conflictingModeNoBase", "b");
      chmodSync(join(dir, "conflictingModeNoBase"), 0o644);
      commit(run, "message", ".");
    };
    await withIds(build, (dir) => [byId(dir, resolve.args, resolve.configure)]);
  });

  it("JGit MergeCommandTest#testFileModeMergeWithDirtyWorkTree", async () => {
    const build: Build = (run, write, dir) => {
      write("mergeableButDirty", "a");
      commit(run, "message", ".");
      run("checkout", "-q", "-b", "side");
      chmodSync(join(dir, "mergeableButDirty"), 0o755);
      commit(run, "message", ".");
      run("checkout", "-q", "-b", "side2", "master");
      commit(run, "message", ".");
      write("mergeableButDirty", "b");
    };
    await withIds(build, (dir) => [byId(dir, resolve.args, resolve.configure)]);
  });

  it("JGit MergeCommandTest#testSquashFastForward", async () => {
    await expectMerge(
      (run, write) => {
        write("file1", "file1");
        commit(run, "initial commit", "file1");
        run("checkout", "-q", "-b", "branch1");
        write("file2", "file2");
        commit(run, "second commit", "file2");
        write("file3", "file3");
        commit(run, "third commit", "file3");
        run("checkout", "-q", "master");
      },
      { args: ["--squash", "branch1"], configure: (m) => m.include("branch1").setSquash(true) },
    );
  });

  const squashBuild =
    (master: [string, string], branch: [string, string]): Build =>
    (run, write) => {
      write("file1", "file1");
      commit(run, "initial commit", "file1");
      run("branch", "branch1");
      write(...master);
      commit(run, "second commit", master[0]);
      run("checkout", "-q", "branch1");
      write(...branch);
      commit(run, "third commit", branch[0]);
      run("checkout", "-q", "master");
    };
  const squash: Step = {
    args: ["--squash", "branch1"],
    configure: (m) => m.include("branch1").setSquash(true),
  };

  it("JGit MergeCommandTest#testSquashMerge", async () => {
    await expectMerge(squashBuild(["file2", "file2"], ["file3", "file3"]), squash);
  });

  it("JGit MergeCommandTest#testSquashMergeConflict", async () => {
    await expectMerge(squashBuild(["file2", "master"], ["file2", "branch"]), squash);
  });

  const ffModes: [string, string, FastForwardMode, boolean][] = [
    ["testFastForwardOnly", "--ff-only", FastForwardMode.FF_ONLY, false],
    ["testNoFastForward", "--no-ff", FastForwardMode.NO_FF, false],
    ["testNoFastForwardNoCommit", "--no-ff", FastForwardMode.NO_FF, true],
  ];
  for (const [method, flag, mode, noCommit] of ffModes) {
    it(`JGit MergeCommandTest#${method}`, async () => {
      await expectMerge(fastForwardBuild, {
        args: [flag, ...(noCommit ? ["--no-commit"] : []), "master"],
        configure: (m) => {
          m.setFastForwardMode(mode).include("master");
          if (noCommit) m.setCommit(false);
        },
      });
    });
  }

  it("JGit MergeCommandTest#testFastForwardOnlyNotPossible", async () => {
    await expectMerge(
      (run, write) => {
        commit(run, "initial commit");
        run("branch", "branch1");
        commit(run, "second commit");
        run("checkout", "-q", "branch1");
        write("file1", "branch1");
        // JGit adds the pattern "file", which names nothing: file1 stays untracked
        commit(run, "second commit on branch1");
      },
      {
        args: ["--ff-only", "master"],
        configure: (m) => m.setFastForwardMode(FastForwardMode.FF_ONLY).include("master"),
      },
    );
  });

  it("JGit MergeCommandTest#testRecursiveMergeWithConflict", async () => {
    // TestRepository's commits: each tree holds f alone, parents as JGit gives them
    const build: Build = (run, _write, dir) => {
      const tree = (content: string) => {
        const blob = gitOkInput(dir, ["hash-object", "-w", "--stdin"], content).trim();
        return gitOkInput(dir, ["mktree"], `100644 blob ${blob}\tf\n`).trim();
      };
      const commitTree = (content: string, message: string, ...parents: string[]) =>
        run(
          "commit-tree",
          tree(content),
          ...parents.flatMap((p) => ["-p", p]),
          "-m",
          message,
        ).trim();
      const m0 = commitTree("1\n2\n3\n4\n5\n6\n7\n8\n9\n", "m0");
      const m1 = commitTree("1-master\n2\n3\n4\n5\n6\n7\n8\n9\n", "m1", m0);
      const s1 = commitTree("1\n2\n3\n4\n5\n6\n7\n8\n9-side\n", "s1", m0);
      const s2 = commitTree(
        "1-master\n2\n3\n4\n5\n6\n7-res(side)\n8\n9-side\n",
        "s2(merge)",
        s1,
        m1,
      );
      const m2 = commitTree(
        "1-master\n2\n3\n4\n5\n6\n7-conflict\n8\n9-side\n",
        "m2(merge)",
        m1,
        s1,
      );
      run("update-ref", "refs/heads/master", m2);
      run("update-ref", "refs/heads/side", s2);
      run("reset", "-q", "--hard", "master");
    };
    await expectMerge(build, {
      args: ["-s", recursiveName(), "side"],
      configure: (m) => m.setStrategy(recursiveStrategy()).include("side"),
    });
  });

  const successfulBuild: Build = (run, write) => {
    write("a", "1\na\n3\n");
    commit(run, "initial", "a");
    run("checkout", "-q", "-b", "side");
    write("b", "1\nb\n3\n");
    commit(run, "side", "b");
    run("checkout", "-q", "master");
    write("c", "1\nc\n3\n");
    commit(run, "main", "c");
  };

  it("JGit MergeCommandTest#testMergeWithMessageOption", async () => {
    await expectMerge(
      successfulBuild,
      resolveMerge("side", ["-m", "user message"], (m) => m.setMessage("user message")),
    );
  });

  it("JGit MergeCommandTest#testMergeConflictWithMessageOption", async () => {
    await expectMerge(
      conflictBuild(),
      resolveMerge("side", ["-m", "user message"], (m) => m.setMessage("user message")),
    );
  });

  it("JGit MergeCommandTest#testMergeConflictWithMessageAndCommentChar", async () => {
    await expectMerge(
      conflictBuild(["core.commentChar", "^"]),
      resolveMerge("side", ["-m", "user message"], (m) => m.setMessage("user message")),
    );
  });

  it("JGit MergeCommandTest#testMergeConflictWithMessageAndCommentCharAuto", async () => {
    await expectMerge(
      conflictBuild(["core.commentChar", "auto"]),
      resolveMerge("side", ["-m", "#user message"], (m) => m.setMessage("#user message")),
    );
  });

  it("JGit MergeCommandTest#testDiff3ConflictStyle", async () => {
    const build = conflictBuild(["merge.conflictStyle", "diff3"]);
    await withIds(build, (dir) => [byId(dir, resolve.args, resolve.configure)]);
  });
});

/** Native git with `input` on stdin, its stdout */
function gitOkInput(dir: string, args: string[], input: string): string {
  return execFileSync("git", args, { cwd: dir, input, env: nativeGitEnv(root) }).toString();
}

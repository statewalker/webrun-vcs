/**
 * Index-only plumbing in a bare repository against native git: git reads and writes the
 * index there (`$GIT_INDEX_FILE`, else `<git dir>/index`) for `ls-files -s`, `read-tree`
 * without `-u`, `write-tree` and `update-index --cacheinfo`, while every command needing a
 * working tree still dies `this operation must be run in a work tree`. Ours opens the bare
 * repository through `openRepositoryFromEnvironment` (`Git.fromWorktreeAdmin`), whose admin
 * carries a staging over that index. git's `t/` has no such scenarios beyond t6060's
 * merge-index one (`merge-index-program-native.test.ts`); native git is the oracle.
 */

import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { GitApiError, WorktreeError } from "../src/index.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { openOursAt, openOursFromEnvironment } from "./repo-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

/** Our compatibility: the native git's version (2.43, else 2.5x). */
const nativeCompatibility = (): "2.43" | "2.56" =>
  /^git version 2\.4\d\b/.test(execFileSync("git", ["--version"]).toString()) ? "2.43" : "2.56";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

let root: string;
let counter = 0;

interface Outcome {
  status: number;
  stdout: string;
  stderr: string;
}

function run(
  cwd: string,
  args: string[],
  extra: Record<string, string> = {},
  input?: string,
): Outcome {
  const r = spawnSync("git", args, {
    cwd,
    env: { ...nativeGitEnv(root), ...extra },
    encoding: "latin1",
    ...(input !== undefined ? { input } : {}),
  });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** Our run of one of git's commands, as a process outcome. */
type Ours = (git: Awaited<ReturnType<typeof openOursFromEnvironment>>["git"]) => Promise<Outcome>;

const died = (error: unknown): Outcome => {
  if (!(error instanceof GitApiError)) throw error;
  // (WorktreeError carries git's death without its `fatal: `)
  const fatal = error instanceof WorktreeError ? "fatal: " : "";
  return { status: error.exitCode, stdout: "", stderr: `${fatal}${error.message}\n` };
};

const lsFilesStage: Ours = async (git) => {
  const r = await git.lsFiles().setStage(true).callOutput();
  return { status: r.exitCode, stdout: Buffer.from(r.stdout).toString("latin1"), stderr: r.stderr };
};

const readTree =
  (tree: string): Ours =>
  async (git) => {
    try {
      const r = await git.readTree().addTree(tree).call();
      return { status: 0, stdout: "", stderr: r.warnings.map((w) => `${w}\n`).join("") };
    } catch (error) {
      return died(error);
    }
  };

const writeTree: Ours = async (git) => {
  const r = await git.writeTree().call();
  return { status: r.exitCode, stdout: r.stdout, stderr: r.stderr };
};

const cacheInfo =
  (mode: number, id: string, path: string): Ours =>
  async (git) => {
    try {
      const r = await git.updateIndex().setAdd().addCacheInfo(mode, id, path).call();
      return { status: r.exitCode, stdout: r.output, stderr: r.errors };
    } catch (error) {
      return died(error);
    }
  };

/** A bare clone of a two-commit repository, in a fresh directory. */
function fixture(): string {
  const dir = join(root, `f${counter++}`);
  mkdirSync(dir);
  const sh = (script: string) =>
    execFileSync("sh", ["-ec", script], { cwd: dir, env: nativeGitEnv(root), stdio: "pipe" });
  sh(`git init -q -b main src
cd src
echo a >a
mkdir d
echo b >d/b
git add .
git commit -q -m one
echo two >>a
git commit -q -a -m two
cd ..
git clone -q --bare src bare.git
`);
  return dir;
}

/**
 * The fixture copied twice: native git runs `steps` in one copy, ours in the other, each
 * step's outcome and the index file's bytes (absent: undefined) compared after each.
 */
async function twins(
  steps: { args: string[]; ours: Ours; input?: string }[],
  indexFile: string | undefined,
  setup?: (bare: string) => void,
  /** Our steps run on one instance (a library user's), not one per process as git's. */
  oneInstance = false,
): Promise<Outcome[]> {
  const fixtureDir = fixture();
  const sides: Record<string, { outcomes: Outcome[]; indexes: (string | undefined)[] }> = {};
  for (const side of ["native", "ours"] as const) {
    const dir = `${fixtureDir}-${side}`;
    execFileSync("cp", ["-a", fixtureDir, dir]);
    const bare = join(dir, "bare.git");
    setup?.(bare);
    const vars: Record<string, string> =
      indexFile === undefined ? {} : { GIT_INDEX_FILE: join(bare, indexFile) };
    const index = join(bare, indexFile ?? "index");
    const outcomes: Outcome[] = [];
    const indexes: (string | undefined)[] = [];
    let shared: Awaited<ReturnType<typeof openOursFromEnvironment>>["git"] | undefined;
    for (const step of steps) {
      if (side === "native") outcomes.push(run(bare, step.args, vars, step.input));
      else {
        const git =
          (oneInstance ? shared : undefined) ??
          (await openOursFromEnvironment(root, bare, vars)).git;
        shared = git;
        outcomes.push(await step.ours(git));
      }
      indexes.push(existsSync(index) ? readFileSync(index).toString("hex") : undefined);
    }
    sides[side] = { outcomes, indexes };
  }
  steps.forEach((step, i) => {
    const label = `${indexFile ?? "<git dir>/index"}: git ${step.args.join(" ")}`;
    expect(sides.ours?.outcomes[i], label).toEqual(sides.native?.outcomes[i]);
    expect(sides.ours?.indexes[i], label).toEqual(sides.native?.indexes[i]);
  });
  return sides.native?.outcomes ?? [];
}

describeGit("index-only plumbing in a bare repository against native git", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "bare-index-file-native-"));
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  for (const indexFile of ["my.index", undefined]) {
    it(`ls-files -s, read-tree, write-tree, update-index --cacheinfo (${indexFile ?? "no GIT_INDEX_FILE"})`, async () => {
      // the blob `a` holds in the first commit
      const blob = "78981922613b2afb6025042ff6bd878ac1994e85";
      const outcomes = await twins(
        [
          { args: ["ls-files", "-s"], ours: lsFilesStage },
          { args: ["read-tree", "HEAD"], ours: readTree("HEAD") },
          { args: ["ls-files", "-s"], ours: lsFilesStage },
          { args: ["write-tree"], ours: writeTree },
          { args: ["read-tree", "HEAD~1"], ours: readTree("HEAD~1") },
          {
            args: ["update-index", "--add", "--cacheinfo", `100644,${blob},x/new`],
            ours: cacheInfo(0o100644, blob, "x/new"),
          },
          { args: ["ls-files", "-s"], ours: lsFilesStage },
          { args: ["write-tree"], ours: writeTree },
          { args: ["write-tree"], ours: writeTree },
        ],
        indexFile,
      );
      expect(outcomes[0]).toEqual({ status: 0, stdout: "", stderr: "" });
      expect(outcomes[3]?.status).toBe(0);
    });
  }

  it("write-tree of conflict stages and of a missing object dies as git", async () => {
    const id = "78981922613b2afb6025042ff6bd878ac1994e85";
    const missing = "1111111111111111111111111111111111111111";
    const stages = `100644 ${id} 1\tb\n100644 ${id} 3\tb\n`;
    const conflict: Ours = async (git) => {
      const r = await git.updateIndex().setIndexInfo(stages).call();
      return { status: r.exitCode, stdout: r.output, stderr: r.errors };
    };
    const outcomes = await twins(
      [
        { args: ["read-tree", "HEAD"], ours: readTree("HEAD") },
        {
          args: ["update-index", "--add", "--cacheinfo", `100644,${missing},c`],
          ours: cacheInfo(0o100644, missing, "c"),
        },
        { args: ["write-tree"], ours: writeTree },
      ],
      "my.index",
    );
    expect(outcomes[2]?.stderr).toContain("error: invalid object 100644");
    const unmerged = await twins(
      [
        { args: ["read-tree", "HEAD"], ours: readTree("HEAD") },
        { args: ["update-index", "--index-info"], ours: conflict, input: stages },
        { args: ["write-tree"], ours: writeTree },
      ],
      "my.index",
    );
    expect(unmerged[2]?.status).toBe(128);
    // verify_cache names ten conflict stages, then `...`
    const many = Array.from({ length: 12 }, (_, i) => `100644 ${id} 1\tm${i}\n`).join("");
    const manyConflicts: Ours = async (git) => {
      const r = await git.updateIndex().setIndexInfo(many).call();
      return { status: r.exitCode, stdout: r.output, stderr: r.errors };
    };
    const tenAndMore = await twins(
      [
        { args: ["update-index", "--index-info"], ours: manyConflicts, input: many },
        { args: ["write-tree"], ours: writeTree },
      ],
      "my.index",
    );
    expect(tenAndMore[1]?.stderr).toContain("\n...\n");
  });

  it("diff --cached, :path revisions and fsck see the index", async () => {
    const blob = "78981922613b2afb6025042ff6bd878ac1994e85";
    const outcomes = await twins(
      [
        { args: ["read-tree", "HEAD"], ours: readTree("HEAD") },
        {
          args: ["update-index", "--add", "--cacheinfo", `100644,${blob},onlyidx`],
          ours: cacheInfo(0o100644, blob, "onlyidx"),
        },
        {
          args: ["diff", "--cached", "--name-status", "HEAD"],
          ours: async (git) => ({
            status: 0,
            stdout: await git.diff().setCached(true).callText("name-status"),
            stderr: "",
          }),
        },
        {
          args: ["rev-parse", ":onlyidx"],
          ours: async (git) => {
            const r = await git.revParse().addArgument(":onlyidx").call();
            return { status: 0, stdout: r.lines.map((l) => `${l}\n`).join(""), stderr: "" };
          },
        },
        {
          args: ["fsck"],
          ours: async (git) => {
            const r = await git.fsck().call();
            return { status: r.exitCode, stdout: r.output, stderr: r.errorOutput };
          },
        },
      ],
      "my.index",
    );
    expect(outcomes[2]?.stdout).toBe("A\tonlyidx\n");
    expect(outcomes[3]?.stdout).toBe(`${blob}\n`);
  });

  it("an unreadable index breaks only the commands that read it", async () => {
    const outcomes = await twins(
      [
        {
          args: ["rev-list", "--count", "HEAD"],
          ours: async (git) => {
            let count = 0;
            for await (const _ of await git.log().call()) count++;
            return { status: 0, stdout: `${count}\n`, stderr: "" };
          },
        },
      ],
      undefined,
      (bare) => writeFileSync(join(bare, "index"), "garbage\n"),
    );
    expect(outcomes[0]).toEqual({ status: 0, stdout: "2\n", stderr: "" });
    // a command reading it dies, natively and ours
    const dir = fixture();
    const bare = join(dir, "bare.git");
    writeFileSync(join(bare, "index"), "garbage\n");
    const native = run(bare, ["ls-files"]);
    expect(native.status).toBe(128);
    expect(native.stderr).toContain("index file smaller than expected");
    const { git } = await openOursFromEnvironment(root, bare, {});
    await expect(git.lsFiles().call()).rejects.toThrow(
      "fatal: ./index: index file smaller than expected",
    );
    // repaired (removed), the same instance reads it, as a new git process would
    rmSync(join(bare, "index"));
    expect(run(bare, ["ls-files"])).toEqual({ status: 0, stdout: "", stderr: "" });
    const listed = await git.lsFiles().callOutput();
    expect(listed.exitCode).toBe(0);
  });

  it("commands needing a working tree still die with git's line", async () => {
    const refused =
      (fn: Ours): Ours =>
      async (git) => {
        try {
          return await fn(git);
        } catch (error) {
          return died(error);
        }
      };
    await twins(
      [
        { args: ["read-tree", "HEAD"], ours: readTree("HEAD") },
        {
          args: ["read-tree", "-u", "-m", "HEAD"],
          ours: refused(async (git) => {
            await git.readTree().addTree("HEAD").setMerge(true).setUpdate(true).call();
            return { status: 0, stdout: "", stderr: "" };
          }),
        },
        {
          args: ["status"],
          ours: refused(async (git) => {
            await git.status().call();
            return { status: 0, stdout: "", stderr: "" };
          }),
        },
        {
          args: ["update-index", "--refresh"],
          ours: refused(async (git) => {
            const r = await git.updateIndex().refresh().call();
            return { status: r.exitCode, stdout: r.output, stderr: r.errors };
          }),
        },
        {
          args: ["update-index", "--stdin"],
          input: "",
          ours: refused(async (git) => {
            const r = await git.updateIndex().setStdin("").call();
            return { status: r.exitCode, stdout: r.output, stderr: r.errors };
          }),
        },
        {
          args: ["commit", "-q", "-m", "x"],
          ours: refused(async (git) => {
            await git.commit().setMessage("x").call();
            return { status: 0, stdout: "", stderr: "" };
          }),
        },
        {
          args: ["add", "a"],
          ours: refused(async (git) => {
            await git.add().addFilepattern("a").call();
            return { status: 0, stdout: "", stderr: "" };
          }),
        },
        {
          args: ["mv", "a", "b"],
          ours: refused(async (git) => {
            await git.mv().addSource("a").setDestination("b").call();
            return { status: 0, stdout: "", stderr: "" };
          }),
        },
        {
          args: ["restore", "--staged", "a"],
          ours: refused(async (git) => {
            await git.restore().setStaged(true).addPath("a").call();
            return { status: 0, stdout: "", stderr: "" };
          }),
        },
        {
          args: ["stash"],
          ours: refused(async (git) => {
            await git.stashCreate().call();
            return { status: 0, stdout: "", stderr: "" };
          }),
        },
        {
          args: ["checkout-index", "-a"],
          ours: refused(async (git) => {
            await git.checkoutIndex().setAll(true).call();
            return { status: 0, stdout: "", stderr: "" };
          }),
        },
      ],
      "my.index",
    );
  });
});

/** Our outcome of a command that throws on a death (git's lines as its message). */
const caught = async (fn: () => Promise<string>): Promise<Outcome> => {
  try {
    return { status: 0, stdout: await fn(), stderr: "" };
  } catch (error) {
    return died(error);
  }
};

// statewalker/webrun-vcs#668: every reader of a bare repository's index dies while it
// cannot be read, as git dies in do_read_index whoever reads it (the path as each command
// names it: `./index` from repo->index_file, fsck's `index` from worktree_git_path)
describeGit("a corrupt index in a bare repository against native git", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "bare-corrupt-index-native-"));
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  const readers: { args: string[]; ours: Ours }[] = [
    {
      args: ["diff", "--cached", "--name-status", "HEAD"],
      ours: (git) =>
        caught(() => git.diff().setCached(true).setOldTree("HEAD").callText("name-status")),
    },
    {
      args: ["fsck"],
      ours: async (git) => {
        const r = await git.fsck().call();
        return { status: r.exitCode, stdout: r.output, stderr: r.errorOutput };
      },
    },
    {
      args: ["rev-parse", ":a"],
      ours: (git) =>
        caught(async () => `${(await git.revParse().setRevision(":a").call()).objectId}\n`),
    },
    {
      args: ["merge-index", "-a", "git-merge-one-file"],
      ours: async (git) => {
        const r = await git.mergeIndex().setArguments(["-a", "git-merge-one-file"]).call();
        return { status: r.exitCode, stdout: r.stdout, stderr: r.stderr };
      },
    },
    { args: ["ls-files", "-s"], ours: lsFilesStage },
  ];
  const corruptions: [string, string | Uint8Array][] = [
    ["smaller than the header and trailer (`garbage`)", "garbage\n"],
    ["a bad signature", new Uint8Array(64).fill(0x41)],
  ];
  for (const [label, bytes] of corruptions) {
    it(`each reader dies as git does: ${label}`, async () => {
      for (const reader of readers) {
        const [outcome] = await twins([reader], undefined, (bare) =>
          writeFileSync(join(bare, "index"), bytes),
        );
        expect(outcome?.status, reader.args.join(" ")).toBe(128);
      }
    });
  }

  it("read-tree replaces the corrupt index, write-tree and update-index die", async () => {
    const corrupt = (bare: string) => writeFileSync(join(bare, "index"), "garbage\n");
    const blob = run(join(fixture(), "bare.git"), ["rev-parse", "HEAD:a"]).stdout.trim();
    await twins([{ args: ["write-tree"], ours: writeTree }], undefined, corrupt);
    await twins(
      [
        {
          args: ["update-index", "--add", "--cacheinfo", `100644,${blob},g`],
          ours: cacheInfo(0o100644, blob, "g"),
        },
      ],
      undefined,
      corrupt,
    );
    const outcomes = await twins(
      [
        { args: ["read-tree", "HEAD"], ours: readTree("HEAD") },
        { args: ["ls-files", "-s"], ours: lsFilesStage },
      ],
      undefined,
      corrupt,
    );
    expect(outcomes[0]?.status).toBe(0);
  });

  it("a read-tree that dies leaves the corrupt index refused", async () => {
    const corrupt = (bare: string) => writeFileSync(join(bare, "index"), "garbage\n");
    const blob = run(join(fixture(), "bare.git"), ["rev-parse", "HEAD:a"]).stdout.trim();
    const outcomes = await twins(
      [
        { args: ["read-tree", "nosuch"], ours: readTree("nosuch") },
        { args: ["ls-files", "-s"], ours: lsFilesStage },
        {
          args: ["update-index", "--add", "--cacheinfo", `100644,${blob},g`],
          ours: cacheInfo(0o100644, blob, "g"),
        },
      ],
      undefined,
      corrupt,
      true,
    );
    expect(outcomes.map((o) => o.status)).toEqual([128, 128, 128]);
  });

  it("read-tree -n leaves the corrupt index alone", async () => {
    const dryRun: Ours = async (git) => {
      try {
        const r = await git.readTree().addTree("HEAD").setDryRun(true).call();
        return { status: 0, stdout: "", stderr: r.warnings.map((w) => `${w}\n`).join("") };
      } catch (error) {
        return died(error);
      }
    };
    const outcomes = await twins(
      [
        { args: ["read-tree", "-n", "HEAD"], ours: dryRun },
        { args: ["ls-files", "-s"], ours: lsFilesStage },
      ],
      undefined,
      (bare) => writeFileSync(join(bare, "index"), "garbage\n"),
      true,
    );
    expect(outcomes.map((o) => o.status)).toEqual([0, 128]);
  });

  it("a read-tree whose tree cannot be read leaves the corrupt index refused", async () => {
    // a tree naming a subtree the repository lacks: read-tree dies once its arguments passed
    const blob = run(join(fixture(), "bare.git"), ["rev-parse", "HEAD:a"]).stdout.trim();
    const listing = `040000 tree ${"1".repeat(40)}\tsub\n100644 blob ${blob}\ta\n`;
    const top = run(
      join(fixture(), "bare.git"),
      ["mktree", "--missing"],
      {},
      listing,
    ).stdout.trim();
    const setup = (bare: string) => {
      writeFileSync(join(bare, "index"), "garbage\n");
      run(bare, ["mktree", "--missing"], {}, listing);
    };
    const dryRun: Ours = async (git) => {
      try {
        await git
          .readTree()
          .setCompatibility(nativeCompatibility())
          .addTree(top)
          .setDryRun(true)
          .call();
        return { status: 0, stdout: "", stderr: "" };
      } catch (error) {
        return died(error);
      }
    };
    const after = [
      { args: ["ls-files", "-s"], ours: lsFilesStage },
      {
        args: ["update-index", "--add", "--cacheinfo", `100644,${blob},g`],
        ours: cacheInfo(0o100644, blob, "g"),
      },
    ];
    const plain = await twins(
      [
        {
          args: ["read-tree", top],
          ours: async (git) => {
            try {
              await git.readTree().setCompatibility(nativeCompatibility()).addTree(top).call();
              return { status: 0, stdout: "", stderr: "" };
            } catch (error) {
              return died(error);
            }
          },
        },
        ...after,
      ],
      undefined,
      setup,
      true,
    );
    expect(plain.map((o) => o.status)).toEqual([128, 128, 128]);
    const dry = await twins(
      [{ args: ["read-tree", "-n", top], ours: dryRun }, ...after],
      undefined,
      setup,
      true,
    );
    expect(dry.map((o) => o.status)).toEqual([128, 128, 128]);
  });

  it("read-tree -n -m dies with git's line on a corrupt index", async () => {
    const dryMerge: Ours = async (git) => {
      try {
        await git.readTree().addTree("HEAD").setMerge(true).setDryRun(true).call();
        return { status: 0, stdout: "", stderr: "" };
      } catch (error) {
        return died(error);
      }
    };
    const [outcome] = await twins(
      [
        { args: ["read-tree", "-n", "-m", "HEAD"], ours: dryMerge },
        { args: ["ls-files", "-s"], ours: lsFilesStage },
      ],
      undefined,
      (bare) => writeFileSync(join(bare, "index"), "garbage\n"),
      true,
    );
    expect(outcome?.status).toBe(128);
  });

  it("without an index file, the readers see an empty index", async () => {
    // (rev-parse's own printing of a missing path is not this case's)
    for (const reader of readers.filter((r) => r.args[0] !== "rev-parse")) {
      const [outcome] = await twins([reader], undefined);
      expect(outcome, reader.args.join(" ")).toBeDefined();
    }
  });
});

// statewalker/webrun-vcs#756: the fatal line names the index as setup spelled it (git's
// repo_get_index_file): `$GIT_INDEX_FILE` verbatim, else the git directory as setup set it
// plus `/index` (`.` at the bare directory, the absolute path once discovery climbed or for
// an absolute `$GIT_DIR`, `$GIT_DIR` as given otherwise)
describeGit("the corrupt bare index's path as git's setup spells it", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "bare-index-display-native-"));
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  interface Setup {
    title: string;
    /** where git runs, relative to the fixture's directory */
    cwd: string;
    /** the variables, given the side's absolute fixture directory */
    env: (dir: string) => Record<string, string>;
    /** more fixture, given the side's absolute fixture directory (after the garbage indexes) */
    prepare?: (dir: string) => void;
  }
  const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args]);
  /** `n/.git`: the bare repository as a `.git` directory, still `core.bare=true` */
  const dotGitBare = (dir: string) => {
    mkdirSync(join(dir, "n", "sub"), { recursive: true });
    execFileSync("cp", ["-a", join(dir, "bare.git"), join(dir, "n", ".git")]);
    git(join(dir, "n", ".git"), "config", "core.bare", "true");
  };
  const setups: Setup[] = [
    { title: "at the bare directory", cwd: "bare.git", env: () => ({}) },
    {
      title: "GIT_INDEX_FILE=my.index",
      cwd: "bare.git",
      env: () => ({ GIT_INDEX_FILE: "my.index" }),
    },
    {
      title: "GIT_INDEX_FILE=./my.index",
      cwd: "bare.git",
      env: () => ({ GIT_INDEX_FILE: "./my.index" }),
    },
    { title: "discovered from sub/", cwd: "bare.git/sub", env: () => ({}) },
    {
      title: "GIT_DIR absolute",
      cwd: ".",
      env: (dir) => ({ GIT_DIR: join(dir, "bare.git") }),
    },
    { title: "GIT_DIR=bare.git", cwd: ".", env: () => ({ GIT_DIR: "bare.git" }) },
    { title: "GIT_DIR=.. from sub/", cwd: "bare.git/sub", env: () => ({ GIT_DIR: ".." }) },
    {
      title: "GIT_INDEX_FILE=my.index from sub/",
      cwd: "bare.git/sub",
      env: () => ({ GIT_INDEX_FILE: "my.index" }),
    },
    // setup_bare_git_dir with core.worktree: setup_explicit_git_dir(".") at the directory
    {
      title: "core.bare with core.worktree, at the bare directory",
      cwd: "bare.git",
      env: () => ({}),
      prepare: (dir) => git(join(dir, "bare.git"), "config", "core.worktree", join(dir, "wt")),
    },
    {
      title: "core.bare with core.worktree, from sub/",
      cwd: "bare.git/sub",
      env: () => ({}),
      prepare: (dir) => git(join(dir, "bare.git"), "config", "core.worktree", join(dir, "wt")),
    },
    // setup_discovered_git_dir under core.bare: set_git_dir(".git", offset != cwd->len)
    { title: "a core.bare .git, at the top", cwd: "n", env: () => ({}), prepare: dotGitBare },
    { title: "a core.bare .git, from sub/", cwd: "n/sub", env: () => ({}), prepare: dotGitBare },
    {
      title: "a core.bare .git with core.worktree, at the top",
      cwd: "n",
      env: () => ({}),
      prepare: (dir) => {
        dotGitBare(dir);
        git(join(dir, "n", ".git"), "config", "core.worktree", join(dir, "wt"));
      },
    },
    // a discovered gitfile: read_gitfile's real path
    {
      title: "a discovered gitfile to the bare repository",
      cwd: "w",
      env: () => ({}),
      prepare: (dir) => {
        mkdirSync(join(dir, "w"));
        writeFileSync(join(dir, "w", ".git"), "gitdir: ../bare.git\n");
      },
    },
    // statewalker/webrun-vcs#800: through symbolic links, $GIT_DIR keeps its spelling, a
    // discovered `.git` link is `.git` at the top and the real path once discovery climbed
    {
      title: "GIT_DIR=l.git, a link to the bare repository",
      cwd: ".",
      env: () => ({ GIT_DIR: "l.git" }),
      prepare: (dir) => symlinkSync("bare.git", join(dir, "l.git")),
    },
    {
      title: "GIT_DIR=../l.git (a link) from a subdirectory",
      cwd: "n",
      env: () => ({ GIT_DIR: "../l.git" }),
      prepare: (dir) => {
        mkdirSync(join(dir, "n"));
        symlinkSync("bare.git", join(dir, "l.git"));
      },
    },
    {
      title: "a .git link to a core.bare .git, at the top",
      cwd: "m",
      env: () => ({}),
      prepare: (dir) => {
        dotGitBare(dir);
        mkdirSync(join(dir, "m", "sub"), { recursive: true });
        symlinkSync("../n/.git", join(dir, "m", ".git"));
      },
    },
    {
      title: "a .git link to a core.bare .git, from sub/",
      cwd: "m/sub",
      env: () => ({}),
      prepare: (dir) => {
        dotGitBare(dir);
        mkdirSync(join(dir, "m", "sub"), { recursive: true });
        symlinkSync("../n/.git", join(dir, "m", ".git"));
      },
    },
    {
      title: "a gitfile naming a link to the bare repository",
      cwd: "w",
      env: () => ({}),
      prepare: (dir) => {
        mkdirSync(join(dir, "w"));
        symlinkSync("bare.git", join(dir, "l.git"));
        writeFileSync(join(dir, "w", ".git"), "gitdir: ../l.git\n");
      },
    },
  ];

  for (const setup of setups) {
    it(`ls-files -s: ${setup.title}`, async () => {
      const fixtureDir = fixture();
      const outcomes: Record<string, Outcome> = {};
      for (const side of ["native", "ours"] as const) {
        const dir = `${fixtureDir}-${side}`;
        execFileSync("cp", ["-a", fixtureDir, dir]);
        const bare = join(dir, "bare.git");
        mkdirSync(join(bare, "sub"));
        for (const file of ["index", "my.index", "sub/my.index", "sub/index"]) {
          writeFileSync(join(bare, file), "garbage\n");
        }
        setup.prepare?.(dir);
        const cwd = join(dir, setup.cwd);
        const vars = setup.env(dir);
        let outcome: Outcome;
        if (side === "native") outcome = run(cwd, ["ls-files", "-s"], vars);
        else {
          const opened = await openOursFromEnvironment(root, cwd, vars);
          const r = await lsFilesStage(opened.git);
          outcome = { ...r, stderr: opened.warnings.map((w) => `${w}\n`).join("") + r.stderr };
        }
        const at = (text: string) =>
          text.split(realpathSync(dir)).join("<dir>").split(dir).join("<dir>");
        outcomes[side] = { ...outcome, stdout: at(outcome.stdout), stderr: at(outcome.stderr) };
      }
      expect(outcomes.ours).toEqual(outcomes.native);
      expect(outcomes.native?.status).toBe(128);
    });
  }

  // statewalker/webrun-vcs#800: commands that do not read the index give native's output
  // through the same links, the corrupt index notwithstanding
  for (const setup of setups.filter((s) => /link/.test(s.title))) {
    it(`rev-parse HEAD and rev-list --count HEAD: ${setup.title}`, async () => {
      const fixtureDir = fixture();
      const outcomes: Record<string, Outcome[]> = {};
      for (const side of ["native", "ours"] as const) {
        const dir = `${fixtureDir}-${side}`;
        execFileSync("cp", ["-a", fixtureDir, dir]);
        writeFileSync(join(dir, "bare.git", "index"), "garbage\n");
        setup.prepare?.(dir);
        const cwd = join(dir, setup.cwd);
        const vars = setup.env(dir);
        if (side === "native") {
          outcomes[side] = [
            run(cwd, ["rev-parse", "HEAD"], vars),
            run(cwd, ["rev-list", "--count", "HEAD"], vars),
          ];
        } else {
          const { git } = await openOursFromEnvironment(root, cwd, vars);
          const parsed = await git.revParse().addArgument("HEAD").call();
          let count = 0;
          for await (const _ of await git.log().call()) count++;
          outcomes[side] = [
            { status: 0, stdout: parsed.lines.map((l) => `${l}\n`).join(""), stderr: "" },
            { status: 0, stdout: `${count}\n`, stderr: "" },
          ];
        }
      }
      expect(outcomes.ours).toEqual(outcomes.native);
      expect(outcomes.native?.[1]).toEqual({ status: 0, stdout: "2\n", stderr: "" });
    });
  }

  // A `.git` link to a non-bare repository's `.git` (statewalker/webrun-vcs#800, #803): the
  // working copy opens over the corrupt index, `status` dies naming `.git/index` (git moved
  // to the top) and `log` gives native's output
  it("a .git link to a non-bare .git with a corrupt index: status dies, log succeeds", async () => {
    const fixtureDir = fixture();
    const outcomes: Record<string, Outcome[]> = {};
    for (const side of ["native", "ours"] as const) {
      const dir = `${fixtureDir}-${side}`;
      execFileSync("cp", ["-a", fixtureDir, dir]);
      writeFileSync(join(dir, "src", ".git", "index"), "garbage\n");
      mkdirSync(join(dir, "m", "sub"), { recursive: true });
      symlinkSync("../src/.git", join(dir, "m", ".git"));
      const results: Outcome[] = [];
      for (const cwd of [join(dir, "m"), join(dir, "m", "sub")]) {
        if (side === "native") {
          results.push(run(cwd, ["status", "--porcelain"]), run(cwd, ["log", "--oneline"]));
          continue;
        }
        const { git } = await openOursFromEnvironment(root, cwd, {});
        try {
          const text = (await git.status().callText({ format: "porcelain" })).text;
          results.push({ status: 0, stdout: text, stderr: "" });
        } catch (error) {
          results.push(died(error));
        }
        results.push({
          status: 0,
          stdout: await git.log().callText({ oneline: true }),
          stderr: "",
        });
      }
      outcomes[side] = results;
    }
    expect(outcomes.ours).toEqual(outcomes.native);
    expect(outcomes.native?.[0]).toEqual({
      status: 128,
      stdout: "",
      stderr: "fatal: .git/index: index file smaller than expected\n",
    });
  });
});

// statewalker/webrun-vcs#803: a corrupt index never fails the opening of a repository, with
// or without a worktree; only the commands reading it die, the file named as git's setup
// names it (repo->index_file), and a repository setup leaves without a worktree (a directory
// inside a non-bare `.git`, `GIT_IMPLICIT_WORK_TREE=0`) opens as git runs there: index-only
// plumbing reads its index, worktree commands die `this operation must be run in a work tree`
describeGit("a corrupt index without (or with) a worktree against native git", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "nonbare-index-native-"));
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  interface Case {
    title: string;
    /** where git runs, relative to the fixture's directory */
    cwd: string;
    /** the variables, given the side's absolute fixture directory */
    env: (dir: string) => Record<string, string>;
  }
  // `src` is the non-bare repository (with a linked worktree `lw`), `bare.git` a bare one,
  // `wt` an empty directory given as $GIT_WORK_TREE; every index file is garbage
  const cases: Case[] = [
    { title: "cwd nb/.git", cwd: "src/.git", env: () => ({}) },
    { title: "cwd nb/.git/refs", cwd: "src/.git/refs", env: () => ({}) },
    {
      title: "GIT_DIR=.git GIT_IMPLICIT_WORK_TREE=0 from nb",
      cwd: "src",
      env: () => ({ GIT_DIR: ".git", GIT_IMPLICIT_WORK_TREE: "0" }),
    },
    {
      title: "GIT_DIR=<bare> (relative) GIT_WORK_TREE=wt from inside nb/.git",
      cwd: "src/.git",
      env: () => ({ GIT_DIR: "../../bare.git", GIT_WORK_TREE: "../../wt" }),
    },
    {
      title: "GIT_DIR=<bare> (absolute) GIT_WORK_TREE=wt from inside nb/.git",
      cwd: "src/.git",
      env: (dir) => ({ GIT_DIR: join(dir, "bare.git"), GIT_WORK_TREE: "../../wt" }),
    },
    {
      title: "GIT_DIR=<bare> (relative) GIT_WORK_TREE=wt from inside .git/worktrees/<id>",
      cwd: "src/.git/worktrees/lw",
      env: () => ({ GIT_DIR: "../../../../bare.git", GIT_WORK_TREE: "../../../../wt" }),
    },
    {
      title: "GIT_DIR=<bare> (absolute) GIT_WORK_TREE=wt from inside .git/worktrees/<id>",
      cwd: "src/.git/worktrees/lw",
      env: (dir) => ({ GIT_DIR: join(dir, "bare.git"), GIT_WORK_TREE: join(dir, "wt") }),
    },
    { title: "a plain worktree", cwd: "src", env: () => ({}) },
    { title: "a plain worktree, from a subdirectory", cwd: "src/d", env: () => ({}) },
    { title: "a linked worktree", cwd: "lw", env: () => ({}) },
    {
      title: "GIT_DIR=../.git GIT_WORK_TREE=.. from below the worktree's top",
      cwd: "src/d",
      env: () => ({ GIT_DIR: "../.git", GIT_WORK_TREE: ".." }),
    },
    {
      title: "GIT_DIR=bare.git GIT_WORK_TREE=wt from outside the worktree",
      cwd: ".",
      env: () => ({ GIT_DIR: "bare.git", GIT_WORK_TREE: "wt" }),
    },
  ];

  /**
   * A copy of the fixture with a linked worktree (made in the copy: its admin files name the
   * copy's paths) and every index file garbage.
   */
  function corrupt(fixtureDir: string, dir: string): void {
    execFileSync("cp", ["-a", fixtureDir, dir]);
    execFileSync("git", ["-C", join(dir, "src"), "worktree", "add", "-q", "../lw"], {
      env: nativeGitEnv(root),
      stdio: "pipe",
    });
    mkdirSync(join(dir, "wt"));
    for (const index of ["src/.git/index", "src/.git/worktrees/lw/index", "bare.git/index"]) {
      writeFileSync(join(dir, index), "garbage\n");
    }
  }

  type Step = { args: string[]; ours: Ours };
  const lsFiles: Step = { args: ["ls-files", "-s"], ours: lsFilesStage };
  const logOneline: Step = {
    args: ["log", "--oneline"],
    ours: async (git) => ({
      status: 0,
      stdout: await git.log().callText({ oneline: true }),
      stderr: "",
    }),
  };
  const revParseHead: Step = {
    args: ["rev-parse", "HEAD"],
    ours: async (git) => {
      const r = await git.revParse().addArgument("HEAD").call();
      return { status: 0, stdout: r.lines.map((l) => `${l}\n`).join(""), stderr: "" };
    },
  };
  const status: Step = {
    args: ["status", "--porcelain"],
    ours: async (git) => {
      try {
        return {
          status: 0,
          stdout: (await git.status().callText({ format: "porcelain" })).text,
          stderr: "",
        };
      } catch (error) {
        return died(error);
      }
    },
  };
  const caught =
    (step: Step): Ours =>
    async (git) => {
      try {
        return await step.ours(git);
      } catch (error) {
        return died(error);
      }
    };

  /** Native git and ours run `steps` in copies of one corrupt fixture, outcomes compared. */
  async function compare(c: Case, steps: Step[], open: "environment" | "discovery") {
    const fixtureDir = fixture();
    const sides: Record<string, Outcome[]> = {};
    for (const side of ["native", "ours"] as const) {
      const dir = `${fixtureDir}-${side}`;
      corrupt(fixtureDir, dir);
      const cwd = join(dir, c.cwd);
      const vars = c.env(dir);
      const outcomes: Outcome[] = [];
      for (const step of steps) {
        if (side === "native") outcomes.push(run(cwd, step.args, vars));
        else {
          const git =
            open === "environment"
              ? (await openOursFromEnvironment(root, cwd, vars)).git
              : await openOursAt(root, cwd);
          outcomes.push(await caught(step)(git));
        }
      }
      const at = (text: string) =>
        text.split(realpathSync(dir)).join("<dir>").split(dir).join("<dir>");
      sides[side] = outcomes.map((o) => ({ ...o, stdout: at(o.stdout), stderr: at(o.stderr) }));
    }
    steps.forEach((step, i) => {
      expect(sides.ours?.[i], `${c.title}: git ${step.args.join(" ")}`).toEqual(sides.native?.[i]);
    });
    return sides.native ?? [];
  }

  for (const c of cases) {
    it(`ls-files dies, log and rev-parse succeed: ${c.title}`, async () => {
      const native = await compare(c, [lsFiles, logOneline, revParseHead], "environment");
      expect(native[0]?.status).toBe(128);
      expect(native[0]?.stderr).toContain("index file smaller than expected");
      expect(native[1]?.status).toBe(0);
    });
  }

  it("a worktree command from inside nb/.git dies as git does", async () => {
    const native = await compare(cases[0] as Case, [status], "environment");
    expect(native[0]?.stderr).toBe("fatal: this operation must be run in a work tree\n");
  });

  it("a plain worktree: status dies with .git/index, log succeeds (environment and discovery)", async () => {
    for (const open of ["environment", "discovery"] as const) {
      // (openOursAt roots its FilesApi at the directory given, the worktree's top: a plain
      // worktree's only)
      const tops = cases.filter((x) => /^a (plain|linked) worktree/.test(x.title));
      for (const c of open === "discovery"
        ? tops.filter((x) => x.title === "a plain worktree")
        : tops) {
        const native = await compare(c, [status, logOneline], open);
        expect(native[0]?.status).toBe(128);
        expect(native[1]?.status).toBe(0);
      }
    }
  });

  it("another worktree's corrupt index is not named after this one's", async () => {
    const fixtureDir = fixture();
    const dir = `${fixtureDir}-other-index`;
    execFileSync("cp", ["-a", fixtureDir, dir]);
    execFileSync("git", ["-C", join(dir, "src"), "worktree", "add", "-q", "../lw"], {
      env: nativeGitEnv(root),
      stdio: "pipe",
    });
    writeFileSync(join(dir, "src/.git/worktrees/lw/index"), "garbage\n");
    const git = await openOursAt(root, join(dir, "src"));
    const error = await git
      .gc()
      .call()
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    // native gc dies `fatal: .git/worktrees/lw/index: ...`; the intact .git/index is never blamed
    const text = error instanceof Error ? `${error.message}\n${JSON.stringify(error)}` : "";
    expect(text).not.toContain("fatal: .git/index:");
  });
});

/**
 * `read-tree --index-output=<file>` without a worktree (statewalker/webrun-vcs#829): read-tree
 * without `-u` does not chdir, so `commit_lock_file_to` renames the index's lock to `<file>`
 * relative to where git's setup stayed (the directory it started in), never relative to the
 * index file; an absolute name is a host path. No `t/` test covers it: native git decides.
 */
describeGit("read-tree --index-output in a bare repository against native git", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "bare-index-output-native-"));
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  interface Scenario {
    /** where git starts, relative to the fixture's copy */
    cwd: string;
    /** the `--index-output` value; `<dir>` is the copy's absolute path */
    output: string;
    /** where the file should appear, relative to the copy (undefined: nowhere) */
    expected: string | undefined;
    vars?: Record<string, string>;
    setup?: (dir: string) => void;
  }

  const scenarios: [string, Scenario][] = [
    [
      "GIT_DIR=. in the git directory",
      { cwd: "bare.git", output: "out", expected: "bare.git/out", vars: { GIT_DIR: "." } },
    ],
    [
      "--git-dir from the parent",
      { cwd: ".", output: "out", expected: "out", vars: { GIT_DIR: "bare.git" } },
    ],
    [
      "discovered from a subdirectory",
      {
        cwd: "bare.git/sub",
        output: "out",
        expected: "bare.git/sub/out",
        setup: (d) => mkdirSync(join(d, "bare.git/sub")),
      },
    ],
    [
      "an absolute name outside the repository",
      {
        cwd: "bare.git",
        output: "<dir>/elsewhere/out",
        expected: "elsewhere/out",
        vars: { GIT_DIR: "." },
        setup: (d) => mkdirSync(join(d, "elsewhere")),
      },
    ],
    [
      "GIT_INDEX_FILE in another directory",
      {
        cwd: "bare.git",
        output: "out",
        expected: "bare.git/out",
        vars: { GIT_DIR: ".", GIT_INDEX_FILE: "<dir>/idx/my.index" },
        setup: (d) => mkdirSync(join(d, "idx")),
      },
    ],
    [
      "a name through a symbolic link to a directory",
      {
        cwd: "bare.git",
        output: "linkdir/out",
        expected: "bare.git/realdir/out",
        vars: { GIT_DIR: "." },
        setup: (d) => {
          mkdirSync(join(d, "bare.git/realdir"));
          symlinkSync("realdir", join(d, "bare.git/linkdir"));
        },
      },
    ],
    [
      "a missing directory",
      { cwd: "bare.git", output: "no/such/out", expected: undefined, vars: { GIT_DIR: "." } },
    ],
  ];

  for (const [title, scenario] of scenarios) {
    it(`read-tree --index-output: ${title}`, async () => {
      const fixtureDir = fixture();
      const sides: Record<string, unknown> = {};
      for (const side of ["native", "ours"] as const) {
        const dir = realpathSync(`${fixtureDir}`).concat(`-${side}`);
        execFileSync("cp", ["-a", fixtureDir, dir]);
        scenario.setup?.(dir);
        const cwd = join(dir, scenario.cwd);
        const fill = (value: string) => value.replaceAll("<dir>", dir);
        const vars = Object.fromEntries(
          Object.entries(scenario.vars ?? {}).map(([k, v]) => [k, fill(v)]),
        );
        const output = fill(scenario.output);
        let outcome: Outcome;
        if (side === "native") {
          outcome = run(cwd, ["read-tree", `--index-output=${output}`, "HEAD"], vars);
        } else {
          const { git } = await openOursFromEnvironment(root, cwd, vars);
          try {
            const r = await git.readTree().addTree("HEAD").setIndexOutput(output).call();
            outcome = { status: 0, stdout: "", stderr: r.warnings.map((w) => `${w}\n`).join("") };
          } catch (error) {
            outcome = died(error);
          }
        }
        const read = (path: string) =>
          existsSync(join(dir, path)) ? readFileSync(join(dir, path)).toString("hex") : undefined;
        sides[side] = {
          outcome,
          output: scenario.expected === undefined ? undefined : read(scenario.expected),
          // nothing else written: no index, nor the file in the git directory or the index's
          index: read("bare.git/index"),
          indexFile: read("idx/my.index"),
          inGitDir: scenario.expected === "bare.git/out" ? undefined : read("bare.git/out"),
          inSub: read("bare.git/sub/out"),
          inParent: scenario.expected === "out" ? undefined : read("out"),
        };
      }
      expect(sides.ours).toEqual(sides.native);
      const native = sides.native as { outcome: Outcome; output: string | undefined };
      if (scenario.expected === undefined) {
        expect(native.outcome).toEqual({
          status: 128,
          stdout: "",
          stderr: "fatal: unable to write new index file\n",
        });
      } else {
        expect(native.outcome.status).toBe(0);
        expect(native.output).toBeDefined();
      }
    });
  }
});

/**
 * Column layouts of `git branch`, `git tag -l` and `git status` against native git
 * (column.c through builtin/branch.c's `print_columns`, builtin/tag.c's `git column` child
 * and wt-status.c's `wt_longstatus_print_other`): `--column[=<options>]`, `--no-column`,
 * `column.ui`, `column.branch`, `column.tag` and `column.status` at fixed `$COLUMNS`, the
 * refusals (`--column -v`, `--column -n`, bad values), and the default (non-column) output
 * unchanged. Checked against the git on PATH (2.43 locally, 2.5x on CI).
 */
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type Git, ListBranchMode } from "../src/index.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { gitOut, gitRun, openRepo, putFile, testEnv } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

let root = "";

interface Outcome {
  status: number | null;
  stdout: string;
  stderr: string;
}

const latin1 = (text: string) => Buffer.from(text, "utf8").toString("latin1");

/** Our command's outcome: its text, or the death it throws (git's lines and exit status). */
async function oursOutcome(run: () => Promise<string>): Promise<Outcome> {
  try {
    return { status: 0, stdout: latin1(await run()), stderr: "" };
  } catch (error) {
    const e = error as { message: string; exitCode?: number };
    return { status: e.exitCode ?? 128, stdout: "", stderr: `${e.message}\n` };
  }
}

/** Native `git <args>` and ours (`run` over our working copy) give the same bytes. */
async function twin(
  dir: string,
  args: string[],
  run: (g: Git) => Promise<string>,
  columns?: string,
): Promise<Outcome> {
  const env: Record<string, string> = columns !== undefined ? { COLUMNS: columns } : {};
  const native = gitRun(root, dir, args, env);
  const g = await openRepo(root, dir, env);
  const ours = await oursOutcome(() => run(g));
  // our usage errors carry git's first line only
  if (native.status === 129) native.stderr = `${native.stderr.split("\n")[0]}\n`;
  expect(ours, `${args.join(" ")} (COLUMNS=${columns})`).toEqual(native);
  return native;
}

const git = (dir: string, args: string[]) => gitOut(root, dir, args);

/** t3200's branches and t7004's tags over one commit. */
function setupRefs(dir: string) {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  putFile(dir, "f", "f\n");
  git(dir, ["add", "f"]);
  git(dir, ["commit", "-qm", "Foo"]);
  for (const b of [
    "a/b/c",
    "abc",
    "bam",
    "bar",
    "foo",
    "j/k",
    "l",
    "m/m",
    "mb",
    "n",
    "o/o",
    "o/p",
    "q",
    "r",
    "topic",
  ]) {
    git(dir, ["branch", b]);
  }
  for (const t of ["a1", "aa1", "cba", "t210", "t211", "v0.2.1", "v1.0", "v1.0.1", "v1.1.3"]) {
    git(dir, ["tag", t]);
  }
}

describeGit("column layouts of branch, tag and status, native twins", () => {
  let refs = "";
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "column-listings-"));
    refs = join(root, "refs");
    setupRefs(refs);
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  const branch =
    (option?: string | boolean, more: (c: ReturnType<Git["branchList"]>) => void = () => {}) =>
    async (g: Git) => {
      const c = g.branchList();
      if (option !== undefined) c.setColumn(option);
      more(c);
      return (await c.callText()).output;
    };
  const tag =
    (option?: string | boolean, more: (c: ReturnType<Git["tagList"]>) => void = () => {}) =>
    async (g: Git) => {
      const c = g.tagList();
      if (option !== undefined) c.setColumn(option);
      more(c);
      return (await c.callText()).output;
    };

  it('t3200-branch.sh: "git branch --column"', async () => {
    const n = await twin(refs, ["branch", "--column=column"], branch("column"), "81");
    expect(n.stdout).toBe(
      "  a/b/c   bam     foo     l     * main    n       o/p     r\n" +
        "  abc     bar     j/k     m/m     mb      o/o     q       topic\n",
    );
  });

  it('t3200-branch.sh: "git branch --column with an extremely long branch name"', async () => {
    const part = "this/is/a/part/of/long/branch/name";
    const long = `z${part}/${part}/${part}/${part}`;
    git(refs, ["branch", long]);
    try {
      await twin(refs, ["branch", "--column=column"], branch("column"), "80");
    } finally {
      git(refs, ["branch", "-d", long]);
    }
  });

  it('t3200-branch.sh: "git branch with column.*"', async () => {
    git(refs, ["config", "column.ui", "column"]);
    git(refs, ["config", "column.branch", "dense"]);
    try {
      await twin(refs, ["branch"], branch(), "80");
    } finally {
      git(refs, ["config", "--unset", "column.branch"]);
      git(refs, ["config", "--unset", "column.ui"]);
    }
  });

  it('t3200-branch.sh: "git branch --column -v should fail"', async () => {
    const n = await twin(
      refs,
      ["branch", "--column", "-v"],
      branch(true, (c) => c.setVerbose(1)),
    );
    expect(n.status).toBe(128);
  });

  it('t3200-branch.sh: "git branch -v with column.ui ignored"', async () => {
    git(refs, ["config", "column.ui", "column"]);
    try {
      await twin(
        refs,
        ["branch", "-v"],
        branch(undefined, (c) => c.setVerbose(1)),
        "80",
      );
      await twin(
        refs,
        ["branch", "-v", "--column=never"],
        branch("never", (c) => c.setVerbose(1)),
        "80",
      );
    } finally {
      git(refs, ["config", "--unset", "column.ui"]);
    }
  });

  it("branch: layouts, options over the configuration, -a, refusals", async () => {
    for (const mode of ["row", "row,dense", "column,dense", "plain", "never", "auto", "dense"]) {
      await twin(refs, ["branch", `--column=${mode}`], branch(mode), "60");
    }
    await twin(refs, ["branch", "--column"], branch(true), "60");
    await twin(refs, ["branch", "--no-column"], branch(false), "60");
    await twin(refs, ["branch"], branch(), "60");
    git(refs, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(refs, ["update-ref", "refs/remotes/origin/feature/x", "HEAD"]);
    try {
      await twin(
        refs,
        ["branch", "-a", "--column=row"],
        branch("row", (c) => c.setListMode(ListBranchMode.ALL)),
        "50",
      );
    } finally {
      git(refs, ["update-ref", "-d", "refs/remotes/origin/main"]);
      git(refs, ["update-ref", "-d", "refs/remotes/origin/feature/x"]);
    }
    await twin(
      refs,
      ["branch", "--format=%(refname:short)", "--omit-empty", "--column=row", "--list", "a*"],
      branch("row", (c) => c.setFormat("%(refname:short)").setOmitEmpty(true).setPatterns("a*")),
      "50",
    );
    git(refs, ["config", "column.ui", "row,dense"]);
    try {
      await twin(refs, ["branch", "--no-column"], branch(false), "50");
      await twin(refs, ["branch", "--column"], branch(true), "50");
      await twin(refs, ["branch", "--column=column"], branch("column"), "50");
      await twin(
        refs,
        ["branch", "--column=never", "-v"],
        branch("never", (c) => c.setVerbose(1)),
        "50",
      );
    } finally {
      git(refs, ["config", "--unset", "column.ui"]);
    }
    expect((await twin(refs, ["branch", "--column=bogus"], branch("bogus"))).status).toBe(129);
    git(refs, ["config", "column.branch", "row,bogus"]);
    try {
      expect((await twin(refs, ["branch"], branch())).status).toBe(128);
    } finally {
      git(refs, ["config", "--unset", "column.branch"]);
    }
  });

  it('t7004-tag.sh: "listing tags in column"', async () => {
    const n = await twin(refs, ["tag", "-l", "--column=row"], tag("row"), "41");
    expect(n.stdout).toBe("a1      aa1     cba     t210    t211\nv0.2.1  v1.0    v1.0.1  v1.1.3\n");
  });

  it('t7004-tag.sh: "listing tags in column with column.*"', async () => {
    git(refs, ["config", "column.tag", "row"]);
    git(refs, ["config", "column.ui", "dense"]);
    try {
      await twin(refs, ["tag", "-l"], tag(), "40");
    } finally {
      git(refs, ["config", "--unset", "column.tag"]);
      git(refs, ["config", "--unset", "column.ui"]);
    }
  });

  it('t7004-tag.sh: "listing tag with -n --column should fail"', async () => {
    const n = await twin(
      refs,
      ["tag", "--column", "-n"],
      tag(true, (c) => c.setLines(1)),
    );
    expect(n.status).toBe(128);
  });

  it('t7004-tag.sh: "listing tags -n in column with column.ui ignored"', async () => {
    git(refs, ["config", "column.ui", "row dense"]);
    try {
      await twin(
        refs,
        ["tag", "-l", "-n"],
        tag(undefined, (c) => c.setLines(1)),
        "40",
      );
      await twin(
        refs,
        ["tag", "-l", "-n0"],
        tag(undefined, (c) => c.setLines(0)),
        "40",
      );
    } finally {
      git(refs, ["config", "--unset", "column.ui"]);
    }
  });

  it("tag: layouts, formats with several lines, refusals", async () => {
    for (const mode of ["column", "column,dense", "row,dense", "plain", "never", "auto"]) {
      await twin(refs, ["tag", "-l", `--column=${mode}`], tag(mode), "30");
    }
    await twin(refs, ["tag", "-l"], tag(), "30");
    await twin(refs, ["tag", "-l", "--column"], tag(true), "30");
    // the child reads the listing line by line: a format's newline splits a tag in two
    await twin(
      refs,
      ["tag", "-l", "--column=row", "--format=%(refname:short)%0a-"],
      tag("row", (c) => c.setFormat("%(refname:short)%0a-")),
      "30",
    );
    await twin(
      refs,
      ["tag", "-l", "--column=row", "x*"],
      tag("row", (c) => c.setPatterns("x*")),
      "30",
    );
    expect((await twin(refs, ["tag", "-l", "--column=bogus"], tag("bogus"))).status).toBe(129);
    git(refs, ["config", "column.tag", "nope"]);
    try {
      expect((await twin(refs, ["tag", "-l"], tag())).status).toBe(128);
      // column.tag is not branch's
      await twin(refs, ["branch"], branch(), "30");
    } finally {
      git(refs, ["config", "--unset", "column.tag"]);
    }
  });

  describe("status", () => {
    let dir = "";
    beforeAll(() => {
      // t7508's setup: a branch diverged from its upstream, staged, changed and new files
      dir = join(root, "status");
      mkdirSync(dir, { recursive: true });
      git(dir, ["init", "-q", "-b", "main"]);
      putFile(dir, ".gitignore", ".gitignore\nexpect*\noutput*\n*.log\n");
      putFile(dir, "dir1/modified", "m\n");
      putFile(dir, "dir2/modified", "m\n");
      git(dir, ["add", "dir1/modified", "dir2/modified"]);
      git(dir, ["commit", "-qm", "base"]);
      git(dir, ["branch", "upstream"]);
      putFile(dir, "m1", "m\n");
      git(dir, ["add", "m1"]);
      git(dir, ["commit", "-qm", "m1"]);
      git(dir, ["branch", "--set-upstream-to", "upstream"]);
      git(dir, ["rm", "-q", "--cached", "dir2/modified"]);
      putFile(dir, "dir2/added", "3\n");
      git(dir, ["add", "dir2/added"]);
      putFile(dir, "dir1/modified", "1\n");
      putFile(dir, "untracked", "");
      putFile(dir, "dir1/untracked", "");
      putFile(dir, "dir2/untracked", "");
      putFile(dir, "a.log", "");
      putFile(dir, "dir1/b.log", "");
    });

    const status =
      (options: Parameters<ReturnType<Git["status"]>["callText"]>[0] = {}, ignored = false) =>
      async (g: Git) => {
        const c = g.status().setUntrackedFiles("all");
        if (ignored) c.setIgnored("traditional");
        return (await c.callText(options)).text;
      };

    it('t7508-status.sh: "status --column"', async () => {
      git(dir, ["config", "status.displayCommentPrefix", "true"]);
      try {
        await twin(
          dir,
          ["status", "-uall", "--column=column dense"],
          status({ column: "column dense" }),
          "50",
        );
      } finally {
        git(dir, ["config", "--unset", "status.displayCommentPrefix"]);
      }
    });

    it('t7508-status.sh: "status --column status.displayCommentPrefix=false"', async () => {
      await twin(
        dir,
        ["status", "-uall", "--column=column dense"],
        status({ column: "column dense" }),
        "49",
      );
    });

    it("column.status, column.ui, the ignored list, colors, other formats", async () => {
      for (const [k, v] of [
        ["column.status", "always"],
        ["column.ui", "always"],
        ["column.status", "row"],
        ["column.ui", "row,dense"],
        ["column.status", "never"],
      ] as const) {
        git(dir, ["config", k, v]);
        try {
          await twin(dir, ["status", "-uall"], status(), "40");
          await twin(dir, ["status", "-uall", "--ignored"], status({}, true), "40");
          await twin(dir, ["status", "-uall", "--no-column"], status({ column: false }), "40");
          await twin(dir, ["status", "-uall", "-s"], status({ format: "short" }), "40");
          await twin(
            dir,
            ["status", "-uall", "--porcelain"],
            status({ format: "porcelain" }),
            "40",
          );
          git(dir, ["config", "color.status", "always"]);
          try {
            await twin(dir, ["status", "-uall"], status(), "40");
            git(dir, ["config", "status.displayCommentPrefix", "true"]);
            await twin(dir, ["status", "-uall", "--ignored"], status({}, true), "40");
          } finally {
            git(dir, ["config", "--unset", "color.status"]);
            git(dir, ["config", "--unset-all", "status.displayCommentPrefix"]);
          }
        } finally {
          git(dir, ["config", "--unset", k]);
        }
      }
      // the default (no column) output, then the refusals
      await twin(dir, ["status", "-uall"], status(), "40");
      await twin(
        dir,
        ["status", "--column=row"],
        async (g) => (await g.status().callText({ column: "row" })).text,
        "40",
      );
      expect(
        (await twin(dir, ["status", "--column=bogus"], status({ column: "bogus" }))).status,
      ).toBe(129);
      git(dir, ["config", "column.status", "dense,x"]);
      try {
        expect((await twin(dir, ["status"], status())).status).toBe(128);
      } finally {
        git(dir, ["config", "--unset", "column.status"]);
      }
    });
  });

  // statewalker/webrun-vcs#612: git_commit_config calls git_status_config, git_clean_config
  // reads column.ui/column.clean, both before anything is done
  describe("commit and clean refuse a bad column.* value, as git", () => {
    let dir = "";
    beforeAll(() => {
      dir = join(root, "column-deaths");
      git(root, ["init", "-q", "-b", "main", dir]);
      putFile(dir, "f", "f\n");
      git(dir, ["add", "f"]);
      git(dir, ["commit", "-qm", "base"]);
      putFile(dir, "untracked.txt", "u\n");
    });

    /** `-c <key>=<value>`: git's GIT_CONFIG_COUNT for both. */
    const dashC = (key: string, value: string) => {
      const base = testEnv(root);
      const n = Number(base.GIT_CONFIG_COUNT ?? "0");
      return {
        GIT_CONFIG_COUNT: String(n + 1),
        [`GIT_CONFIG_KEY_${n}`]: key,
        [`GIT_CONFIG_VALUE_${n}`]: value,
      };
    };
    const head = () => git(dir, ["rev-parse", "HEAD"]).trim();
    const commit = async (g: Git) => {
      await g.commit().setAllowEmpty(true).setMessage("x").call();
      return "";
    };
    const clean = (dryRun: boolean) => async (g: Git) => {
      const result = await g.clean().setDryRun(dryRun).call();
      return [...result.cleaned]
        .map((p) => `${dryRun ? "Would remove" : "Removing"} ${p}\n`)
        .join("");
    };

    /** Both die the same way, and neither commits nor removes anything. */
    async function bothDie(args: string[], run: (g: Git) => Promise<string>, extra = {}) {
      const before = head();
      const native = gitRun(root, dir, args, extra);
      const g = await openRepo(root, dir, extra);
      const ours = await oursOutcome(() => run(g));
      expect(ours, args.join(" ")).toEqual(native);
      expect(native.status).toBe(128);
      expect(head()).toBe(before);
      expect(git(dir, ["ls-files", "-o", "--exclude-standard"])).toBe("untracked.txt\n");
    }

    it("commit with a bad column.status or column.ui", async () => {
      for (const key of ["column.status", "column.ui"]) {
        await bothDie(["commit", "-q", "--allow-empty", "-m", "x"], commit, dashC(key, "bogus"));
        git(dir, ["config", key, "dense,bogus"]);
        try {
          await bothDie(["commit", "-q", "--allow-empty", "-m", "x"], commit);
        } finally {
          git(dir, ["config", "--unset", key]);
        }
      }
      // column.clean is not commit's
      git(dir, ["config", "column.clean", "bogus"]);
      try {
        const before = head();
        const g = await openRepo(root, dir);
        await commit(g);
        expect(head()).not.toBe(before);
        git(dir, ["reset", "-q", "--soft", before]);
      } finally {
        git(dir, ["config", "--unset", "column.clean"]);
      }
    });

    it("clean -n and -f with a bad column.ui or column.clean", async () => {
      for (const key of ["column.ui", "column.clean"]) {
        await bothDie(["clean", "-n"], clean(true), dashC(key, "bogus"));
        await bothDie(["clean", "-f"], clean(false), dashC(key, "bogus"));
        git(dir, ["config", key, "row,bogus"]);
        try {
          await bothDie(["clean", "-n"], clean(true));
          await bothDie(["clean", "-f"], clean(false));
        } finally {
          git(dir, ["config", "--unset", key]);
        }
      }
      // column.status is not clean's
      git(dir, ["config", "column.status", "bogus"]);
      try {
        await twin(dir, ["clean", "-n"], clean(true));
      } finally {
        git(dir, ["config", "--unset", "column.status"]);
      }
    });
  });
});

/**
 * `git rev-list --objects` against native git (the one on PATH, and `$GIT3` when set):
 * list-objects.c's traverse_commit_list over the revision walk, its commits first, then the
 * tags, trees and blobs given and each shown commit's tree, `show_object_with_name`'s names
 * (a space and nothing for a root tree, names cut at a newline), the pathspec pruning the
 * trees and the trees of the uninteresting parents left out (mark_edges_uninteresting).
 * Each case runs native rev-list and ours over one repository and compares stdout, stderr
 * and the exit status (statewalker/webrun-vcs#615).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createGitFilesBackend, openGitLinkedWorktrees } from "@statewalker/vcs-store-files";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GitApiError } from "../src/errors/index.js";
import { Git } from "../src/index.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { nativeGit3Env } from "./native-git3.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() ? describe : describe.skip;

interface Outcome {
  status: number;
  stdout: string;
  stderr: string;
}

interface NativeGit {
  label: string;
  binary: string;
  env(home: string): Record<string, string>;
}

const gits: NativeGit[] = [{ label: "git on PATH", binary: "git", env: nativeGitEnv }];
if (process.env.GIT3 && existsSync(process.env.GIT3)) {
  gits.push({ label: "$GIT3", binary: process.env.GIT3, env: nativeGit3Env });
}

let root: string;
let time = 1112911993;

function run(git: NativeGit, cwd: string, args: string[]): Outcome {
  const date = `${time} -0700`;
  const r = spawnSync(git.binary, args, {
    cwd,
    env: {
      ...git.env(root),
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
      GIT_DEFAULT_REF_FORMAT: "files",
    },
  });
  return {
    status: r.status ?? 1,
    stdout: (r.stdout ?? Buffer.alloc(0)).toString("latin1"),
    stderr: (r.stderr ?? Buffer.alloc(0)).toString("utf8"),
  };
}

function ok(git: NativeGit, cwd: string, ...args: string[]): string {
  const r = run(git, cwd, args);
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

/** test_tick, then a commit of what is staged */
function commit(git: NativeGit, dir: string, message: string): void {
  time += 60;
  ok(git, dir, "commit", "-q", "--allow-empty", "-m", message);
}

function put(dir: string, path: string, content: string): void {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), content);
}

async function openOurs(git: NativeGit, dir: string): Promise<Git> {
  const files = createNodeFilesApi({ rootDir: root });
  const gitDir = `${relative(root, dir)}/.git`;
  const environment = createNodeGitHostEnvironment({ env: git.env(root) });
  const { history } = await createGitFilesBackend({ files, gitDir, environment });
  const worktrees = await openGitLinkedWorktrees({ files, gitDir, history, environment });
  return Git.fromWorkingCopy(await worktrees.openCurrent());
}

/** `git rev-list <args>` mapped onto our RevListCommand. */
async function ours(git: NativeGit, dir: string, args: string[]): Promise<Outcome> {
  const cmd = (await openOurs(git, dir)).revList();
  let paths = false;
  for (const arg of args) {
    if (paths) cmd.addArgument(arg);
    else if (arg === "--") {
      paths = true;
      cmd.addArgument(arg);
    } else if (arg === "--objects") cmd.setObjects(true);
    else if (arg === "--disk-usage") cmd.setDiskUsage(true);
    else if (arg === "--count") cmd.setCount(true);
    else if (arg === "--parents") cmd.setParents(true);
    else if (arg === "--boundary") cmd.setBoundary(true);
    else if (arg === "--first-parent") cmd.setFirstParent(true);
    else if (arg === "--topo-order") cmd.setOrder("topo");
    else if (arg === "--reverse") cmd.setReverse(true);
    else if (arg.startsWith("--max-count=")) cmd.setMaxCount(Number(arg.slice(12)));
    else if (arg.startsWith("--skip=")) cmd.setSkip(Number(arg.slice(7)));
    else if (arg.startsWith("--since=")) cmd.setSince(Number(arg.slice(8)));
    else if (arg.startsWith("--author=")) cmd.addAuthor(arg.slice(9));
    else if (arg === "--no-merges") cmd.setNoMerges(true);
    else if (arg.startsWith("--filter=")) cmd.setFilter(arg.slice(9));
    else if (arg === "--bisect") cmd.setBisect("bisect");
    else if (arg === "--bisect-vars") cmd.setBisect("vars");
    else if (arg === "--bisect-all") cmd.setBisectAll(true);
    else cmd.addArgument(arg);
  }
  try {
    const stdout = await cmd.callText();
    return { status: cmd.getExitStatus(), stdout, stderr: "" };
  } catch (error) {
    if (!(error instanceof GitApiError)) throw error;
    return { status: error.exitCode, stdout: "", stderr: `${error.message}\n` };
  }
}

describeGit("git rev-list --objects against native git", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "rev-list-objects-native-"));
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  for (const git of gits) {
    describe(git.label, () => {
      let t6000: string;
      let repo: string;
      const twin = async (dir: string, args: string[]) => {
        const expected = run(git, dir, ["rev-list", ...args]);
        expect(expected.status, expected.stderr).toBe(0);
        expect({ args, ...(await ours(git, dir, args)) }).toEqual({ args, ...expected });
      };

      beforeAll(() => {
        // t6000-rev-list-misc.sh's setup, "rev-list --objects with pathspecs and deeper paths"
        // and "rev-list --objects with pathspecs and copied files"
        t6000 = join(root, `t6000-${git.label.replace(/\W/g, "")}`);
        mkdirSync(t6000);
        ok(git, t6000, "init", "-q", "-b", "main");
        put(t6000, "wanted_file", "content1\n");
        put(t6000, "unwanted_file", "content2\n");
        ok(git, t6000, "add", "wanted_file", "unwanted_file");
        commit(git, t6000, "one");
        put(t6000, "foo/file", "");
        ok(git, t6000, "add", "foo/file");
        commit(git, t6000, "two");
        ok(git, t6000, "checkout", "-q", "--orphan", "junio-testcase");
        ok(git, t6000, "rm", "-q", "-rf", ".");
        put(t6000, "one", "frotz\n");
        put(t6000, "two/three", "frotz\n");
        ok(git, t6000, "add", "one", "two/three");
        commit(git, t6000, "that");

        // a history with a merge, a side branch, tags of commits and of a tree, names with
        // a space and a newline, and a deeper directory
        repo = join(root, `repo-${git.label.replace(/\W/g, "")}`);
        mkdirSync(repo);
        ok(git, repo, "init", "-q", "-b", "main");
        for (const [i, m] of ["one", "two", "three"].entries()) {
          put(repo, `${m}.t`, `${m}\n`);
          put(repo, `d/${m}`, `${m} in d\n`);
          put(repo, `d/e/${m}`, `${m} in e\n`);
          ok(git, repo, "add", ".");
          commit(git, repo, m);
          if (i === 0) ok(git, repo, "tag", "-a", "-m", "v1", "v1");
        }
        ok(git, repo, "checkout", "-q", "-b", "side", "HEAD~1");
        put(repo, "with space", "spaced\n");
        put(repo, "new\nline", "newline\n");
        put(repo, "d/side", "side\n");
        ok(git, repo, "add", ".");
        commit(git, repo, "side");
        ok(git, repo, "checkout", "-q", "main");
        time += 60;
        ok(git, repo, "merge", "-q", "--no-edit", "side");
        put(repo, "d/e/four", "four\n");
        ok(git, repo, "add", ".");
        commit(git, repo, "four");
        const tree = ok(git, repo, "rev-parse", "HEAD~2^{tree}").trim();
        ok(git, repo, "tag", "-a", "-m", "a tree", "treetag", tree);
        ok(git, repo, "tag", "-a", "-m", "nested", "nested", "v1");
      });

      it('t6000-rev-list-misc.sh: "rev-list --objects heeds pathspecs"', async () => {
        await twin(t6000, ["--objects", "main", "--", "wanted_file"]);
      });

      it('t6000-rev-list-misc.sh: "rev-list --objects with pathspecs and deeper paths"', async () => {
        await twin(t6000, ["--objects", "main", "--", "foo"]);
        await twin(t6000, ["--objects", "main", "--", "foo/file"]);
      });

      it('t6000-rev-list-misc.sh: "rev-list --objects with pathspecs and copied files"', async () => {
        await twin(t6000, ["--objects", "HEAD", "two"]);
      });

      it('t6000-rev-list-misc.sh: "rev-list --count --objects"', async () => {
        await twin(t6000, ["--count", "--objects", "HEAD"]);
        await twin(repo, ["--count", "--objects", "--all"]);
      });

      it("lists every object of --all and of ranges", async () => {
        await twin(repo, ["--objects", "--all"]);
        await twin(repo, ["--objects", "main~2..main"]);
        await twin(repo, ["--objects", "^side", "main"]);
        await twin(repo, ["--objects", "side...main"]);
        await twin(repo, ["--objects", "--parents", "main~1..main"]);
      });

      it("lists the tags, trees and blobs given where git's pending objects go", async () => {
        await twin(repo, ["--objects", "HEAD^{tree}", "v1"]);
        await twin(repo, ["--objects", "v1", "HEAD^{tree}"]);
        await twin(repo, ["--objects", "HEAD:d", "HEAD:d/e/four", "v1^{tree}"]);
        await twin(repo, ["--objects", "treetag", "nested", "main~2"]);
        await twin(repo, ["--objects", "main", "^HEAD~1^{tree}"]);
        await twin(repo, ["--objects", "HEAD:", "main~3"]);
        // an object given twice: named by its first mention
        const d = ok(git, repo, "rev-parse", "HEAD:d").trim();
        await twin(repo, ["--objects", d, "HEAD:d"]);
        await twin(repo, ["--objects", "HEAD:d", d]);
      });

      it("takes the walk's options: counts, first parents, boundaries, dates, filters", async () => {
        await twin(repo, ["--objects", "--max-count=1", "main~3..main"]);
        await twin(repo, ["--objects", "--max-count=2", "main"]);
        await twin(repo, ["--objects", "--skip=1", "--max-count=2", "main"]);
        await twin(repo, ["--objects", "--first-parent", "main"]);
        await twin(repo, ["--objects", "--first-parent", "main~3..main"]);
        await twin(repo, ["--objects", "--boundary", "main~2..main"]);
        await twin(repo, ["--objects", "--since=1112912200", "main"]);
        await twin(repo, ["--objects", "--no-merges", "main"]);
        await twin(repo, ["--objects", "--topo-order", "--reverse", "main"]);
        await twin(repo, ["--objects", "--author=nobody", "main"]);
      });

      it("prunes the trees by the pathspec", async () => {
        await twin(repo, ["--objects", "main", "--", "d/e"]);
        await twin(repo, ["--objects", "main", "--", "d/side", "one.t"]);
        await twin(repo, ["--objects", "main", "--", "d/*/four"]);
        await twin(repo, ["--objects", "main", "--", ":(exclude)d"]);
        await twin(repo, ["--objects", "main~2..main", "--", "d"]);
      });

      it("names paths with a space and cuts them at a newline", async () => {
        await twin(repo, ["--objects", "side"]);
        await twin(repo, ["--objects", "side", "--", "with space"]);
      });

      it("counts --disk-usage of those objects", async () => {
        for (const args of [
          ["--max-count=1", "main~3..main"],
          ["--first-parent", "main"],
          ["--boundary", "main~2..main"],
          ["main", "--", "d/e"],
          ["HEAD^{tree}", "v1"],
          ["--since=1112912200", "main"],
        ]) {
          await twin(repo, ["--objects", "--disk-usage", ...args]);
        }
      });

      it("bisects first, then lists the objects of the commits it chose (statewalker/webrun-vcs#698)", async () => {
        // builtin/rev-list.c: find_bisection replaces the walk's commits, then
        // traverse_commit_list lists them and their trees, the edges' trees left out as for
        // the whole walk (mark_edges_uninteresting ran before); --bisect-vars prints its
        // variables alone, after the listing with --bisect-all
        for (const range of [["main~3..main"], ["main"], ["v1..main"], ["side...main"]]) {
          for (const firstParent of [[], ["--first-parent"]]) {
            for (const mode of [
              ["--bisect"],
              ["--bisect-all"],
              ["--bisect-vars"],
              ["--bisect-all", "--bisect-vars"],
            ]) {
              await twin(repo, ["--objects", ...mode, ...firstParent, ...range]);
            }
            // --bisect-all without --objects: each commit and its distance, the refs'
            // decorations first
            await twin(repo, ["--bisect-all", ...firstParent, ...range]);
          }
        }
      });
    });
  }
});

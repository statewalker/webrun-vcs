/**
 * The hunk dependency map and `absorb` against native git (no git counterpart, so native git
 * is the oracle for what they must agree with):
 * - each hunk's dependencies are the commits native `git blame base..tip` names for the
 *   lines it removes (lines a hunk adds between two lines follow GitButler's rule);
 * - `absorb` gives the commits native `git commit --fixup=<c>` per commit's hunks and
 *   `git rebase -i --autosquash <base>` give: `git range-diff` finds every commit equal and
 *   the trees are the same; the worktree keeps its bytes, the left hunks stay in the diff,
 *   and native `git fsck --strict` accepts the repository.
 */

import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitFilesBackend, openGitLinkedWorktrees } from "@statewalker/vcs-store-files";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, describe, expect, it } from "vitest";

import { Git, type HunkDependency } from "../src/index.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const root = mkdtempSync(join(tmpdir(), "absorb-native-"));
afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

let tick = 0;
function env(): Record<string, string> {
  const date = `${1700000000 + tick} +0000`;
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_AUTHOR_NAME: "A U Thor",
    GIT_AUTHOR_EMAIL: "author@example.com",
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: "C O Mitter",
    GIT_COMMITTER_EMAIL: "committer@example.com",
    GIT_COMMITTER_DATE: date,
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "maintenance.auto",
    GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "gc.auto",
    GIT_CONFIG_VALUE_1: "0",
    GIT_EDITOR: ":",
    GIT_SEQUENCE_EDITOR: ":",
  };
}

function git(dir: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd: dir, env: env(), encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${r.status}):\n${r.stdout}${r.stderr}`);
  }
  return r.stdout;
}

const lines = (...xs: string[]) => xs.map((x) => `${x}\n`).join("");
const numbered = (n: number, prefix = "line") =>
  Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`);

/** A repository with a base commit; `commit` writes files and commits them. */
function repository(name: string) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  const write = (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
  };
  const commit = (message: string, files: Record<string, string> = {}, ...extra: string[][]) => {
    write(files);
    for (const step of extra) git(dir, ...step);
    git(dir, "add", "-A");
    tick++;
    git(dir, "commit", "-q", "-m", message);
    return git(dir, "rev-parse", "HEAD").trim();
  };
  return { dir, write, commit };
}

async function openOurs(dir: string): Promise<Git> {
  const files = createNodeFilesApi({ rootDir: dir });
  const environment = createNodeGitHostEnvironment({ env: env() });
  const { history } = await createGitFilesBackend({ files, gitDir: ".git", environment });
  const worktrees = await openGitLinkedWorktrees({
    files,
    gitDir: ".git",
    history,
    environment,
  });
  return Git.fromWorkingCopy(await worktrees.openCurrent());
}

/**
 * The commits native `git blame <base>..<tip>` names for lines `[from, to]` of `path` at
 * the tip (boundary lines, the base's, left out).
 */
function blamed(dir: string, base: string, tip: string, path: string, from: number, to: number) {
  const out = git(dir, "blame", "-s", "-l", "-L", `${from},${to}`, `${base}..${tip}`, "--", path);
  const ids = new Set<string>();
  for (const line of out.split("\n")) {
    if (!line || line.startsWith("^")) continue;
    ids.add(line.slice(0, 40));
  }
  return ids;
}

const sortedIds = (xs: Iterable<string>) => [...xs].sort();
const hunkAt = (hunks: HunkDependency[], path: string, oldStart: number) =>
  hunks.find((h) => h.path === path && h.oldStart === oldStart) as HunkDependency;

describe("hunk dependency map against native git blame", () => {
  it("edits, insertions, deletions and a rename", async () => {
    const r = repository("map");
    const base = r.commit("base", {
      "f.txt": lines(...numbered(12)),
      "g.txt": lines(...numbered(8, "g")),
    });
    const c1 = r.commit("C1 edits f lines 2-3", {
      "f.txt": lines("line 1", "one-1", "one-2", ...numbered(12).slice(3)),
    });
    const c2 = r.commit("C2 inserts two lines after f line 5", {
      "f.txt": lines(
        "line 1",
        "one-1",
        "one-2",
        "line 4",
        "line 5",
        "two-1",
        "two-2",
        ...numbered(12).slice(5),
      ),
    });
    // f now: 1 line1, 2 one-1, 3 one-2, 4 line4, 5 line5, 6 two-1, 7 two-2, 8 line6 ...
    const c3 = r.commit("C3 deletes f line 9 (line 7)", {
      "f.txt": lines(
        "line 1",
        "one-1",
        "one-2",
        "line 4",
        "line 5",
        "two-1",
        "two-2",
        "line 6",
        ...numbered(12).slice(7),
      ),
    });
    const c4 = r.commit(
      "C4 renames g to h and edits it",
      { "h.txt": lines("g 1", "g 2", "four", ...numbered(8, "g").slice(3)) },
      ["rm", "-q", "g.txt"],
    );
    const c5 = r.commit("C5 adds n", { "n.txt": lines("n 1", "n 2") });
    // the worktree: f's tip lines 3 (C1) and 6-7 (C2) replaced, line 10 (base) replaced,
    // one line inserted inside C2's range and one at the top; h's C4 line replaced; a line
    // appended to n (added by C5)
    r.write({
      "f.txt": lines(
        "top",
        "line 1",
        "one-1",
        "ONE-2",
        "line 4",
        "line 5",
        "two-1",
        "inside two",
        "two-2",
        "line 6",
        "line 8",
        "LINE 9",
        ...numbered(12).slice(9),
      ),
      "h.txt": lines("g 1", "g 2", "FOUR", ...numbered(8, "g").slice(3)),
      "n.txt": lines("n 1", "n 2", "n 3"),
    });
    const git1 = await openOurs(r.dir);
    const map = await git1.hunkDependencies().setBase(base).call();
    git1.close();
    expect(map.commits).toEqual([c1, c2, c3, c4, c5]);
    const tip = c5;

    // removed lines: the commits blame names
    for (const hunk of map.hunks.filter((h) => h.oldLines > 0)) {
      const expected = blamed(
        r.dir,
        base,
        tip,
        hunk.oldPath,
        hunk.oldStart,
        hunk.oldStart + hunk.oldLines - 1,
      );
      expect(sortedIds(hunk.commits), `${hunk.path}:${hunk.oldStart}`).toEqual(sortedIds(expected));
    }
    expect(hunkAt(map.hunks, "f.txt", 3).commits).toEqual([c1]);
    expect(hunkAt(map.hunks, "f.txt", 10).commits).toEqual([]); // base's line 9
    expect(hunkAt(map.hunks, "h.txt", 3)).toMatchObject({ oldPath: "h.txt", commits: [c4] });

    // added lines between two lines: GitButler's rule
    expect(hunkAt(map.hunks, "f.txt", 0).commits).toEqual([]); // the top of the file
    expect(hunkAt(map.hunks, "f.txt", 6).commits).toEqual([c2]); // inside C2's range
    expect(hunkAt(map.hunks, "n.txt", 2).commits).toEqual([c5]); // a file C5 added
  });

  it("follows a rename made in the range to the ranges of the old path", async () => {
    const r = repository("map-rename");
    const base = r.commit("base", { "a.txt": lines(...numbered(10)) });
    const c1 = r.commit("C1 edits line 4", {
      "a.txt": lines(...numbered(3), "four", ...numbered(10).slice(4)),
    });
    const c2 = r.commit("C2 renames a to b", {}, ["mv", "a.txt", "b.txt"]);
    r.write({ "b.txt": lines(...numbered(3), "FOUR", ...numbered(10).slice(4)) });
    const ours = await openOurs(r.dir);
    const map = await ours.hunkDependencies().setBase(base).call();
    ours.close();
    expect(map.hunks).toHaveLength(1);
    expect(map.hunks[0]?.commits).toEqual([c1]);
    expect(sortedIds(blamed(r.dir, base, c2, "b.txt", 4, 4))).toEqual([c1]);
  });
});

/** The same history built twice; the fixtures copied with `cp -a`. */
function twins(name: string, build: (r: ReturnType<typeof repository>) => void) {
  const r = repository(`${name}-ours`);
  build(r);
  const native = join(root, `${name}-native`);
  cpSync(r.dir, native, { recursive: true, preserveTimestamps: true });
  return { ours: r.dir, native };
}

describe("absorb against native commit --fixup and rebase --autosquash", () => {
  it("folds each single-dependency hunk into its commit and leaves the others", async () => {
    let base = "";
    let c1 = "";
    let c2 = "";
    const f0 = numbered(12);
    const fTip = [...f0];
    fTip[1] = "c1 a";
    fTip[5] = "c1 b";
    fTip[3] = "c2 a";
    fTip[7] = "c2 b";
    const t = twins("absorb", (r) => {
      base = r.commit("base", { "f.txt": lines(...f0), "g.txt": lines(...numbered(5, "g")) });
      const f1 = [...f0];
      f1[1] = "c1 a";
      f1[5] = "c1 b";
      c1 = r.commit("C1: f lines 2 and 6\n\nWith a body.", { "f.txt": lines(...f1) });
      c2 = r.commit("C2: f lines 4 and 8", { "f.txt": lines(...fTip) });
      r.commit("C3: g", { "g.txt": lines("g 1", "three", ...numbered(5, "g").slice(2)) });
      git(r.dir, "branch", "side", c1);
    });
    // the worktree: line 6 (C1), line 8 (C2), lines 2-4 (C1, base, C2: ambiguous), line 11
    // (base: free)
    const fWork = [...fTip];
    fWork[5] = "C1 B FIXED";
    fWork[7] = "C2 B FIXED";
    fWork[1] = "x";
    fWork[2] = "y";
    fWork[3] = "z";
    fWork[10] = "free";
    const worktreeF = lines(...fWork);

    // native: one fixup commit per target, then the autosquash rebase
    const n = t.native;
    const stage1 = [...fTip];
    stage1[5] = "C1 B FIXED";
    writeFileSync(join(n, "f.txt"), lines(...stage1));
    tick++;
    git(n, "commit", "-q", "-a", `--fixup=${c1}`);
    const stage2 = [...stage1];
    stage2[7] = "C2 B FIXED";
    writeFileSync(join(n, "f.txt"), lines(...stage2));
    tick++;
    git(n, "commit", "-q", "-a", `--fixup=${c2}`);
    tick++;
    git(n, "rebase", "-q", "-i", "--autosquash", "--update-refs", base);
    writeFileSync(join(n, "f.txt"), worktreeF);

    // ours
    writeFileSync(join(t.ours, "f.txt"), worktreeF);
    const ours = await openOurs(t.ours);
    const result = await ours.absorb().setBase(base).call();
    ours.close();
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.absorbed.map((a) => [a.hunk.oldStart, a.commit])).toEqual([
      [6, c1],
      [8, c2],
    ]);
    expect(result.left.map((l) => [l.hunk.oldStart, l.reason, l.commits])).toEqual([
      [2, "ambiguous", [c1, c2]],
      [11, "no-dependency", []],
    ]);
    // the refs moved: main and the branch at C1
    expect(result.updates.map((u) => u.ref).sort()).toEqual(["refs/heads/main", "refs/heads/side"]);

    // the commits equal native's: range-diff and trees
    git(
      t.ours,
      "fetch",
      "-q",
      n,
      "refs/heads/main:refs/native/main",
      "refs/heads/side:refs/native/side",
    );
    const rangeDiff = git(t.ours, "range-diff", `${base}..refs/native/main`, `${base}..main`);
    const rows = rangeDiff.trim().split("\n");
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row, rangeDiff).toMatch(/^\d+: +[0-9a-f]+ = \d+: +[0-9a-f]+ /);
    const treesOf = (rev: string) =>
      git(t.ours, "log", "--format=%T %s", `${base}..${rev}`).trim().split("\n");
    expect(treesOf("main")).toEqual(treesOf("refs/native/main"));
    expect(git(t.ours, "rev-parse", "side^{tree}")).toBe(
      git(t.ours, "rev-parse", "refs/native/side^{tree}"),
    );
    // messages and authors unchanged
    expect(git(t.ours, "log", "--format=%an %ae %ad%n%B", `${base}..main`)).toBe(
      git(t.ours, "log", "--format=%an %ae %ad%n%B", `${base}..refs/native/main`),
    );
    // the worktree kept its bytes; the left hunks are the diff; nothing staged
    expect(readFileSync(join(t.ours, "f.txt"), "utf8")).toBe(worktreeF);
    expect(git(t.ours, "diff", "--cached", "--name-only")).toBe("");
    expect(git(t.ours, "diff")).toBe(git(n, "diff"));
    expect(git(t.ours, "status", "--porcelain")).toBe(git(n, "status", "--porcelain"));
    // one reflog entry per moved ref, native git reads it all
    expect(git(t.ours, "reflog", "-1", "--format=%gs", "main")).toBe("absorb\n");
    git(t.ours, "fsck", "--strict", "--no-progress");
  });

  it("absorbs the index's changes, leaving the index and the worktree as they are", async () => {
    let base = "";
    let c1 = "";
    const t = twins("absorb-index", (r) => {
      base = r.commit("base", { "f.txt": lines(...numbered(6)) });
      c1 = r.commit("C1", { "f.txt": lines("line 1", "c1", ...numbered(6).slice(2)) });
    });
    writeFileSync(join(t.ours, "f.txt"), lines("line 1", "C1 FIXED", ...numbered(6).slice(2)));
    git(t.ours, "add", "f.txt");
    writeFileSync(
      join(t.ours, "f.txt"),
      lines("line 1", "C1 FIXED", ...numbered(6).slice(2), "tail"),
    );
    const ours = await openOurs(t.ours);
    const result = await ours.absorb().setBase(base).setSource("index").call();
    ours.close();
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.absorbed.map((a) => a.commit)).toEqual([c1]);

    const n = t.native;
    writeFileSync(join(n, "f.txt"), lines("line 1", "C1 FIXED", ...numbered(6).slice(2)));
    tick++;
    git(n, "commit", "-q", "-a", `--fixup=${c1}`);
    tick++;
    git(n, "rebase", "-q", "-i", "--autosquash", base);
    expect(git(t.ours, "rev-parse", "HEAD^{tree}")).toBe(git(n, "rev-parse", "HEAD^{tree}"));
    expect(git(t.ours, "diff", "--cached")).toBe("");
    expect(git(t.ours, "diff")).toContain("+tail");
    git(t.ours, "fsck", "--strict", "--no-progress");
  });

  it("absorbs a tree into a branch that is not checked out", async () => {
    let base = "";
    let c1 = "";
    const t = twins("absorb-tree", (r) => {
      base = r.commit("base", { "f.txt": lines(...numbered(6)) });
      git(r.dir, "checkout", "-q", "-b", "topic");
      c1 = r.commit("C1", { "f.txt": lines("line 1", "c1", ...numbered(6).slice(2)) });
      r.commit("C2", { "g.txt": lines("g") });
      git(r.dir, "checkout", "-q", "main");
    });
    // the tree: topic's with C1's line fixed, written through a temporary index
    const tree = (dir: string) => {
      const index = join(dir, ".git", "tmp-index");
      const e = { ...env(), GIT_INDEX_FILE: index };
      const run = (args: string[], input?: string) => {
        const r = spawnSync("git", args, { cwd: dir, env: e, encoding: "utf8", input });
        if (r.status !== 0) throw new Error(r.stderr);
        return r.stdout.trim();
      };
      run(["read-tree", "topic"]);
      const blob = run(
        ["hash-object", "-w", "--stdin"],
        lines("line 1", "C1 FIXED", ...numbered(6).slice(2)),
      );
      run(["update-index", "--cacheinfo", `100644,${blob},f.txt`]);
      return run(["write-tree"]);
    };
    const oursTree = tree(t.ours);
    const statusBefore = git(t.ours, "status", "--porcelain");
    const headBefore = git(t.ours, "rev-parse", "HEAD");
    const ours = await openOurs(t.ours);
    const result = await ours.absorb().setBase(base).setTip("topic").setTree(oursTree).call();
    ours.close();
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.absorbed.map((a) => a.commit)).toEqual([c1]);
    expect(result.updates.map((u) => u.ref)).toEqual(["refs/heads/topic"]);
    expect(git(t.ours, "rev-parse", "topic^{tree}").trim()).toBe(oursTree);
    expect(git(t.ours, "rev-parse", "HEAD")).toBe(headBefore);
    expect(git(t.ours, "status", "--porcelain")).toBe(statusBefore);

    const n = t.native;
    git(n, "checkout", "-q", "topic");
    writeFileSync(join(n, "f.txt"), lines("line 1", "C1 FIXED", ...numbered(6).slice(2)));
    tick++;
    git(n, "commit", "-q", "-a", `--fixup=${c1}`);
    tick++;
    git(n, "rebase", "-q", "-i", "--autosquash", base);
    git(t.ours, "fetch", "-q", n, "refs/heads/topic:refs/native/topic");
    const rangeDiff = git(t.ours, "range-diff", `${base}..refs/native/topic`, `${base}..topic`);
    for (const row of rangeDiff.trim().split("\n")) expect(row, rangeDiff).toMatch(/ = /);
    git(t.ours, "fsck", "--strict", "--no-progress");
  });

  it("leaves a group whose fold conflicts, as native autosquash stops on it", async () => {
    let base = "";
    let c1 = "";
    let c2 = "";
    const f0 = numbered(10);
    const fTip = [...f0];
    fTip[2] = "c1";
    fTip[3] = "c2 a";
    fTip[7] = "c2 b";
    const t = twins("absorb-conflict", (r) => {
      base = r.commit("base", { "f.txt": lines(...f0) });
      const f1 = [...f0];
      f1[2] = "c1";
      c1 = r.commit("C1: line 3", { "f.txt": lines(...f1) });
      c2 = r.commit("C2: lines 4 and 8", { "f.txt": lines(...fTip) });
    });
    const fWork = [...fTip];
    fWork[2] = "C1 FIXED";
    fWork[7] = "C2 B FIXED";
    // native: the fixup of C1 alone conflicts with C2's adjacent line
    const n = t.native;
    const stage = [...fTip];
    stage[2] = "C1 FIXED";
    writeFileSync(join(n, "f.txt"), lines(...stage));
    tick++;
    git(n, "commit", "-q", "-a", `--fixup=${c1}`);
    tick++;
    const rebase = spawnSync("git", ["rebase", "-q", "-i", "--autosquash", base], {
      cwd: n,
      env: env(),
      encoding: "utf8",
    });
    expect(rebase.status).not.toBe(0);
    git(n, "rebase", "--abort");

    writeFileSync(join(t.ours, "f.txt"), lines(...fWork));
    const ours = await openOurs(t.ours);
    const result = await ours.absorb().setBase(base).call();
    ours.close();
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.left.map((l) => [l.hunk.oldStart, l.reason, l.commits])).toEqual([
      [3, "conflict", [c1]],
    ]);
    expect(result.absorbed.map((a) => [a.hunk.oldStart, a.commit])).toEqual([[8, c2]]);
    expect(readFileSync(join(t.ours, "f.txt"), "utf8")).toBe(lines(...fWork));
    expect(git(t.ours, "diff")).toMatch(/-c1\n\+C1 FIXED/);
    git(t.ours, "fsck", "--strict", "--no-progress");
  });

  it("keeps what is staged in an absorbed file (review of #858)", async () => {
    const r = repository("absorb-staged");
    const base = r.commit("base", { "f.txt": lines(...numbered(20)) });
    const c1 = r.commit("C1", { "f.txt": lines("line 1", "c1", ...numbered(20).slice(2)) });
    const work = lines("line 1", "C1 FIXED", ...numbered(20).slice(2), "tail");
    writeFileSync(join(r.dir, "f.txt"), work);
    git(r.dir, "add", "f.txt");
    const stagedBlob = git(r.dir, "rev-parse", ":f.txt");
    const ours = await openOurs(r.dir);
    const result = await ours.absorb().setBase(base).call();
    ours.close();
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.absorbed.map((a) => a.commit)).toEqual([c1]);
    // the staged blob stays staged: only the tail is left in the cached diff
    expect(git(r.dir, "rev-parse", ":f.txt")).toBe(stagedBlob);
    expect(git(r.dir, "status", "--porcelain")).toBe("M  f.txt\n");
    const cached = git(r.dir, "diff", "--cached");
    expect(cached).toContain("+tail");
    expect(cached).not.toContain("C1 FIXED");
    expect(readFileSync(join(r.dir, "f.txt"), "utf8")).toBe(work);
    git(r.dir, "fsck", "--strict", "--no-progress");
  });

  it("leaves the index of a staged rename alone (review of #858)", async () => {
    const r = repository("absorb-rename");
    const base = r.commit("base", { "f.txt": lines(...numbered(20)) });
    const c1 = r.commit("C1", { "f.txt": lines("line 1", "c1", ...numbered(20).slice(2)) });
    git(r.dir, "mv", "f.txt", "g.txt");
    const work = lines("line 1", "C1 FIXED", ...numbered(20).slice(2));
    writeFileSync(join(r.dir, "g.txt"), work);
    const indexBefore = git(r.dir, "ls-files", "-s");
    const ours = await openOurs(r.dir);
    const result = await ours.absorb().setBase(base).call();
    ours.close();
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.absorbed.map((a) => [a.hunk.oldPath, a.hunk.path, a.commit])).toEqual([
      ["f.txt", "g.txt", c1],
    ]);
    // the index still holds the rename and nothing else; the worktree keeps its bytes
    expect(git(r.dir, "ls-files", "-s")).toBe(indexBefore);
    expect(git(r.dir, "status", "--porcelain")).toMatch(/^R. f\.txt -> g\.txt\n$/);
    expect(git(r.dir, "show", "HEAD:f.txt")).toBe(work);
    expect(readFileSync(join(r.dir, "g.txt"), "utf8")).toBe(work);
    git(r.dir, "fsck", "--strict", "--no-progress");
  });

  it("leaves hunks whose commit has a merge after it, and reports them", async () => {
    const r = repository("absorb-merge");
    const base = r.commit("base", { "f.txt": lines(...numbered(6)), "g.txt": lines("g") });
    const c1 = r.commit("C1", { "f.txt": lines("line 1", "c1", ...numbered(6).slice(2)) });
    git(r.dir, "checkout", "-q", "-b", "other", base);
    r.commit("O", { "g.txt": lines("other") });
    git(r.dir, "checkout", "-q", "main");
    tick++;
    git(r.dir, "merge", "-q", "--no-ff", "-m", "merge other", "other");
    const c2 = r.commit("C2", {
      "f.txt": lines("line 1", "c1", "line 3", "c2", ...numbered(6).slice(4)),
    });
    writeFileSync(
      join(r.dir, "f.txt"),
      lines("line 1", "C1 FIXED", "line 3", "C2 FIXED", ...numbered(6).slice(4)),
    );
    const before = git(r.dir, "rev-parse", "HEAD");
    const ours = await openOurs(r.dir);
    const result = await ours.absorb().setBase(base).call();
    ours.close();
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.left.map((l) => [l.hunk.oldStart, l.reason, l.commits])).toEqual([
      [2, "merge", [c1]],
    ]);
    expect(result.absorbed.map((a) => [a.hunk.oldStart, a.commit])).toEqual([[4, c2]]);
    expect(git(r.dir, "rev-parse", "HEAD^")).toBe(git(r.dir, "rev-parse", `${before.trim()}^`));
    expect(git(r.dir, "diff")).toContain("+C1 FIXED");
    git(r.dir, "fsck", "--strict", "--no-progress");
  });
});

/**
 * The operations log (`git.oplogSnapshot()`, `git.oplogRestore()`, `git.oplogList()`), a
 * feature of ours with no git counterpart (statewalker/webrun-vcs#855): native git decides
 * that what it produces is a valid repository state. A repository built by native git is
 * snapshotted by ours, rewritten by native git (`rebase`, and `replay` / `history reword`
 * where the native git has them), then restored by ours; native `for-each-ref`,
 * `ls-files -s`, `status --porcelain=v1 -uall` and the files on disk must read as before.
 * Native `fsck --strict` must be clean and `gc --prune=now` must keep every snapshot's
 * objects; a snapshot of a stopped rebase must let native `rebase --continue` finish.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitFilesBackend, openGitLinkedWorktrees } from "@statewalker/vcs-store-files";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Git, OplogRestoreRefusedError } from "../src/index.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { openOursFromEnvironment } from "./repo-native-support.js";
import { testEnv } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

let root: string;
let counter = 0;

function sh(dir: string, script: string): string {
  return execFileSync("sh", ["-ec", script], {
    cwd: dir,
    env: testEnv(root, { GIT_EDITOR: "true" }),
    stdio: ["ignore", "pipe", "pipe"],
  }).toString("latin1");
}

function git(dir: string, args: string[]): { status: number | null; out: string } {
  const r = spawnSync("git", args, { cwd: dir, env: testEnv(root, { GIT_EDITOR: "true" }) });
  return { status: r.status, out: r.stdout.toString("latin1") + r.stderr.toString("latin1") };
}

/** Whether the native git knows a subcommand (`git <name> -h` prints its usage, exit 129). */
function nativeHas(name: string[]): boolean {
  const r = spawnSync("git", [...name, "-h"], { env: testEnv(root) });
  return r.status === 129 && !r.stderr.toString().includes("is not a git command");
}

/** `nativeHas` at collection time, before `root` exists. */
function nativeHasNow(name: string[]): boolean {
  if (!nativeGitAvailable()) return false;
  const r = spawnSync("git", [...name, "-h"], { env: testEnv(tmpdir()) });
  return r.status === 129 && !r.stderr.toString().includes("is not a git command");
}

/** Our working copy over `dir` (its linked worktrees known). */
async function ours(dir: string): Promise<Git> {
  const files = createNodeFilesApi({ rootDir: dir });
  const environment = createNodeGitHostEnvironment({ env: testEnv(root) });
  const { history } = await createGitFilesBackend({ files, gitDir: ".git", environment });
  const worktrees = await openGitLinkedWorktrees({ files, gitDir: ".git", history, environment });
  return Git.fromWorkingCopy(await worktrees.openCurrent());
}

/** Every file below `dir` (`.git` left out) with its content. */
function files(dir: string, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${name.name}` : name.name;
    if (path === ".git") continue;
    if (name.isDirectory()) Object.assign(out, files(dir, path));
    else out[path] = readFileSync(join(dir, path), "latin1");
  }
  return out;
}

/** The state files of `dir/.git` (the operation in progress). */
function stateFiles(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ["rebase-merge", "rebase-apply", "sequencer"]) {
    if (existsSync(join(dir, ".git", name))) {
      for (const [path, content] of Object.entries(files(join(dir, ".git", name)))) {
        out[`${name}/${path}`] = content;
      }
    }
  }
  for (const name of ["MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "ORIG_HEAD", "REBASE_HEAD"]) {
    const path = join(dir, ".git", name);
    if (existsSync(path)) out[name] = readFileSync(path, "latin1");
  }
  return out;
}

/** What a restore must give back, as native git reads it. */
function state(dir: string) {
  return {
    refs: sh(
      dir,
      "git for-each-ref --format='%(refname) %(objectname) %(symref)' | grep -v '^refs/oplog '",
    ),
    head: sh(dir, "git symbolic-ref -q HEAD || git rev-parse HEAD"),
    index: sh(dir, "git ls-files -s --stage"),
    status: sh(dir, "git status --porcelain=v1 -uall"),
    files: files(dir),
  };
}

/** Native fsck --strict and gc --prune=now: clean, and every snapshot's objects kept. */
function checkKept(dir: string): void {
  expect(git(dir, ["fsck", "--strict", "--no-progress", "--no-dangling"])).toEqual({
    status: 0,
    out: "",
  });
  expect(git(dir, ["gc", "--prune=now", "--quiet"]).status).toBe(0);
  expect(git(dir, ["fsck", "--strict", "--no-progress", "--no-dangling"])).toEqual({
    status: 0,
    out: "",
  });
  const walk = git(dir, ["rev-list", "--objects", "--missing=print", "refs/oplog"]);
  expect(walk.status).toBe(0);
  expect(walk.out.split("\n").filter((l) => l.startsWith("?"))).toEqual([]);
}

/** A repository with branches, tags, staged, unstaged and untracked changes. */
function repository(): string {
  const dir = join(root, `r${counter++}`);
  mkdirSync(dir, { recursive: true });
  sh(
    dir,
    [
      "git init -q -b main",
      "printf 'a\\n' >a.txt; printf 'b\\n' >b.txt; mkdir d; printf 'x\\n' >d/x.txt",
      "git add -A; git commit -qm base",
      "git tag -a -m 'annotated' v1",
      "git tag light",
      "git checkout -q -b feature",
      "printf 'f1\\n' >f.txt; git add f.txt; GIT_COMMITTER_DATE='1112912000 +0000' git commit -qm f1",
      "printf 'f2\\n' >>f.txt; GIT_COMMITTER_DATE='1112912100 +0000' git commit -qam f2",
      "git checkout -q main",
      "printf 'm\\n' >>a.txt; GIT_COMMITTER_DATE='1112912200 +0000' git commit -qam m1",
      "git symbolic-ref refs/heads/alias refs/heads/main",
      "git checkout -q feature",
      // staged, unstaged, deleted, untracked and intent-to-add changes
      "printf 'staged\\n' >>b.txt; git add b.txt",
      "printf 'unstaged\\n' >>f.txt",
      "rm d/x.txt",
      "printf 'new\\n' >u.txt; mkdir -p n/m; printf 'deep\\n' >n/m/deep.txt",
      "printf 'ita\\n' >ita.txt; git add -N ita.txt",
      "printf '*.log\\n' >.git/info/exclude; printf 'ignored\\n' >keep.log",
    ].join("\n"),
  );
  return dir;
}

describeGit("operations log (native git checks)", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "oplog-native-"));
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  it("snapshot, native rebase and branch edits, restore: the same refs, index and files", async () => {
    const dir = repository();
    const before = state(dir);
    const snapshot = await (await ours(dir))
      .oplogSnapshot()
      .setOperation("rebase")
      .setArguments(["main", "--onto", "x y"])
      .call();
    // taking a snapshot changes nothing
    expect(state(dir)).toEqual(before);

    sh(
      dir,
      [
        "git reset -q --hard; git clean -qfd",
        "git rebase -q main",
        "git branch -q extra main~1",
        "git tag -d v1 >/dev/null",
        "git tag -f light main >/dev/null",
        "printf 'later\\n' >later.txt",
      ].join("\n"),
    );
    expect(state(dir)).not.toEqual(before);
    const rewritten = state(dir);

    const result = await (await ours(dir)).oplogRestore().setSnapshot(snapshot.commit).call();
    expect(state(dir)).toEqual(before);
    // the annotated tag object is back, as it was
    expect(sh(dir, "git cat-file -t v1").trim()).toBe("tag");
    checkKept(dir);

    // restoring the restore's own snapshot undoes the restore
    await (await ours(dir)).oplogRestore().setSnapshot(result.snapshot).call();
    expect(state(dir)).toEqual(rewritten);
    checkKept(dir);

    const list = await (await ours(dir)).oplogList().call();
    expect(list.map((e) => [e.operation, e.arguments])).toEqual([
      ["restore", [result.snapshot]],
      ["restore", [snapshot.commit]],
      ["rebase", ["main", "--onto", "x y"]],
    ]);
    expect(list[2]?.commit).toBe(snapshot.commit);
    expect(list[2]?.time).toBe(1112911993);
    expect(sh(dir, "git log -1 --format=%B refs/oplog~2")).toBe(
      'rebase\n\nOplog-Operation: rebase\nOplog-Arguments: ["main","--onto","x y"]\n' +
        "Oplog-Untracked: true\nOplog-Worktree: main\nOplog-Version: 1\n\n",
    );
  });

  // replay is git 2.44+, history 2.54+: skipped where the native git has neither
  it.runIf(nativeHasNow(["replay"]) || nativeHasNow(["history", "reword"]))(
    "a rewrite by native replay or history reword is undone",
    async () => {
      const replay = nativeHas(["replay"]);
      const reword = nativeHas(["history", "reword"]);
      const dir = repository();
      sh(dir, "git reset -q --hard; git clean -qfd");
      const before = state(dir);
      const snapshot = await (await ours(dir)).oplogSnapshot().setOperation("rewrite").call();
      if (replay) sh(dir, "git replay --onto main main..feature | git update-ref --stdin");
      if (reword) sh(dir, "GIT_EDITOR='sed -i 1s/.*/reworded/' git history reword feature~1");
      expect(state(dir)).not.toEqual(before);
      await (await ours(dir)).oplogRestore().setSnapshot(snapshot.commit).call();
      expect(state(dir)).toEqual(before);
      checkKept(dir);
    },
  );

  it("a snapshot of a stopped rebase restores the stop; native rebase --continue finishes", async () => {
    const dir = join(root, `r${counter++}`);
    mkdirSync(dir, { recursive: true });
    sh(
      dir,
      [
        "git init -q -b main",
        "printf 'base\\n' >c.txt; git add c.txt; git commit -qm base",
        "git checkout -q -b topic",
        "printf 'topic\\n' >c.txt; GIT_COMMITTER_DATE='1112912000 +0000' git commit -qam topic",
        "printf 'second\\n' >s.txt; git add s.txt; GIT_COMMITTER_DATE='1112912050 +0000' git commit -qm second",
        "git checkout -q main",
        "printf 'main\\n' >c.txt; GIT_COMMITTER_DATE='1112912100 +0000' git commit -qam main",
        "git checkout -q topic",
        "git rebase main || true",
      ].join("\n"),
    );
    expect(existsSync(join(dir, ".git/rebase-merge"))).toBe(true);
    const before = { ...state(dir), op: stateFiles(dir) };
    expect(before.index).toMatch(/ 1\tc\.txt\n/);
    const snapshot = await (await ours(dir)).oplogSnapshot().setOperation("rebase").call();

    sh(dir, "git rebase --abort");
    expect(existsSync(join(dir, ".git/rebase-merge"))).toBe(false);
    await (await ours(dir)).oplogRestore().setSnapshot(snapshot.commit).call();
    expect({ ...state(dir), op: stateFiles(dir) }).toEqual(before);

    // native git takes the stop up again
    sh(dir, "printf 'resolved\\n' >c.txt; git add c.txt; git rebase --continue");
    expect(existsSync(join(dir, ".git/rebase-merge"))).toBe(false);
    expect(sh(dir, "git log --format=%s main..topic")).toBe("second\ntopic\n");
    expect(sh(dir, "git show topic~1:c.txt")).toBe("resolved\n");
    checkKept(dir);
  });

  it("refuses to move a branch checked out in another worktree unless forced", async () => {
    const dir = repository();
    sh(dir, "git reset -q --hard; git clean -qfd; git checkout -q main");
    const snapshot = await (await ours(dir)).oplogSnapshot().setOperation("worktrees").call();
    sh(
      dir,
      [
        `git worktree add -q ../wt-${counter} feature`,
        `cd ../wt-${counter}`,
        "printf 'wt\\n' >w.txt; git add w.txt; git commit -qm wt",
      ].join("\n"),
    );
    const moved = state(dir);
    const refusal = await (await ours(dir))
      .oplogRestore()
      .setSnapshot(snapshot.commit)
      .call()
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(refusal).toBeInstanceOf(OplogRestoreRefusedError);
    expect((refusal as Error).message).toMatch(
      /^fatal: refusing to move 'refs\/heads\/feature', checked out at '.*wt-\d+'$/,
    );
    // nothing moved, and no snapshot was taken
    expect(state(dir)).toEqual(moved);
    expect((await (await ours(dir)).oplogList().call()).length).toBe(1);

    await (await ours(dir)).oplogRestore().setSnapshot(snapshot.commit).setForce(true).call();
    expect(sh(dir, "git log -1 --format=%s feature")).toBe("f2\n");
    checkKept(dir);
  });

  it("a chosen set of refs and tracked files only: other refs and untracked files stay", async () => {
    const dir = repository();
    const snapshot = await (await ours(dir))
      .oplogSnapshot()
      .setOperation("partial")
      .setRefs(["refs/heads/"])
      .setIncludeUntracked(false)
      .call();
    sh(dir, "git tag -d light >/dev/null; git branch -q extra; printf 'later\\n' >later.txt");
    await (await ours(dir)).oplogRestore().setSnapshot(snapshot.commit).call();
    const after = state(dir);
    // the tag deleted after the snapshot stays deleted (tags were not recorded)
    expect(after.refs).not.toContain("refs/tags/light ");
    // the branch created since goes; the untracked files stay
    expect(after.refs).not.toContain("refs/heads/extra ");
    expect(after.files["later.txt"]).toBe("later\n");
    expect(after.files["u.txt"]).toBe("new\n");
    checkKept(dir);
  });

  it("keeps refs created since the snapshot when asked", async () => {
    const dir = repository();
    const snapshot = await (await ours(dir)).oplogSnapshot().call();
    sh(dir, "git branch -q extra main");
    await (await ours(dir)).oplogRestore().setSnapshot("refs/oplog").setKeepNewRefs(true).call();
    expect(state(dir).refs).toContain("refs/heads/extra ");
    expect((await (await ours(dir)).oplogList().call())[1]?.commit).toBe(snapshot.commit);
  });
  it("refuses to overwrite a nested repository or ignored files it cannot give back", async () => {
    const dir = repository();
    sh(dir, "git reset -q --hard; git clean -qfd");
    const snapshot = await (await ours(dir)).oplogSnapshot().call();
    // d/x.txt was a tracked file; now d/x.txt is a repository with a commit of its own
    sh(
      dir,
      [
        "git rm -q d/x.txt; git commit -qm 'drop d/x.txt'",
        "git init -q d/x.txt; cd d/x.txt; echo inner >i; git add i; git commit -qm inner",
      ].join("\n"),
    );
    const before = state(dir);
    const log = (await (await ours(dir)).oplogList().call()).length;
    const refusal = await (await ours(dir))
      .oplogRestore()
      .setSnapshot(snapshot.commit)
      .call()
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(refusal).toBeInstanceOf(OplogRestoreRefusedError);
    expect((refusal as OplogRestoreRefusedError).details.path).toBe("d/x.txt");
    expect(sh(dir, "git -C d/x.txt log --format=%s")).toBe("inner\n");
    expect(state(dir)).toEqual(before);
    expect((await (await ours(dir)).oplogList().call()).length).toBe(log);

    // an ignored file inside a directory standing where a recorded file goes
    const dir2 = repository();
    sh(dir2, "git reset -q --hard; git clean -qfd");
    const snapshot2 = await (await ours(dir2)).oplogSnapshot().call();
    sh(dir2, "git rm -q a.txt; git commit -qm 'drop a'; mkdir a.txt; echo keep >a.txt/build.log");
    const refusal2 = await (await ours(dir2))
      .oplogRestore()
      .setSnapshot(snapshot2.commit)
      .call()
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect((refusal2 as OplogRestoreRefusedError).details?.path).toBe("a.txt/build.log");
    expect(readFileSync(join(dir2, "a.txt/build.log"), "latin1")).toBe("keep\n");
  });

  it("leaves refs/stash and its entries alone", async () => {
    const dir = repository();
    sh(dir, "git reset -q --hard; git clean -qfd");
    const snapshot = await (await ours(dir)).oplogSnapshot().call();
    sh(dir, "echo 1 >>a.txt; git stash -q; echo 2 >>a.txt; git stash -q");
    const stashes = sh(dir, "git stash list --format=%H");
    await (await ours(dir)).oplogRestore().setSnapshot(snapshot.commit).call();
    expect(sh(dir, "git stash list --format=%H")).toBe(stashes);
    expect(stashes.trim().split("\n").length).toBe(2);
  });

  it("refuses a snapshot of another worktree, and a HEAD whose branch another worktree has", async () => {
    const dir = repository();
    sh(dir, "git reset -q --hard; git clean -qfd");
    const wt = join(root, `wt-other-${counter}`);
    sh(dir, `git worktree add -q ${wt} main`);
    const theirs = await (await openOursFromEnvironment(root, wt)).git
      .oplogSnapshot()
      .setOperation("in wt")
      .call();
    const refusal = await (await ours(dir))
      .oplogRestore()
      .setSnapshot(theirs.commit)
      .call()
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect((refusal as Error).message).toMatch(
      /^fatal: snapshot \w+ was taken in worktree '[^']+', not 'main'$/,
    );

    // the main worktree's snapshot on feature; feature then checked out in the other worktree
    const mine = await (await ours(dir)).oplogSnapshot().call();
    sh(dir, "git checkout -q --detach");
    sh(wt, "git checkout -q feature");
    const refusal2 = await (await ours(dir))
      .oplogRestore()
      .setSnapshot(mine.commit)
      .call()
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect((refusal2 as OplogRestoreRefusedError).details?.refName).toBe("refs/heads/feature");
  });
});

/**
 * `ReplayCommand.setConflicts("keep")`: a replay that writes a conflicting pick as a GitButler
 * conflicted commit and goes on (statewalker/webrun-vcs#853). git has no such mode, so native
 * git checks what ours writes: `git fsck --strict` reads every object, and native
 * `git merge-tree --write-tree` of the same merge gives the stages (1, 2, 3) the conflicted
 * commit's `.conflict-base-0`, `.conflict-side-0` and `.conflict-side-1` must hold, the paths
 * `.conflict-files` must list, and (`-X ours`) the `.auto-resolution` tree. The repository is
 * built by native git; ours replays in it, native git reads the result.
 */

import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createNodeGitHostEnvironment,
  createNodeHookRunner,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  CONFLICT_TRAILER,
  ConflictedCommitPushError,
  ConflictResolveError,
  type Git,
  parseConflictEntries,
  stripConflictMarkers,
} from "../src/index.js";
import { openOurs } from "./merge-native-helpers.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;
const modern = (() => {
  const m = spawnSync("git", ["--version"])
    .stdout?.toString()
    .match(/2\.(\d+)/);
  return m ? Number(m[1]) >= 50 : false;
})();

let root: string;
let base: string;
let counter = 0;

const ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: "A U Thor",
  GIT_AUTHOR_EMAIL: "author@example.com",
  GIT_COMMITTER_NAME: "C O Mitter",
  GIT_COMMITTER_EMAIL: "committer@example.com",
  GIT_AUTHOR_DATE: "1112912893 -0700",
  GIT_COMMITTER_DATE: "1112912953 -0700",
};

function env(): Record<string, string> {
  return { ...nativeGitEnv(root), GIT_EDITOR: "true", ...ENV };
}

function git(dir: string, args: string[], input?: string) {
  const r = spawnSync("git", args, { cwd: dir, env: env(), input });
  return {
    status: r.status ?? 1,
    stdout: (r.stdout ?? Buffer.alloc(0)).toString("utf8"),
    stderr: (r.stderr ?? Buffer.alloc(0)).toString("utf8"),
  };
}

const rev = (dir: string, name: string) => git(dir, ["rev-parse", name]).stdout.trim();

function sh(dir: string, body: string): void {
  const r = spawnSync("sh", ["-c", `set -e\n${body}`], { cwd: dir, env: env() });
  if (r.status !== 0) throw new Error(`script failed: ${r.stderr}\n${r.stdout}`);
}

/** A copy of the fixture, with ours opened over it (hooks run through the Node runner). */
async function copy(): Promise<{ dir: string; ours: () => Promise<Git> }> {
  const dir = join(root, `repo-${counter++}`);
  spawnSync("cp", ["-a", base, dir]);
  const ours = () =>
    openOurs(
      dir,
      createNodeGitHostEnvironment({
        env: env(),
        hookRunner: createNodeHookRunner({ env: env(), compatibility: modern ? "2.56" : "2.43" }),
      }),
    );
  return { dir, ours };
}

/** A commit's raw header and message. */
function rawCommit(dir: string, id: string): { header: string; message: string } {
  const raw = git(dir, ["cat-file", "commit", id]).stdout;
  const split = raw.indexOf("\n\n");
  return { header: raw.slice(0, split), message: raw.slice(split + 2) };
}

/** The top-level entries of a tree: name -> id. */
function topEntries(dir: string, tree: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of git(dir, ["ls-tree", tree]).stdout.split("\n").filter(Boolean)) {
    const [meta, name] = line.split("\t") as [string, string];
    out.set(name, meta.split(" ")[2] as string);
  }
  return out;
}

/** Native `git merge-tree --write-tree`: its tree and its stage lines. */
function nativeMergeTree(dir: string, args: string[]) {
  const r = git(dir, ["merge-tree", "--write-tree", "--no-messages", ...args]);
  const [tree, ...rest] = r.stdout.split("\n").filter(Boolean);
  const stages = rest.map((line) => {
    const [meta, path] = line.split("\t") as [string, string];
    const [mode, id, stage] = meta.split(" ") as [string, string, string];
    return { mode, id, stage: Number(stage), path };
  });
  return { status: r.status, tree: tree as string, stages };
}

/** The entry `<tree>:<path>` as `<mode> <id>`, or undefined. */
function entryAt(dir: string, tree: string, path: string): string | undefined {
  const r = git(dir, ["ls-tree", tree, "--", path]).stdout.trim();
  if (!r) return undefined;
  const [meta] = r.split("\t") as [string];
  const [mode, , id] = meta.split(" ");
  return `${mode} ${id}`;
}

/**
 * Checks a conflicted commit against native merge-tree of the merge it records: base, ours,
 * theirs trees hold the stages, `.conflict-files` lists their paths, `.auto-resolution` is
 * merge-tree's `-X ours` tree and the commit's visible tree.
 */
function checkConflicted(dir: string, commit: string, subject: string) {
  const { header, message } = rawCommit(dir, commit);
  const meta = topEntries(dir, `${commit}^{tree}`);
  const baseTree = meta.get(".conflict-base-0") as string;
  const ours = meta.get(".conflict-side-0") as string;
  const theirs = meta.get(".conflict-side-1") as string;
  const auto = meta.get(".auto-resolution") as string;
  expect([baseTree, ours, theirs, auto].every(Boolean)).toBe(true);
  // merge-tree 2.43 takes commits: wrap the three trees
  const wrap = (tree: string) => git(dir, ["commit-tree", tree, "-m", "wrap"]).stdout.trim();
  const [b, o, t] = [wrap(baseTree), wrap(ours), wrap(theirs)];
  const native = nativeMergeTree(dir, [`--merge-base=${b}`, o, t]);
  expect(native.status).toBe(1);
  const want = {
    ancestorEntries: [] as string[],
    ourEntries: [] as string[],
    theirEntries: [] as string[],
  };
  for (const s of native.stages) {
    const side = s.stage === 1 ? baseTree : s.stage === 2 ? ours : theirs;
    expect({ path: s.path, stage: s.stage, entry: entryAt(dir, side, s.path) }).toEqual({
      path: s.path,
      stage: s.stage,
      entry: `${s.mode} ${s.id}`,
    });
    [want.ancestorEntries, want.ourEntries, want.theirEntries][s.stage - 1]?.push(s.path);
  }
  const files = git(dir, ["cat-file", "blob", meta.get(".conflict-files") as string]).stdout;
  expect(parseConflictEntries(files)).toEqual(want);
  const count = new Set(native.stages.map((s) => s.path)).size;
  expect(header.split("\n")).toContain(`gitbutler-conflicted ${count}`);
  expect(message).toBe(`[conflict] ${subject}\n\n${CONFLICT_TRAILER}\n`);
  // -X ours: the auto-resolution
  const favored = nativeMergeTree(dir, ["-X", "ours", `--merge-base=${b}`, o, t]);
  expect(auto).toBe(favored.tree);
  // the visible tree: the auto-resolution's entries plus the five synthetic ones
  const visible = new Map(meta);
  for (const name of [
    ".conflict-base-0",
    ".conflict-side-0",
    ".conflict-side-1",
    ".auto-resolution",
    ".conflict-files",
  ]) {
    visible.delete(name);
  }
  expect(visible).toEqual(topEntries(dir, auto));
  return { baseTree, ours, theirs, auto };
}

function fsck(dir: string) {
  const r = git(dir, ["fsck", "--strict", "--no-dangling"]);
  expect({ status: r.status, stderr: r.stderr }).toEqual({ status: 0, stderr: "" });
}

describeGit("git replay keeping conflicts (GitButler format), checked by native git", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "replay-keep-"));
    base = join(root, "base");
    spawnSync("git", ["init", "-q", "-b", "main", base], { env: env() });
    sh(
      base,
      `
printf '1\\n2\\n3\\n4\\n5\\n' >a.txt
printf 'b\\n' >b.txt
git add . && git commit -q -m A && git tag A
git switch -q -c topic
printf 'x\\n' >x.txt && git add x.txt && git commit -q -m T1 && git tag T1
sed -i 's/^3$/topic/' a.txt && git commit -qam T2 && git tag T2
printf 'b2\\n' >b.txt && git commit -qam T3 && git tag T3
sed -i 's/^topic$/topic2/' a.txt && git commit -qam T4 && git tag T4
git switch -q main
sed -i 's/^3$/main/' a.txt && git commit -qam M && git tag M
git switch -q -c side A
printf 'side\\n' >a.txt && git commit -qam S && git tag S
git switch -q -c base2 A
sed -i 's/^1$/n1/' a.txt && printf 'nb\\n' >b.txt && git commit -qam N1 && git tag N1
git switch -q -c two A
sed -i 's/^1$/w1/' a.txt && printf 'wb\\n' >b.txt && git commit -qam W1 && git tag W1
sed -i 's/^5$/w5/' a.txt && git commit -qam W2 && git tag W2
git switch -q -c md A
git rm -q b.txt && git commit -qm D1 && git tag D1
git switch -q main
`,
    );
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  it("writes the conflicting pick conflicted, replays every descendant, moves the refs once", async () => {
    const { dir, ours } = await copy();
    // the reference-transaction hook logs every phase
    const hook = join(dir, ".git/hooks/reference-transaction");
    writeFileSync(hook, `#!/bin/sh\necho "$1" >>"${dir}/rt.log"\ncat >>"${dir}/rt.log"\n`);
    chmodSync(hook, 0o755);
    const topicBefore = rev(dir, "topic");
    const command = (await ours())
      .replay()
      .setConflicts("keep")
      .setOnto("main")
      .addRevision("main..topic");
    const out = await command.callOutput();
    expect({ exitCode: out.exitCode, stderr: out.stderr }).toEqual({ exitCode: 0, stderr: "" });

    const tip = rev(dir, "topic");
    const chain = git(dir, ["rev-list", "--reverse", "main..topic"]).stdout.trim().split("\n");
    expect(chain).toHaveLength(4);
    expect(chain[3]).toBe(tip);
    const [t1, t2, t3, t4] = chain as [string, string, string, string];
    expect(rev(dir, `${t1}^`)).toBe(rev(dir, "main"));
    // T1 replays cleanly
    expect(rawCommit(dir, t1).message).toBe("T1\n");
    // T2 conflicts (a.txt line 3): kept, its sides those of the merge it records
    const t2Trees = checkConflicted(dir, t2, "T2");
    expect(t2Trees.baseTree).toBe(rev(dir, "T1^{tree}"));
    expect(t2Trees.ours).toBe(rev(dir, `${t1}^{tree}`));
    expect(t2Trees.theirs).toBe(rev(dir, "T2^{tree}"));
    // T3 applies onto T2's auto-resolution
    expect(rawCommit(dir, t3).message).toBe("T3\n");
    const t3Native = nativeMergeTree(dir, [
      "--merge-base=T2",
      git(dir, ["commit-tree", t2Trees.auto, "-m", "w"]).stdout.trim(),
      "T3",
    ]);
    expect(t3Native.status).toBe(0);
    expect(rev(dir, `${t3}^{tree}`)).toBe(t3Native.tree);
    // T4 changes the conflicted line again: conflicted too, against the auto-resolution
    const t4Trees = checkConflicted(dir, t4, "T4");
    expect(t4Trees.baseTree).toBe(rev(dir, "T3^{tree}"));
    expect(t4Trees.ours).toBe(rev(dir, `${t3}^{tree}`));
    // the author and the extra headers are kept
    expect(git(dir, ["log", "-1", "--format=%an <%ae> %ad", t2]).stdout).toBe(
      git(dir, ["log", "-1", "--format=%an <%ae> %ad", "T2"]).stdout,
    );
    expect(command.getConflictedCommits().map((c) => [c.original, c.replayed])).toEqual([
      [rev(dir, "T2"), t2],
      [rev(dir, "T4"), t4],
    ]);
    // one transaction: (2.5x: preparing,) prepared, committed, each with the one update
    const log = readFileSync(join(dir, "rt.log"), "utf8").trim().split("\n");
    const line = `${topicBefore} ${tip} refs/heads/topic`;
    const phases = [...(modern ? ["preparing", line] : []), "prepared", line, "committed", line];
    expect(log).toEqual(phases);
    fsck(dir);
  });

  it("re-replays a conflicted commit from its own sides: a clean pick drops the marks", async () => {
    const { dir, ours } = await copy();
    await (await ours())
      .replay()
      .setConflicts("keep")
      .setOnto("main")
      .addRevision("main..topic")
      .call();
    const conflicted = rev(dir, "topic~2");
    expect(rawCommit(dir, conflicted).message.startsWith("[conflict] T2")).toBe(true);
    // back onto the original T1: T2's own base and theirs merge cleanly there
    git(dir, ["branch", "back", "topic~2"]);
    const out = await (await ours())
      .replay()
      .setConflicts("keep")
      .setOnto("T1")
      .addRevision("topic~3..back")
      .callOutput();
    expect(out.exitCode).toBe(0);
    const back = rev(dir, "back");
    const { header, message } = rawCommit(dir, back);
    expect(message).toBe("T2\n");
    expect(header).not.toContain("gitbutler-conflicted");
    expect(rev(dir, `${back}^{tree}`)).toBe(rev(dir, "T2^{tree}"));
    expect(rev(dir, `${back}^`)).toBe(rev(dir, "T1"));
    expect(stripConflictMarkers(rawCommit(dir, conflicted).message)).toBe("T2");
    fsck(dir);
  });

  it("keeps a whole-file conflict with --advance (the branch moves to a conflicted tip)", async () => {
    const { dir, ours } = await copy();
    const out = await (await ours())
      .replay()
      .setConflicts("keep")
      .setAdvance("main")
      .addRevision("A..side")
      .callOutput();
    expect(out.exitCode).toBe(0);
    const tip = rev(dir, "main");
    expect(rev(dir, `${tip}^`)).toBe(rev(dir, "M"));
    checkConflicted(dir, tip, "S");
    fsck(dir);
  });

  it("without the option a conflict still stops: exit 1, no ref moves, as git replay", async () => {
    const { dir, ours } = await copy();
    const before = git(dir, ["for-each-ref"]).stdout;
    const out = await (await ours())
      .replay()
      .setOnto("main")
      .addRevision("main..topic")
      .callOutput();
    expect({ exitCode: out.exitCode, stdout: out.stdout.length, stderr: out.stderr }).toEqual({
      exitCode: 1,
      stdout: 0,
      stderr: "",
    });
    expect(git(dir, ["for-each-ref"]).stdout).toBe(before);
  });

  /**
   * The tree native git writes after resolving the same conflict in a checkout: `<onto>`
   * checked out, `git cherry-pick <pick>` stopping, each path resolved by `script`, `git add`,
   * `git write-tree`.
   */
  function nativeResolution(dir: string, onto: string, pick: string, script: string): string {
    const wt = join(root, `wt-${counter++}`);
    expect(git(dir, ["worktree", "add", "-q", "--detach", wt, onto]).status).toBe(0);
    expect(git(wt, ["cherry-pick", pick]).status).not.toBe(0);
    sh(wt, script);
    const tree = git(wt, ["write-tree"]).stdout.trim();
    git(dir, ["worktree", "remove", "--force", wt]);
    return tree;
  }

  /** A native cherry-pick's tree (a clean one). */
  function nativePick(dir: string, onto: string, pick: string): string {
    const wt = join(root, `wt-${counter++}`);
    expect(git(dir, ["worktree", "add", "-q", "--detach", wt, onto]).status).toBe(0);
    expect(git(wt, ["cherry-pick", pick]).status).toBe(0);
    const tree = rev(wt, "HEAD^{tree}");
    git(dir, ["worktree", "remove", "--force", wt]);
    return tree;
  }

  it("resolves every path (theirs) as native git in a checkout, and replays the descendants", async () => {
    const { dir, ours } = await copy();
    await (await ours())
      .replay()
      .setConflicts("keep")
      .setOnto("main")
      .addRevision("main..topic")
      .call();
    const [t1, t2] = git(dir, ["rev-list", "--reverse", "main..topic"])
      .stdout.trim()
      .split("\n") as [string, string];
    const hook = join(dir, ".git/hooks/reference-transaction");
    writeFileSync(hook, `#!/bin/sh\necho "$1" >>"${dir}/rt.log"\ncat >>"${dir}/rt.log"\n`);
    chmodSync(hook, 0o755);
    const topicBefore = rev(dir, "topic");

    const list = await (await ours()).conflictResolve().setCommit(t2).callList();
    expect(list).toEqual({
      commit: t2,
      paths: ["a.txt"],
      entries: { ancestorEntries: ["a.txt"], ourEntries: ["a.txt"], theirEntries: ["a.txt"] },
    });
    const result = await (await ours())
      .conflictResolve()
      .setCommit(t2)
      .resolve("a.txt", "theirs")
      .call();
    expect({ resolved: result.resolved, remaining: result.remaining }).toEqual({
      resolved: true,
      remaining: [],
    });
    // read before the native checkouts below run the hook too
    const log = readFileSync(join(dir, "rt.log"), "utf8").trim().split("\n");
    const n = result.commit;
    expect(rev(dir, `${n}^{tree}`)).toBe(
      nativeResolution(dir, t1, "T2", "git checkout --theirs a.txt && git add a.txt"),
    );
    const { header, message } = rawCommit(dir, n);
    expect(message).toBe("T2\n");
    expect(header).not.toContain("gitbutler-conflicted");
    expect(rev(dir, `${n}^`)).toBe(t1);
    expect(git(dir, ["log", "-1", "--format=%an <%ae> %ad", n]).stdout).toBe(
      git(dir, ["log", "-1", "--format=%an <%ae> %ad", "T2"]).stdout,
    );
    // T3 and T4 replayed onto it: T4 now applies cleanly and loses nothing
    const chain = git(dir, ["rev-list", "--reverse", "main..topic"]).stdout.trim().split("\n");
    expect(chain).toHaveLength(4);
    const [, r2, r3, r4] = chain as [string, string, string, string];
    expect(r2).toBe(n);
    expect(rev(dir, `${r3}^{tree}`)).toBe(nativePick(dir, n, "T3"));
    expect(rev(dir, `${r4}^{tree}`)).toBe(nativePick(dir, r3, "T4"));
    expect(rawCommit(dir, r4).message).toBe("T4\n");
    expect(result.conflictedDescendants).toEqual([]);
    expect(result.updates).toEqual([{ name: "refs/heads/topic", old: topicBefore, new: r4 }]);
    const line = `${topicBefore} ${r4} refs/heads/topic`;
    expect(log).toEqual([
      ...(modern ? ["preparing", line] : []),
      "prepared",
      line,
      "committed",
      line,
    ]);
    fsck(dir);
  });

  it("resolving with ours keeps a descendant conflicted against the new auto-resolution", async () => {
    const { dir, ours } = await copy();
    await (await ours())
      .replay()
      .setConflicts("keep")
      .setOnto("main")
      .addRevision("main..topic")
      .call();
    const t2 = rev(dir, "topic~2");
    const t4 = rev(dir, "topic");
    const result = await (await ours())
      .conflictResolve()
      .setCommit(t2)
      .resolve("a.txt", "ours")
      .call();
    expect(result.resolved).toBe(true);
    expect(rev(dir, `${result.commit}^{tree}`)).toBe(
      nativeResolution(dir, `${t2}^`, "T2", "git checkout --ours a.txt && git add a.txt"),
    );
    expect(result.conflictedDescendants.map((c) => c.original)).toEqual([t4]);
    checkConflicted(dir, rev(dir, "topic"), "T4");
    fsck(dir);
  });

  it("resolving some paths keeps the commit conflicted; the rest resolve as native git", async () => {
    const { dir, ours } = await copy();
    await (await ours())
      .replay()
      .setConflicts("keep")
      .setOnto("base2")
      .addRevision("A..two")
      .call();
    const w1 = rev(dir, "two~1");
    checkConflicted(dir, w1, "W1");
    const first = await (await ours())
      .conflictResolve()
      .setCommit(w1)
      .resolve("a.txt", "base")
      .call();
    expect({ resolved: first.resolved, remaining: first.remaining }).toEqual({
      resolved: false,
      remaining: ["b.txt"],
    });
    const partial = first.commit;
    const { header, message } = rawCommit(dir, partial);
    expect(header.split("\n")).toContain("gitbutler-conflicted 1");
    expect(message).toBe(`[conflict] W1\n\n${CONFLICT_TRAILER}\n`);
    const meta = topEntries(dir, `${partial}^{tree}`);
    const old = topEntries(dir, `${w1}^{tree}`);
    for (const name of [".conflict-base-0", ".conflict-side-0", ".conflict-side-1"]) {
      expect(meta.get(name)).toBe(old.get(name));
    }
    const files = git(dir, ["cat-file", "blob", meta.get(".conflict-files") as string]).stdout;
    expect(parseConflictEntries(files)).toEqual({
      ancestorEntries: ["b.txt"],
      ourEntries: ["b.txt"],
      theirEntries: ["b.txt"],
    });
    // the chosen entry is in the auto-resolution (and the visible tree)
    const baseA = entryAt(dir, old.get(".conflict-base-0") as string, "a.txt");
    expect(entryAt(dir, meta.get(".auto-resolution") as string, "a.txt")).toBe(baseA);
    expect(entryAt(dir, `${partial}^{tree}`, "a.txt")).toBe(baseA);
    // the descendant follows
    expect(rev(dir, "two~1")).toBe(partial);
    fsck(dir);

    // the last path, from a given blob
    const blob = git(dir, ["hash-object", "-w", "--stdin"], "merged b\n").stdout.trim();
    const done = await (await ours())
      .conflictResolve()
      .setCommit(partial)
      .resolve("b.txt", { blob })
      .call();
    expect({ resolved: done.resolved, remaining: done.remaining }).toEqual({
      resolved: true,
      remaining: [],
    });
    expect(rev(dir, `${done.commit}^{tree}`)).toBe(
      nativeResolution(
        dir,
        "base2",
        "W1",
        "git show :1:a.txt >a.txt && printf 'merged b\\n' >b.txt && git add a.txt b.txt",
      ),
    );
    expect(rawCommit(dir, done.commit).message).toBe("W1\n");
    expect(rev(dir, "two~1")).toBe(done.commit);
    expect(rev(dir, "two^{tree}")).toBe(nativePick(dir, done.commit, "W2"));
    fsck(dir);
  });

  it("resolves a modify/delete conflict by removing the path; the branch at the commit moves", async () => {
    const { dir, ours } = await copy();
    await (await ours())
      .replay()
      .setConflicts("keep")
      .setAdvance("base2")
      .addRevision("A..md")
      .call();
    const tip = rev(dir, "base2");
    checkConflicted(dir, tip, "D1");
    const result = await (await ours())
      .conflictResolve()
      .setCommit("base2")
      .resolve("b.txt", "theirs")
      .call();
    expect(result.updates).toEqual([{ name: "refs/heads/base2", old: tip, new: result.commit }]);
    expect(rev(dir, "base2")).toBe(result.commit);
    expect(rev(dir, `${result.commit}^{tree}`)).toBe(
      nativeResolution(dir, "N1", "D1", "git rm -q b.txt"),
    );
    fsck(dir);
  });

  it("refuses a commit that is not conflicted and a path it does not list", async () => {
    const { dir, ours } = await copy();
    await expect((await ours()).conflictResolve().setCommit("main").callList()).rejects.toThrow(
      ConflictResolveError,
    );
    await (await ours())
      .replay()
      .setConflicts("keep")
      .setOnto("main")
      .addRevision("main..topic")
      .call();
    const before = git(dir, ["for-each-ref"]).stdout;
    await expect(
      (await ours()).conflictResolve().setCommit("topic~2").resolve("b.txt", "ours").call(),
    ).rejects.toThrow(/'b.txt' is not conflicted/);
    expect(git(dir, ["for-each-ref"]).stdout).toBe(before);
  });

  it("push refuses conflicted commits unless explicitly allowed", async () => {
    const { dir, ours } = await copy();
    sh(dir, "git init -q --bare -b main remote.git && git push -q remote.git main topic");
    await (await ours())
      .replay()
      .setConflicts("keep")
      .setOnto("main")
      .addRevision("main..topic")
      .call();
    const remoteTopic = rev(join(dir, "remote.git"), "topic");
    const refused = (await ours())
      .push()
      .setRemote("remote.git")
      .setRefSpecs("+topic:topic")
      .call();
    await expect(refused).rejects.toThrow(ConflictedCommitPushError);
    await expect(
      (await ours()).push().setRemote("remote.git").setRefSpecs("+topic:topic").call(),
    ).rejects.toMatchObject({
      exitCode: 1,
      commit: rev(dir, "topic"),
      remoteRef: "refs/heads/topic",
    });
    // nothing was sent
    expect(rev(join(dir, "remote.git"), "topic")).toBe(remoteTopic);
    expect(git(join(dir, "remote.git"), ["cat-file", "-e", rev(dir, "topic")]).status).not.toBe(0);
    // a push without conflicted commits goes through
    git(dir, ["branch", "clean", "topic~3"]);
    await (await ours()).push().setRemote("remote.git").setRefSpecs("clean:clean").call();
    expect(rev(join(dir, "remote.git"), "clean")).toBe(rev(dir, "clean"));
    // explicitly allowed
    await (await ours())
      .push()
      .setRemote("remote.git")
      .setRefSpecs("+topic:topic")
      .setAllowConflicted(true)
      .call();
    expect(rev(join(dir, "remote.git"), "topic")).toBe(rev(dir, "topic"));
    fsck(join(dir, "remote.git"));
    // a conflicted commit the remote already has is not pushed again: no refusal
    await (await ours()).push().setRemote("remote.git").setRefSpecs("topic:copy").call();
    expect(rev(join(dir, "remote.git"), "copy")).toBe(rev(dir, "topic"));
  });

  /**
   * A native resolution of the path a pattern names (the conflict's stage path), from stage
   * `n` (`git checkout --ours` is stage 2, `--theirs` 3, `checkout-index --stage=1` the
   * base) with `git add`, or `git rm` when the stage is absent.
   */
  const stageScript = (pattern: string, stage: number) => `
p=$(git ls-files -u | cut -f2 | grep -x '${pattern}' | head -1)
if git ls-files -s -- "$p" | awk '{print $3}' | grep -qx ${stage}; then
  git checkout-index -f --stage=${stage} -- "$p" && git add -- "$p"
else
  git rm -q --cached -- "$p" && rm -f -- "$p"
fi`;

  /** `ls-tree -r` of a tree, the label merge-ort puts after a moved path (`d~<label>`) evened out. */
  const flatListing = (dir: string, tree: string) =>
    git(dir, ["ls-tree", "-r", tree]).stdout.replace(/~[^\t\n]*$/gm, "~<label>");

  const SIDES = [
    ["ours", 2],
    ["theirs", 3],
    ["base", 1],
  ] as const;

  // statewalker/webrun-vcs#860: stages that come from other paths of the side trees
  for (const scenario of [
    {
      title: "a rename with both sides changing the file",
      setup: `
git switch -q -c x A
seq 1 20 >r.txt && git add r.txt && git commit -qm R0
git switch -q -c x-topic
git mv r.txt s.txt && sed -i 's/^10$/T/' s.txt && git commit -qam P && git tag P
git switch -q x
sed -i 's/^10$/M/' r.txt && git commit -qam O`,
      paths: ["s.txt"],
      pattern: "s.txt",
    },
    {
      title: "a rename/delete (theirs renames, ours deletes)",
      setup: `
git switch -q -c x A
seq 1 20 >r.txt && git add r.txt && git commit -qm R0
git switch -q -c x-topic
git mv r.txt s.txt && sed -i 's/^10$/T/' s.txt && git commit -qam P && git tag P
git switch -q x
git rm -q r.txt && git commit -qm O`,
      paths: ["s.txt"],
      pattern: "s.txt",
    },
    {
      title: "a rename/delete (ours renames, theirs deletes)",
      setup: `
git switch -q -c x A
seq 1 20 >r.txt && git add r.txt && git commit -qm R0
git switch -q -c x-topic
git rm -q r.txt && git commit -qm P && git tag P
git switch -q x
git mv r.txt s.txt && sed -i 's/^10$/M/' s.txt && git commit -qam O`,
      paths: ["s.txt"],
      pattern: "s.txt",
    },
    {
      title: "a directory/file conflict (theirs adds a file where ours has a directory)",
      setup: `
git switch -q -c x A
git commit -q --allow-empty -m R0
git switch -q -c x-topic
printf 'file\\n' >d && git add d && git commit -qm P && git tag P
git switch -q x
mkdir d && printf 'inner\\n' >d/f && git add d && git commit -qm O`,
      paths: undefined,
      pattern: "d~.*",
    },
    {
      // ours is moved (\`d~<parent>\`); a longer core.abbrev after the replay must not lose it
      title:
        "a directory/file conflict (ours has the file, theirs a directory) after core.abbrev grew",
      setup: `
git switch -q -c x A
git commit -q --allow-empty -m R0
git switch -q -c x-topic
mkdir d && printf 'inner\\n' >d/f && git add d && git commit -qm P && git tag P
git switch -q x
printf 'file\\n' >d && git add d && git commit -qm O`,
      paths: undefined,
      pattern: "d~.*",
      afterReplay: "git config core.abbrev 12",
    },
    {
      // two moved paths share the prefix \`a~\`: \`a~<label>\` and \`a~x~<label>\`
      title: "a directory/file conflict whose moved name prefixes another's",
      setup: `
git switch -q -c x A
git commit -q --allow-empty -m R0
git switch -q -c x-topic
printf 'a\\n' >a && printf 'ax\\n' >a~x && git add a a~x && git commit -qm P && git tag P
git switch -q x
mkdir a a~x && printf 'i\\n' >a/f && printf 'j\\n' >a~x/f && git add a a~x && git commit -qm O`,
      paths: undefined,
      count: 2,
      pattern: "a~[^~/]*",
      others: ["a~x~[^~/]*"],
    },
  ] as {
    title: string;
    setup: string;
    paths: string[] | undefined;
    pattern: string;
    count?: number;
    others?: string[];
    afterReplay?: string;
  }[]) {
    for (const [side, stage] of SIDES) {
      it(`resolves ${scenario.title} with ${side} as native git does`, async () => {
        const { dir, ours } = await copy();
        sh(dir, `${scenario.setup}\ngit switch -q main`);
        await (await ours())
          .replay()
          .setConflicts("keep")
          .setOnto("x")
          .addRevision("x..x-topic")
          .call();
        if (scenario.afterReplay) sh(dir, scenario.afterReplay);
        const tip = rev(dir, "x-topic");
        const { paths } = await (await ours()).conflictResolve().setCommit(tip).callList();
        if (scenario.paths) expect(paths).toEqual(scenario.paths);
        expect(paths).toHaveLength(scenario.count ?? 1);
        const matching = paths.filter((p) => new RegExp(`^${scenario.pattern}$`).test(p));
        expect(matching).toHaveLength(1);
        const path = matching[0] as string;
        // the other conflicts (sharing the moved name's prefix) are resolved with the same side
        const others = (scenario.others ?? []).map((pattern) => {
          const found = paths.filter((p) => new RegExp(`^${pattern}$`).test(p));
          expect(found).toHaveLength(1);
          return { pattern, path: found[0] as string };
        });
        let command = (await ours()).conflictResolve().setCommit(tip).resolve(path, side);
        for (const other of others) command = command.resolve(other.path, side);
        const done = await command.call();
        expect(done.resolved).toBe(true);
        const script = [scenario.pattern, ...others.map((o) => o.pattern)]
          .map((pattern) => stageScript(pattern, stage))
          .join("\n");
        const native = nativeResolution(dir, "x", "P", script);
        expect(flatListing(dir, `${done.commit}^{tree}`)).toBe(flatListing(dir, native));
        if (others.length === 0) {
          // a stage taken keeps the recorded moved name (the listings above even labels out)
          const nativeKeeps = path.includes("~")
            ? /~<label>/.test(flatListing(dir, native))
            : entryAt(dir, native, path) !== undefined;
          expect(entryAt(dir, `${done.commit}^{tree}`, path) !== undefined).toBe(nativeKeeps);
        }
        fsck(dir);
      });
    }
  }

  it("refuses a side the merge made again no longer gives (merge.renames turned off), moving nothing", async () => {
    const { dir, ours } = await copy();
    sh(
      dir,
      `
git switch -q -c x A
seq 1 20 >r.txt && git add r.txt && git commit -qm R0
git switch -q -c x-topic
git mv r.txt s.txt && sed -i 's/^10$/T/' s.txt && git commit -qam P && git tag P
git switch -q x
sed -i 's/^10$/M/' r.txt && git commit -qam O
git switch -q main`,
    );
    await (await ours())
      .replay()
      .setConflicts("keep")
      .setOnto("x")
      .addRevision("x..x-topic")
      .call();
    // without rename detection s.txt is theirs' plain addition: no stage 2, no conflict
    sh(dir, "git config merge.renames false");
    const before = git(dir, ["for-each-ref"]).stdout;
    const tip = rev(dir, "x-topic");
    await expect(
      (await ours()).conflictResolve().setCommit(tip).resolve("s.txt", "ours").call(),
    ).rejects.toThrow(ConflictResolveError);
    expect(git(dir, ["for-each-ref"]).stdout).toBe(before);
  });
});

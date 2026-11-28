/**
 * A branch or commit switch refreshes the index before its two-way merge, as git's
 * `merge_working_tree` runs `refresh_index(REFRESH_QUIET)` (statewalker/webrun-vcs#526):
 * entries whose stat moved but whose content did not (a repository copied with `cp -r`, so
 * new inodes and ctimes) take their files' current stat, so the next status writes nothing.
 * Native git decides every expectation: one copy runs native git, the other ours.
 */

import {
  cpSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeGitHostEnvironment } from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CheckoutStatus } from "../src/index.js";
import { git, gitOk, openOurs, put } from "./merge-native-helpers.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

let root: string;
let n = 0;
const g = (dir: string, ...args: string[]) => gitOk(root, dir, ...args).trim();

/** The stat fields of each index entry, as `git ls-files --debug` prints them. */
function indexStats(
  dir: string,
): Map<string, { ctime: number; mtime: number; ino: number; size: number }> {
  const out = new Map<string, { ctime: number; mtime: number; ino: number; size: number }>();
  let path: string | undefined;
  let current: { ctime: number; mtime: number; ino: number; size: number } | undefined;
  for (const line of gitOk(root, dir, "ls-files", "--debug").split("\n")) {
    if (!line.startsWith(" ")) {
      if (path && current) out.set(path, current);
      path = line === "" ? undefined : line;
      current = { ctime: 0, mtime: 0, ino: 0, size: 0 };
      continue;
    }
    if (!current) continue;
    const ctime = /ctime: (\d+):/.exec(line);
    if (ctime) current.ctime = Number(ctime[1]);
    const mtime = /mtime: (\d+):/.exec(line);
    if (mtime) current.mtime = Number(mtime[1]);
    const ino = /ino: (\d+)/.exec(line);
    if (ino) current.ino = Number(ino[1]);
    const size = /size: (\d+)/.exec(line);
    if (size) current.size = Number(size[1]);
  }
  if (path && current) out.set(path, current);
  return out;
}

/** What each untouched entry's index stat and its file's lstat disagree on. */
function staleEntries(dir: string, paths: string[]): string[] {
  const stats = indexStats(dir);
  const stale: string[] = [];
  for (const path of paths) {
    const entry = stats.get(path);
    const file = lstatSync(join(dir, path));
    if (!entry) {
      stale.push(`${path}: no entry`);
      continue;
    }
    if (entry.ino !== file.ino) stale.push(`${path}: ino`);
    if (entry.ctime !== Math.floor(file.ctimeMs / 1000)) stale.push(`${path}: ctime`);
    if (entry.mtime !== Math.floor(file.mtimeMs / 1000)) stale.push(`${path}: mtime`);
    if (entry.size !== file.size) stale.push(`${path}: size`);
  }
  return stale;
}

/** The index file's bytes and mtime. */
const indexState = (dir: string) => {
  const file = join(dir, ".git", "index");
  return { bytes: readFileSync(file).toString("hex"), mtime: statSync(file).mtimeMs };
};

describeGit("checkout refreshes the index before switching, native twins", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "checkout-refresh-"));
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  const environment = () => createNodeGitHostEnvironment({ env: nativeGitEnv(root) });
  const open = (dir: string) => openOurs(dir, environment());

  /** main: one - two - three, each commit adding `<name>.txt` and tagged with its name. */
  function repo(): string {
    const dir = join(root, `r${n++}`);
    g(root, "init", "-q", "-b", "main", dir);
    for (const name of ["one", "two", "three"]) {
      put(dir, `${name}.txt`, `${name}\n`);
      g(dir, "add", "-A");
      g(dir, "commit", "-q", "-m", name);
      g(dir, "tag", name);
    }
    return dir;
  }

  /**
   * Two `cp -r` copies (new inodes and ctimes, the index's stat data stale), their files
   * dated two minutes back so no entry is racily clean once an index is written.
   */
  function twins(dir: string): { nd: string; od: string } {
    const nd = join(root, `n${n}`);
    const od = join(root, `o${n++}`);
    for (const copy of [nd, od]) {
      cpSync(dir, copy, { recursive: true });
      const t = Date.now() / 1000 - 120;
      for (const name of readdirSync(copy)) {
        if (name !== ".git") utimesSync(join(copy, name), t, t);
      }
    }
    return { nd, od };
  }

  it("a switch to a commit gives the entries it keeps their files' current stat", async () => {
    // (no git t/ test covers the refresh itself: the twin follows #270's fixture)
    const { nd, od } = twins(repo());
    expect(staleEntries(nd, ["one.txt"]).length).toBeGreaterThan(0);
    g(nd, "checkout", "-q", "--detach", "one");
    const result = await (await open(od)).checkout().setName("one").call();
    expect(result.status).toBe(CheckoutStatus.OK);
    // every entry the switch left alone carries its file's current stat, as native's does
    expect(staleEntries(nd, ["one.txt"])).toEqual([]);
    expect(staleEntries(od, ["one.txt"])).toEqual([]);
    expect(g(od, "ls-files", "-s")).toBe(g(nd, "ls-files", "-s"));

    // a following status writes nothing, native's in its copy and ours in ours
    const nBefore = indexState(nd);
    expect(g(nd, "status", "--porcelain")).toBe("");
    expect(indexState(nd)).toEqual(nBefore);
    const oBefore = indexState(od);
    expect((await (await open(od)).status().call()).isClean()).toBe(true);
    expect(indexState(od)).toEqual(oBefore);
  });

  it("a switch between branches refreshes the entries both keep, local edits left alone", async () => {
    const dir = repo();
    g(dir, "checkout", "-q", "-b", "side", "two");
    put(dir, "side.txt", "side\n");
    g(dir, "add", "-A");
    g(dir, "commit", "-q", "-m", "side");
    g(dir, "checkout", "-q", "main");
    const { nd, od } = twins(dir);
    // a local edit the switch carries over: changed, so never refreshed
    for (const d of [nd, od]) put(d, "one.txt", "edited\n");
    g(nd, "checkout", "-q", "side");
    const result = await (await open(od)).checkout().setName("side").call();
    expect(result.status).toBe(CheckoutStatus.OK);
    expect(staleEntries(nd, ["two.txt"])).toEqual([]);
    expect(staleEntries(od, ["two.txt"])).toEqual([]);
    // the edited file keeps its old stat in both
    expect(staleEntries(od, ["one.txt"])).toEqual(staleEntries(nd, ["one.txt"]));
    expect(staleEntries(nd, ["one.txt"]).length).toBeGreaterThan(0);
    expect(g(od, "ls-files", "-s")).toBe(g(nd, "ls-files", "-s"));
    expect(g(od, "status", "--porcelain")).toBe(g(nd, "status", "--porcelain"));
  });

  for (const [label, args] of [
    ["switch --orphan", ["switch", "--orphan", "fresh"]],
    ["checkout --orphan", ["checkout", "--orphan", "fresh"]],
  ] as const) {
    it(`${label} over an unmerged index refuses after the refresh, with git's lines`, async () => {
      const dir = repo();
      g(dir, "checkout", "-q", "-b", "side", "two");
      put(dir, "one.txt", "side\n");
      g(dir, "commit", "-q", "-am", "side");
      g(dir, "checkout", "-q", "main");
      put(dir, "one.txt", "main\n");
      g(dir, "commit", "-q", "-am", "main");
      expect(git(root, dir, "merge", "-q", "side").status).not.toBe(0);
      // the stages stay, the merge state goes (else git dies "cannot switch branch while merging")
      for (const f of ["MERGE_HEAD", "MERGE_MSG", "MERGE_MODE"])
        rmSync(join(dir, ".git", f), { force: true });
      const { nd, od } = twins(dir);
      const oBefore = indexState(od);
      const native = git(root, nd, ...args);
      expect(native.status).toBe(1);
      const command = (await open(od)).checkout().setOrphan(true).setName("fresh");
      if (label === "switch --orphan") command.setOrphanFromEmptyTree(true);
      const result = await command.call();
      expect(result.status).toBe(CheckoutStatus.CONFLICTS);
      expect(`${result.message}\n`).toBe(native.stderr);
      expect((result.output ?? []).map((l) => `${l}\n`).join("")).toBe(native.stdout);
      expect(indexState(od).bytes).toBe(oBefore.bytes);
      expect(g(od, "symbolic-ref", "HEAD")).toBe(g(nd, "symbolic-ref", "HEAD"));
    });
  }

  it("an unmerged index still refuses after the refresh, with git's lines", async () => {
    const dir = repo();
    g(dir, "checkout", "-q", "-b", "side", "two");
    put(dir, "one.txt", "side\n");
    g(dir, "commit", "-q", "-am", "side");
    g(dir, "checkout", "-q", "main");
    put(dir, "one.txt", "main\n");
    g(dir, "commit", "-q", "-am", "main");
    expect(git(root, dir, "merge", "-q", "side").status).not.toBe(0);
    const { nd, od } = twins(dir);
    const nBefore = indexState(nd);
    const oBefore = indexState(od);
    const native = git(root, nd, "checkout", "-q", "--detach", "one");
    expect(native.status).toBe(1);
    const result = await (await open(od)).checkout().setName("one").call();
    expect(result.status).toBe(CheckoutStatus.CONFLICTS);
    expect(`${result.message}\n`).toBe(native.stderr);
    expect((result.output ?? []).map((l) => `${l}\n`).join("")).toBe(native.stdout);
    // the refusal writes no index (git rolls its lock back): the stale stat stays in both
    expect(indexState(nd).bytes).toBe(nBefore.bytes);
    expect(indexState(od).bytes).toBe(oBefore.bytes);
  });
});

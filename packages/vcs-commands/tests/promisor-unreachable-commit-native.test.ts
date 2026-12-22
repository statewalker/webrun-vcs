/**
 * A partial clone whose promisor remote is gone, with a promised commit absent
 * (statewalker/webrun-vcs#972): reading the commit dies as native git's `git cat-file`
 * (`fatal: could not fetch <id> from promisor remote`), and a walk into it fails instead of
 * ending the history there. Native git's `log` does not lazily fetch commits (parse_commit
 * skips the fetch) and dies `fatal: Failed to traverse parents of commit <child>`; ours dies
 * too, never listing a truncated history.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PromisorFetchError } from "@statewalker/vcs-core";
import { createNodeGitHostEnvironment } from "@statewalker/vcs-utils-node";
import { afterAll, describe, expect, it } from "vitest";

import { installPromisorFetcher } from "../src/index.js";
import { openOurs } from "./merge-native-helpers.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { gitOut, gitRun, testEnv } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

const roots: string[] = [];
afterAll(async () => {
  for (const r of roots) await removeTempDir(r);
}, CLEANUP_TIMEOUT);

/**
 * A `--filter=blob:none` clone of c1-c2-c3 whose objects are only c3 and its tree, in a
 * promisor pack (c2 promised by c3's parent line), and whose origin no longer exists.
 */
function brokenPartialClone() {
  const root = mkdtempSync(join(tmpdir(), "promisor-gone-"));
  roots.push(root);
  const git = (cwd: string, ...args: string[]) => gitOut(root, cwd, args).trim();
  const work = join(root, "work");
  git(root, "init", "-q", "-b", "main", work);
  for (const n of [1, 2, 3]) {
    writeFileSync(join(work, "f"), `${n}\n`);
    git(work, "add", "f");
    gitOut(root, work, ["commit", "-qm", `c${n}`], {
      GIT_AUTHOR_DATE: `170000000${n} +0000`,
      GIT_COMMITTER_DATE: `170000000${n} +0000`,
    });
  }
  git(work, "config", "uploadpack.allowFilter", "true");
  const dir = join(root, "clone");
  git(root, "clone", "-q", "--no-local", "--filter=blob:none", `file://${work}`, dir);
  const tip = git(dir, "rev-parse", "HEAD");
  const parent = git(dir, "rev-parse", "HEAD~1");
  const tree = git(dir, "rev-parse", "HEAD^{tree}");
  const packDir = join(dir, ".git/objects/pack");
  const tmp = join(root, "tmp");
  mkdirSync(tmp);
  const name = execFileSync("git", ["pack-objects", "-q", join(tmp, "pack")], {
    cwd: dir,
    env: testEnv(root),
    input: `${tip}\n${tree}\n`,
  })
    .toString()
    .trim();
  for (const f of readdirSync(packDir)) rmSync(join(packDir, f));
  for (const ext of ["pack", "idx"]) {
    renameSync(join(tmp, `pack-${name}.${ext}`), join(packDir, `pack-${name}.${ext}`));
  }
  writeFileSync(join(packDir, `pack-${name}.promisor`), "");
  git(dir, "remote", "set-url", "origin", `file://${join(root, "gone")}`);
  return { root, dir, tip, parent };
}

async function oursOf(t: { root: string; dir: string }) {
  const env = testEnv(t.root);
  const git = await openOurs(t.root, createNodeGitHostEnvironment({ env }), undefined, "clone");
  installPromisorFetcher(git.workingCopy, {});
  return git;
}

describeGit("a promised commit whose promisor remote is gone, as native git", () => {
  it("reading it dies as git cat-file: could not fetch <id> from promisor remote", async () => {
    const t = brokenPartialClone();
    const n = gitRun(t.root, t.dir, ["cat-file", "-t", t.parent]);
    expect(n.status).toBe(128);
    const fatal = `fatal: could not fetch ${t.parent} from promisor remote`;
    expect(n.stderr.trimEnd().split("\n").at(-1)).toBe(fatal);
    const ours = await oursOf(t);
    const commits = ours.workingCopy.history.commits;
    const error = await commits.load(t.parent).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PromisorFetchError);
    expect(`fatal: ${(error as Error).message}`).toBe(fatal);
  });

  it("a walk into it fails instead of ending the history there", async () => {
    const t = brokenPartialClone();
    const ours = await oursOf(t);
    const commits = ours.workingCopy.history.commits;
    const walked: string[] = [];
    const walk = (async () => {
      for await (const id of commits.walkAncestry(t.tip)) walked.push(id);
    })();
    await expect(walk).rejects.toThrow(PromisorFetchError);
    // the walk lists a parent before reading it; reading it then fails
    expect(walked).toEqual([t.tip, t.parent]);
    await expect(commits.isAncestor(t.parent, t.tip)).rejects.toThrow(PromisorFetchError);
  });

  it("log dies as native git's, listing no truncated history", async () => {
    const t = brokenPartialClone();
    const n = gitRun(t.root, t.dir, ["log", "--format=%H"]);
    expect(n.status).toBe(128);
    expect(n.stderr.trimEnd().split("\n").at(-1)).toBe(
      `fatal: Failed to traverse parents of commit ${t.tip}`,
    );
    const ours = await oursOf(t);
    const listed: string[] = [];
    const log = (async () => {
      for await (const c of await ours.log().add(t.tip).call()) listed.push(c.id);
    })();
    await expect(log).rejects.toThrow();
  });
});

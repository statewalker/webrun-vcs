/**
 * Native git reads the metadata commits we write in a real repository: `git fsck --strict`
 * is clean, `git ls-tree -r` lists the reference layout and `git cat-file` gives the blobs and
 * the message byte for byte. Skipped without a `git` on PATH.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitFilesBackend } from "@statewalker/vcs-store-files";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterAll, describe, expect, it } from "vitest";

import {
  addMetaSetMember,
  MetaState,
  metaRefNames,
  metaSetMemberId,
  parseMetaTarget,
  pushMetaList,
  removeMetaKey,
  serializeMeta,
  setMetaString,
} from "../src/index.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

function gitAvailable(): boolean {
  return spawnSync("git", ["--version"]).status === 0;
}

const describeGit = gitAvailable() ? describe : describe.skip;
const roots: string[] = [];
afterAll(async () => {
  for (const r of roots) await removeTempDir(r);
}, CLEANUP_TIMEOUT);

const env = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: tmpdir(),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  LANG: "C",
  LC_ALL: "C",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env, encoding: "utf8" });
}

describeGit("native git reads our metadata commits", () => {
  it("fsck, ls-tree and cat-file", async () => {
    const root = mkdtempSync(join(tmpdir(), "vcs-meta-native-"));
    roots.push(root);
    git(root, "init", "-q", "--bare", "repo.git");
    const files = createNodeFilesApi({ rootDir: join(root, "repo.git") });
    const { history } = await createGitFilesBackend({ files, gitDir: "." });

    const sha = "13a7d29cde8f8557b54fd6474f547a56822180ae";
    const state = new MetaState();
    const ctx = { email: "ann@example.com", now: 1771232450203 };
    setMetaString(state, parseMetaTarget(`commit:${sha}`), "agent:model", "claude-4.6");
    pushMetaList(state, parseMetaTarget("branch:main"), "chat", "hello", ctx);
    addMetaSetMember(state, parseMetaTarget("path:src/__gen"), "owners", "alice");
    setMetaString(state, parseMetaTarget("project"), "gone", "x");
    removeMetaKey(state, parseMetaTarget("project"), "gone", ctx);
    const ref = metaRefNames().local;
    const commit = await serializeMeta(history, {
      ref,
      state,
      expected: undefined,
      changes: [{ op: "A", target: `commit:${sha}`, key: "agent:model" }],
      who: { name: "Ann", email: "ann@example.com" },
      now: ctx.now,
    });

    const cwd = join(root, "repo.git");
    expect(git(cwd, "rev-parse", ref).trim()).toBe(commit);
    expect(spawnSync("git", ["fsck", "--strict"], { cwd, env }).status).toBe(0);
    const listed = git(cwd, "ls-tree", "-r", "--name-only", ref).trim().split("\n");
    expect(listed).toEqual([
      "branch/b2/main/chat/__list/1771232450203-aaf4c",
      `commit/13/${sha}/agent/model/__value`,
      `path/src/~__gen/__target__/owners/__set/${metaSetMemberId("alice")}`,
      "project/__tombstones/gone/__deleted",
    ]);
    expect(
      git(cwd, "cat-file", "-p", `${ref}:branch/b2/main/chat/__list/1771232450203-aaf4c`),
    ).toBe("hello");
    // a set member is stored under its own blob id, as the spec shows
    expect(git(cwd, "ls-tree", `${ref}:path/src/~__gen/__target__/owners/__set`)).toContain(
      `blob ${metaSetMemberId("alice")}\t${metaSetMemberId("alice")}`,
    );
    // the message as gix writes it: no newline at its end
    const raw = git(cwd, "cat-file", "commit", ref);
    expect(raw).toContain("\nauthor Ann <ann@example.com> 1771232450 +0000\n");
    expect(
      raw.endsWith(`\n\ngit-meta: serialize (1 changes)\n\nA\tcommit:${sha}\tagent:model`),
    ).toBe(true);
  });
});

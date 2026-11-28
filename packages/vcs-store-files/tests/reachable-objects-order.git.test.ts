/**
 * repack's object list is git's traversal order (`rev-list --objects --all --reflog
 * --indexed-objects`): the index's blobs and cache-tree first, then each commit's tree with its
 * entries in tree order, a subtree walked where it stands (git's process_tree). The order breaks
 * the delta search's ties between objects of one size, so bases follow it
 * (statewalker/webrun-vcs#487).
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterAll, expect, it } from "vitest";
import { createGitFilesBackend } from "../src/index.js";
import { listReachableObjects } from "../src/reachable-objects.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await removeTempDir(d);
}, CLEANUP_TIMEOUT);

const git = (cwd: string, args: string[], date = 1700000000) =>
  execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "A U Thor",
      GIT_AUTHOR_EMAIL: "author@example.com",
      GIT_COMMITTER_NAME: "A U Thor",
      GIT_COMMITTER_EMAIL: "author@example.com",
      GIT_AUTHOR_DATE: `${date} +0000`,
      GIT_COMMITTER_DATE: `${date} +0000`,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    },
  }).toString();

it("lists objects in rev-list --objects --all --reflog --indexed-objects order, subtrees in tree order", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reachable-order-"));
  dirs.push(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  mkdirSync(join(dir, "docs/deep"), { recursive: true });
  for (let c = 1; c <= 4; c++) {
    writeFileSync(join(dir, "a.bin"), `b${c}\n`);
    writeFileSync(join(dir, "a.txt"), `t${c}\n`);
    writeFileSync(join(dir, `docs/d${c % 3}.md`), `d${c}\n`);
    writeFileSync(join(dir, "docs/deep/x"), `x${c % 2}\n`);
    // after `docs` in tree order: git lists it after docs' whole subtree
    writeFileSync(join(dir, "z"), `z${c}\n`);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", `c${c}`], 1700000000 + c * 60);
  }
  const native = git(dir, ["rev-list", "--objects", "--all", "--reflog", "--indexed-objects"])
    .trim()
    .split("\n")
    .map((l) => l.trimEnd());
  const backend = await createGitFilesBackend({ files: createNodeFilesApi({ rootDir: dir }) });
  const listed = await listReachableObjects({
    files: backend.files,
    gitDir: ".git",
    refs: backend.history.refs,
    objects: backend.objects,
  });
  expect(listed.map((o) => (o.path ? `${o.id} ${o.path}` : o.id))).toEqual(native);
});

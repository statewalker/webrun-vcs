/**
 * `createOverlayTreeFilesApi` (statewalker/webrun-vcs#852) over a repository native git built:
 * writes, removals, renames, `chmod` and symbolic links give, through `commit()`, the tree id
 * native git gives for the same edits (`git read-tree`, the edits on real files, `git add -A`,
 * `git write-tree`), in SHA-1 and SHA-256 repositories. The commit stores only the trees on
 * the changed paths (reading no blob and no subtree the edits do not reach) and changes
 * nothing in the git directory but new objects: no ref, no index, no worktree.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOverlayTreeFilesApi, type History } from "@statewalker/vcs-core";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterAll, describe, expect, it } from "vitest";
import { createGitFilesBackend } from "../src/index.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "A U Thor",
  GIT_AUTHOR_EMAIL: "author@example.com",
  GIT_COMMITTER_NAME: "C O Mitter",
  GIT_COMMITTER_EMAIL: "committer@example.com",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "gc.auto",
  GIT_CONFIG_VALUE_1: "0",
};
const git = (cwd: string, args: string[]): string =>
  execFileSync("git", args, { cwd, env: GIT_ENV }).toString().trim();

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await removeTempDir(d);
}, CLEANUP_TIMEOUT);
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "overlay-tree-files-"));
  dirs.push(d);
  return d;
};

const enc = (text: string) => new TextEncoder().encode(text);

/** Every file of the git directory but the objects, with a hash of its bytes. */
function gitDirSnapshot(gitDir: string, dir = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(join(gitDir, dir), { withFileTypes: true })) {
    const path = dir ? `${dir}/${entry.name}` : entry.name;
    if (path === "objects") continue;
    if (entry.isDirectory()) Object.assign(out, gitDirSnapshot(gitDir, path));
    else
      out[path] = createHash("sha1")
        .update(readFileSync(join(gitDir, path)))
        .digest("hex");
  }
  return out;
}

/** Counts the trees and blobs read through a history's stores. */
function counting(history: History) {
  const treeReads: string[] = [];
  const blobReads: string[] = [];
  const wrap = <T extends object>(store: T, reads: string[], methods: string[]): T =>
    new Proxy(store, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (methods.includes(String(prop))) reads.push(String(args[0]));
          return value.apply(target, args);
        };
      },
    });
  return {
    treeReads,
    blobReads,
    history: {
      trees: wrap(history.trees, treeReads, ["load", "entries", "raw", "getEntry"]),
      blobs: wrap(history.blobs, blobReads, ["load"]),
      commits: history.commits,
      tags: history.tags,
      refs: history.refs,
    },
  };
}

for (const objectFormat of ["sha1", "sha256"] as const) {
  describe(`createOverlayTreeFilesApi against native git (${objectFormat})`, () => {
    it("chmod, symlink, write, move and remove give git's tree; only objects are added", async () => {
      const dir = tmp();
      git(dir, ["init", "-q", `--object-format=${objectFormat}`, "--initial-branch=main", "."]);
      mkdirSync(join(dir, "src/deep"), { recursive: true });
      mkdirSync(join(dir, "bin"));
      mkdirSync(join(dir, "other/far"), { recursive: true });
      writeFileSync(join(dir, "README.md"), "hello\n");
      writeFileSync(join(dir, "src/a.txt"), "a\n");
      writeFileSync(join(dir, "src/deep/b.txt"), "b\n");
      writeFileSync(join(dir, "other/far/x.txt"), "x\n");
      writeFileSync(join(dir, "bin/run.sh"), "#!/bin/sh\n");
      chmodSync(join(dir, "bin/run.sh"), 0o755);
      symlinkSync("src/a.txt", join(dir, "link"));
      git(dir, ["add", "-A"]);
      git(dir, ["commit", "-q", "-m", "fixture"]);
      const base = git(dir, ["rev-parse", "HEAD^{tree}"]);
      const other = git(dir, ["rev-parse", "HEAD:other"]);
      const before = gitDirSnapshot(join(dir, ".git"));

      const backend = await createGitFilesBackend({
        files: createNodeFilesApi({ rootDir: dir }),
      });
      const counted = counting(backend.history);
      const files = await createOverlayTreeFilesApi(counted.history, { tree: "HEAD" });
      await files.chmod("/bin/run.sh", 0o644);
      await files.write("/bin/new.sh", [enc("#!/bin/sh\necho\n")]);
      await files.chmod("/bin/new.sh", 0o755);
      await files.symlink(enc("../README.md"), "/src/readme-link");
      await files.move("/link", "/src/deep/moved-link");
      await files.move("/src/a.txt", "/src/renamed.txt");
      await files.remove("/src/deep/b.txt");
      const tree = await files.commit();
      // nothing but objects changed in the git directory: no ref, no index
      expect(gitDirSnapshot(join(dir, ".git"))).toEqual(before);

      // the same edits on real files, then git add -A && git write-tree
      chmodSync(join(dir, "bin/run.sh"), 0o644);
      writeFileSync(join(dir, "bin/new.sh"), "#!/bin/sh\necho\n");
      chmodSync(join(dir, "bin/new.sh"), 0o755);
      symlinkSync("../README.md", join(dir, "src/readme-link"));
      renameSync(join(dir, "link"), join(dir, "src/deep/moved-link"));
      renameSync(join(dir, "src/a.txt"), join(dir, "src/renamed.txt"));
      rmSync(join(dir, "src/deep/b.txt"));
      const worktree = tmp();
      const index = join(worktree, "index");
      const env = { ...GIT_ENV, GIT_INDEX_FILE: index };
      execFileSync("git", ["read-tree", base], { cwd: dir, env });
      execFileSync("git", ["add", "-A"], { cwd: dir, env });
      const expected = execFileSync("git", ["write-tree"], { cwd: dir, env }).toString().trim();
      expect(tree).toBe(expected);

      // native git reads and checks the new tree
      expect(git(dir, ["cat-file", "-t", tree])).toBe("tree");
      git(dir, ["fsck", "--strict", "--no-dangling"]);

      // the untouched subtree is reused, never read; no blob content was read at all
      expect(git(dir, ["rev-parse", `${tree}:other`])).toBe(other);
      expect(counted.treeReads).not.toContain(other);
      expect(counted.treeReads).not.toContain(git(dir, ["rev-parse", "HEAD:other/far"]));
      expect(counted.blobReads).toEqual([]);
    });
  });
}

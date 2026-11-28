/**
 * `git rev-list --disk-usage[=human]` against native git (the one on PATH, and `$GIT3` when
 * set): each case runs native rev-list and ours over one repository and compares stdout,
 * stderr and the exit status. The repositories follow t6115-rev-list-du.sh (reachable and
 * unreachable objects, some in a bitmapped pack, some outside it, some loose) plus an
 * annotated tag and a directory, so `--objects` counts tags, trees and blobs.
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

/** test_commit --no-tag <name> */
function commit(git: NativeGit, dir: string, name: string): void {
  time += 60;
  writeFileSync(join(dir, `${name}.t`), `${name}\n`);
  ok(git, dir, "add", `${name}.t`);
  ok(git, dir, "commit", "-q", "-m", name);
}

/** Ours over `dir`, the FilesApi rooted at `root` so an alternate beside it is in reach. */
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
  for (const arg of args) {
    if (arg === "--disk-usage") cmd.setDiskUsage(true);
    else if (arg.startsWith("--disk-usage=")) cmd.setDiskUsage(arg.slice("--disk-usage=".length));
    else if (arg === "--objects") cmd.setObjects(true);
    else if (arg === "--use-bitmap-index") cmd.setUseBitmapIndex(true);
    else if (arg.startsWith("--filter=")) cmd.setFilter(arg.slice("--filter=".length));
    else cmd.addRevision(arg);
  }
  try {
    return { status: 0, stdout: await cmd.callText(), stderr: "" };
  } catch (error) {
    if (!(error instanceof GitApiError)) throw error;
    return { status: error.exitCode, stdout: "", stderr: `${error.message}\n` };
  }
}

/**
 * t6115's repository: one, two packed with a bitmap, then three and four on top of one
 * (four unreachable), plus an annotated tag of three, a directory, and loose objects after
 * the bitmapped pack (`unpacked`), with a second pack of some objects (`five`).
 */
function setUp(git: NativeGit, dir: string): void {
  mkdirSync(dir, { recursive: true });
  ok(git, dir, "init", "-q", "-b", "main");
  ok(git, dir, "config", "gc.auto", "0");
  ok(git, dir, "config", "pack.threads", "1");
  commit(git, dir, "one");
  mkdirSync(join(dir, "d"));
  writeFileSync(join(dir, "d", "f"), `${"text\n".repeat(200)}`);
  ok(git, dir, "add", "d");
  commit(git, dir, "two");
  ok(git, dir, "repack", "-adbq");
  ok(git, dir, "reset", "-q", "--hard", "HEAD^");
  commit(git, dir, "three");
  ok(git, dir, "tag", "-a", "-m", "the third", "v3");
  commit(git, dir, "four");
  ok(git, dir, "reset", "-q", "--hard", "HEAD^");
  commit(git, dir, "five");
  mkdirSync(join(dir, "d"), { recursive: true });
  writeFileSync(join(dir, "d", "f"), `${"text\n".repeat(201)}`);
  ok(git, dir, "add", "d");
  commit(git, dir, "six");
  // a second pack of what `six` adds (not bitmapped), the rest loose
  const objects = ok(git, dir, "rev-list", "--objects", "HEAD^..HEAD");
  spawnSync(git.binary, ["pack-objects", "-q", ".git/objects/pack/pack"], {
    cwd: dir,
    env: git.env(root),
    input: objects,
  });
  commit(git, dir, "unpacked");
}

const CASES: string[][] = [
  // t6115-rev-list-du.sh: "rev-list --disk-usage without bitmaps ($args)"
  ["--disk-usage", "HEAD"],
  ["--disk-usage", "--objects", "HEAD"],
  ["--disk-usage", "--objects", "HEAD^..HEAD"],
  ["--disk-usage", "--all"],
  ["--disk-usage", "--objects", "--all"],
  ["--disk-usage", "--objects", "main~2..main", "v3"],
  ["--disk-usage", "--objects", "main", "^v3"],
  ["--disk-usage", "--objects", "main...v3"],
  ["--disk-usage", "--objects", "HEAD^{tree}"],
  ["--disk-usage", "HEAD~2..HEAD"],
  ["--disk-usage", "--objects", "--filter=blob:none", "--all"],
  ["--disk-usage", "--objects", "--filter=tree:0", "HEAD"],
  ["--disk-usage", "--objects", "--filter=blob:limit=10", "HEAD"],
  // t6115-rev-list-du.sh: "rev-list --disk-usage with bitmaps ($args)"
  ["--disk-usage", "--use-bitmap-index", "HEAD"],
  ["--disk-usage", "--use-bitmap-index", "--objects", "HEAD"],
  ["--disk-usage", "--use-bitmap-index", "--objects", "HEAD^..HEAD"],
  ["--disk-usage", "--use-bitmap-index", "--objects", "--all"],
  ["--disk-usage", "--use-bitmap-index", "--objects", "--filter=blob:none", "--all"],
  // t6115-rev-list-du.sh: "rev-list --disk-usage=human"
  ["--objects", "HEAD", "--disk-usage=human"],
  ["--disk-usage=human", "--all"],
  // t6115-rev-list-du.sh: "rev-list --disk-usage=human with bitmaps"
  ["--objects", "HEAD", "--use-bitmap-index", "--disk-usage=human"],
  // t6115-rev-list-du.sh: "rev-list use --disk-usage unproperly"
  ["--objects", "HEAD", "--disk-usage=typo"],
  ["--objects", "HEAD", "--disk-usage="],
  // rev-list's own refusal
  ["--disk-usage", "--filter=blob:none", "HEAD"],
];

describeGit("rev-list --disk-usage against native git", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "rev-list-du-"));
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  for (const git of gits) {
    describe(git.label, () => {
      let dir: string;
      beforeAll(() => {
        dir = join(root, git.label.replace(/\W+/g, "-"));
        setUp(git, dir);
      });

      for (const args of CASES) {
        it(`git rev-list ${args.join(" ")}`, async () => {
          const native = run(git, dir, ["rev-list", ...args]);
          expect(await ours(git, dir, args)).toEqual(native);
        });
      }

      // objects only an alternate holds count with their size there, as git's odb lookup
      for (const args of [
        ["--disk-usage", "HEAD"],
        ["--disk-usage", "--objects", "--all"],
        ["--disk-usage", "--use-bitmap-index", "--objects", "HEAD"],
      ]) {
        it(`git rev-list ${args.join(" ")} in a clone -s`, async () => {
          const shared = `${dir}-shared`;
          if (!existsSync(shared)) ok(git, root, "clone", "-q", "-s", dir, shared);
          const native = run(git, shared, ["rev-list", ...args]);
          expect(native.stdout).toMatch(/^[1-9]\d*\n$/);
          expect(await ours(git, shared, args)).toEqual(native);
        });
      }

      it("--disk-usage=human gives the bytes git's humanise_bytes prints", async () => {
        const native = run(git, dir, ["rev-list", "--disk-usage=human", "--objects", "--all"]);
        expect(native.stdout).toMatch(/^\d+(\.\d\d (KiB|MiB)| bytes)\n$/);
        expect(await ours(git, dir, ["--disk-usage=human", "--objects", "--all"])).toEqual(native);
      });
    });
  }
});

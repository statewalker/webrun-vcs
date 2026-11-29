/**
 * `%(objectsize:disk)` and `%(deltabase)` against native git (the one on PATH, and `$GIT3`
 * when set): `git for-each-ref --format=...` (with `%(*...)` for tags, and sort keys) and
 * `git cat-file --batch-check=...` (named objects and `--batch-all-objects`), stdout, stderr
 * and the exit status compared. The repositories are built by native git so that every delta
 * base is native git's choice: loose objects, a pack of OFS_DELTA entries (`repack`) and a pack
 * of REF_DELTA entries (`pack-objects` without `--delta-base-offset`), in SHA-1 and SHA-256.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitFilesBackend, openGitLinkedWorktrees } from "@statewalker/vcs-store-files";
import { encodeGitPath } from "@statewalker/vcs-utils/encoding";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { objectDiskInfoOf } from "../src/commands/index.js";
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

function run(git: NativeGit, cwd: string, args: string[], input?: string): Outcome {
  const date = `${time} -0700`;
  const r = spawnSync(git.binary, args, {
    cwd,
    env: {
      ...git.env(root),
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
      GIT_DEFAULT_REF_FORMAT: "files",
    },
    ...(input !== undefined ? { input } : {}),
  });
  return {
    status: r.status ?? 1,
    stdout: (r.stdout ?? Buffer.alloc(0)).toString("latin1"),
    stderr: (r.stderr ?? Buffer.alloc(0)).toString("utf8"),
  };
}

function ok(git: NativeGit, cwd: string, args: string[], input?: string): string {
  const r = run(git, cwd, args, input);
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

/** A file of many lines, `n` of them changed: successive versions delta well. */
function text(n: number): string {
  let out = "";
  for (let i = 0; i < 300; i++) out += i < n ? `changed line ${i} ${n}\n` : `line ${i}\n`;
  return out;
}

function commit(git: NativeGit, dir: string, n: number): void {
  time += 60;
  writeFileSync(join(dir, "big.txt"), text(n));
  mkdirSync(join(dir, "d"), { recursive: true });
  writeFileSync(join(dir, "d", "other.txt"), text(n + 1).replaceAll("line", "row"));
  ok(git, dir, ["add", "."]);
  ok(git, dir, ["commit", "-q", "-m", `commit ${n}`]);
}

/**
 * Commits 1-4 in a repacked pack (OFS_DELTA), 5-7 in a pack of REF_DELTA entries, 8 loose;
 * annotated tags of a packed and a loose commit and of a blob, lightweight tags, branches.
 */
function setUp(git: NativeGit, dir: string, hash: "sha1" | "sha256"): void {
  mkdirSync(dir, { recursive: true });
  ok(git, dir, ["init", "-q", "-b", "main", `--object-format=${hash}`]);
  ok(git, dir, ["config", "gc.auto", "0"]);
  ok(git, dir, ["config", "pack.threads", "1"]);
  for (let n = 1; n <= 4; n++) commit(git, dir, n);
  ok(git, dir, ["tag", "-a", "-m", "packed tag", "v1", "main~2"]);
  ok(git, dir, ["branch", "old", "main~1"]);
  ok(git, dir, ["repack", "-adq"]);
  for (let n = 5; n <= 7; n++) commit(git, dir, n);
  const objects = ok(git, dir, ["rev-list", "--objects", "main~3..main"]);
  // without --delta-base-offset: every delta names its base by id
  ok(git, dir, ["pack-objects", "-q", "--window=10", ".git/objects/pack/pack"], objects);
  ok(git, dir, ["prune-packed"]);
  commit(git, dir, 8);
  ok(git, dir, ["tag", "-a", "-m", "loose tag", "v2"]);
  ok(git, dir, ["tag", "light", "main~4"]);
  const blob = ok(git, dir, ["rev-parse", "main:big.txt"]).trim();
  ok(git, dir, ["tag", "-a", "-m", "blob tag", "blobtag", blob]);
}

async function openOurs(git: NativeGit, dir: string): Promise<Git> {
  const files = createNodeFilesApi({ rootDir: dir });
  const environment = createNodeGitHostEnvironment({ env: git.env(root) });
  const { history } = await createGitFilesBackend({ files, gitDir: ".git", environment });
  const worktrees = await openGitLinkedWorktrees({ files, gitDir: ".git", history, environment });
  return Git.fromWorkingCopy(await worktrees.openCurrent());
}

async function oursForEachRef(git: NativeGit, dir: string, args: string[]): Promise<Outcome> {
  const command = (await openOurs(git, dir)).forEachRef();
  const sort: string[] = [];
  for (const arg of args) {
    if (arg.startsWith("--format=")) command.setFormat(arg.slice("--format=".length));
    else if (arg.startsWith("--sort=")) {
      sort.push(arg.slice("--sort=".length));
      command.setSort(...sort);
    } else command.setPatterns(arg);
  }
  try {
    const result = await command.call();
    return {
      status: 0,
      stdout: Buffer.from(encodeGitPath(result.output)).toString("latin1"),
      stderr: result.warnings.map((w) => `${w}\n`).join(""),
    };
  } catch (error) {
    if (!(error instanceof GitApiError)) throw error;
    return { status: error.exitCode, stdout: "", stderr: `${error.message}\n` };
  }
}

async function oursCatFile(
  git: NativeGit,
  dir: string,
  format: string,
  options: { all?: boolean; input?: string; unordered?: boolean },
): Promise<Outcome> {
  const command = (await openOurs(git, dir)).catFile().setBatch("info", format);
  if (options.all) command.setBatchAllObjects(true);
  if (options.unordered) command.setUnordered(true);
  if (options.input !== undefined) command.setStdin(options.input);
  const result = await command.callOutput();
  return {
    status: result.exitCode,
    stdout: Buffer.from(result.stdout).toString("latin1"),
    stderr: result.stderr,
  };
}

const REF_FORMATS = [
  "%(refname) %(objectsize:disk) %(deltabase)",
  "%(refname) %(objecttype) %(objectsize) %(objectsize:disk) %(deltabase)",
  "%(refname) %(*objectname) %(*objectsize:disk) %(*deltabase)",
];

const CAT_FORMATS = [
  "%(objectname) %(objectsize:disk) %(deltabase)",
  "%(objectname) %(objecttype) %(objectsize) %(objectsize:disk) %(deltabase) %(rest)",
];

describeGit("%(objectsize:disk) and %(deltabase) against native git", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "objectsize-disk-"));
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  for (const git of gits) {
    for (const hash of ["sha1", "sha256"] as const) {
      describe(`${git.label}, ${hash}`, () => {
        let dir: string;
        let input: string;
        beforeAll(() => {
          dir = join(root, `${git.label.replace(/\W+/g, "-")}-${hash}`);
          setUp(git, dir, hash);
          // every object, named by id, plus names and a missing one
          input = `${ok(git, dir, ["rev-list", "--objects", "--all"])}v1\nmain:big.txt rest\nnope\n`;
        });

        it("the packs hold OFS_DELTA and REF_DELTA entries", () => {
          expect(ok(git, dir, ["count-objects", "-v"])).toMatch(/packs: 2/);
          const bases = ok(git, dir, [
            "cat-file",
            "--batch-all-objects",
            "--batch-check=%(deltabase)",
          ]);
          const deltas = bases.split("\n").filter((l) => l && !/^0+$/.test(l));
          expect(deltas.length).toBeGreaterThan(2);
        });

        for (const format of REF_FORMATS) {
          it(`for-each-ref --format='${format}'`, async () => {
            const args = [`--format=${format}`];
            expect(await oursForEachRef(git, dir, args)).toEqual(
              run(git, dir, ["for-each-ref", ...args]),
            );
          });
        }

        for (const sort of [
          "objectsize:disk",
          "-objectsize:disk",
          "deltabase",
          "*objectsize:disk",
        ]) {
          it(`for-each-ref --sort=${sort}`, async () => {
            const args = ["--format=%(refname) %(objectsize:disk)", `--sort=${sort}`];
            expect(await oursForEachRef(git, dir, args)).toEqual(
              run(git, dir, ["for-each-ref", ...args]),
            );
          });
        }

        it("sees a pack written after it was built (a lazy fetch's), as git rereads its packs", async () => {
          const ours = await openOurs(git, dir);
          const info = await objectDiskInfoOf(ours.workingCopy);
          const blob = ok(git, dir, ["hash-object", "-w", "--stdin"], `late ${hash}\n`).trim();
          ok(git, dir, ["pack-objects", "-q", ".git/objects/pack/pack"], `${blob}\n`);
          ok(git, dir, ["prune-packed"]);
          expect(existsSync(join(dir, ".git/objects", blob.slice(0, 2), blob.slice(2)))).toBe(
            false,
          );
          const native = ok(
            git,
            dir,
            ["cat-file", "--batch-check=%(objectsize:disk) %(deltabase)"],
            `${blob}\n`,
          );
          expect(native).not.toMatch(/missing/);
          expect(`${await info.diskSize(blob)} ${await info.deltaBase(blob)}\n`).toBe(native);
        });

        for (const format of CAT_FORMATS) {
          it(`cat-file --batch-check='${format}'`, async () => {
            // t1006-cat-file.sh: "confirm that neither loose blob is a delta", "%(deltabase) reports packed delta bases"
            expect(await oursCatFile(git, dir, format, { input })).toEqual(
              run(git, dir, ["cat-file", `--batch-check=${format}`], input),
            );
          });

          it(`cat-file --batch-all-objects --batch-check='${format}'`, async () => {
            // t1006-cat-file.sh: "cat-file %(objectsize:disk) with --batch-all-objects"
            const args = ["cat-file", "--batch-all-objects", `--batch-check=${format}`];
            expect(await oursCatFile(git, dir, format, { all: true })).toEqual(run(git, dir, args));
          });
        }
      });
    }
  }
});

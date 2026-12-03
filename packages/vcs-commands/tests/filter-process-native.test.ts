/**
 * The long-running filter protocol (`filter.<driver>.process`) against native git, t0021's
 * process-filter tests without delayed checkout: native git and ours run the same filter
 * (`test-tool rot13-filter` as a Node script, `filter-process-native-support.ts`), ours
 * through the hook runner's interactive start. What is compared is the filter's log (one
 * handshake per command, the files and the metadata git sends), the index and the worktree,
 * git's error lines and the filter's stderr, and whether the command died.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createNodeGitHostEnvironment,
  createNodeHookRunner,
} from "@statewalker/vcs-utils-node/files";
import { installContentFilter } from "@statewalker/vcs-working-tree";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { FastForwardMode, type Git, ResetMode } from "../src/index.js";
import { countedLog, logWithoutClean, writeRot13Filter } from "./filter-process-native-support.js";
import { openOurs } from "./merge-native-helpers.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

const version = spawnSync("git", ["--version"], { encoding: "utf8" }).stdout ?? "";
const [major = 0, minor = 0] = (/(\d+)\.(\d+)/.exec(version) ?? ["", "0", "0"])
  .slice(1)
  .map(Number);
const compatibility = major > 2 || (major === 2 && minor >= 50) ? "2.56" : "2.43";

let root: string;
let filter: string;
let counter = 0;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "filter-process-"));
  filter = writeRot13Filter(root);
});
afterAll(async () => {
  await removeTempDir(root);
}, CLEANUP_TIMEOUT);

/** The environment of both twins, `-c` settings as git's GIT_CONFIG_COUNT (`test_config_global`). */
function envOf(commandLine: Record<string, string> = {}): Record<string, string> {
  const env = nativeGitEnv(root);
  let n = Number(env.GIT_CONFIG_COUNT ?? 0);
  for (const [key, value] of Object.entries(commandLine)) {
    env[`GIT_CONFIG_KEY_${n}`] = key;
    env[`GIT_CONFIG_VALUE_${n}`] = value;
    n++;
  }
  env.GIT_CONFIG_COUNT = String(n);
  return env;
}

interface Run {
  status: number;
  stdout: string;
  stderr: string;
}

/** Native git in `dir`. */
function git(dir: string, args: string[], env = envOf()): Run {
  const r = spawnSync("git", args, { cwd: dir, env, encoding: "utf8" });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** A shell script run in `dir`, failing loudly. */
function sh(dir: string, script: string, env = envOf()): void {
  const r = spawnSync("sh", ["-ec", script], { cwd: dir, env, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`setup failed: ${r.stderr}${r.stdout}`);
}

const TEST_O = "a b c d e f g h i j k l m\nn o p q r s t u v w x y z\n$Id$\n";
const TEST2_O = "content-test2\n";
const TEST3_O = "content-test3 - filename with special characters\n";
const TEST3 = "testsubdir/test3 'sq',$x=.r";

/** Two repositories built by `script` (native and ours), configured with `config`. */
function twins(
  script: string,
  config: Record<string, string> = {},
): { native: string; ours: string } {
  const n = counter++;
  const native = join(root, `native-${n}`);
  const ours = join(root, `ours-${n}`);
  mkdirSync(native, { recursive: true });
  sh(native, `git init -q -b main\n${script}`, envOf(config));
  // `cp -a`: the files' times kept (fixtures date their files so no entry is racily clean)
  const cp = spawnSync("cp", ["-a", native, ours]);
  if (cp.status !== 0) throw new Error(`cp failed: ${cp.stderr}`);
  return { native, ours };
}

/** Our Git over `dir`, its filter processes run through a Node hook runner. */
async function open(
  dir: string,
  config: Record<string, string>,
): Promise<{ repo: Git; warnings: string[] }> {
  const env = envOf(config);
  const hookRunner = createNodeHookRunner({ env, compatibility });
  const environment = createNodeGitHostEnvironment({ env, hookRunner });
  const repo = await openOurs(dir, environment);
  const wc = repo.workingCopy;
  const warnings: string[] = [];
  installContentFilter(
    { history: wc.history, checkout: wc.checkout, worktree: wc.worktree, config: wc.config },
    { environment, onWarning: (message) => warnings.push(message) },
  );
  return { repo, warnings };
}

/** git's die(): the `fatal:` line of an error thrown by ours. */
function fatalLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.startsWith("fatal: ") ? message : `fatal: ${message}`;
}

/** `value` as JSON in a file of the test's root (a fixture too big for a command line). */
function writeJson(value: unknown): string {
  const path = join(root, `fixture-${counter++}.json`);
  writeFileSync(path, JSON.stringify(value));
  return path;
}

/** The log the filter wrote in `dir` (removed, as t0021's `filter_git` removes it). */
function takeLog(dir: string): string {
  const path = join(dir, "debug.log");
  if (!existsSync(path)) return "";
  const log = readFileSync(path, "utf8");
  rmSync(path);
  return log;
}

/** What both twins hold: the index and every worktree file but the log. */
function state(dir: string): { index: string; files: Record<string, string> } {
  const files: Record<string, string> = {};
  const walk = (prefix: string) => {
    for (const name of spawnSync("ls", ["-A", join(dir, prefix)], { encoding: "utf8" })
      .stdout.split("\n")
      .filter(Boolean)) {
      if (!prefix && (name === ".git" || name === "debug.log")) continue;
      const rel = prefix ? `${prefix}/${name}` : name;
      if (spawnSync("test", ["-d", join(dir, rel)]).status === 0) walk(rel);
      else files[rel] = readFileSync(join(dir, rel), "latin1");
    }
  };
  walk("");
  return { index: git(dir, ["ls-files", "-s"]).stdout, files };
}

/**
 * Runs a command in both twins (native argv, ours a callback), the logs taken: what died
 * and the error lines compared, the logs returned for the caller's comparison.
 */
async function both(
  tw: { native: string; ours: string },
  config: Record<string, string>,
  args: string[],
  ours: (repo: Git) => Promise<unknown>,
): Promise<{ native: Run; nativeLog: string; oursLog: string; oursStderr: string[] }> {
  takeLog(tw.native);
  takeLog(tw.ours);
  const native = git(tw.native, args, envOf(config));
  const { repo, warnings } = await open(tw.ours, config);
  let died: string | undefined;
  try {
    const result = (await ours(repo)) as { warnings?: string[] } | undefined;
    if (result && Array.isArray(result.warnings)) warnings.push(...result.warnings);
  } catch (error) {
    died = fatalLine(error);
    warnings.push(...((error as { warnings?: string[] }).warnings ?? []));
  }
  const oursStderr = [...warnings, ...(died ? [died] : [])];
  if (native.status === 0) expect(died).toBeUndefined();
  else expect(died).toBeDefined();
  expect(oursStderr).toEqual(native.stderr.split("\n").filter((l) => l !== ""));
  return { native, nativeLog: takeLog(tw.native), oursLog: takeLog(tw.ours), oursStderr };
}

const PROTOCOL = (caps = "clean smudge", required = true): Record<string, string> => ({
  "filter.protocol.process": `${filter} --log=debug.log ${caps}`,
  ...(required ? { "filter.protocol.required": "true" } : {}),
});

describeGit("filter.<driver>.process against native git (t0021)", () => {
  it('t0021-conversion.sh: "required process filter should filter data"', async () => {
    const config = PROTOCOL();
    const tw = twins(
      [
        `echo "*.r filter=protocol" >.gitattributes`,
        "git add .",
        `git commit -q -m "test commit 1"`,
        "git branch empty-branch",
        `printf '%s' '${TEST_O}' >test.r`,
        `printf '%s' '${TEST2_O}' >test2.r`,
        "mkdir testsubdir",
        `printf '%s' '${TEST3_O}' >"testsubdir/test3 'sq',\\$x=.r"`,
        ">test4-empty.r",
        // stat-clean entries once added: no racily clean entry is smudged by an index write
        `find . -path ./.git -prune -o -type f -exec touch -d '2 minutes ago' {} +`,
        "rm -f debug.log",
      ].join("\n"),
      config,
    );

    let r = await both(tw, config, ["add", "."], (repo) => repo.add().addFilepattern(".").call());
    expect(r.nativeLog).toMatch(/^START\ninit handshake complete\n/);
    expect(countedLog(r.oursLog)).toBe(countedLog(r.nativeLog));
    expect(state(tw.ours)).toEqual(state(tw.native));

    for (const dir of [tw.native, tw.ours]) {
      sh(dir, `git commit -q -m "test commit 2"\nrm -f test2.r "${TEST3.replace("$", "\\$")}"`);
    }
    r = await both(tw, config, ["checkout", "--quiet", "--no-progress", "."], (repo) =>
      repo.checkout().addPath(".").call(),
    );
    expect(logWithoutClean(r.oursLog)).toBe(logWithoutClean(r.nativeLog));
    expect(state(tw.ours)).toEqual(state(tw.native));

    // the file looks dirty, so the checkout below has to clean it
    for (const dir of [tw.native, tw.ours]) sh(dir, "touch test.r");
    r = await both(tw, config, ["checkout", "--quiet", "--no-progress", "empty-branch"], (repo) =>
      repo.checkout().setName("empty-branch").call(),
    );
    expect(logWithoutClean(r.oursLog)).toBe(logWithoutClean(r.nativeLog));
    expect(state(tw.ours)).toEqual(state(tw.native));

    r = await both(tw, config, ["checkout", "--quiet", "--no-progress", "main"], (repo) =>
      repo.checkout().setName("main").call(),
    );
    expect(logWithoutClean(r.oursLog)).toBe(logWithoutClean(r.nativeLog));
    expect(state(tw.ours)).toEqual(state(tw.native));
  });

  /** The fixture of t0021's later tests: `*.r` filtered, `files` written and dated back. */
  const filesScript = (files: Record<string, string>, attributes = "*.r filter=protocol") =>
    [
      `echo "${attributes}" >.gitattributes`,
      ...Object.entries(files).map(
        ([path, content]) => `printf '%s' '${content}' >"${path.replace(/\$/g, "\\$")}"`,
      ),
      `find . -path ./.git -prune -o -type f -exec touch -d '2 minutes ago' {} +`,
    ].join("\n");

  it('t0021-conversion.sh: "required process filter should filter data for various subcommands"', async () => {
    const config = PROTOCOL();
    // t0021's repository as the test before leaves it, then "test commit 3"
    const tw = twins(
      [
        `echo "*.r filter=protocol" >.gitattributes`,
        "git add .",
        `git commit -q -m "test commit 1"`,
        "git branch empty-branch",
        `printf '%s' '${TEST_O}' >test.r`,
        `printf '%s' '${TEST2_O}' >test2.r`,
        "mkdir testsubdir",
        `printf '%s' '${TEST3_O}' >"testsubdir/test3 'sq',\\$x=.r"`,
        ">test4-empty.r",
        `printf '%s' '${TEST_O}' >test5.r`,
        `find . -path ./.git -prune -o -type f -exec touch -d '2 minutes ago' {} +`,
        "git add test.r test2.r testsubdir test4-empty.r",
        `git commit -q -m "test commit 2"`,
        "git add test5.r",
        `git commit -q -m "test commit 3"`,
        "git checkout -q empty-branch",
        "rm -f debug.log",
      ].join("\n"),
      config,
    );
    const main = git(tw.native, ["rev-parse", "main"]).stdout.trim();
    const compare = async (args: string[], ours: (repo: Git) => Promise<unknown>) => {
      const r = await both(tw, config, args, ours);
      expect(r.nativeLog).toMatch(/^START\ninit handshake complete\n/);
      expect(logWithoutClean(r.oursLog)).toBe(logWithoutClean(r.nativeLog));
      expect(state(tw.ours)).toEqual(state(tw.native));
      return r;
    };
    const forBoth = (script: string) => {
      for (const dir of [tw.native, tw.ours]) sh(dir, script, envOf(config));
    };

    await compare(["rebase", "--onto", "empty-branch", "main^^", "main"], (repo) =>
      repo.rebase().setOnto("empty-branch").setUpstream("main^^").setBranch("main").call(),
    );

    forBoth("git reset -q --hard empty-branch");
    await compare(["reset", "--hard", main], (repo) =>
      repo.reset().setMode(ResetMode.HARD).setRef(main).call(),
    );

    forBoth(`git branch old-main ${main}\ngit reset -q --hard empty-branch`);
    await compare(["reset", "--hard", "old-main"], (repo) =>
      repo.reset().setMode(ResetMode.HARD).setRef("old-main").call(),
    );

    forBoth(`git checkout -q -b merge empty-branch\ngit branch -f main ${main}`);
    await compare(["merge", "main"], (repo) => repo.merge().include("main").call());

    const archive = async (tree: string) => {
      takeLog(tw.native);
      takeLog(tw.ours);
      const native = git(tw.native, ["archive", tree], envOf(config));
      expect(native.status).toBe(0);
      const { repo } = await open(tw.ours, config);
      await repo.archive().setTree(tree).call();
      const nativeLog = takeLog(tw.native);
      expect(nativeLog).toMatch(/^START\ninit handshake complete\n/);
      expect(logWithoutClean(takeLog(tw.ours))).toBe(logWithoutClean(nativeLog));
    };
    await archive("main");
    await archive(git(tw.native, ["rev-parse", "main^{tree}"]).stdout.trim());
  });

  it('t0021-conversion.sh: "required process filter takes precedence"', async () => {
    const config = { "filter.protocol.clean": "false", ...PROTOCOL("clean") };
    const tw = twins(filesScript({ "test.r": TEST_O }), config);
    const r = await both(tw, config, ["add", "."], (repo) => repo.add().addFilepattern(".").call());
    expect(r.nativeLog).toMatch(/IN: clean test.r/);
    expect(countedLog(r.oursLog)).toBe(countedLog(r.nativeLog));
    expect(state(tw.ours)).toEqual(state(tw.native));
  });

  for (const required of [false, true]) {
    it(`t0021-conversion.sh: "required process filter should be used only for "clean" operation only" (required ${required})`, async () => {
      const config = PROTOCOL("clean", required);
      const tw = twins(filesScript({ "test.r": TEST_O }), config);
      let r = await both(tw, config, ["add", "."], (repo) => repo.add().addFilepattern(".").call());
      expect(countedLog(r.oursLog)).toBe(countedLog(r.nativeLog));
      for (const dir of [tw.native, tw.ours]) rmSync(join(dir, "test.r"));
      // without the smudge capability: a required filter dies, else the blob is written as is
      r = await both(tw, config, ["checkout", "--quiet", "--no-progress", "."], (repo) =>
        repo.checkout().addPath(".").call(),
      );
      expect(r.nativeLog).toBe("START\ninit handshake complete\nSTOP\n");
      expect(logWithoutClean(r.oursLog)).toBe(logWithoutClean(r.nativeLog));
      expect(state(tw.ours)).toEqual(state(tw.native));
    });
  }

  it('t0021-conversion.sh: "required process filter should process multiple packets"', async () => {
    const config = PROTOCOL();
    const S = 65516;
    const sizes: Record<string, number> = {
      "1pkt_1__.file": S,
      "2pkt_1+1.file": S + 1,
      "2pkt_2-1.file": S * 2 - 1,
      "2pkt_2__.file": S * 2,
      "3pkt_2+1.file": S * 2 + 1,
    };
    let seed = 1;
    const random = (n: number) => {
      let out = "";
      for (let i = 0; i < n; i++) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        out += String.fromCharCode(97 + (seed % 26));
      }
      return out;
    };
    const files = Object.fromEntries(Object.entries(sizes).map(([p, n]) => [p, random(n)]));
    const tw = twins(
      [
        `echo "*.file filter=protocol" >.gitattributes`,
        `node -e 'const fs = require("fs"); for (const [p, c] of Object.entries(JSON.parse(fs.readFileSync(0, "utf8")))) fs.writeFileSync(p, c)' <"${writeJson(files)}"`,
        `find . -path ./.git -prune -o -type f -exec touch -d '2 minutes ago' {} +`,
      ].join("\n"),
      config,
    );
    let r = await both(tw, config, ["add", ...Object.keys(files), ".gitattributes"], (repo) => {
      const add = repo.add();
      for (const p of [...Object.keys(files), ".gitattributes"]) add.addFilepattern(p);
      return add.call();
    });
    expect(r.nativeLog).toMatch(
      /IN: clean 3pkt_2\+1.file 131033 \[OK\] -- OUT: 131033 \.\.\. \[OK\]/,
    );
    expect(countedLog(r.oursLog)).toBe(countedLog(r.nativeLog));
    expect(state(tw.ours)).toEqual(state(tw.native));
    for (const dir of [tw.native, tw.ours]) {
      for (const p of Object.keys(files)) rmSync(join(dir, p));
    }
    r = await both(tw, config, ["checkout", "--quiet", "--no-progress", "--", "*.file"], (repo) =>
      repo.checkout().addPath("*.file").call(),
    );
    expect(logWithoutClean(r.oursLog)).toBe(logWithoutClean(r.nativeLog));
    expect(state(tw.ours)).toEqual(state(tw.native));
  });

  it('t0021-conversion.sh: "required process filter with clean error should fail"', async () => {
    const config = PROTOCOL();
    const tw = twins(
      filesScript({
        "test.r": TEST_O,
        "clean-write-fail.r": "this is going to fail\n",
        "test3.r": "content-test3-subdir\n",
      }),
      config,
    );
    const r = await both(tw, config, ["add", "."], (repo) => repo.add().addFilepattern(".").call());
    expect(r.native.status).toBe(128);
    expect(r.oursLog).toBe(r.nativeLog);
    expect(state(tw.ours)).toEqual(state(tw.native));
  });

  /** A repository whose `*.r` files were added through the filter, then removed. */
  const removedFiles = (files: Record<string, string>) =>
    twins(`${filesScript(files)}\ngit add .\nrm -f *.r debug.log`, PROTOCOL("clean smudge", false));

  it('t0021-conversion.sh: "process filter should restart after unexpected write failure"', async () => {
    const config = PROTOCOL("clean smudge", false);
    const tw = removedFiles({
      "test.r": TEST_O,
      "test2.r": TEST2_O,
      "smudge-write-fail.r": "this is going to fail\n",
    });
    const r = await both(tw, config, ["checkout", "--quiet", "--no-progress", "."], (repo) =>
      repo.checkout().addPath(".").call(),
    );
    expect(r.native.stderr).toContain("smudge write error");
    expect(r.native.stderr).toContain("error: external filter");
    expect(r.nativeLog.match(/^START$/gm)).toHaveLength(2);
    expect(logWithoutClean(r.oursLog)).toBe(logWithoutClean(r.nativeLog));
    expect(state(tw.ours)).toEqual(state(tw.native));
  });

  for (const required of [false, true]) {
    it(`t0021-conversion.sh: "process filter should not be restarted if it signals an error" (required ${required})`, async () => {
      const config = PROTOCOL("clean smudge", required);
      const tw = removedFiles({
        "test.r": TEST_O,
        "test2.r": TEST2_O,
        "error.r": "this will cause an error\n",
      });
      const r = await both(tw, config, ["checkout", "--quiet", "--no-progress", "."], (repo) =>
        repo.checkout().addPath(".").call(),
      );
      expect(r.nativeLog.match(/^START$/gm)).toHaveLength(1);
      expect(logWithoutClean(r.oursLog)).toBe(logWithoutClean(r.nativeLog));
      expect(state(tw.ours)).toEqual(state(tw.native));
    });

    it(`t0021-conversion.sh: "process filter abort stops processing of all further files" (required ${required})`, async () => {
      const config = PROTOCOL("clean smudge", required);
      const tw = removedFiles({
        "test.r": TEST_O,
        "test2.r": TEST2_O,
        "abort.r": "error this blob and all future blobs\n",
      });
      const r = await both(tw, config, ["checkout", "--quiet", "--no-progress", "."], (repo) =>
        repo.checkout().addPath(".").call(),
      );
      expect(logWithoutClean(r.oursLog)).toBe(logWithoutClean(r.nativeLog));
      expect(state(tw.ours)).toEqual(state(tw.native));
    });

    it(`t0021-conversion.sh: "invalid process filter must fail (and not hang!)" (required ${required})`, async () => {
      const config = {
        "filter.protocol.process": "cat",
        ...(required ? { "filter.protocol.required": "true" } : {}),
      };
      const tw = twins(filesScript({ "test.r": TEST_O, "test2.r": TEST2_O }), config);
      const r = await both(tw, config, ["add", "."], (repo) =>
        repo.add().addFilepattern(".").call(),
      );
      expect(r.native.stderr).toContain("expected git-filter-server");
      expect(state(tw.ours)).toEqual(state(tw.native));
    });
  }

  it("checkout -b over an unborn index: no ref= without a start point, HEAD's branch with HEAD", async () => {
    // no .git/index and no files: the HEAD -> HEAD switch of `checkout -q -b` is an initial
    // checkout writing every file through the filter
    const config = PROTOCOL();
    const tw = twins(
      [
        filesScript({ "in.r": "x\n" }),
        "git add .",
        "git commit -q -m one",
        "rm -f .git/index in.r .gitattributes debug.log",
      ].join("\n"),
      config,
    );
    let r = await both(tw, config, ["checkout", "-q", "-b", "new"], (repo) =>
      repo.checkout().setCreateBranch(true).setName("new").call(),
    );
    expect(r.nativeLog).toContain("IN: smudge in.r treeish=");
    expect(logWithoutClean(r.oursLog)).toBe(logWithoutClean(r.nativeLog));
    expect(state(tw.ours)).toEqual(state(tw.native));
    for (const dir of [tw.native, tw.ours])
      sh(dir, "rm -f .git/index in.r .gitattributes debug.log");
    r = await both(tw, config, ["checkout", "-q", "-b", "new2", "HEAD"], (repo) =>
      repo.checkout().setCreateBranch(true).setName("new2").setStartPoint("HEAD").call(),
    );
    expect(r.nativeLog).toContain("IN: smudge in.r ref=refs/heads/new treeish=");
    expect(logWithoutClean(r.oursLog)).toBe(logWithoutClean(r.nativeLog));
    expect(state(tw.ours)).toEqual(state(tw.native));
  });

  it("checkout -b without a start point sends no ref= (switch_branches names it HEAD, no setup_branch_path)", async () => {
    // a sparse checkout whose patterns now take `out/` back in: the HEAD -> HEAD two-way merge
    // of `checkout -q -b` writes `out/a.r` through the filter
    const config = PROTOCOL();
    const tw = twins(
      [
        "mkdir out",
        filesScript({ "out/a.r": "hello\n", "in.r": "x\n" }),
        "git add .",
        `git commit -q -m one`,
        "git sparse-checkout set --no-cone /.gitattributes /in.r 2>/dev/null",
        "echo '/*' >.git/info/sparse-checkout",
        "rm -f debug.log",
      ].join("\n"),
      config,
    );
    const back = () => {
      for (const dir of [tw.native, tw.ours]) {
        sh(
          dir,
          [
            "printf '/.gitattributes\\n/in.r\\n' >.git/info/sparse-checkout",
            "git sparse-checkout reapply 2>/dev/null",
            "echo '/*' >.git/info/sparse-checkout",
            "rm -f debug.log",
          ].join("\n"),
          envOf(config),
        );
      }
    };
    let r = await both(tw, config, ["checkout", "-q", "-b", "new"], (repo) =>
      repo.checkout().setCreateBranch(true).setName("new").call(),
    );
    expect(r.nativeLog).toContain("IN: smudge out/a.r treeish=");
    expect(logWithoutClean(r.oursLog)).toBe(logWithoutClean(r.nativeLog));
    expect(state(tw.ours)).toEqual(state(tw.native));
    // an explicit HEAD goes through setup_branch_path: dwim_ref's HEAD is its branch
    back();
    r = await both(tw, config, ["checkout", "-q", "-b", "new2", "HEAD"], (repo) =>
      repo.checkout().setCreateBranch(true).setName("new2").setStartPoint("HEAD").call(),
    );
    expect(r.nativeLog).toContain("IN: smudge out/a.r ref=refs/heads/new treeish=");
    expect(logWithoutClean(r.oursLog)).toBe(logWithoutClean(r.nativeLog));
    expect(state(tw.ours)).toEqual(state(tw.native));
  });

  it("checkout --orphan <new> <start> names the start point (setup_branch_path) and its commit", async () => {
    const config = PROTOCOL();
    const tw = twins(
      [
        filesScript({ "in.r": "x\n" }),
        "git add .",
        "git commit -q -m one",
        "git checkout -q -b start",
        "printf 'y\\n' >b.r",
        "touch -d '2 minutes ago' b.r",
        "git add b.r",
        "git commit -q -m two",
        "git checkout -q main",
        "rm -f debug.log",
      ].join("\n"),
      config,
    );
    const r = await both(tw, config, ["checkout", "-q", "--orphan", "new", "start"], (repo) =>
      repo.checkout().setOrphan(true).setName("new").setStartPoint("start").call(),
    );
    expect(r.nativeLog).toContain("IN: smudge b.r ref=refs/heads/start treeish=");
    expect(logWithoutClean(r.oursLog)).toBe(logWithoutClean(r.nativeLog));
    expect(state(tw.ours)).toEqual(state(tw.native));
  });

  describe("files coming back into a sparse checkout carry the unpack's metadata", () => {
    /**
     * `out/a.r` outside the patterns (skip-worktree, no file), then the patterns widened
     * without a reapply: the next unpack writes it through the filter. `side` diverges from
     * main (`s.r`), `ff` follows it (`t.r`), and a stash changes `m.r`: each sorts after
     * `out/`, so the log shows check_updates writing every entry in index order, the
     * re-entering `out/a.r` first (statewalker/webrun-vcs#745).
     */
    const fixture = [
      "mkdir out",
      filesScript({ "out/a.r": "hello\n", "in.r": "x\n" }),
      "git add .",
      "git commit -q -m one",
      "git checkout -q -b side",
      "printf 's\\n' >s.r",
      "touch -d '2 minutes ago' s.r",
      "git add s.r",
      "git commit -q -m side",
      "git checkout -q main",
      "printf 'm\\n' >m.r",
      "touch -d '2 minutes ago' m.r",
      "git add m.r",
      "git commit -q -m main",
      "git checkout -q -b ff",
      "printf 'f\\n' >t.r",
      "touch -d '2 minutes ago' t.r",
      "git add t.r",
      "git commit -q -m ff",
      "git checkout -q main",
      "git sparse-checkout set --no-cone /.gitattributes /in.r /m.r 2>/dev/null",
      "printf 'zz\\n' >m.r",
      "git stash -q",
      "rm -f debug.log",
    ].join("\n");
    /**
     * The patterns widened: to everything, or (`reset --hard`, which rewrites every file it
     * keeps where git leaves clean ones alone) to `out/` alone, so only `out/a.r` is written
     * (and `t.r`, which `reset --hard ff` adds).
     */
    const widen = (name: string) =>
      !name.startsWith("reset")
        ? "echo '/*' >.git/info/sparse-checkout"
        : name.endsWith(" ff")
          ? "printf '/.gitattributes\\n/out/\\n/t.r\\n' >.git/info/sparse-checkout"
          : "printf '/.gitattributes\\n/out/\\n' >.git/info/sparse-checkout";

    const cases: Array<[string, string[], (repo: Git, main: string) => Promise<unknown>]> = [
      [
        "merge (merge-ort)",
        ["merge", "-q", "--no-edit", "side"],
        (repo) => repo.merge().include("side").call(),
      ],
      [
        "merge --ff-only (checkout_fast_forward)",
        ["merge", "-q", "--ff-only", "ff"],
        (repo) => repo.merge().include("ff").setFastForwardMode(FastForwardMode.FF_ONLY).call(),
      ],
      [
        "reset --hard <ref>",
        ["reset", "-q", "--hard", "main"],
        (repo) => repo.reset().setMode(ResetMode.HARD).setRef("main").call(),
      ],
      [
        "reset --hard <id>",
        ["reset", "-q", "--hard", "<main>"],
        (repo, main) => repo.reset().setMode(ResetMode.HARD).setRef(main).call(),
      ],
      [
        "read-tree -mu HEAD",
        ["read-tree", "-mu", "HEAD"],
        (repo) => repo.readTree().setMerge(true).setUpdate(true).addTree("HEAD").call(),
      ],
      [
        "reset --hard ff",
        ["reset", "-q", "--hard", "ff"],
        (repo) => repo.reset().setMode(ResetMode.HARD).setRef("ff").call(),
      ],
      [
        "read-tree -mu HEAD ff",
        ["read-tree", "-mu", "HEAD", "ff"],
        (repo) =>
          repo.readTree().setMerge(true).setUpdate(true).addTree("HEAD").addTree("ff").call(),
      ],
      ["checkout", ["checkout", "-q", "ff"], (repo) => repo.checkout().setName("ff").call()],
      ["stash apply", ["stash", "apply", "-q"], (repo) => repo.stashApply().call()],
    ];
    for (const [name, args, ours] of cases) {
      it(name, async () => {
        const config = PROTOCOL();
        const tw = twins(`${fixture}\n${widen(name)}`, config);
        const main = git(tw.native, ["rev-parse", "main"]).stdout.trim();
        const argv = args.map((a) => (a === "<main>" ? main : a));
        const r = await both(tw, config, argv, (repo) => ours(repo, main));
        expect(r.nativeLog).toContain("IN: smudge out/a.r ");
        if (name.startsWith("merge (")) {
          // native git's merge also starts one filter session with no request before it
          // writes (its child `git stash create` refreshing the index): a deliberate
          // divergence (statewalker/webrun-vcs#745, decided 2026-12-01), so only the
          // smudges are compared, in order
          const smudges = (log: string) =>
            log.split("\n").filter((l) => l.startsWith("IN: smudge"));
          expect(smudges(r.oursLog)).toEqual(smudges(r.nativeLog));
        } else {
          expect(logWithoutClean(r.oursLog)).toBe(logWithoutClean(r.nativeLog));
        }
        expect(state(tw.ours)).toEqual(state(tw.native));
      });
    }
  });
});

/**
 * git 2.5x's deprecation warning for `core.commentChar=auto` / `core.commentString=auto`
 * (config.c's `check_auto_comment_char_config` without `WITH_BREAKING_CHANGES`): commit,
 * merge, rebase, revert and cherry-pick set `warn_on_auto_comment_char` and print the warning
 * and its advice once per process, first on stderr, `GIT_AUTO_COMMENT_CHAR_CONFIG_WARNING_GIVEN`
 * keeping their children (`merge --continue`'s `git commit`) quiet. Each history is built
 * twice by native git; native git runs the commands in one twin and ours in the other, and
 * the warning blocks of native stderr are compared with those of our results (`warnings`)
 * and errors. Native git 2.43 has no warning: against it ours runs under 2.43 compatibility
 * and both give none. With `$GIT3` (`breakingChanges`) the same configuration is a death.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createNodeGitHostEnvironment,
  createNodeHookRunner,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  type Git,
  GitApiError,
  MergeOperation,
  RebaseOperation,
  SequencerOperation,
} from "../src/index.js";
import { openOurs } from "./merge-native-helpers.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { git3Binary, nativeGit3Env } from "./native-git3.js";

const version = nativeGitAvailable()
  ? spawnSync("git", ["--version"], { encoding: "utf8" }).stdout
  : "";
const minor = Number(/2\.(\d+)/.exec(version)?.[1] ?? "0");
/** git 2.52 brought the warning; 2.44 to 2.51 have neither it nor a compatibility of ours */
const comparable = minor === 43 || minor >= 52;
const compatibility: "2.43" | "2.56" = minor >= 52 ? "2.56" : "2.43";
const describeGit = nativeGitAvailable() && comparable ? describe : describe.skip;
const git3 = git3Binary();

let root = "";
let counter = 0;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "comment-char-auto-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

interface Setup {
  /** appended to `.git/config` */
  local?: string;
  /** the global file's content (`GIT_CONFIG_GLOBAL`) */
  global?: string;
  /** `git -c` values */
  commandLine?: Array<[string, string]>;
}

/** The test environment, with the setup's global file and command-line values. */
function environment(dir: string, setup: Setup): Record<string, string> {
  const env: Record<string, string> = {
    ...nativeGitEnv(root),
    GIT_EDITOR: "true",
    GIT_SEQUENCE_EDITOR: "true",
  };
  if (setup.global !== undefined) {
    const global = `${dir}-global`;
    writeFileSync(global, setup.global);
    env.GIT_CONFIG_GLOBAL = global;
  }
  const extra = setup.commandLine ?? [];
  const base = Number(env.GIT_CONFIG_COUNT ?? "0");
  env.GIT_CONFIG_COUNT = String(base + extra.length);
  extra.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${base + i}`] = key;
    env[`GIT_CONFIG_VALUE_${base + i}`] = value;
  });
  return env;
}

function run(bin: string, dir: string, env: Record<string, string>, ...args: string[]) {
  const r = spawnSync(bin, args, { cwd: dir, env, encoding: "utf8" });
  return { status: r.status ?? -1, stderr: r.stderr ?? "" };
}

/**
 * A history built twice: `main` with f=base then f=main, `topic` from base with f=topic
 * (they conflict) and g=topic; the configuration written after the history.
 */
function twins(setup: Setup): { native: string; ours: string } {
  const n = counter++;
  const out = { native: join(root, `native-${n}`), ours: join(root, `ours-${n}`) };
  for (const dir of [out.native, out.ours]) {
    mkdirSync(dir, { recursive: true });
    const env = environment(dir, {});
    const ok = (...args: string[]) => {
      const r = run("git", dir, env, ...args);
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    };
    ok("init", "-q", "-b", "main");
    writeFileSync(join(dir, "f"), "base\n");
    ok("add", "f");
    ok("commit", "-q", "-m", "base");
    ok("checkout", "-q", "-b", "topic");
    writeFileSync(join(dir, "f"), "topic\n");
    writeFileSync(join(dir, "g"), "topic\n");
    ok("add", "f", "g");
    ok("commit", "-q", "-m", "topic");
    ok("checkout", "-q", "main");
    writeFileSync(join(dir, "f"), "main\n");
    ok("commit", "-q", "-a", "-m", "main");
    if (setup.local !== undefined)
      writeFileSync(join(dir, ".git", "config"), setup.local, { flag: "a" });
  }
  return out;
}

/** Each warning git gives of an `auto` comment character: its line and the `hint:` lines after it. */
function warningBlocks(lines: readonly string[]): string[][] {
  const blocks: string[][] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^warning: Support for 'core\.comment(Char|String)=auto'/.test(lines[i] as string))
      continue;
    const block = [lines[i] as string];
    while (i + 1 < lines.length && (lines[i + 1] as string).startsWith("hint:"))
      block.push(lines[++i] as string);
    blocks.push(block);
  }
  return blocks;
}

/** Native git's warning blocks over several invocations. */
function nativeBlocks(dir: string, setup: Setup, steps: string[][]): string[][] {
  const env = environment(dir, setup);
  const blocks: string[][] = [];
  for (const args of steps) {
    blocks.push(...warningBlocks(run("git", dir, env, ...args).stderr.split("\n")));
  }
  return blocks;
}

async function ours(dir: string, setup: Setup): Promise<Git> {
  const env = environment(dir, setup);
  return openOurs(
    dir,
    createNodeGitHostEnvironment({
      env,
      hookRunner: createNodeHookRunner({ env, compatibility }),
    }),
  );
}

/** Our warning blocks of one call: from the result's `warnings`, or the error's. */
async function ourBlocks(call: () => Promise<unknown>): Promise<string[][]> {
  try {
    const result = (await call()) as { warnings?: readonly string[] } | undefined;
    return warningBlocks(result?.warnings ?? []);
  } catch (error) {
    if (!(error instanceof GitApiError)) throw error;
    return warningBlocks(error.warnings ?? []);
  }
}

const AUTO = "[core]\n\tcommentChar = auto\n";

describeGit(
  `core.commentChar=auto warns once per command (native git ${minor === 43 ? "2.43: none" : "2.5x"})`,
  () => {
    it("commit", async () => {
      const t = twins({ local: AUTO });
      writeFileSync(join(t.native, "h"), "x\n");
      writeFileSync(join(t.ours, "h"), "x\n");
      const theirs = nativeBlocks(t.native, { local: AUTO }, [
        ["add", "h"],
        ["commit", "-q", "-m", "h"],
      ]);
      const g = await ours(t.ours, { local: AUTO });
      await g.add().addFilepattern("h").call();
      expect(await ourBlocks(() => g.commit().setMessage("h").call())).toEqual(theirs);
      expect(theirs.length).toBe(compatibility === "2.43" ? 0 : 1);
    });

    it("commit refused with nothing to commit", async () => {
      const t = twins({ local: AUTO });
      const theirs = nativeBlocks(t.native, { local: AUTO }, [["commit", "-m", "x"]]);
      const g = await ours(t.ours, { local: AUTO });
      expect(await ourBlocks(() => g.commit().setMessage("x").call())).toEqual(theirs);
    });

    it("commit --dry-run", async () => {
      const t = twins({ local: AUTO });
      const theirs = nativeBlocks(t.native, { local: AUTO }, [
        ["commit", "--dry-run", "--allow-empty"],
      ]);
      const g = await ours(t.ours, { local: AUTO });
      expect(await ourBlocks(() => g.commit().setAllowEmpty(true).callDryRun())).toEqual(theirs);
    });

    it("merge stopping on a conflict, then --continue running commit: one warning each", async () => {
      const t = twins({ local: AUTO });
      const theirs = nativeBlocks(t.native, { local: AUTO }, [["merge", "topic"]]);
      const g = await ours(t.ours, { local: AUTO });
      expect(await ourBlocks(() => g.merge().include("topic").call())).toEqual(theirs);
      for (const dir of [t.native, t.ours]) writeFileSync(join(dir, "f"), "resolved\n");
      const again = nativeBlocks(t.native, { local: AUTO }, [
        ["add", "f"],
        ["merge", "--continue"],
      ]);
      await g.add().addFilepattern("f").call();
      expect(await ourBlocks(() => g.merge().setOperation(MergeOperation.CONTINUE).call())).toEqual(
        again,
      );
      expect(again.length).toBe(compatibility === "2.43" ? 0 : 1);
    });

    it("merge --abort", async () => {
      const t = twins({ local: AUTO });
      for (const dir of [t.native, t.ours]) run("git", dir, environment(dir, {}), "merge", "topic");
      const theirs = nativeBlocks(t.native, { local: AUTO }, [["merge", "--abort"]]);
      const g = await ours(t.ours, { local: AUTO });
      expect(await ourBlocks(() => g.merge().setOperation(MergeOperation.ABORT).call())).toEqual(
        theirs,
      );
    });

    it("cherry-pick stopping on a conflict", async () => {
      const t = twins({ local: AUTO });
      const theirs = nativeBlocks(t.native, { local: AUTO }, [["cherry-pick", "topic"]]);
      const g = await ours(t.ours, { local: AUTO });
      expect(
        await ourBlocks(() =>
          g.cherryPick().include("topic").setCompatibility(compatibility).call(),
        ),
      ).toEqual(theirs);
    });

    it("cherry-pick --abort", async () => {
      const t = twins({ local: AUTO });
      for (const dir of [t.native, t.ours])
        run("git", dir, environment(dir, {}), "cherry-pick", "topic");
      const theirs = nativeBlocks(t.native, { local: AUTO }, [["cherry-pick", "--abort"]]);
      const g = await ours(t.ours, { local: AUTO });
      expect(
        await ourBlocks(() =>
          g
            .cherryPick()
            .setOperation(SequencerOperation.ABORT)
            .setCompatibility(compatibility)
            .call(),
        ),
      ).toEqual(theirs);
    });

    it("revert committing", async () => {
      const t = twins({ local: AUTO });
      const theirs = nativeBlocks(t.native, { local: AUTO }, [["revert", "--no-edit", "HEAD"]]);
      const g = await ours(t.ours, { local: AUTO });
      expect(
        await ourBlocks(() => g.revert().include("HEAD").setCompatibility(compatibility).call()),
      ).toEqual(theirs);
    });

    it("rebase stopping on a conflict, then --continue committing the step: one warning each", async () => {
      const t = twins({ local: AUTO });
      const theirs = nativeBlocks(t.native, { local: AUTO }, [["rebase", "topic"]]);
      const g = await ours(t.ours, { local: AUTO });
      expect(
        await ourBlocks(() =>
          g.rebase().setUpstream("topic").setCompatibility(compatibility).call(),
        ),
      ).toEqual(theirs);
      for (const dir of [t.native, t.ours]) writeFileSync(join(dir, "f"), "resolved\n");
      const again = nativeBlocks(t.native, { local: AUTO }, [
        ["add", "f"],
        ["rebase", "--continue"],
      ]);
      await g.add().addFilepattern("f").call();
      expect(
        await ourBlocks(() =>
          g.rebase().setOperation(RebaseOperation.CONTINUE).setCompatibility(compatibility).call(),
        ),
      ).toEqual(again);
      expect(again.length).toBe(compatibility === "2.43" ? 0 : 1);
    });

    it("core.commentString=auto names its key", async () => {
      const local = "[core]\n\tcommentString = auto\n";
      const t = twins({ local });
      const theirs = nativeBlocks(t.native, { local }, [
        ["commit", "--allow-empty", "-q", "-m", "e"],
      ]);
      const g = await ours(t.ours, { local });
      expect(await ourBlocks(() => g.commit().setAllowEmpty(true).setMessage("e").call())).toEqual(
        theirs,
      );
    });

    it("set on the command line: the warning without advice", async () => {
      const setup: Setup = { commandLine: [["core.commentChar", "auto"]] };
      const t = twins({});
      const theirs = nativeBlocks(t.native, setup, [["commit", "--allow-empty", "-q", "-m", "e"]]);
      const g = await ours(t.ours, setup);
      expect(await ourBlocks(() => g.commit().setAllowEmpty(true).setMessage("e").call())).toEqual(
        theirs,
      );
    });

    it("set in two files: the advice names both", async () => {
      const setup: Setup = {
        local: "[core]\n\tcommentChar = auto\n\tcommentChar = auto\n",
        global: "[core]\n\tcommentString = ;\n",
      };
      const t = twins(setup);
      const theirs = nativeBlocks(t.native, setup, [["revert", "--no-edit", "HEAD"]]);
      const g = await ours(t.ours, setup);
      expect(
        await ourBlocks(() => g.revert().include("HEAD").setCompatibility(compatibility).call()),
      ).toEqual(theirs);
    });

    it("overridden by a later value: no warning", async () => {
      const local = "[core]\n\tcommentChar = auto\n\tcommentChar = %\n";
      const t = twins({ local });
      const theirs = nativeBlocks(t.native, { local }, [
        ["commit", "--allow-empty", "-q", "-m", "e"],
      ]);
      const g = await ours(t.ours, { local });
      expect(await ourBlocks(() => g.commit().setAllowEmpty(true).setMessage("e").call())).toEqual(
        theirs,
      );
      expect(theirs).toEqual([]);
    });

    it("pull: through its merge, as git's `git merge` child warns", async () => {
      const t = twins({ local: AUTO });
      const theirs = nativeBlocks(t.native, { local: AUTO }, [
        ["pull", "--no-rebase", ".", "topic"],
      ]);
      const g = await ours(t.ours, { local: AUTO });
      const result = await g
        .pull()
        .setRemote(".")
        .setRefSpecs("topic")
        .setRebase(false)
        .setCompatibility(compatibility)
        .call();
      expect(warningBlocks(result.mergeResult?.warnings ?? [])).toEqual(theirs);
      expect(theirs.length).toBe(compatibility === "2.43" ? 0 : 1);
    });

    it("pull --rebase under 2.43 compatibility: its rebase gives none either", async () => {
      // no hook runner: only the pull's own compatibility tells its rebase which git it is
      const t = twins({ local: AUTO });
      const g = await openOurs(
        t.ours,
        createNodeGitHostEnvironment({ env: environment(t.ours, { local: AUTO }) }),
      );
      const result = await g
        .pull()
        .setRemote(".")
        .setRefSpecs("topic")
        .setRebase(true)
        .setCompatibility("2.43")
        .call();
      expect(warningBlocks(result.rebaseResult?.warnings ?? [])).toEqual([]);
    });

    it("no other command warns (status, checkout)", async () => {
      const t = twins({ local: AUTO });
      const theirs = nativeBlocks(t.native, { local: AUTO }, [
        ["status"],
        ["checkout", "-q", "topic"],
      ]);
      expect(theirs).toEqual([]);
      const g = await ours(t.ours, { local: AUTO });
      expect(await ourBlocks(() => g.status().callText())).toEqual([]);
      expect(await ourBlocks(() => g.checkout().setName("topic").call())).toEqual([]);
    });
  },
);

describe.skipIf(!git3)("core.commentChar=auto under git 3.0 ($GIT3): commit dies as before", () => {
  it("commit", async () => {
    const t = twins({});
    const env = nativeGit3Env(root);
    for (const dir of [t.native, t.ours])
      writeFileSync(join(dir, ".git", "config"), AUTO, { flag: "a" });
    const theirs = run(git3 as string, t.native, env, "commit", "--allow-empty", "-q", "-m", "e");
    const g = await openOurs(
      t.ours,
      createNodeGitHostEnvironment({ env: nativeGitEnv(root), breakingChanges: true }),
    );
    // the setters already check the configuration: the death comes from the first one
    const error = await Promise.resolve()
      .then(() => g.commit().setAllowEmpty(true).setMessage("e").call())
      .then(
        () => undefined,
        (e: unknown) => e as { lines?: string[]; warnings?: string[] },
      );
    expect({
      status: error ? 128 : 0,
      stderr: error?.lines ?? [],
      warnings: error?.warnings,
    }).toEqual({
      status: theirs.status,
      stderr: theirs.stderr.split("\n").filter((l) => l !== ""),
      warnings: undefined,
    });
  });
});

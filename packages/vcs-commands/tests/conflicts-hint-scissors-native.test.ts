/**
 * The conflicts hint of a stopped merge under the `scissors` cleanup mode: git's
 * `append_conflicts_hint` (sequencer.c, the same in 2.43 and 2.5x) writes a newline, the cut
 * line (`wt_status_append_cut_line`) and the bare comment string before the `Conflicts:`
 * list when its caller passes `COMMIT_MSG_CLEANUP_SCISSORS`: the sequencer
 * (`opts->default_msg_cleanup`: `cherry-pick`/`revert --cleanup=<mode>`, else
 * `commit.cleanup`) and `git merge`'s `suggest_conflicts` (`get_cleanup_mode(cleanup_arg, 1)`:
 * `merge --cleanup=<mode>`, else `commit.cleanup`). Twins compare MERGE_MSG (and
 * `rebase-merge/message`) byte for byte, then the commit the continuation makes
 * (statewalker/webrun-vcs#760).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitFilesBackend, openGitLinkedWorktrees } from "@statewalker/vcs-store-files";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CleanupMode, Git, RebaseOperation, SequencerOperation } from "../src/index.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { nativeCompatibility } from "./shortlog-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

let root = "";
let home = "";
const env = () => ({ ...nativeGitEnv(home), GIT_EDITOR: "true" });
const run = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    env: env(),
    encoding: "latin1",
    stdio: ["ignore", "pipe", "pipe"],
  });
/** A git command expected to stop (a conflict): its exit status is not checked. */
const runStop = (cwd: string, ...args: string[]) =>
  spawnSync("git", args, { cwd, env: env(), encoding: "latin1" });

/**
 * base (f=base) → main: `main change` (f=main), `main again` (f=main2); side: `side change`
 * (f=side). Picking or merging side conflicts on f; so does reverting `main change`.
 */
function build(base: string): string {
  mkdirSync(base, { recursive: true });
  run(base, "init", "-q", "-b", "main", "repo");
  const repo = join(base, "repo");
  const commit = (content: string, message: string) => {
    writeFileSync(join(repo, "f"), content);
    run(repo, "add", "f");
    run(repo, "commit", "-qm", message);
  };
  commit("base\n", "base");
  run(repo, "checkout", "-qb", "side");
  commit("side\n", "side change");
  run(repo, "checkout", "-q", "main");
  commit("main\n", "main change");
  commit("main2\n", "main again");
  return repo;
}

let counter = 0;
function twins(config: [string, string][]): { native: string; ours: string } {
  const n = counter++;
  const t = { native: build(join(root, `t${n}-native`)), ours: build(join(root, `t${n}-ours`)) };
  for (const repo of [t.native, t.ours]) for (const [k, v] of config) run(repo, "config", k, v);
  return t;
}

async function open(repo: string): Promise<Git> {
  const files = createNodeFilesApi({ rootDir: repo });
  const environment = createNodeGitHostEnvironment({ env: env() });
  const { history } = await createGitFilesBackend({ files, gitDir: ".git", environment });
  const worktrees = await openGitLinkedWorktrees({ files, gitDir: ".git", history, environment });
  return Git.fromWorkingCopy(await worktrees.openCurrent());
}

const readState = (repo: string, name: string): string | null => {
  const path = join(repo, ".git", name);
  return existsSync(path) ? readFileSync(path, "latin1") : null;
};

function expectSameState(t: { native: string; ours: string }, ...names: string[]): void {
  for (const name of names) {
    expect({ name, text: readState(t.ours, name) }).toEqual({
      name,
      text: readState(t.native, name),
    });
  }
}

function expectSameHead(t: { native: string; ours: string }): void {
  const show = (repo: string) => run(repo, "cat-file", "commit", "HEAD");
  expect(show(t.ours)).toBe(show(t.native));
  expect(run(t.ours, "rev-parse", "HEAD")).toBe(run(t.native, "rev-parse", "HEAD"));
}

const resolve = (t: { native: string; ours: string }) => {
  for (const repo of [t.native, t.ours]) {
    writeFileSync(join(repo, "f"), "resolved\n");
    run(repo, "add", "f");
  }
};

/** The variants: native git's config, its command-line option, ours' setter. */
interface Variant {
  title: string;
  config: [string, string][];
  /** `--cleanup=<mode>` given to cherry-pick, revert and merge */
  option?: CleanupMode;
}

const VARIANTS: Variant[] = [
  { title: "commit.cleanup=scissors", config: [["commit.cleanup", "scissors"]] },
  { title: "--cleanup=scissors, no config", config: [], option: CleanupMode.SCISSORS },
  {
    title: "commit.cleanup=scissors, core.commentChar=;",
    config: [
      ["commit.cleanup", "scissors"],
      ["core.commentChar", ";"],
    ],
  },
  {
    title: "--cleanup=scissors, core.commentChar=;",
    config: [["core.commentChar", ";"]],
    option: CleanupMode.SCISSORS,
  },
  { title: "no scissors (the list alone)", config: [] },
  { title: "core.commentChar=; without scissors", config: [["core.commentChar", ";"]] },
];

describeGit("conflicts hint under the scissors cleanup, native twins", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "conflicts-hint-scissors-"));
    home = join(root, "home");
    mkdirSync(home);
  });
  afterAll(async () => {
    if (root) await removeTempDir(root);
  }, CLEANUP_TIMEOUT);

  for (const v of VARIANTS) {
    const opt = v.option ? [`--cleanup=${v.option}`] : [];

    it(`cherry-pick: ${v.title}`, async () => {
      const t = twins(v.config);
      runStop(t.native, "cherry-pick", ...opt, "side");
      const pick = (await open(t.ours))
        .cherryPick()
        .setCompatibility(nativeCompatibility())
        .include("side");
      if (v.option) pick.setCleanupMode(v.option);
      await pick.call();
      expectSameState(t, "MERGE_MSG");
      resolve(t);
      run(t.native, "cherry-pick", "--continue");
      await (await open(t.ours))
        .cherryPick()
        .setCompatibility(nativeCompatibility())
        .setOperation(SequencerOperation.CONTINUE)
        .call();
      expectSameHead(t);
    });

    it(`revert: ${v.title}`, async () => {
      const t = twins(v.config);
      runStop(t.native, "revert", ...opt, "main~1");
      const revert = (await open(t.ours))
        .revert()
        .setCompatibility(nativeCompatibility())
        .include("main~1");
      if (v.option) revert.setCleanupMode(v.option);
      await revert.call();
      expectSameState(t, "MERGE_MSG");
      resolve(t);
      run(t.native, "revert", "--continue");
      await (await open(t.ours))
        .revert()
        .setCompatibility(nativeCompatibility())
        .setOperation(SequencerOperation.CONTINUE)
        .call();
      expectSameHead(t);
    });

    it(`merge: ${v.title}`, async () => {
      const t = twins(v.config);
      runStop(t.native, "merge", ...opt, "side");
      const merge = (await open(t.ours)).merge().include("side");
      if (v.option) merge.setCleanupMode(v.option);
      await merge.call();
      expectSameState(t, "MERGE_MSG");
      resolve(t);
      // as git's commit once an editor accepts the message
      run(t.native, "commit", "-q", ...opt);
      const commit = (await open(t.ours)).commit();
      if (v.option) commit.setCleanupMode(v.option);
      await commit.call();
      expectSameHead(t);
    });

    it(`merge --squash: ${v.title}`, async () => {
      const t = twins(v.config);
      runStop(t.native, "merge", "--squash", ...opt, "side");
      const merge = (await open(t.ours)).merge().setSquash(true).include("side");
      if (v.option) merge.setCleanupMode(v.option);
      await merge.call();
      expectSameState(t, "MERGE_MSG", "SQUASH_MSG");
    });

    if (v.option) continue;
    it(`rebase (merge backend): ${v.title}`, async () => {
      const t = twins(v.config);
      for (const repo of [t.native, t.ours]) run(repo, "checkout", "-q", "side");
      runStop(t.native, "rebase", "main");
      await (await open(t.ours))
        .rebase()
        .setCompatibility(nativeCompatibility())
        .setUpstream("main")
        .call();
      expectSameState(t, "MERGE_MSG", "rebase-merge/message");
      resolve(t);
      run(t.native, "rebase", "--continue");
      await (await open(t.ours))
        .rebase()
        .setCompatibility(nativeCompatibility())
        .setOperation(RebaseOperation.CONTINUE)
        .call();
      expectSameHead(t);
    });
  }
});

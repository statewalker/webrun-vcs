/**
 * Config deaths in the configuration's order (statewalker/webrun-vcs#666): git's config
 * callbacks are one pass over every variable, so the first value they refuse in file order
 * decides the death. `git commit` (`git_commit_config` → `git_status_config` →
 * `git_diff_ui_config`), `git status` and `git clean` (`git_clean_config`, which reads
 * `clean.requireForce`), each config line order against native git.
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Git } from "../src/index.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { gitOut, gitRun, openRepo, putFile } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

const IDENT = {
  GIT_AUTHOR_NAME: "A U Thor",
  GIT_AUTHOR_EMAIL: "author@example.com",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_NAME: "C O Mitter",
  GIT_COMMITTER_EMAIL: "committer@example.com",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};

interface Outcome {
  status: number | null;
  stderr: string;
}

/** Our command's death (git's lines and exit status), or 0 with no stderr. */
async function oursOutcome(run: () => Promise<unknown>): Promise<Outcome> {
  try {
    await run();
    return { status: 0, stderr: "" };
  } catch (error) {
    const e = error as { message: string; exitCode?: number };
    return { status: e.exitCode ?? 128, stderr: `${e.message}\n` };
  }
}

describeGit("config deaths in the configuration's order, native twins (#666)", () => {
  let root = "";
  let repo = "";
  let baseConfig = "";
  let version = "";

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "config-order-"));
    repo = join(root, "repo");
    mkdirSync(repo);
    gitOut(root, repo, ["init", "-q", "-b", "main"]);
    putFile(repo, "tracked.txt", "tracked\n");
    gitOut(root, repo, ["add", "tracked.txt"]);
    gitOut(root, repo, ["commit", "-qm", "base"], IDENT);
    putFile(repo, "untracked.txt", "untracked\n");
    putFile(repo, "tracked.txt", "changed\n");
    gitOut(root, repo, ["add", "tracked.txt"]);
    baseConfig = readFileSync(join(repo, ".git", "config"), "utf8");
    version = gitOut(root, repo, ["--version"]);
  });

  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  /** Native `git <args>` and ours under `.git/config` plus `extra`: the same death. */
  async function twin(
    extra: string,
    args: string[],
    run: (g: Git) => Promise<unknown>,
  ): Promise<Outcome> {
    const config = join(repo, ".git", "config");
    writeFileSync(config, baseConfig);
    appendFileSync(config, extra);
    const native = gitRun(root, repo, args, IDENT);
    const ours = await oursOutcome(async () => run(await openRepo(root, repo, IDENT)));
    expect(native.status, `${extra}: ${args.join(" ")}`).toBe(128);
    expect(ours, `${extra}: ${args.join(" ")}`).toEqual({
      status: native.status,
      stderr: native.stderr,
    });
    writeFileSync(config, baseConfig);
    return native;
  }

  const COLUMN = "[column]\n\tui = bogus\n";
  const UNTRACKED = "[status]\n\tshowUntrackedFiles = bogus\n";
  const COLOR = '[color "status"]\n\tadded = bogus\n';
  const SUBMODULE = "[diff]\n\tsubmodule\n";

  const commit = (g: Git) => g.commit().setMessage("m").call();
  const dryRun = (g: Git) => g.commit().callDryRun();
  const status = (g: Git) => g.status().callText();

  it("commit, commit --dry-run and status: the first bad key in file order dies", async () => {
    const pairs = [
      [COLUMN, UNTRACKED],
      [UNTRACKED, COLUMN],
      [COLOR, COLUMN],
      [COLUMN, COLOR],
      [UNTRACKED, COLOR],
      [COLUMN, SUBMODULE],
    ];
    for (const [first, second] of pairs) {
      const extra = `${first}${second}`;
      await twin(extra, ["commit", "-m", "m"], commit);
      await twin(extra, ["commit", "--dry-run"], dryRun);
      await twin(extra, ["status"], status);
    }
  });

  it("a diff.submodule without a value before a bad column.ui (git 2.43 crashes there)", async () => {
    if (/^git version 2\.43\./.test(version)) return;
    const extra = `${SUBMODULE}${COLUMN}`;
    await twin(extra, ["commit", "-m", "m"], commit);
    await twin(extra, ["commit", "--dry-run"], dryRun);
    await twin(extra, ["status"], status);
  });

  it("a #rgb status color: 2.43 refuses it in file order, 2.5x reads on", async () => {
    const compat = /^git version 2\.43\./.test(version) ? "2.43" : "2.56";
    const extra = `[color "status"]\n\tadded = "#f00"\n${UNTRACKED}`;
    await twin(extra, ["commit", "-m", "m"], (g) =>
      g.commit().setCompatibility(compat).setMessage("m").call(),
    );
    await twin(extra, ["commit", "--dry-run"], (g) =>
      g.commit().setCompatibility(compat).callDryRun(),
    );
    await twin(extra, ["status"], (g) => g.status().callText({ colorCompatibility: compat }));
  });

  it("clean -n: clean.requireForce dies on a bad value, in file order with column.*", async () => {
    const clean = (g: Git) => g.clean().setDryRun(true).call();
    const FORCE = "[clean]\n\trequireForce = maybe\n";
    await twin(FORCE, ["clean", "-n"], clean);
    await twin(`${FORCE}${COLUMN}`, ["clean", "-n"], clean);
    await twin(`${COLUMN}${FORCE}`, ["clean", "-n"], clean);
    await twin(`[column]\n\tclean = bogus\n${FORCE}`, ["clean", "-n"], clean);
    // git_clean_config's color.interactive (and its slots) and git_color_config's color.ui
    await twin(`[color]\n\tinteractive = maybe\n${FORCE}`, ["clean", "-n"], clean);
    await twin(`[color "interactive"]\n\tprompt = bogus\n${FORCE}`, ["clean", "-n"], clean);
    await twin(`[color "interactive"]\n\thelp\n${COLUMN}`, ["clean", "-n"], clean);
    await twin(`${FORCE}[color]\n\tui = maybe\n`, ["clean", "-n"], clean);
    await twin(`[color]\n\tui = maybe\n${FORCE}`, ["clean", "-n"], clean);
  });
});

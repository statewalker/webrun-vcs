/**
 * read-tree's option parsing (`parseReadTreeArgv`) against native `git read-tree`: for each
 * option git-merge-resolve could be handed (`-X <option>` becomes `--<option>`), the parse's
 * death (exit status and `error:`/`fatal:` line, usage text left out) equals native's, and an
 * option ours accepts is one native accepts. parse_long_opt changed in 2.45 (some ambiguities
 * name other candidates), so the native version picks ours (statewalker/webrun-vcs#753).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { parseReadTreeArgv } from "../src/commands/read-tree-argv.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { gitAtLeast } from "./native-git-working-copy.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() ? describe : describe.skip;

const OPTIONS = [
  "theirs",
  "aggressive",
  "ag",
  "a",
  "no-aggressive",
  "no-ag",
  "aggressive=1",
  "no-aggressive=1",
  "trivial",
  "tri",
  "t",
  "v",
  "verbose",
  "verbose=2",
  "no-verbose",
  "n",
  "no",
  "no-",
  "no-no-sparse-checkout",
  "no-sparse-checkout",
  "no-sparse",
  "sparse-checkout",
  "sparse-checkout=1",
  "sp",
  "s",
  "su",
  "super-prefix=x/",
  "no-super-prefix",
  "no-s",
  "no-su",
  "d",
  "de",
  "deb",
  "dry-run",
  "no-dry-run",
  "r",
  "re",
  "rec",
  "res",
  "reset",
  "no-reset",
  "recurse-submodules=foo",
  "recurse-submodules=no",
  "recurse-submodules=",
  "no-recurse-submodules=1",
  "e",
  "em",
  "empty",
  "ex",
  "exclude-per-directory=.gi",
  "exclude-per-directory=.gitignore",
  "no-exclude-per-directory",
  "i",
  "in",
  "no-index-output",
  "index-output",
  "p",
  "prefix",
  "prefix=x/",
  "no-prefix",
  "no-p",
  "q",
  "quiet",
  "no-quiet",
  "qu=1",
  "u",
  "m",
  "-v",
  "h",
  "help",
  "help-all",
];

let root: string;
let tree: string;
let modern = true;
let latest = true;

describeGit("read-tree's option parsing as native git", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "read-tree-argv-"));
    const env = nativeGitEnv(root);
    const run = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, env, encoding: "utf8" });
    run("init", "-q");
    writeFileSync(join(root, "f"), "x\n");
    run("add", "f");
    tree = run("write-tree").trim();
    modern = gitAtLeast(run("--version"), 2, 45);
    latest = gitAtLeast(run("--version"), 2, 56);
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  for (const option of OPTIONS) {
    it(`git read-tree -u -m --aggressive --${option} <tree> <tree> <tree>`, () => {
      const argv = ["-u", "-m", "--aggressive", `--${option}`, tree, tree, tree];
      const native = spawnSync("git", ["read-tree", ...argv], {
        cwd: root,
        env: nativeGitEnv(root),
        encoding: "utf8",
      });
      const stderr = native.stderr
        .replace(/^usage: git read-tree [\s\S]*?suppress feedback messages\n\n/m, "")
        .split("\n")
        .filter((l) => l);
      // `--help`/`--help-all` exit 0 from 2.56 on, 129 before: "2.56" is 2.56's
      const help = option === "help" || option === "help-all";
      if (help && modern && !latest) return;
      const parsed = parseReadTreeArgv(argv, modern ? "2.56" : "2.43");
      if (!parsed.death && parsed.help) {
        expect(native.status, native.stderr).toBe(0);
      } else if (parsed.death) {
        expect(parsed.death.exitCode, native.stderr).toBe(native.status);
        expect(parsed.death.stderr, native.stderr).toEqual(stderr);
      } else {
        // what read-tree does with what it parsed is not this test's business: only that
        // native did not die parsing
        expect(native.status, native.stderr).not.toBe(129);
        expect(stderr.filter((l) => /^error: (unknown|ambiguous|option)/.test(l))).toEqual([]);
      }
    });
  }
});

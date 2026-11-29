/**
 * `git status` in color against native git (wt-status.c's `color()` slots, builtin/commit.c's
 * `git_status_config`): the long, short and `-sb` formats under `color.status`/`status.color`
 * and `color.ui`, the slots `header`, `updated` (alias `added`), `changed`, `untracked`,
 * `noBranch`, `unmerged`, `localBranch`, `remoteBranch` and `branch` (NIL: the header's),
 * set through `color.status.<slot>` and `status.color.<slot>` and parsed as git's colors;
 * `auto` is no color (no terminal), porcelain v1 and v2 never color, `commit --dry-run`
 * colors as status does, and a bad slot value dies as git dies. Checked against the git on
 * PATH (2.43 locally, 2.5x on CI).
 */
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeGitPath } from "@statewalker/vcs-utils/encoding";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { StatusCallTextOptions } from "../src/index.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { gitOut, gitRun, openRepo, putFile } from "./status-native-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

const version = spawnSync("git", ["--version"], { encoding: "utf8" }).stdout ?? "";
const [major, minor] = (/(\d+)\.(\d+)/.exec(version) ?? ["", "0", "0"]).slice(1).map(Number);
const atLeast = (ma: number, mi: number) => major > ma || (major === ma && minor >= mi);
/** 2.43 knows no `#rgb` colors and leaves `-s -z`'s `??`/`!!` uncolored */
const colorCompatibility = atLeast(2, 50) ? "2.56" : "2.43";

let root: string;
const git = (cwd: string, args: string[], extra?: Record<string, string>) =>
  gitOut(root, cwd, args, extra);
const bytesOf = (text: string) => Buffer.from(encodeGitPath(text)).toString("latin1");

/** The formats compared: native git's options and ours. */
const FORMATS: [string[], StatusCallTextOptions][] = [
  [[], {}],
  [["-s"], { format: "short" }],
  [["-sb"], { format: "short", branch: true }],
  [["-s", "-z"], { format: "short", z: true }],
  [["-sb", "-z"], { format: "short", z: true, branch: true }],
  [["--long", "--ignored"], { format: "long" }],
  [["--long", "-uno"], { format: "long" }],
  [["--long", "--show-stash"], { format: "long", showStash: true }],
  [["--porcelain", "-b"], { format: "porcelain", branch: true }],
  [["--porcelain=v2", "--branch"], { format: "porcelain-v2", branch: true }],
  [["-z"], { z: true }],
  [["-v"], { verbose: 1 }],
  [["-vv"], { verbose: 2 }],
];

/** Every slot set apart, in color spellings git parses (t4026-color.sh's kinds). */
const ALL_SLOTS: [string, string][] = [
  ["color.status.header", "bold blue"],
  ["color.status.added", "reverse green"],
  ["color.status.changed", "ul 208"],
  ["color.status.untracked", "dim magenta"],
  ["color.status.unmerged", "blink yellow"],
  ["color.status.noBranch", "italic cyan"],
  ["color.status.localBranch", "brightred"],
  ["color.status.remoteBranch", "red black"],
  ["status.color.branch", "strike 12"],
  // t4026-color.sh: "unknown color slots are ignored (status)"
  ["color.status.nosuchslotwilleverbedefined", "white"],
];

/** The configurations compared (each on top of the repository's own). */
const CONFIGS: [string, [string, string][]][] = [
  ["color.status=always", [["color.status", "always"]]],
  ["status.color=always", [["status.color", "always"]]],
  ["color.ui=always", [["color.ui", "always"]]],
  [
    "color.ui=always, color.status=false",
    [
      ["color.ui", "always"],
      ["color.status", "false"],
    ],
  ],
  ["color.status=auto", [["color.status", "auto"]]],
  ["color.ui=true", [["color.ui", "true"]]],
  [
    // t7508-status.sh: "setup unique colors"
    "t7508's unique colors",
    [
      ["status.color.untracked", "blue"],
      ["status.color.branch", "green"],
      ["status.color.localBranch", "yellow"],
      ["status.color.remoteBranch", "cyan"],
      ["color.status", "always"],
    ],
  ],
  ["every slot", [...ALL_SLOTS, ["color.status", "always"]]],
  [
    "every slot, branch normal",
    [...ALL_SLOTS, ["color.status.branch", "normal"], ["color.status", "always"]],
  ],
  [
    "every slot but branch, comment prefix",
    [
      ...ALL_SLOTS.filter(([k]) => k !== "status.color.branch"),
      ["status.displayCommentPrefix", "true"],
      ["color.ui", "always"],
    ],
  ],
  ["no color", []],
];

/** Ours and native git agree on every format under every configuration. */
async function expectAllColors(dir: string, label: string) {
  for (const [name, config] of CONFIGS) {
    for (const [k, v] of config) git(dir, ["config", k, v]);
    try {
      for (const [args, options] of FORMATS) {
        const command = (await openRepo(root, dir)).status();
        if (args.includes("-uno")) command.setUntrackedFiles("no");
        if (args.includes("--ignored")) command.setIgnored("traditional");
        const ours = await command.callText({ ...options, colorCompatibility });
        const native = git(dir, ["status", ...args]);
        expect(bytesOf(ours.text), `${label}: ${name}: status ${args.join(" ")}`).toBe(native);
      }
    } finally {
      for (const [k] of config) git(dir, ["config", "--unset-all", k]);
    }
  }
}

/** t7508's history: a branch diverged from its upstream, staged, changed and new files. */
function diverged(dir: string) {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  putFile(dir, ".gitignore", "*.log\n");
  putFile(dir, "dir1/modified", "m\n");
  putFile(dir, "renamed-from", "r\nr\nr\nr\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "base"]);
  git(dir, ["branch", "upstream"]);
  git(dir, ["checkout", "-q", "upstream"]);
  putFile(dir, "u1", "1\n");
  git(dir, ["add", "u1"]);
  git(dir, ["commit", "-qm", "u1"]);
  putFile(dir, "u2", "2\n");
  git(dir, ["add", "u2"]);
  git(dir, ["commit", "-qm", "u2"]);
  git(dir, ["checkout", "-q", "main"]);
  putFile(dir, "m1", "m\n");
  git(dir, ["add", "m1"]);
  git(dir, ["commit", "-qm", "m1"]);
  git(dir, ["branch", "--set-upstream-to", "upstream"]);
  putFile(dir, "dir2/added", "a\n");
  git(dir, ["add", "dir2/added"]);
  git(dir, ["mv", "renamed-from", "renamed-to"]);
  putFile(dir, "dir1/modified", "m2\n");
  putFile(dir, "dir1/untracked", "u\n");
  putFile(dir, "untracked", "u\n");
  putFile(dir, "ignored.log", "i\n");
  git(dir, ["stash", "-q", "--keep-index"]);
  git(dir, ["stash", "apply", "-q"]);
}

describeGit("git status in color, native twins", () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "status-color-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('t7508-status.sh: "status with color.ui", "status with color.status", "status -s with color.ui", "status -s with color.status", "status -s -b with color.status", "status --porcelain ignores color.ui", "status --porcelain ignores color.status"', async () => {
    const dir = join(root, "r");
    diverged(dir);
    await expectAllColors(dir, "diverged");
  }, 120_000);

  it('t7508-status.sh: "status -s keeps colors with -z"', async () => {
    const dir = join(root, "r");
    diverged(dir);
    git(dir, ["config", "color.status", "always"]);
    git(dir, ["config", "status.color.untracked", "blue"]);
    const ours = await (await openRepo(root, dir))
      .status()
      .callText({ format: "short", z: true, colorCompatibility });
    expect(bytesOf(ours.text)).toBe(git(dir, ["status", "-s", "-z"]));
  });

  it("an upstream gone, and an initial commit", async () => {
    const dir = join(root, "r");
    diverged(dir);
    git(dir, ["branch", "-D", "-q", "upstream"]);
    await expectAllColors(dir, "gone");
    const fresh = join(root, "fresh");
    mkdirSync(fresh, { recursive: true });
    git(fresh, ["init", "-q", "-b", "main"]);
    putFile(fresh, "a", "a\n");
    putFile(fresh, "b", "b\n");
    git(fresh, ["add", "a"]);
    await expectAllColors(fresh, "initial");
  }, 120_000);

  it("a detached HEAD (at and from) and a merge with conflicts", async () => {
    const dir = join(root, "r");
    diverged(dir);
    git(dir, ["reset", "-q", "--hard"]);
    git(dir, ["checkout", "-q", "--detach", "HEAD"]);
    putFile(dir, "dir1/modified", "x\n");
    await expectAllColors(dir, "detached at");
    git(dir, ["commit", "-qam", "x"]);
    await expectAllColors(dir, "detached from");
    git(dir, ["checkout", "-q", "main"]);
    putFile(dir, "u1", "mine\n");
    git(dir, ["add", "u1"]);
    git(dir, ["commit", "-qm", "conflict"]);
    gitRun(root, dir, ["merge", "upstream"]);
    await expectAllColors(dir, "merging");
  }, 120_000);

  it("a rebase in progress (header lines in the header color)", async () => {
    const dir = join(root, "r");
    diverged(dir);
    git(dir, ["reset", "-q", "--hard"]);
    putFile(dir, "u1", "mine\n");
    git(dir, ["add", "u1"]);
    git(dir, ["commit", "-qm", "conflict"]);
    gitRun(root, dir, ["rebase", "upstream"]);
    await expectAllColors(dir, "rebasing");
  }, 120_000);

  it("commit --dry-run colors as status does", async () => {
    const dir = join(root, "r");
    diverged(dir);
    for (const [k, v] of ALL_SLOTS) git(dir, ["config", k, v]);
    git(dir, ["config", "color.status", "always"]);
    for (const [args, format] of [
      [[], undefined],
      [["--short"], "short"],
      [["--short", "-z"], "short"],
      [["--porcelain"], "porcelain"],
    ] as [string[], "short" | "porcelain" | undefined][]) {
      const command = (await openRepo(root, dir)).commit().setCompatibility(colorCompatibility);
      if (format) command.setStatusFormat(format);
      if (args.includes("-z")) command.setNullTermination(true);
      const ours = await command.callDryRun();
      const native = gitRun(root, dir, ["commit", "--dry-run", ...args]);
      expect(bytesOf(ours.text), `commit --dry-run ${args.join(" ")}`).toBe(native.stdout);
    }
  });

  it("a commit's template has no color (GIT_COLOR_NEVER), -v's diff included", async () => {
    const dir = join(root, "r");
    diverged(dir);
    for (const [k, v] of ALL_SLOTS) git(dir, ["config", k, v]);
    git(dir, ["config", "color.ui", "always"]);
    const theirs = join(root, "theirs");
    spawnSync("cp", ["-a", dir, theirs]);
    const editor = join(root, "editor.sh");
    const copy = join(root, "template.txt");
    writeFileSync(editor, '#!/bin/sh\ncp "$1" "$COPY_TO"\necho subject > "$1"\n', { mode: 0o755 });
    const native = gitRun(root, theirs, ["commit", "-v"], { GIT_EDITOR: editor, COPY_TO: copy });
    expect(native.status).toBe(0);
    let seen = "";
    await (await openRepo(root, dir))
      .commit()
      .setCompatibility(colorCompatibility)
      .setVerbose(1)
      .setEditor(async (_path: string, text: string) => {
        seen = text;
        return "subject\n";
      })
      .call();
    expect(bytesOf(seen)).toBe(readFileSync(copy).toString("latin1"));
    expect(seen).not.toContain("\x1b");
  });

  it('t4026-color.sh: "unknown color slots are ignored (status)"; a bad or missing slot value dies as git', async () => {
    const dir = join(root, "r");
    diverged(dir);
    for (const [key, section, line] of [
      ["color.status.header", '[color "status"]', "\theader = nosuchcolor"],
      ["status.color.added", '[status "color"]', "\tadded = red blue green"],
      ["color.status.untracked", '[color "status"]', "\tuntracked"],
    ] as const) {
      const configPath = join(dir, ".git/config");
      const saved = readFileSync(configPath);
      appendFileSync(configPath, `${section}\n${line}\n`);
      try {
        const native = gitRun(root, dir, ["status"]);
        expect(native.status, key).toBe(128);
        let message = "";
        try {
          await (await openRepo(root, dir)).status().callText({ colorCompatibility });
        } catch (e) {
          message = (e as Error).message;
        }
        expect(message, key).toBe(native.stderr.trimEnd());
      } finally {
        writeFileSync(configPath, saved);
      }
    }
  });
});

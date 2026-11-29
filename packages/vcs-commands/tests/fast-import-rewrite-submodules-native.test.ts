/**
 * `git fast-import --rewrite-submodules-from/-to` (builtin/fast-import.c's
 * option_rewrite_submodules, build_mark_map, parse_mapped_oid_hex) against native git, over
 * t9300-fast-import.sh's series Y and t9350-fast-export.sh's submodule round trip: native
 * git runs each step in one directory and ours in its twin; refs, objects, stdout, stderr
 * and exit status must agree.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type FastImportCommand, marksFilesOf } from "../src/index.js";
import { gitOk, openOurs } from "./merge-native-helpers.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

let root: string;
let compatibility: "2.43" | "2.56" = "2.56";

function env(): Record<string, string> {
  return {
    ...nativeGitEnv(root),
    GIT_AUTHOR_NAME: "A U Thor",
    GIT_AUTHOR_EMAIL: "author@example.com",
    GIT_COMMITTER_NAME: "C O Mitter",
    GIT_COMMITTER_EMAIL: "committer@example.com",
    GIT_AUTHOR_DATE: "1112911993 -0700",
    GIT_COMMITTER_DATE: "1112911993 -0700",
  };
}

function gitIn(cwd: string, args: string[], input?: Uint8Array | string) {
  const r = spawnSync("git", args, { cwd, env: env(), input, encoding: "latin1" });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function repositoryState(dir: string) {
  const refs = gitIn(dir, ["for-each-ref", "--format=%(refname) %(objectname)"]).stdout;
  const objects = gitIn(dir, ["cat-file", "--batch-all-objects", "--batch-check"]).stdout;
  return { refs, objects: objects.split("\n").sort() };
}

/** `git fast-import` argv mapped onto the command */
function importArgs(cmd: FastImportCommand, args: string[]): FastImportCommand {
  for (const arg of args) {
    const at = arg.indexOf("=");
    const [opt, value] = at < 0 ? [arg, ""] : [arg.slice(0, at), arg.slice(at + 1)];
    if (opt === "--rewrite-submodules-from") cmd.addRewriteSubmodulesFrom(value);
    else if (opt === "--rewrite-submodules-to") cmd.addRewriteSubmodulesTo(value);
    else if (opt === "--allow-unsafe-features") cmd.setAllowUnsafeFeatures(true);
    else if (opt === "--export-marks") cmd.setExportMarks(value);
    else if (opt === "--import-marks") cmd.setImportMarks(value);
    else throw new Error(`unmapped fast-import option ${arg}`);
  }
  return cmd;
}

/** Native git in `nativeDir`, ours in `oursDir`: one `git fast-import <args>`, compared. */
async function importTwin(
  nativeDir: string,
  oursDir: string,
  stream: string,
  args: string[] = [],
  options: { compare?: boolean; marksRoot?: string } = {},
) {
  const input = Buffer.from(stream, "latin1");
  const expected = gitIn(nativeDir, ["fast-import", "--quiet", ...args], input);
  const git = await openOurs(oursDir);
  const out = await importArgs(git.fastImport(), args)
    .setInput(new Uint8Array(input))
    .setCompatibility(compatibility)
    .setMarksFiles(
      marksFilesOf(createNodeFilesApi({ rootDir: options.marksRoot ?? oursDir }), {
        cwd: options.marksRoot ? relative(options.marksRoot, oursDir) : undefined,
      }),
    )
    .callOutput();
  expect(Buffer.from(out.stdout).toString("latin1")).toBe(expected.stdout);
  expect(out.stderr).toBe(
    expected.stderr
      .split("\n")
      .filter((l) => !l.startsWith("fast-import: dumping crash report"))
      .join("\n"),
  );
  expect(out.exitCode).toBe(expected.status);
  if (options.compare !== false) {
    expect(repositoryState(oursDir)).toEqual(repositoryState(nativeDir));
  }
  return expected;
}

let counter = 0;

/** Two fresh repositories (`git init`), with the files given written beside them. */
function twins(files: Record<string, string> = {}): { native: string; ours: string } {
  counter++;
  const out = { native: join(root, `t${counter}-native`), ours: join(root, `t${counter}-ours`) };
  for (const dir of [out.native, out.ours]) {
    gitOk(root, root, "init", "-q", "-b", "main", dir);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  }
  return out;
}

const Y_SUB_INPUT = `blob
mark :1
data 4
foo

reset refs/heads/main
commit refs/heads/main
mark :2
author Full Name <user@company.tld> 1000000000 +0100
committer Full Name <user@company.tld> 1000000000 +0100
data 24
Test submodule commit 1
M 100644 :1 file

blob
mark :3
data 8
foo
bar

commit refs/heads/main
mark :4
author Full Name <user@company.tld> 1000000001 +0100
committer Full Name <user@company.tld> 1000000001 +0100
data 24
Test submodule commit 2
from :2
M 100644 :3 file
`;

// Note that the submodule object IDs are intentionally not translated.
const Y_MAIN_INPUT = `blob
mark :1
data 4
foo

reset refs/heads/main
commit refs/heads/main
mark :2
author Full Name <user@company.tld> 2000000000 +0100
committer Full Name <user@company.tld> 2000000000 +0100
data 14
Test commit 1
M 100644 :1 file

blob
mark :3
data 73
[submodule "sub1"]
	path = sub1
	url = https://void.example.com/main.git

commit refs/heads/main
mark :4
author Full Name <user@company.tld> 2000000001 +0100
committer Full Name <user@company.tld> 2000000001 +0100
data 14
Test commit 2
from :2
M 100644 :3 .gitmodules
M 160000 0712c5be7cf681388e355ef47525aaf23aee1a6d sub1

blob
mark :5
data 8
foo
bar

commit refs/heads/main
mark :6
author Full Name <user@company.tld> 2000000002 +0100
committer Full Name <user@company.tld> 2000000002 +0100
data 14
Test commit 3
from :4
M 100644 :5 file
M 160000 ff729f5e62f72c0c3978207d9a80e5f3a65f14d7 sub1
`;

const Y_MARKS = `:2 0712c5be7cf681388e355ef47525aaf23aee1a6d
:4 ff729f5e62f72c0c3978207d9a80e5f3a65f14d7
`;

const Y_MAIN = "9afed2f9161ddf416c0a1863b8b0725b00070504";

describeGit("git fast-import --rewrite-submodules-from/-to against native git", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "fast-import-rewrite-"));
    const version = gitOk(root, root, "--version");
    compatibility = /git version 2\.(\d+)/.exec(version)?.[1] === "43" ? "2.43" : "2.56";
  });

  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  it('t9300-fast-import.sh: "Y: rewrite-submodules-to feature forbidden by default", "Y: rewrite-submodules-from feature forbidden by default"', async () => {
    const t = twins({ "Y-marks": Y_MARKS });
    for (const feature of [
      "rewrite-submodules-to=sub:sub2-marks",
      "rewrite-submodules-from=sub:Y-marks",
    ]) {
      if (compatibility !== "2.43") {
        await importTwin(t.native, t.ours, `feature ${feature}\n`);
        continue;
      }
      // git 2.43 read these files from a stream without --allow-unsafe-features; ours refuses
      // under 2.43 compatibility too (a deliberate divergence)
      const git = await openOurs(t.ours);
      const out = await git
        .fastImport()
        .setInput(`feature ${feature}\n`)
        .setCompatibility(compatibility)
        .setMarksFiles(marksFilesOf(createNodeFilesApi({ rootDir: t.ours })))
        .callOutput();
      const name = feature.slice(0, feature.indexOf("="));
      expect(out.stderr).toBe(
        `fatal: feature '${name}' forbidden in input without --allow-unsafe-features\n`,
      );
      expect(out.exitCode).toBe(128);
    }
  });

  /** t9300's main1: sub2 imported with its marks exported, then the superproject */
  async function setupSub2(t: { native: string; ours: string }) {
    for (const dir of [t.native, t.ours]) gitOk(root, dir, "init", "-q", "-b", "main", "sub2");
    await importTwin(
      join(t.native, "sub2"),
      join(t.ours, "sub2"),
      Y_SUB_INPUT,
      ["--export-marks=../sub2-marks"],
      { marksRoot: t.ours },
    );
  }

  it('t9300-fast-import.sh: "Y: setup", "Y: rewrite submodules"', async () => {
    const t = twins({ "Y-marks": Y_MARKS });
    await setupSub2(t);
    await importTwin(t.native, t.ours, Y_MAIN_INPUT, [
      "--rewrite-submodules-from=sub:Y-marks",
      "--rewrite-submodules-to=sub:sub2-marks",
    ]);
    expect(gitOk(root, t.ours, "rev-parse", "main").trim()).toBe(Y_MAIN);
  });

  it('t9300-fast-import.sh: "Y: rewrite submodules via stdin"', async () => {
    const t = twins({ "Y-marks": Y_MARKS });
    await setupSub2(t);
    await importTwin(
      t.native,
      t.ours,
      `feature rewrite-submodules-to=sub:sub2-marks\nfeature rewrite-submodules-from=sub:Y-marks\n${Y_MAIN_INPUT}`,
      ["--allow-unsafe-features"],
    );
    expect(gitOk(root, t.ours, "rev-parse", "main").trim()).toBe(Y_MAIN);
  });

  it('t9300-fast-import.sh: "Y: rewrite submodules" (git\'s refusals)', async () => {
    const t = twins({
      "Y-marks": Y_MARKS,
      "short-marks": ":2 0712c5be7cf681388e355ef47525aaf23aee1a6d\n",
      corrupt1: ":0 0712c5be7cf681388e355ef47525aaf23aee1a6d\n",
      corrupt2: "2 0712c5be7cf681388e355ef47525aaf23aee1a6d\n",
      corrupt3: ":2 0712c5be\n",
      corrupt4: ":2 0712c5be7cf681388e355ef47525aaf23aee1a6d",
      corrupt5: ":2x 0712c5be7cf681388e355ef47525aaf23aee1a6d\n",
      empty: "",
    });
    await setupSub2(t);
    const run = (args: string[], stream = Y_MAIN_INPUT) =>
      importTwin(t.native, t.ours, stream, args, { compare: false });
    // no colon
    await run(["--rewrite-submodules-from=Y-marks"]);
    await run(["--rewrite-submodules-to=sub2-marks", "--allow-unsafe-features"], "blob\ndata 0\n");
    // a file that cannot be read
    await run(["--rewrite-submodules-from=sub:no-such-marks"]);
    // from without to, to without from (ignored: the gitlinks stay)
    await run(["--rewrite-submodules-from=sub:Y-marks"]);
    await run([
      "--rewrite-submodules-from=sub:Y-marks",
      "--rewrite-submodules-to=other:sub2-marks",
    ]);
    await run(["--rewrite-submodules-to=sub:sub2-marks"]);
    // a mark of the from file the to file lacks
    await run(["--rewrite-submodules-from=sub:Y-marks", "--rewrite-submodules-to=sub:short-marks"]);
    await run([
      "--rewrite-submodules-from=sub:short-marks",
      "--rewrite-submodules-to=sub:sub2-marks",
    ]);
    // corrupt marks files
    for (const name of ["corrupt1", "corrupt2", "corrupt3", "corrupt4", "corrupt5"]) {
      await run([
        `--rewrite-submodules-from=sub:${name}`,
        "--rewrite-submodules-to=sub:sub2-marks",
      ]);
      await run([`--rewrite-submodules-from=sub:Y-marks`, `--rewrite-submodules-to=sub:${name}`]);
    }
    await run(["--rewrite-submodules-from=sub:empty", "--rewrite-submodules-to=sub:sub2-marks"]);
    // the features name their files too; a stream of features alone still builds the map
    await run(
      ["--allow-unsafe-features"],
      "feature rewrite-submodules-from=sub:Y-marks\nfeature rewrite-submodules-from=x:Y-marks\nfeature rewrite-submodules-to=sub:sub2-marks\n",
    );
  });

  it('t9300-fast-import.sh: "Y: rewrite submodules" (every hex dataref is mapped: M of any mode, N, ls, cat-blob)', async () => {
    const t = twins({ "Y-marks": Y_MARKS });
    await setupSub2(t);
    const sub2 = gitIn(join(t.native, "sub2"), [
      "rev-parse",
      "main",
      "main^",
      "main:file",
      "main^{tree}",
    ])
      .stdout.split("\n")
      .filter(Boolean);
    // the submodule's objects are made reachable here so that ours and native git find them
    for (const dir of [t.native, t.ours]) {
      gitOk(root, dir, "fetch", "-q", "sub2", "main:refs/heads/sub2");
    }
    const blobMarks = `:2 0712c5be7cf681388e355ef47525aaf23aee1a6d\n:4 ${"ab".repeat(20)}\n:6 ${"cd".repeat(20)}\n:8 ${"ef".repeat(32)}\n`;
    const toMarks = `:2 ${sub2[0]}\n:4 ${sub2[2]}\n:6 ${sub2[3]}\n:8 ${sub2[2]}\n`;
    for (const dir of [t.native, t.ours]) {
      writeFileSync(join(dir, "blob-marks"), blobMarks);
      writeFileSync(join(dir, "to-marks"), toMarks);
    }
    const C = "committer C O Mitter <committer@example.com> 1112911993 -0700";
    const stream = `commit refs/heads/x
${C}
data 2
x
M 160000 0712c5be7cf681388e355ef47525aaf23aee1a6d sub
M 100644 ${"ab".repeat(20)} file
M 040000 ${"cd".repeat(20)} dir
M 100644 ${"ef".repeat(32)} sha256-named
ls ${"cd".repeat(20)} file
cat-blob ${"ab".repeat(20)}
N ${"ab".repeat(20)} refs/heads/sub2

ls ${"cd".repeat(20)} file
cat-blob ${"ab".repeat(20)}
`;
    await importTwin(t.native, t.ours, stream, [
      "--rewrite-submodules-from=sub:blob-marks",
      "--rewrite-submodules-to=sub:to-marks",
    ]);
    // a SHA-256 id nothing maps is no dataref of a SHA-1 repository
    await importTwin(
      t.native,
      t.ours,
      `commit refs/heads/y\n${C}\ndata 2\ny\nM 100644 ${"12".repeat(32)} f\n\n`,
      ["--rewrite-submodules-from=sub:blob-marks", "--rewrite-submodules-to=sub:to-marks"],
    );
    await importTwin(t.native, t.ours, `cat-blob ${"12".repeat(32)}\n`);
    await importTwin(t.native, t.ours, `ls ${"12".repeat(32)} file\n`);
  });

  it('t9350-fast-export.sh: "setup submodule", "submodule fast-export | fast-import" (with rewrite-submodules-from/-to)', async () => {
    // a superproject and its submodule, exported with marks; the submodule is imported
    // anew with changed messages (new ids), the superproject with its gitlinks rewritten
    const src = join(root, "rt-src");
    const g = (cwd: string, ...args: string[]) => {
      const r = gitIn(cwd, args);
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout;
    };
    mkdirSync(join(src, "sub"), { recursive: true });
    g(root, "init", "-q", "-b", "main", src);
    g(join(src, "sub"), "init", "-q", "-b", "main");
    writeFileSync(join(src, "sub", "file"), "test file\n");
    g(join(src, "sub"), "add", "file");
    g(join(src, "sub"), "commit", "-q", "-m", "sub_initial");
    g(src, "-c", "protocol.file.allow=always", "submodule", "add", "-q", "./sub", "sub");
    g(src, "commit", "-q", "-m", "initial");
    writeFileSync(join(src, "sub", "file"), "test file\nmore data\n");
    g(join(src, "sub"), "commit", "-q", "-am", "sub_second");
    g(src, "add", "sub");
    g(src, "commit", "-q", "-m", "second");
    const subStream = g(join(src, "sub"), "fast-export", "--export-marks=../../sub-from", "--all")
      .replace("data 12\nsub_initial\n", "data 19\nsub initial, again\n")
      .replace("data 11\nsub_second\n", "data 18\nsub second, again\n");
    const superStream = g(src, "fast-export", "--signed-tags=strip", "--all");
    const t = twins();
    for (const dir of [t.native, t.ours]) {
      execFileSync("cp", [join(root, "sub-from"), join(dir, "sub-from")]);
      gitOk(root, dir, "init", "-q", "-b", "main", "newsub");
    }
    await importTwin(
      join(t.native, "newsub"),
      join(t.ours, "newsub"),
      subStream,
      ["--export-marks=../sub-to"],
      { marksRoot: t.ours },
    );
    expect(gitIn(join(t.ours, "newsub"), ["rev-parse", "main"]).stdout).not.toBe(
      gitIn(join(src, "sub"), ["rev-parse", "main"]).stdout,
    );
    await importTwin(t.native, t.ours, superStream, [
      "--rewrite-submodules-from=sub:sub-from",
      "--rewrite-submodules-to=sub:sub-to",
    ]);
    expect(gitIn(t.ours, ["ls-tree", "main", "sub"]).stdout).toBe(
      `160000 commit ${gitIn(join(t.ours, "newsub"), ["rev-parse", "main"]).stdout.trim()}\tsub\n`,
    );
    expect(gitIn(t.ours, ["ls-tree", "main^", "sub"]).stdout).toBe(
      `160000 commit ${gitIn(join(t.ours, "newsub"), ["rev-parse", "main^"]).stdout.trim()}\tsub\n`,
    );
  });
});

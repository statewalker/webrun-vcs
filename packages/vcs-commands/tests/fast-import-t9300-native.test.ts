/**
 * t9300-fast-import.sh replayed in order against native git: native git imports each of
 * the script's streams into one repository and ours into its twin, so every section sees
 * the state the earlier ones left, as in the script. After each import the twins must have
 * the same refs (with their reflogs), the same objects (`cat-file --batch-all-objects
 * --batch-check`), the same exported marks, and print the same stdout, stderr and exit
 * status. The script's own checks of a section (`verify pack`, `verify commit`, `validate
 * ...`) read what those comparisons already compare, so they are cited with the import they
 * check.
 *
 * Sections A, B, C, E and F are replayed for their state only (their twins live in
 * `fast-export-import-native.test.ts`).
 *
 * Not ported as such:
 * - `verify_packs` (`D: verify pack`, `G: verify pack`, `H: verify pack`): ours writes
 *   loose objects, not packs; the objects themselves are compared.
 * - `I: export-pack-edges`, `I: export-pack-edges via stdin`: the edges file names the packs
 *   native git wrote and the last commit of each; ours writes no pack and no edges file. The
 *   imports are twinned (refs, objects, output), the edges file is not compared.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { marksFilesOf } from "../src/index.js";
import { gitOk, openOurs } from "./merge-native-helpers.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

let root: string;
let compatibility: "2.43" | "2.56" = "2.56";
let tick = 0;

/** test_tick, then the committer line of $GIT_COMMITTER_DATE */
function testTick(): string {
  tick++;
  return committerNow();
}

function committerNow(): string {
  return `committer C O Mitter <committer@example.com> ${1112911993 + 60 * tick} -0700`;
}

function env(): Record<string, string> {
  const date = `${1112911993 + 60 * tick} -0700`;
  return {
    ...nativeGitEnv(root),
    GIT_AUTHOR_NAME: "A U Thor",
    GIT_AUTHOR_EMAIL: "author@example.com",
    GIT_COMMITTER_NAME: "C O Mitter",
    GIT_COMMITTER_EMAIL: "committer@example.com",
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  };
}

function gitIn(cwd: string, args: string[], input?: Uint8Array | string) {
  const r = spawnSync("git", args, { cwd, env: env(), input, encoding: "latin1" });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** Refs with their reflogs, and every object. */
function repositoryState(dir: string) {
  const refs = gitIn(dir, ["for-each-ref", "--format=%(refname) %(objectname)"]).stdout;
  const reflogs = refs
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const ref = line.split(" ")[0] as string;
      return `${ref}\n${gitIn(dir, ["log", "-g", "--format=%H %gn <%ge> %gs", ref]).stdout}`;
    })
    .join("");
  const objects = gitIn(dir, ["cat-file", "--batch-all-objects", "--batch-check"]).stdout;
  return { refs, reflogs, objects: objects.split("\n").sort() };
}

const file2 = "file2\nsecond line of EOF";
const file3 = "EOF\nin 3rd file\n END";
const file5 = "an inline file.\n  we should see it later.";
const file6 = '#!/bin/sh\necho "$@"';

describeGit("t9300-fast-import.sh replayed against native git", () => {
  let nativeDir: string;
  let oursDir: string;

  /** `git fast-import <args>` natively and ours; everything compared. */
  async function fastImport(stream: string, given: string[] = []) {
    // every import exports its marks, compared
    const args = given.some((a) => a.startsWith("--export-marks="))
      ? given
      : [...given, "--export-marks=marks.out"];
    const input = Buffer.from(stream, "latin1");
    // ours prints no statistics: native git runs --quiet
    const expected = gitIn(nativeDir, ["fast-import", "--quiet", ...args], input);
    const git = await openOurs(oursDir, createNodeGitHostEnvironment({ env: env() }));
    const cmd = git
      .fastImport()
      .setInput(new Uint8Array(input))
      .setCompatibility(compatibility)
      .setMarksFiles(marksFilesOf(createNodeFilesApi({ rootDir: oursDir })));
    for (const arg of args) {
      const at = arg.indexOf("=");
      const [opt, value] = at < 0 ? [arg, ""] : [arg.slice(0, at), arg.slice(at + 1)];
      if (opt === "--quiet" || opt === "--export-pack-edges") continue;
      if (opt === "--force") cmd.setForce(true);
      else if (opt === "--date-format") cmd.setDateFormat(value as "raw");
      else if (opt === "--export-marks") cmd.setExportMarks(value);
      else if (opt === "--import-marks") cmd.setImportMarks(value);
      else if (opt === "--allow-unsafe-features") cmd.setAllowUnsafeFeatures(true);
      else throw new Error(`unmapped fast-import option ${arg}`);
    }
    const out = await cmd.callOutput();
    expect(Buffer.from(out.stdout).toString("latin1")).toBe(expected.stdout);
    // ours writes no crash report
    expect(out.stderr).toBe(
      expected.stderr
        .split("\n")
        .filter((l) => !l.startsWith("fast-import: dumping crash report"))
        .join("\n"),
    );
    expect(out.exitCode).toBe(expected.status);
    expect(repositoryState(oursDir)).toEqual(repositoryState(nativeDir));
    for (const arg of args.filter((a) => a.startsWith("--export-marks="))) {
      const file = arg.slice("--export-marks=".length);
      const read = (dir: string) =>
        existsSync(join(dir, file)) ? readFileSync(join(dir, file), "latin1") : undefined;
      expect(read(oursDir)).toBe(read(nativeDir));
    }
    return expected;
  }

  /** A git command run in both twins (setup and checks). */
  function both(...args: string[]): string {
    const n = gitIn(nativeDir, args);
    const o = gitIn(oursDir, args);
    expect(o.stdout).toBe(n.stdout);
    expect(o.status).toBe(n.status);
    return n.stdout;
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "fast-import-t9300-"));
    const version = gitOk(root, root, "--version");
    compatibility = /git version 2\.(\d+)/.exec(version)?.[1] === "43" ? "2.43" : "2.56";
    nativeDir = join(root, "native");
    oursDir = join(root, "ours");
    for (const dir of [nativeDir, oursDir]) gitOk(root, root, "init", "-q", "-b", "main", dir);

    // series A (its main commit and tags)
    let c = testTick();
    await fastImport(`blob
mark :2
data <<EOF
${file2}
EOF

blob
mark :3
data <<END
${file3}
END

blob
mark :4
data 4
abcd
commit refs/heads/main
mark :5
${c}
data <<COMMIT
initial
COMMIT

M 644 :2 file2
M 644 :3 file3
M 755 :4 file4

tag series-A
from :5
data <<EOF
An annotated tag without a tagger
EOF

`);
    // series C: branch
    const newf = (dir: string) =>
      execFileSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: dir,
        input: "hi newf\n",
        env: env(),
      })
        .toString()
        .trim();
    const nf = newf(nativeDir);
    expect(newf(oursDir)).toBe(nf);
    const oldf = gitIn(nativeDir, ["rev-parse", "--verify", "main:file2"]).stdout.trim();
    c = testTick();
    await fastImport(`commit refs/heads/branch
${c}
data <<COMMIT
second
COMMIT

from refs/heads/main
M 644 ${oldf} file2/oldf
M 755 ${nf} file2/newf
D file3

`);
  });

  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  it('t9300-fast-import.sh: "D: inline data in commit", "D: verify pack", "D: validate new files added", "D: verify file5", "D: verify file6"', async () => {
    const c = testTick();
    await fastImport(`commit refs/heads/branch
${c}
data <<COMMIT
third
COMMIT

from refs/heads/branch^0
M 644 inline newdir/interesting
data <<EOF
${file5}
EOF

M 755 inline newdir/exec.sh
data <<EOF
${file6}
EOF

`);
    both("diff-tree", "-M", "-r", "branch^", "branch");
    both("cat-file", "blob", "branch:newdir/interesting");
    both("cat-file", "blob", "branch:newdir/exec.sh");
  });

  it("t9300-fast-import.sh series E and F (replayed: the state G needs)", async () => {
    const e = `commit refs/heads/branch
author A U Thor <author@example.com> Tue Feb 6 11:22:18 2007 -0500
committer C O Mitter <committer@example.com> Tue Feb 6 12:35:02 2007 -0500
data <<COMMIT
RFC 2822 type date
COMMIT

from refs/heads/branch^0

`;
    await fastImport(e, ["--date-format=raw"]);
    await fastImport(e, ["--date-format=rfc2822"]);
    const c = testTick();
    await fastImport(`commit refs/heads/branch
${c}
data <<COMMIT
losing things already?
COMMIT

from refs/heads/branch~1

reset refs/heads/other
from refs/heads/branch

`);
  });

  it('t9300-fast-import.sh: "G: non-fast-forward update forced", "G: verify pack", "G: branch changed, but logged"', async () => {
    const old = both("rev-parse", "--verify", "branch^0");
    const c = testTick();
    await fastImport(
      `commit refs/heads/branch
${c}
data <<COMMIT
losing things already?
COMMIT

from refs/heads/branch~1

`,
      ["--force"],
    );
    expect(both("rev-parse", "--verify", "branch^0")).not.toBe(old);
    expect(both("rev-parse", "--verify", "branch@{1}")).toBe(old);
  });

  it('t9300-fast-import.sh: "H: deletall, add 1", "H: verify pack", "H: validate old files removed, new files added", "H: verify file"', async () => {
    const c = testTick();
    await fastImport(`commit refs/heads/H
${c}
data <<COMMIT
third
COMMIT

from refs/heads/branch^0
M 644 inline i-will-die
data <<EOF
this file will never exist.
EOF

deleteall
M 644 inline h/e/l/lo
data <<EOF
${file5}
EOF

`);
    both("diff-tree", "-M", "-r", "H^", "H");
    both("cat-file", "blob", "H:h/e/l/lo");
  });

  it('t9300-fast-import.sh: "I: export-pack-edges option forbidden by default", "I: export-pack-edges", "I: export-pack-edges via stdin"', async () => {
    await fastImport("option git export-pack-edges=edges.list\n");
    await fastImport(
      `commit refs/heads/export-boundary
${committerNow()}
data <<COMMIT
we have a border.  its only 40 characters wide.
COMMIT

from refs/heads/branch

`,
      ["--export-pack-edges=edges.list"],
    );
    await fastImport(
      `option git export-pack-edges=edges.list
commit refs/heads/export-boundary-2
${committerNow()}
data <<COMMIT
one more similar commit
COMMIT

from refs/heads/branch

`,
      ["--allow-unsafe-features"],
    );
  });

  it('t9300-fast-import.sh: "J: reset existing branch creates empty commit", "J: branch has 1 commit, empty tree", "J: tag must fail on empty branch"', async () => {
    await fastImport(`commit refs/heads/J
${committerNow()}
data <<COMMIT
create J
COMMIT

from refs/heads/branch

reset refs/heads/J

commit refs/heads/J
${committerNow()}
data <<COMMIT
initialize J
COMMIT

`);
    expect(both("rev-list", "J").split("\n").filter(Boolean)).toHaveLength(1);
    expect(both("ls-tree", "J")).toBe("");
    const r = await fastImport(`reset refs/heads/J2

tag wrong_tag
from refs/heads/J2
data <<EOF
Tag branch that was reset.
EOF

`);
    expect(r.status).not.toBe(0);
  });

  it('t9300-fast-import.sh: "K: reinit branch with from", "K: verify K^1 = branch^1"', async () => {
    await fastImport(`commit refs/heads/K
${committerNow()}
data <<COMMIT
create K
COMMIT

from refs/heads/branch

commit refs/heads/K
${committerNow()}
data <<COMMIT
redo K
COMMIT

from refs/heads/branch^1

`);
    expect(both("rev-parse", "--verify", "K^1")).toBe(both("rev-parse", "--verify", "branch^1"));
  });
});

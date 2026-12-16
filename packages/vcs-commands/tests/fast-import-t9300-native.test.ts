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
 * Series Y (submodule rewriting) is twinned in `fast-import-rewrite-submodules-native.test.ts`;
 * the pinned t9300 has no series Z. Beside the script's tests: `--date-format=now` (commits
 * compared without their time, which each side reads from its clock), `core.ignorecase`
 * (fast-import's `fspathncmp`), a SHA-256 repository, `option git` argument checks and many
 * branches updated past `--active-branches`; every twin compares the reflogs (with their
 * raw dates) of every ref.
 *
 * Not ported as such:
 * - `X: replace ref that becomes useless is removed`: git warns `dropping <ref> since it would
 *   point to itself` only without `--quiet`, and ours prints as `--quiet`; the twin compares
 *   the refs (the replace ref gone in 2.5x, written by 2.43).
 * - `verify_packs` (`D: verify pack`, `G: verify pack`, `H: verify pack`): ours writes
 *   loose objects, not packs; the objects themselves are compared.
 * - `P: superproject & submodule mix`: the script's checkout of the superproject and its
 *   `submodule init`/`update` only set up native git's worktree; the imports are twinned,
 *   and the `.gitmodules` url is one path in both twins (the script's `$(pwd)/sub`).
 * - `S: paths at EOL with $test must work`, `S: paths before space with $test must work`:
 *   git 2.45+'s; under 2.43 they are skipped, while the failing-path cases still run (2.43
 *   takes most of those paths as written, and ours does under 2.43 compatibility).
 * - `I: export-pack-edges`, `I: export-pack-edges via stdin`: the edges file names the packs
 *   native git wrote and the last commit of each; ours writes no pack, so its edges file stays
 *   empty. The imports are twinned (refs, objects, output), the edges file is not compared.
 * - `R: cat-blob-fd must be a nonnegative integer`: ours takes the answers' Web Stream
 *   (`setCatBlobOutput`), not a descriptor number. Every `--cat-blob-fd=<n>` twin compares
 *   what native git wrote to descriptor <n> with that stream, and stdout with the output.
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

/** `git <args>`; with `fd`, what git wrote to that extra descriptor too (`answers`). */
function gitIn(cwd: string, args: string[], input?: Uint8Array | string, fd?: number) {
  const stdio =
    fd === undefined ? undefined : Array.from({ length: fd + 1 }, () => "pipe" as const);
  const r = spawnSync("git", args, { cwd, env: env(), input, encoding: "latin1", stdio });
  return {
    status: r.status ?? 1,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    answers: fd === undefined ? "" : String(r.output[fd] ?? ""),
  };
}

/** Refs with their reflogs, and every object. */
function repositoryState(dir: string) {
  const refs = gitIn(dir, ["for-each-ref", "--format=%(refname) %(objectname)"]).stdout;
  const names = refs
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(" ")[0] as string);
  // `git log -g` of each ref, run by one shell (statewalker/webrun-vcs#880: one spawn per ref
  // and state was most of the file's time); each ref's output ends with a NUL
  const logs = spawnSync(
    "sh",
    [
      "-c",
      `for ref; do git log -g --date=raw --format='%H %gn <%ge> %gd %gs' "$ref"; printf '\\0'; done`,
      "sh",
      ...names,
    ],
    { cwd: dir, env: env(), encoding: "latin1" },
  )
    .stdout.split("\0")
    .slice(0, names.length);
  const reflogs = names.map((ref, i) => `${ref}\n${logs[i] ?? ""}`).join("");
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
    // --cat-blob-fd=<n>: native git's answers read from that descriptor, ours from its stream
    const fdArg = args.find((a) => a.startsWith("--cat-blob-fd="));
    const fd = fdArg ? Number(fdArg.slice("--cat-blob-fd=".length)) : undefined;
    // ours prints no statistics: native git runs --quiet
    const expected = gitIn(nativeDir, ["fast-import", "--quiet", ...args], input, fd);
    const git = await openOurs(oursDir, createNodeGitHostEnvironment({ env: env() }));
    const cmd = git
      .fastImport()
      .setInput(new Uint8Array(input))
      .setCompatibility(compatibility)
      .setMarksFiles(marksFilesOf(createNodeFilesApi({ rootDir: oursDir })));
    const answers: Uint8Array[] = [];
    for (const arg of args) {
      const at = arg.indexOf("=");
      const [opt, value] = at < 0 ? [arg, ""] : [arg.slice(0, at), arg.slice(at + 1)];
      if (opt === "--quiet") continue;
      if (opt === "--cat-blob-fd") {
        cmd.setCatBlobOutput(
          new WritableStream<Uint8Array>({
            write(chunk) {
              answers.push(chunk);
            },
          }),
        );
      } else if (opt === "--max-pack-size") cmd.setMaxPackSize(value);
      else if (opt === "--depth") cmd.setDepth(value);
      else if (opt === "--big-file-threshold") cmd.setBigFileThreshold(value);
      else if (opt === "--active-branches") cmd.setActiveBranches(value);
      else if (opt === "--export-pack-edges") cmd.setExportPackEdges(value);
      else if (opt === "--force") cmd.setForce(true);
      else if (opt === "--date-format") cmd.setDateFormat(value as "raw");
      else if (opt === "--export-marks") cmd.setExportMarks(value);
      else if (opt === "--import-marks") cmd.setImportMarks(value);
      else if (opt === "--allow-unsafe-features") cmd.setAllowUnsafeFeatures(true);
      else throw new Error(`unmapped fast-import option ${arg}`);
    }
    const out = await cmd.callOutput();
    expect(Buffer.from(out.stdout).toString("latin1")).toBe(expected.stdout);
    if (fd !== undefined) {
      expect(Buffer.concat(answers).toString("latin1")).toBe(expected.answers);
    }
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

  /**
   * A frontend that reads fast-import's answers (`--cat-blob-fd`) before it writes on, run
   * against native git (answers on fd 3) and ours (answers on `setCatBlobOutput`'s stream,
   * the rest on `setOutput`'s); the answers it read, the main output and everything else
   * are compared. With `stdout`, the answers are read from the main output in both.
   */
  async function interactive(
    frontend: (
      send: (text: string) => void,
      readLine: () => Promise<string>,
      dir: string,
      readBytes: (size: number) => Promise<string>,
    ) => Promise<void>,
    options: { stdout?: boolean; exportMarks?: string } = {},
  ) {
    const run = async (
      dir: string,
      start: (input: ReadableStream<Uint8Array>) => {
        answers: ReadableStream<Uint8Array>;
        done: Promise<{ status: number; stderr: string; stdout: string }>;
      },
    ) => {
      const input = new TransformStream<Uint8Array, Uint8Array>();
      const writer = input.writable.getWriter();
      const { answers, done } = start(input.readable);
      const reader = answers.getReader();
      let buffered = "";
      const lines: string[] = [];
      const readLine = async () => {
        for (;;) {
          const nl = buffered.indexOf("\n");
          if (nl >= 0) {
            const line = buffered.slice(0, nl);
            buffered = buffered.slice(nl + 1);
            lines.push(line);
            return line;
          }
          const { done: end, value } = await reader.read();
          if (end) return "";
          buffered += Buffer.from(value).toString("latin1");
        }
      };
      const readBytes = async (size: number) => {
        while (buffered.length < size) {
          const { done: end, value } = await reader.read();
          if (end) break;
          buffered += Buffer.from(value).toString("latin1");
        }
        const bytes = buffered.slice(0, size);
        buffered = buffered.slice(size);
        lines.push(bytes);
        return bytes;
      };
      const sent: Promise<void>[] = [];
      await frontend(
        (text) => sent.push(writer.write(Buffer.from(text, "latin1"))),
        readLine,
        dir,
        readBytes,
      );
      await Promise.all(sent);
      await writer.close();
      const result = await done;
      return { ...result, lines };
    };
    const native = await run(nativeDir, (input) => {
      const argv = ["fast-import", "--quiet", ...(options.stdout ? [] : ["--cat-blob-fd=3"])];
      if (options.exportMarks) argv.push(`--export-marks=${options.exportMarks}`);
      const child = spawn("git", argv, {
        cwd: nativeDir,
        env: env(),
        stdio: ["pipe", "pipe", "pipe", "pipe"],
      });
      let stderr = "";
      let stdout = "";
      child.stderr?.on("data", (d) => {
        stderr += d.toString("latin1");
      });
      if (!options.stdout) {
        child.stdout?.on("data", (d) => {
          stdout += d.toString("latin1");
        });
      }
      (async () => {
        for await (const chunk of input) child.stdin?.write(chunk);
        child.stdin?.end();
      })();
      const fd = child.stdio[options.stdout ? 1 : 3] as NodeJS.ReadableStream;
      const answers = new ReadableStream<Uint8Array>({
        start(controller) {
          fd.on("data", (d: Buffer) => controller.enqueue(new Uint8Array(d)));
          fd.on("end", () => controller.close());
        },
      });
      const done = new Promise<{ status: number; stderr: string; stdout: string }>((resolve) =>
        child.on("close", (code) => resolve({ status: code ?? 1, stderr, stdout })),
      );
      return { answers, done };
    });
    const git = await openOurs(oursDir, createNodeGitHostEnvironment({ env: env() }));
    const ours = await run(oursDir, (input) => {
      const output = new TransformStream<Uint8Array, Uint8Array>();
      const main: Uint8Array[] = [];
      const cmd = git.fastImport();
      if (!options.stdout) {
        cmd.setCatBlobOutput(output.writable).setOutput(
          new WritableStream<Uint8Array>({
            write(chunk) {
              main.push(chunk);
            },
          }),
        );
      } else cmd.setOutput(output.writable);
      if (options.exportMarks) {
        cmd
          .setExportMarks(options.exportMarks)
          .setMarksFiles(marksFilesOf(createNodeFilesApi({ rootDir: oursDir })));
      }
      const done = cmd
        .setInput(input)
        .setCompatibility(compatibility)
        .callOutput()
        .then(async (out) => {
          await output.writable.close();
          return {
            status: out.exitCode,
            stderr: out.stderr,
            stdout: Buffer.concat(main).toString("latin1"),
          };
        });
      return { answers: output.readable, done };
    });
    expect(ours.lines).toEqual(native.lines);
    expect(ours.stdout).toBe(native.stdout);
    expect(ours.stderr).toBe(
      native.stderr
        .split("\n")
        .filter((l) => !l.startsWith("fast-import: dumping crash report"))
        .join("\n"),
    );
    expect(ours.status).toBe(native.status);
    expect(repositoryState(oursDir)).toEqual(repositoryState(nativeDir));
    return native;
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
  // ------------------------------------------------------------------ series N

  it('t9300-fast-import.sh: "N: copy file in same subdirectory"', async () => {
    const c = testTick();
    await fastImport(`commit refs/heads/N1
${c}
data <<COMMIT
file copy
COMMIT

from refs/heads/branch^0
C file2/newf file2/n.e.w.f

`);
    both("diff-tree", "-C", "--find-copies-harder", "-r", "N1^", "N1");
  });

  it('t9300-fast-import.sh: "N: copy then modify subdirectory"', async () => {
    await fastImport(`commit refs/heads/N2
${committerNow()}
data <<COMMIT
clean directory copy
COMMIT

from refs/heads/branch^0
C file2 file3

commit refs/heads/N2
${committerNow()}
data <<COMMIT
modify directory copy
COMMIT

M 644 inline file3/file5
data <<EOF
${file5}
EOF

`);
    both("diff-tree", "-C", "--find-copies-harder", "-r", "N2^^", "N2");
  });

  it('t9300-fast-import.sh: "N: copy dirty subdirectory"', async () => {
    await fastImport(`commit refs/heads/N3
${committerNow()}
data <<COMMIT
dirty directory copy
COMMIT

from refs/heads/branch^0
M 644 inline file2/file5
data <<EOF
${file5}
EOF

C file2 file3
D file2/file5

`);
    expect(both("rev-parse", "N3^{tree}")).toBe(both("rev-parse", "N2^{tree}"));
  });

  it('t9300-fast-import.sh: "N: copy directory by id"', async () => {
    const subdir = both("rev-parse", "refs/heads/branch^0:file2").trim();
    await fastImport(`commit refs/heads/N4
${committerNow()}
data <<COMMIT
copy by tree hash
COMMIT

from refs/heads/branch^0
M 040000 ${subdir} file3

`);
    both("diff-tree", "-C", "--find-copies-harder", "-r", "N4^", "N4");
  });

  it('t9300-fast-import.sh: "N: read and copy directory"', async () => {
    both("update-ref", "-d", "refs/heads/N4");
    await interactive(async (send, readLine) => {
      send(`commit refs/heads/N4
${committerNow()}
data <<COMMIT
copy by tree hash, part 2
COMMIT

from refs/heads/branch^0
ls "file2"
`);
      const [, , tree] = (await readLine()).split(/\s+/);
      send(`M 040000 ${tree} file3\n`);
    });
    both("diff-tree", "-C", "--find-copies-harder", "-r", "N4^", "N4");
  });

  it('t9300-fast-import.sh: "N: empty directory reads as missing"', async () => {
    both("update-ref", "-d", "refs/heads/read-empty");
    await interactive(async (send, readLine) => {
      send(`commit refs/heads/read-empty
${committerNow()}
data <<COMMIT
read "empty" (missing) directory
COMMIT

M 100644 inline src/greeting
data <<BLOB
hello
BLOB
C src/greeting dst1/non-greeting
C src/greeting unrelated
# leave behind "empty" src directory
D src/greeting
ls "src"
`);
      expect(await readLine()).toBe("missing src");
      send("D dst1\nD dst2\n");
    });
  });

  for (const root of ['""', ""]) {
    it(`t9300-fast-import.sh: "N: copy root ($root) by tree hash" (${root || "empty"})`, async () => {
      const rootTree = both("rev-parse", "refs/heads/branch^0^{tree}").trim();
      await fastImport(`commit refs/heads/N6
${committerNow()}
data <<COMMIT
copy root directory by tree hash
COMMIT

from refs/heads/branch^0
M 040000 ${rootTree} ${root}

`);
      both("diff-tree", "-C", "--find-copies-harder", "-r", "N4", "N6");
    });

    it(`t9300-fast-import.sh: "N: copy root ($root) by path" (${root || "empty"})`, async () => {
      await fastImport(`commit refs/heads/N-copy-root-path
${committerNow()}
data <<COMMIT
copy root directory by (empty) path
COMMIT

from refs/heads/branch^0
C ${root} oldroot

`);
      both("diff-tree", "-C", "--find-copies-harder", "-r", "branch", "N-copy-root-path");
    });
  }

  // not in t9300: git's tree_content_get takes a source whose first component is empty as the
  // root, whatever follows it (`C /d x` copies the whole tree to `x`)
  for (const source of ["/", "/d", "//d", "/d/"]) {
    it(`fast-import: copy source ${source} names the root`, async () => {
      await fastImport(`commit refs/heads/N-leading-slash
${committerNow()}
data <<COMMIT
copy with a leading slash
COMMIT

deleteall
M 100644 inline d/f
data <<DATA_END
hello
DATA_END
C ${source} x
ls "${source}"

`);
      expect(both("ls-tree", "-r", "--name-only", "N-leading-slash")).toBe("d/f\nx/d/f\n");
      both("branch", "-D", "N-leading-slash");
    });
  }

  it('t9300-fast-import.sh: "N: delete directory by copying"', async () => {
    const emptyTree = both("mktree").trim();
    await fastImport(`commit refs/heads/N-delete
${committerNow()}
data <<COMMIT
collect data to be deleted
COMMIT

deleteall
M 100644 inline foo/bar/baz
data <<DATA_END
hello
DATA_END
C "foo/bar/baz" "foo/bar/qux"
C "foo/bar/baz" "foo/bar/quux/1"
C "foo/bar/baz" "foo/bar/quuux"
M 040000 ${emptyTree} foo/bar/quux
M 040000 ${emptyTree} foo/bar/quuux

commit refs/heads/N-delete
${committerNow()}
data <<COMMIT
delete subdirectory
COMMIT

M 040000 ${emptyTree} foo/bar/qux

`);
  });

  it('t9300-fast-import.sh: "N: modify copied tree"', async () => {
    const subdir = both("rev-parse", "refs/heads/branch^0:file2").trim();
    await fastImport(`commit refs/heads/N5
${committerNow()}
data <<COMMIT
copy by tree hash
COMMIT

from refs/heads/branch^0
M 040000 ${subdir} file3

commit refs/heads/N5
${committerNow()}
data <<COMMIT
modify directory copy
COMMIT

M 644 inline file3/file5
data <<EOF
${file5}
EOF

`);
    both("diff-tree", "-C", "--find-copies-harder", "-r", "N5^^", "N5");
  });

  it('t9300-fast-import.sh: "N: reject foo/ syntax", "N: reject foo/ syntax in copy source", "N: reject foo/ syntax in rename source", "N: reject foo/ syntax in ls argument"', async () => {
    const subdir = both("rev-parse", "refs/heads/branch^0:file2").trim();
    for (const [ref, msg, change] of [
      ["N5B", "copy with invalid syntax", `M 040000 ${subdir} file3/`],
      ["N5C", "copy with invalid syntax", "C file2/ file3"],
      ["N5D", "rename with invalid syntax", "R file2/ file3"],
      ["N5E", "copy with invalid syntax", 'ls "file2/"'],
    ]) {
      const r = await fastImport(`commit refs/heads/${ref}
${committerNow()}
data <<COMMIT
${msg}
COMMIT

from refs/heads/branch^0
${change}
`);
      expect(r.status, ref).not.toBe(0);
    }
  });

  for (const root of ['""', ""]) {
    it(`t9300-fast-import.sh: "N: copy to root ($root) by id and modify" (${root || "empty"})`, async () => {
      await fastImport(`commit refs/heads/N7
${committerNow()}
data <<COMMIT
hello, tree
COMMIT

deleteall
M 644 inline foo/bar
data <<EOF
hello
EOF
`);
      const tree = both("rev-parse", "--verify", "N7:").trim();
      await fastImport(`commit refs/heads/N8
${committerNow()}
data <<COMMIT
copy to root by id and modify
COMMIT

M 040000 ${tree} ${root}
M 644 inline foo/foo
data <<EOF
hello, world
EOF
`);
      expect(both("show", "N8:foo/foo")).toBe("hello, world\n");
      expect(both("show", "N8:foo/bar")).toBe("hello\n");
    });

    it(`t9300-fast-import.sh: "N: extract subtree to the root ($root)" (${root || "empty"})`, async () => {
      const branch = both("rev-parse", "--verify", "refs/heads/branch^{tree}").trim();
      await fastImport(`commit refs/heads/N9
${committerNow()}
data <<COMMIT
extract subtree branch:newdir
COMMIT

M 040000 ${branch} ${root}
C "newdir" ${root}
`);
      both("diff", "--exit-code", "branch:newdir", "N9");
    });

    it(`t9300-fast-import.sh: "N: modify subtree, extract it to the root ($root), and modify again" (${root || "empty"})`, async () => {
      await fastImport(`commit refs/heads/N10
${committerNow()}
data <<COMMIT
hello, tree
COMMIT

deleteall
M 644 inline foo/bar/baz
data <<EOF
hello
EOF
`);
      const tree = both("rev-parse", "--verify", "N10:").trim();
      await fastImport(`commit refs/heads/N11
${committerNow()}
data <<COMMIT
copy to root by id and modify
COMMIT

M 040000 ${tree} ${root}
M 100644 inline foo/bar/qux
data <<EOF
hello, world
EOF
R "foo" ${root}
C "bar/qux" "bar/quux"
`);
      expect(both("show", "N11:bar/baz")).toBe("hello\n");
      expect(both("show", "N11:bar/qux")).toBe("hello, world\n");
      expect(both("show", "N11:bar/quux")).toBe("hello, world\n");
    });
  }
  // ------------------------------------------------------------------ series P

  // the .gitmodules url is the same path in both twins (the script's $(pwd)/sub)
  const gitmodules = '[submodule "sub"]\n\tpath = sub\n\turl = "/work/sub"';

  it('t9300-fast-import.sh: "P: superproject & submodule mix"', async () => {
    await fastImport(`blob
mark :1
data 10
test file

reset refs/heads/sub
commit refs/heads/sub
mark :2
${committerNow()}
data 12
sub_initial
M 100644 :1 file

blob
mark :3
data <<DATAEND
${gitmodules}
DATAEND

commit refs/heads/subuse1
mark :4
${committerNow()}
data 8
initial
from refs/heads/main
M 100644 :3 .gitmodules
M 160000 :2 sub

blob
mark :5
data 20
test file
more data

commit refs/heads/sub
mark :6
${committerNow()}
data 11
sub_second
from :2
M 100644 :5 file

commit refs/heads/subuse1
mark :7
${committerNow()}
data 7
second
from :4
M 160000 :6 sub

`);
  });

  let subPrev = "";

  it('t9300-fast-import.sh: "P: verbatim SHA gitlinks"', async () => {
    const subLast = both("rev-parse", "--verify", "sub").trim();
    subPrev = both("rev-parse", "--verify", "sub^").trim();
    both("branch", "-D", "sub");
    both("gc", "--prune=now");
    await fastImport(`blob
mark :1
data <<DATAEND
${gitmodules}
DATAEND

commit refs/heads/subuse2
mark :2
${committerNow()}
data 8
initial
from refs/heads/main
M 100644 :1 .gitmodules
M 160000 ${subPrev} sub

commit refs/heads/subuse2
mark :3
${committerNow()}
data 7
second
from :2
M 160000 ${subLast} sub

`);
    expect(both("rev-parse", "--verify", "subuse2")).toBe(both("rev-parse", "--verify", "subuse1"));
  });

  it('t9300-fast-import.sh: "P: fail on inline gitlink", "P: fail on blob mark in gitlink"', async () => {
    let c = testTick();
    await fastImport(`commit refs/heads/subuse3
mark :1
${c}
data <<COMMIT
corrupt
COMMIT

from refs/heads/subuse2
M 160000 inline sub
data <<DATA
${subPrev}
DATA

`);
    c = testTick();
    await fastImport(`blob
mark :1
data <<DATA
${subPrev}
DATA

commit refs/heads/subuse3
mark :2
${c}
data <<COMMIT
corrupt
COMMIT

from refs/heads/subuse2
M 160000 :1 sub

`);
  });

  // ------------------------------------------------------------------ series S

  it('t9300-fast-import.sh: "S: initialize for S tests"', async () => {
    const c = testTick();
    await fastImport(
      `commit refs/heads/S
mark :301
${c}
data <<COMMIT
commit 1
COMMIT
M 100644 inline hello.c
data <<BLOB
blob 1
BLOB

commit refs/heads/S
mark :302
${c}
data <<COMMIT
commit 2
COMMIT
from :301
M 100644 inline hello.c
data <<BLOB
blob 2
BLOB

blob
mark :403
data <<BLOB
blob 3
BLOB

blob
mark :202
data <<BLOB
note 2
BLOB
`,
      ["--export-marks=marks"],
    );
  });

  const markOf = (mark: string) =>
    (readFileSync(join(nativeDir, "marks"), "latin1").match(new RegExp(`^${mark} (\\S+)`, "m")) ??
      [])[1] as string;

  it('t9300-fast-import.sh: "S: filemodify with garbage after mark must fail", "S: filemodify with garbage after inline must fail", "S: filemodify with garbage after sha1 must fail", "S: notemodify with garbage after mark dataref must fail", "S: notemodify with garbage after inline dataref must fail", "S: notemodify with garbage after sha1 dataref must fail", "S: notemodify with garbage after mark commit-ish must fail"', async () => {
    const c = committerNow();
    const commit = (ref: string, msg: string, body: string) =>
      `commit refs/heads/${ref}\n${c}\ndata <<COMMIT\n${msg}\nCOMMIT\n${body}\n`;
    for (const stream of [
      commit("S", "commit N", "M 100644 :403x hello.c"),
      commit("S", "commit N", "M 100644 inlineX hello.c\ndata <<BLOB\ninline\nBLOB"),
      commit("S", "commit N", `M 100644 ${markOf(":403")}x hello.c`),
      commit("S", "commit S note dataref markref", "N :202x :302"),
      commit("S", "commit S note dataref inline", "N inlineX :302\ndata <<BLOB\nnote blob\nBLOB"),
      commit("S", "commit S note dataref sha1", `N ${markOf(":202")}x :302`),
      commit("Snotes", "commit S note commit-ish", "N :202 :302x"),
    ]) {
      const r = await fastImport(stream, ["--import-marks=marks"]);
      expect(r.status).not.toBe(0);
    }
  });

  it('t9300-fast-import.sh: "S: from with garbage after mark must fail", "S: merge with garbage after mark must fail", "S: tag with garbage after mark must fail", "S: cat-blob with garbage after mark must fail", "S: ls with garbage after mark must fail", "S: ls with garbage after sha1 must fail"', async () => {
    const c = committerNow();
    const s2 = (from: string) => `commit refs/heads/S2
mark :303
${c}
data <<COMMIT
commit 3
COMMIT
from ${from}
M 100644 :403 hello.c
`;
    await fastImport(s2(":301x"), ["--import-marks=marks", "--export-marks=marks"]);
    await fastImport(s2(":301"), ["--import-marks=marks", "--export-marks=marks"]);
    for (const stream of [
      `commit refs/heads/S
mark :304
${c}
data <<COMMIT
merge 4
COMMIT
from :302
merge :303x
M 100644 :403 hello.c
`,
      `tag refs/tags/Stag
from :302x
${c.replace("committer", "tagger")}
data <<TAG
tag S
TAG
`,
      "cat-blob :403x\n",
      "ls :302x hello.c\n",
      `ls ${markOf(":302")}x hello.c\n`,
    ]) {
      const r = await fastImport(stream, ["--import-marks=marks"]);
      expect(r.status).not.toBe(0);
    }
  });

  /** The S path tests run with core.protectNTFS=false (`git -c`), in both twins' config. */
  async function withoutNtfs(body: () => Promise<void>) {
    both("config", "core.protectNTFS", "false");
    try {
      await body();
    } finally {
      both("config", "--unset", "core.protectNTFS");
    }
  }

  it('t9300-fast-import.sh: "S: paths at EOL with $test must work"', async () => {
    if (compatibility === "2.43") return; // these tests are git 2.45+'s
    for (const path of ['" hello world.c "', " hello world.c ", '"\\150\\151\\056\\143"']) {
      const c = committerNow();
      await withoutNtfs(() =>
        fastImport(
          `blob
mark :401
data <<BLOB
hello world
BLOB
blob
mark :402
data <<BLOB
hallo welt
BLOB
commit refs/heads/S-path-eol
mark :301
${c}
data <<COMMIT
initial commit
COMMIT
M 100644 :401 hello.c
commit refs/heads/S-path-eol
mark :302
${c}
data <<COMMIT
commit filemodify
COMMIT
from :301
M 100644 :402 ${path}
commit refs/heads/S-path-eol
mark :303
${c}
data <<COMMIT
commit filedelete
COMMIT
from :302
D ${path}
commit refs/heads/S-path-eol
mark :304
${c}
data <<COMMIT
commit filecopy dest
COMMIT
from :301
C hello.c ${path}
commit refs/heads/S-path-eol
mark :305
${c}
data <<COMMIT
commit filerename dest
COMMIT
from :301
R hello.c ${path}
ls :305 ${path}
`,
          ["--export-marks=marks.out"],
        ).then(() => undefined),
      );
      both("branch", "-D", "S-path-eol");
    }
  });

  it('t9300-fast-import.sh: "S: paths before space with $test must work"', async () => {
    if (compatibility === "2.43") return; // these tests are git 2.45+'s
    for (const path of ['" hello world.c "', "hello_world.c", '"\\150\\151\\056\\143"']) {
      const c = committerNow();
      await withoutNtfs(() =>
        fastImport(
          `blob
mark :401
data <<BLOB
hello world
BLOB
commit refs/heads/S-path-space
mark :301
${c}
data <<COMMIT
initial commit
COMMIT
M 100644 :401 ${path}
commit refs/heads/S-path-space
mark :302
${c}
data <<COMMIT
commit filecopy source
COMMIT
from :301
C ${path} hello2.c
commit refs/heads/S-path-space
mark :303
${c}
data <<COMMIT
commit filerename source
COMMIT
from :301
R ${path} hello2.c
`,
          ["--export-marks=marks.out"],
        ).then(() => undefined),
      );
      both("branch", "-D", "S-path-space");
    }
  });

  it('t9300-fast-import.sh: "S: $change with $what must fail"', async () => {
    const cases: [string, string, string][] = [];
    const base = (prefix: string, suffix: string) => {
      for (const path of ['"hello.c', '"hello\\xff"', '"hello\\000"'])
        cases.push([prefix, path, suffix]);
    };
    const eolQuoted = (prefix: string) => {
      base(prefix, "");
      cases.push([prefix, '"hello.c"', "x"], [prefix, '"hello.c"', " "]);
    };
    const space = (prefix: string) => {
      base(prefix, " world.c");
      cases.push([prefix, '"hello.c"', "x world.c"], [prefix, "hello.c", ""]);
    };
    eolQuoted("M 100644 :1 ");
    eolQuoted("D ");
    space("C ");
    eolQuoted("C hello.c ");
    space("R ");
    eolQuoted("R hello.c ");
    eolQuoted("ls :2 ");
    eolQuoted("ls ");
    for (const [prefix, path, suffix] of cases) {
      const c = committerNow();
      const r = await fastImport(`blob
mark :1
data <<BLOB
hello world
BLOB
commit refs/heads/S-path-fail
mark :2
${c}
data <<COMMIT
commit setup
COMMIT
M 100644 :1 hello.c
commit refs/heads/S-path-fail
${c}
data <<COMMIT
commit with bad path
COMMIT
from :2
${prefix}${path}${suffix}
`);
      // git 2.43 took most of these paths as written (the tests are 2.45+'s)
      if (compatibility !== "2.43") expect(r.status, `${prefix}${path}${suffix}`).not.toBe(0);
    }
    // under 2.43 most of these imports succeed, in both twins
  }, 120_000);

  // ------------------------------------------------------------------ series T

  for (const root of ['""', ""]) {
    it(`t9300-fast-import.sh: "T: ls root ($root) tree" (${root || "empty"})`, async () => {
      const sha1 = both("rev-parse", "--verify", "S").trim();
      const r = await fastImport(`ls ${sha1} ${root}\n`, ["--import-marks=marks"]);
      expect(r.stdout).toBe(`040000 tree ${both("rev-parse", "S^{tree}").trim()}\t\n`);
    });
  }

  it('t9300-fast-import.sh: "T: delete branch", "T: empty reset doesnt delete branch"', async () => {
    both("branch", "to-delete");
    await fastImport(`reset refs/heads/to-delete\nfrom ${"0".repeat(40)}\n`);
    both("branch", "not-to-delete");
    await fastImport("reset refs/heads/not-to-delete\n");
    both("rev-parse", "--verify", "refs/heads/not-to-delete");
  });

  // ------------------------------------------------------------------ series U

  it('t9300-fast-import.sh: "U: initialize for U tests", "U: filedelete file succeeds", "U: validate file delete result", "U: filedelete directory succeeds", "U: validate directory delete result"', async () => {
    const c = committerNow();
    await fastImport(`commit refs/heads/U
${c}
data <<COMMIT
test setup
COMMIT
M 100644 inline hello.c
data <<BLOB
blob 1
BLOB
M 100644 inline good/night.txt
data <<BLOB
sleep well
BLOB
M 100644 inline good/bye.txt
data <<BLOB
au revoir
BLOB

`);
    for (const [msg, path] of [
      ["delete good/night.txt", "good/night.txt"],
      ["delete good dir", "good"],
    ]) {
      await fastImport(`commit refs/heads/U
${c}
data <<COMMIT
${msg}
COMMIT
from refs/heads/U^0
D ${path}

`);
      both("diff-tree", "-M", "-r", "U^1", "U");
    }
  });

  for (const root of ['""', ""]) {
    it(`t9300-fast-import.sh: "U: filedelete root ($root) succeeds", "U: validate root ($root) delete result" (${root || "empty"})`, async () => {
      await fastImport(`commit refs/heads/U-delete-root
${committerNow()}
data <<COMMIT
must succeed
COMMIT
from refs/heads/U^0
D ${root}

`);
      both("diff-tree", "-M", "-r", "U", "U-delete-root");
    });
  }
  // ------------------------------------------------------------------ series V

  /** background_import_then_checkpoint: the refs and marks are written at the checkpoint. */
  async function checkpointTwin(
    input: string,
    check: (dir: string) => void,
    options: { exportMarks?: string } = {},
  ) {
    await interactive(
      async (send, readLine, dir) => {
        send(`${input}checkpoint\nprogress checkpoint\n`);
        for (;;) {
          const line = await readLine();
          if (line === "progress checkpoint" || line === "") break;
        }
        // fast-import is still running: what the checkpoint wrote is there
        check(dir);
      },
      { stdout: true, ...options },
    );
  }

  it('t9300-fast-import.sh: "V: checkpoint helper does not get stuck with extra output"', async () => {
    await checkpointTwin("progress foo\nprogress bar\n", () => undefined);
  });

  it('t9300-fast-import.sh: "V: checkpoint updates refs after reset"', async () => {
    await checkpointTwin("reset refs/heads/V\nfrom refs/heads/U\n", (dir) => {
      expect(gitIn(dir, ["rev-parse", "--verify", "V"]).stdout).toBe(
        gitIn(dir, ["rev-parse", "--verify", "U"]).stdout,
      );
    });
  });

  it('t9300-fast-import.sh: "V: checkpoint updates refs and marks after commit", "V: checkpoint updates refs and marks after commit (no new objects)"', async () => {
    for (const [ref, mark] of [
      ["V", ":1"],
      ["V2", ":2"],
    ] as const) {
      await checkpointTwin(
        `commit refs/heads/${ref}\nmark ${mark}\n${committerNow()}\ndata 0\nfrom refs/heads/U\n`,
        (dir) => {
          const id = gitIn(dir, ["rev-parse", "--verify", ref]).stdout.trim();
          expect(readFileSync(join(dir, "marks.actual"), "latin1")).toBe(`${mark} ${id}\n`);
          expect(gitIn(dir, ["rev-parse", "--verify", `${ref}^`]).stdout).toBe(
            gitIn(dir, ["rev-parse", "--verify", "U"]).stdout,
          );
        },
        { exportMarks: "marks.actual" },
      );
    }
    expect(both("rev-parse", "V2")).toBe(both("rev-parse", "V"));
  });

  it('t9300-fast-import.sh: "V: checkpoint updates tags after tag"', async () => {
    await checkpointTwin(
      `tag Vtag\nfrom refs/heads/V\n${committerNow().replace("committer", "tagger")}\ndata 0\n`,
      (dir) => {
        expect(gitIn(dir, ["show-ref", "-d", "Vtag"]).status).toBe(0);
      },
    );
  });

  // ------------------------------------------------------------------ series X

  it('t9300-fast-import.sh: "X: handling encoding"', async () => {
    const c = testTick();
    await fastImport(
      `commit refs/heads/encoding\n${c}\nencoding iso-8859-7\ndata <<COMMIT\nPi: \xf0\nCOMMIT\n`,
    );
    both("log", "-1", "--format=%B", "encoding");
  });

  /** Runs `body` with the twins switched to two fresh repositories. */
  async function inFreshTwins(name: string, init: string[], body: () => Promise<void>) {
    const saved = [nativeDir, oursDir];
    nativeDir = join(root, `${name}-native`);
    oursDir = join(root, `${name}-ours`);
    for (const dir of [nativeDir, oursDir]) {
      gitOk(root, root, "init", "-q", "-b", "main", ...init, dir);
    }
    try {
      await body();
    } finally {
      [nativeDir, oursDir] = saved as [string, string];
    }
  }

  it('t9300-fast-import.sh: "X: replace ref that becomes useless is removed"', async () => {
    await inFreshTwins("testrepo", [], async () => {
      for (const dir of [nativeDir, oursDir]) {
        const g = (...args: string[]) => {
          const r = gitIn(dir, args);
          if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
          return r.stdout.trim();
        };
        // test_commit test; test_commit msg somename content
        writeFileSync(join(dir, "test.t"), "test\n");
        g("add", "test.t");
        g("commit", "-q", "-m", "test");
        g("tag", "test");
        writeFileSync(join(dir, "somename"), "content\n");
        g("add", "somename");
        g("commit", "-q", "-m", "msg");
        g("tag", "msg");
        g("mv", "somename", "othername");
        const tree = g("write-tree");
        const msg = g("log", "-1", "--format=%B", "HEAD");
        const commit = g("commit-tree", "-p", "HEAD^1", "-m", msg, tree);
        g("replace", "main", commit);
        writeFileSync(join(dir, "othername"), "content\nmore\n");
        g("add", "othername");
        g("commit", "-qm", "more");
      }
      const stream = gitIn(nativeDir, ["fast-export", "--all"]).stdout.replaceAll(
        "othername",
        "somename",
      );
      await fastImport(stream, ["--force"]);
    });
  });

  // ------------------------------------------------------------------ options

  it('t9300-fast-import.sh: "R: supported feature is accepted" (--date-format=now, compared without the time)', async () => {
    await inFreshTwins("date-now", [], async () => {
      const stream =
        "feature date-format=now\ncommit refs/heads/now\ncommitter C O Mitter <committer@example.com> now\ndata 2\nn\n\n";
      const before = Math.floor(Date.now() / 1000);
      const native = gitIn(nativeDir, ["fast-import", "--quiet"], stream);
      const git = await openOurs(oursDir, createNodeGitHostEnvironment({ env: env() }));
      const out = await git
        .fastImport()
        .setInput(stream)
        .setCompatibility(compatibility)
        .callOutput();
      const after = Math.floor(Date.now() / 1000);
      expect(out.exitCode).toBe(native.status);
      expect(out.stderr).toBe(native.stderr);
      const raw = (dir: string) => gitIn(dir, ["cat-file", "commit", "now"]).stdout;
      const when = (text: string) => Number(/> (\d+) [+-]\d{4}\n/.exec(text)?.[1]);
      const shape = (text: string) => text.replace(/> \d+ ([+-]\d{4})\n/g, "> <now> $1\n");
      expect(shape(raw(oursDir))).toBe(shape(raw(nativeDir)));
      for (const dir of [nativeDir, oursDir]) {
        expect(when(raw(dir))).toBeGreaterThanOrEqual(before);
        expect(when(raw(dir))).toBeLessThanOrEqual(after);
      }
    });
  });

  it('t9300-fast-import.sh: "L: verify internal tree sorting" (core.ignorecase=true: paths matched as fspathncmp matches them)', async () => {
    await inFreshTwins("icase", [], async () => {
      both("config", "core.ignorecase", "true");
      await fastImport(`commit refs/heads/icase
${committerNow()}
data 2
i
M 644 inline File
data 2
a
M 644 inline file
data 2
b
M 644 inline Dir/one
data 2
c
M 644 inline dir/two
data 2
d
M 644 inline DIR/ONE
data 2
e
D dir/TWO
C FILE copy
R dIr/OnE renamed
ls "FILE"

`);
      await fastImport(`commit refs/heads/icase
${committerNow()}
data 2
j
from refs/heads/icase^0
M 644 inline COPY
data 2
f
D Renamed
ls "file"

`);
      // git keeps a removed entry until the tree is stored: a case-only rename, or a delete
      // and an add of another spelling in one commit, keeps the stored name
      await fastImport(`commit refs/heads/icase
${committerNow()}
data 2
k
from refs/heads/icase^0
M 644 inline sub/other
data 2
g
M 644 inline sub/third
data 2
h

commit refs/heads/icase
${committerNow()}
data 2
l
D file
M 644 inline FILE
data 2
i
R sub/other sub/Other
R sub/third Sub/THIRD
D copy
ls "File"

commit refs/heads/icase
${committerNow()}
data 2
m
M 644 inline Copy
data 2
j

`);
    });
  });

  it('t9300-fast-import.sh: "A: create pack from stdin" (a SHA-256 repository)', async () => {
    await inFreshTwins("sha256", ["--object-format=sha256"], async () => {
      await fastImport(`blob
mark :1
data 5
blob

commit refs/heads/main
mark :2
${committerNow()}
data <<COMMIT
initial
COMMIT
M 644 :1 file
M 755 inline dir/exec
data 3
ex

tag v1
from :2
${committerNow().replace("committer", "tagger")}
data 3
v1

commit refs/notes/commits
mark :3
${committerNow()}
data 6
notes
N inline :2
data 5
note

commit refs/heads/main
${committerNow()}
data 7
second
from :2
C file copy
ls :2 file
cat-blob :1
get-mark :2
`);
      const id = both("rev-parse", "main").trim();
      expect(id).toHaveLength(64);
      await fastImport(
        `commit refs/heads/other\n${committerNow()}\ndata 2\no\nfrom ${id}\nM 644 ${both("rev-parse", "main:file").trim()} same\n\n`,
      );
    });
  });
  it('t9300-fast-import.sh: "R: feature cat-blob supported", "R: print old blob"', async () => {
    await fastImport("feature cat-blob\n");
    const blob = gitIn(nativeDir, ["hash-object", "-w", "--stdin"], "yes it can\n").stdout.trim();
    gitIn(oursDir, ["hash-object", "-w", "--stdin"], "yes it can\n");
    const r = await fastImport(`cat-blob ${blob}\n`, ["--cat-blob-fd=6"]);
    expect(r.answers).toBe(`${blob} blob 11\nyes it can\n\n`);
    expect(r.stdout).toBe("");
  });

  it('t9300-fast-import.sh: "R: in-stream cat-blob-fd not respected"', async () => {
    const blob = gitIn(nativeDir, ["hash-object", "-w", "--stdin"], "hello\n").stdout.trim();
    gitIn(oursDir, ["hash-object", "-w", "--stdin"], "hello\n");
    const r = await fastImport(`cat-blob ${blob}\n`, ["--cat-blob-fd=3"]);
    expect(r.answers).toBe(`${blob} blob 6\nhello\n\n`);
    expect(r.stdout).toBe("");
    // another tool's option: ignored, the answer stays on stdout
    const s = await fastImport(`option cat-blob-fd=3\ncat-blob ${blob}\n`, ["--cat-blob-fd=3"]);
    expect(s.answers).toBe(`${blob} blob 6\nhello\n\n`);
    const t = await fastImport(`option cat-blob-fd=3\ncat-blob ${blob}\n`);
    expect(t.stdout).toBe(`${blob} blob 6\nhello\n\n`);
    // neither an option nor a feature of fast-import's own
    await fastImport(`option git cat-blob-fd=3\ncat-blob ${blob}\n`, ["--cat-blob-fd=3"]);
    await fastImport(`feature cat-blob-fd=3\ncat-blob ${blob}\n`, ["--cat-blob-fd=3"]);
  });

  it('t9300-fast-import.sh: "R: print mark for new blob", "R: print new blob", "R: print new blob by sha1"', async () => {
    const mark = await fastImport(
      "blob\nmark :1\ndata <<BLOB_END\neffluentish\nBLOB_END\nget-mark :1\n",
      ["--cat-blob-fd=6"],
    );
    expect(mark.answers).toMatch(/^[0-9a-f]{40}\n$/);
    const blob = await fastImport(
      "blob\nmark :1\ndata <<BLOB_END\nyep yep yep\nBLOB_END\ncat-blob :1\n",
      ["--cat-blob-fd=6"],
    );
    expect(blob.answers).toMatch(/^[0-9a-f]{40} blob 12\nyep yep yep\n\n$/);
    const id = gitIn(
      nativeDir,
      ["hash-object", "--stdin"],
      "a new blob named by sha1\n",
    ).stdout.trim();
    const bySha = await fastImport(
      `blob\ndata <<BLOB_END\na new blob named by sha1\nBLOB_END\ncat-blob ${id}\n`,
      ["--cat-blob-fd=6"],
    );
    expect(bySha.answers).toBe(`${id} blob 25\na new blob named by sha1\n\n`);
    // ls and get-mark answers go there too, progress stays on stdout
    const mixed = await fastImport(
      `blob\nmark :7\ndata 3\nhi\n\nprogress one\nget-mark :7\nls ${both("rev-parse", "main^{tree}").trim()} file2\nprogress two\ncat-blob :7\n`,
      ["--cat-blob-fd=4"],
    );
    expect(mixed.stdout).toBe("progress one\nprogress two\n");
  });

  /** setup: big file (t9300's 4^6 copies of the fox line) */
  const big = "the quick brown fox jumps over the lazy dog\n".repeat(4 ** 6);

  it('t9300-fast-import.sh: "setup: big file", "R: print two blobs to stdout"', async () => {
    const blob1 = gitIn(nativeDir, ["hash-object", "--stdin"], big).stdout.trim();
    const blob2 = gitIn(nativeDir, ["hash-object", "--stdin"], "hello\n").stdout.trim();
    const r = await fastImport(
      `blob\nmark :1\ndata <<data_end\n${big}data_end\nblob\nmark :2\ndata <<data_end\nhello\ndata_end\ncat-blob :1\ncat-blob :2\n`,
    );
    expect(r.stdout).toBe(`${blob1} blob ${big.length}\n${big}\n${blob2} blob 6\nhello\n\n`);
  });

  it('t9300-fast-import.sh: "R: copy using cat-file"', async () => {
    const blob = gitIn(nativeDir, ["hash-object", "--stdin"], big).stdout.trim();
    await interactive(async (send, readLine, _dir, readBytes) => {
      send(`feature cat-blob\nblob\nmark :1\ndata <<BLOB\n${big}BLOB\ncat-blob :1\n`);
      const [id, , size] = (await readLine()).split(" ");
      expect(id).toBe(blob);
      const bytes = await readBytes(Number(size));
      expect(bytes).toBe(big);
      expect(await readLine()).toBe("");
      send(`commit refs/heads/copied
${committerNow()}
data <<COMMIT
copy big file as file3
COMMIT
M 644 inline file3
data <<BLOB
${bytes}BLOB
`);
    });
    expect(both("show", "copied:file3")).toBe(big);
  });

  it('t9300-fast-import.sh: "R: print blob mid-commit"', async () => {
    await interactive(async (send, readLine, _dir, readBytes) => {
      send(`feature cat-blob
blob
mark :1
data <<BLOB
A blob from _before_ the commit.
BLOB
commit refs/heads/temporary
${committerNow()}
data <<COMMIT
Empty commit
COMMIT
cat-blob :1
`);
      const [, , size] = (await readLine()).split(" ");
      expect(await readBytes(Number(size))).toBe("A blob from _before_ the commit.\n");
      await readLine();
      send("\n");
    });
  });

  it('t9300-fast-import.sh: "R: print staged blob within commit"', async () => {
    await interactive(async (send, readLine, dir, readBytes) => {
      send(`feature cat-blob
commit refs/heads/within
${committerNow()}
data <<COMMIT
Empty commit
COMMIT
M 644 inline within
data <<BLOB
A blob from _within_ the commit.
BLOB
`);
      const toGet = gitIn(dir, ["hash-object", "--stdin"], "A blob from _within_ the commit.\n");
      send(`cat-blob ${toGet.stdout.trim()}\n`);
      const [, , size] = (await readLine()).split(" ");
      expect(await readBytes(Number(size))).toBe("A blob from _within_ the commit.\n");
      await readLine();
      send("deleteall\n");
    });
  });

  it("pack options on the command line (--max-pack-size, --depth, --big-file-threshold, --active-branches, --export-pack-edges): accepted, the objects and refs native git's", async () => {
    const stream = `blob
mark :1
data ${big.length}
${big}
commit refs/heads/pack-options
${committerNow()}
data <<COMMIT
pack options
COMMIT
M 644 :1 big
M 644 inline small
data 6
small

`;
    // packs are not compared: ours writes loose objects and an empty edges file
    await fastImport(stream, [
      "--max-pack-size=2m",
      "--depth=5",
      "--big-file-threshold=1k",
      "--active-branches=3",
      "--export-pack-edges=pack-edges.list",
    ]);
    expect(existsSync(join(oursDir, "pack-edges.list"))).toBe(true);
    expect(readFileSync(join(oursDir, "pack-edges.list"), "latin1")).toBe("");
    // the warnings of small sizes, as from the stream
    await fastImport("blob\ndata 0\n", ["--max-pack-size=100"]);
    await fastImport("blob\ndata 0\n", ["--max-pack-size=100k"]);
  });

  it('t9300-fast-import.sh: "R: die on invalid option argument"', async () => {
    for (const option of [
      "active-branches=-5",
      "depth=",
      "active-branches=x",
      "active-branches=0x10",
      "depth=5 elephants",
      "depth=9000",
      "depth=010",
      "max-pack-size=abc",
      "max-pack-size=100",
      "max-pack-size=100k",
      "max-pack-size=2m",
      "big-file-threshold=-1",
      "big-file-threshold=1g",
      // past an unsigned long: strtoumax's ERANGE
      "max-pack-size=99999999999999999999999",
      "big-file-threshold=99999999999999999999g",
    ]) {
      await fastImport(`option git ${option}\nblob\ndata 0\n`);
    }
    // fifteen imports in twin repositories
  }, 60_000);

  it('t9301-fast-import-notes.sh: "add notes to $num_commits commits in each of $num_notes_refs refs" (many branches: refs updated in fast-import\'s hash-table order, past --active-branches)', async () => {
    // 40 branches, each already ahead of what the stream writes: every update is refused,
    // and git warns in the order it walks its branch table
    let setup = "";
    let stream = "option git active-branches=2\n";
    for (let i = 0; i < 40; i++) {
      const name = `refs/heads/many/b${i}${"x".repeat(i % 7)}`;
      setup += `commit ${name}\nmark :${i + 1}\n${committerNow()}\ndata 2\na\n\ncommit ${name}\n${committerNow()}\ndata 2\nb\nfrom :${i + 1}\n\n`;
      stream += `commit ${name}\n${committerNow()}\ndata 2\nc\nfrom ${name}^\n\n`;
    }
    await fastImport(setup);
    const r = await fastImport(stream);
    expect(r.stderr.split("\n").filter((l) => /^warning: not updating/i.test(l))).toHaveLength(40);
  });
});

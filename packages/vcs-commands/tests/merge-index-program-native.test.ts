/**
 * `git merge-index` and `git merge-one-file` against native git (builtin/merge-index.c,
 * git-merge-one-file.sh): t6060-merge-index.sh's cases, merge-one-file over every case its
 * `case` statement tells apart (deleted, added, modified on each side, mode changes, links,
 * submodules, binary files), and a custom merge program (a shell script logging its
 * arguments) with and without `-o`/`-q`. Each case copies one fixture twice, runs native git
 * in one copy and ours in the other, and compares the exit status, stdout, stderr, the index
 * (`ls-files -s`) and every worktree file. merge-one-file's temporary files are named at
 * random (`mkstemp`), so their names in conflict markers and messages are compared as
 * `.merge_file_XXXXXX`.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createGitFilesBackend, openGitLinkedWorktrees } from "@statewalker/vcs-store-files";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
  createNodeHookRunner,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Git } from "../src/index.js";
import { snapshot } from "./merge-native-helpers.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { gitAtLeast } from "./native-git-working-copy.js";
import { openOursFromEnvironment } from "./repo-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

let root = "";
let version = "";
let counter = 0;

const env = (): Record<string, string> => ({ ...nativeGitEnv(root), TZ: "UTC" });
const compatibility = (): "2.43" | "2.56" => (gitAtLeast(version, 2, 45) ? "2.56" : "2.43");

interface Outcome {
  status: number;
  stdout: string;
  stderr: string;
}

function run(cwd: string, args: string[], extra: Record<string, string> = {}): Outcome {
  const r = spawnSync("git", args, { cwd, env: { ...env(), ...extra } });
  return {
    status: r.status ?? 1,
    stdout: (r.stdout as Buffer).toString("latin1"),
    stderr: (r.stderr as Buffer).toString("latin1"),
  };
}

/** Runs a setup script (bash, with `blob <text>` storing a blob and printing its id). */
function sh(dir: string, script: string, extra: Record<string, string> = {}): void {
  const prelude = `blob() { printf '%s' "$1" | git hash-object -w --stdin; }\n`;
  const r = spawnSync("bash", ["-c", `set -e\n${prelude}${script}`], {
    cwd: dir,
    env: { ...env(), ...extra },
  });
  if (r.status !== 0) throw new Error(`setup failed: ${r.stderr.toString()}`);
}

async function openOurs(dir: string): Promise<Git> {
  const files = createNodeFilesApi({ rootDir: dir });
  const e = env();
  const environment = createNodeGitHostEnvironment({
    env: e,
    hookRunner: createNodeHookRunner({ env: e, compatibility: compatibility() }),
  });
  const { history } = await createGitFilesBackend({ files, gitDir: ".git", environment });
  const worktrees = await openGitLinkedWorktrees({ files, gitDir: ".git", history, environment });
  return Git.fromWorkingCopy(await worktrees.openCurrent());
}

/** Our command for git's argv (`merge-index ...` or `merge-one-file ...`). */
async function oursOn(git: Git, args: string[]): Promise<Outcome> {
  const [command, ...rest] = args;
  const r =
    command === "merge-index"
      ? await git.mergeIndex().setCompatibility(compatibility()).setArguments(rest).call()
      : await git.mergeOneFile().setArguments(rest).call();
  return { status: r.exitCode, stdout: r.stdout, stderr: r.stderr };
}

const TEMP = /\.merge_file_[A-Za-z0-9]{6}/g;
const untemp = (text: string) => text.replace(TEMP, ".merge_file_XXXXXX");

function state(dir: string, outcome: Outcome) {
  const snap = snapshot(root, dir);
  const files: Record<string, string> = {};
  for (const [name, content] of Object.entries(snap.files)) {
    if (/^[^/]+\/\.git\//.test(name)) continue;
    files[untemp(name)] = untemp(content);
  }
  return {
    outcome: { ...outcome, stdout: untemp(outcome.stdout), stderr: untemp(outcome.stderr) },
    index: snap.index,
    files,
  };
}

/** The fixture twice: native git runs `args` in one copy, ours in the other. */
async function twins(setup: string, args: string[]) {
  const n = counter++;
  const fixture = join(root, `f${n}`);
  mkdirSync(fixture);
  sh(fixture, `git init -q -b main\n${setup}`);
  const native = join(root, `n${n}`);
  const ours = join(root, `o${n}`);
  for (const dir of [native, ours]) execFileSync("cp", ["-a", fixture, dir]);
  const expected = state(native, run(native, args));
  const actual = state(ours, await oursOn(await openOurs(ours), args));
  expect(actual).toEqual(expected);
  return expected;
}

/** Index lines (`<mode> <id> <stage>\t<path>`) given to `update-index --index-info`. */
const stages = (lines: string[]) =>
  `printf '%s\\n' ${lines.map((l) => `"${l}"`).join(" ")} | git update-index --index-info\n`;

const BASE = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n";

describeGit("git merge-index and merge-one-file against native git", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "merge-index-program-native-"));
    version = run(root, ["--version"]).stdout;
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  const diverging = `
printf '${BASE}' >file
git add file
git commit -q -m base
git tag base
sed s/2/two/ <file >tmp && mv tmp file
git commit -q -a -m two
git tag two
git checkout -q -b other HEAD^
sed s/10/ten/ <file >tmp && mv tmp file
git commit -q -a -m ten
git tag ten
git read-tree -i -m base ten two
`;

  it('t6060-merge-index.sh: "git merge-index git-merge-one-file resolves"', async () => {
    const r = await twins(diverging, ["merge-index", "git-merge-one-file", "-a"]);
    expect(r.outcome.status).toBe(0);
    expect(r.files.file).toBe("1\ntwo\n3\n4\n5\n6\n7\n8\n9\nten\n");
  });

  /** t6060's bare repository with its own index, opened through the environment. */
  async function bareTwins(work: boolean, compare = true) {
    const n = counter++;
    const fixture = join(root, `f${n}`);
    mkdirSync(fixture);
    sh(
      fixture,
      `git init -q -b main\n${diverging}git clone -q --bare . bare.git\ncd bare.git\nGIT_INDEX_FILE=$PWD/merge.index git read-tree -i -m base ten two\n${work ? "mkdir work\n" : ""}`,
    );
    const outcomes: Record<string, Outcome> = {};
    for (const side of ["native", "ours"] as const) {
      const dir = join(root, `${side[0]}${n}`);
      execFileSync("cp", ["-a", fixture, dir]);
      const bare = join(dir, "bare.git");
      const vars: Record<string, string> = { GIT_INDEX_FILE: join(bare, "merge.index") };
      if (work) vars.GIT_WORK_TREE = join(bare, "work");
      const args = ["merge-index", "git-merge-one-file", "-a"];
      if (side === "native") outcomes[side] = run(bare, args, vars);
      else {
        const { git } = await openOursFromEnvironment(root, bare, vars);
        outcomes[side] = await oursOn(git, args);
      }
      outcomes[`${side}-index`] = run(bare, ["ls-files", "-s"], vars);
      if (work) {
        outcomes[`${side}-file`] = {
          status: 0,
          stdout: readFileSync(join(bare, "work", "file"), "latin1"),
          stderr: "",
        };
      }
    }
    for (const key of Object.keys(outcomes).filter((k) => compare && k.startsWith("native"))) {
      expect(outcomes[key.replace("native", "ours")]).toEqual(outcomes[key]);
    }
    return outcomes;
  }

  it('t6060-merge-index.sh: "merge-one-file fails without a work tree"', async () => {
    // a deliberate divergence: our bare working copy reads no index, so merge-index refuses
    // before running merge-one-file (git reads $GIT_INDEX_FILE and merge-one-file's
    // cd_to_toplevel fails); both die with exit 128, the index untouched
    const r = await bareTwins(false, false);
    expect(r.native?.status).toBe(128);
    expect(r.native?.stderr).toContain("fatal: merge program failed\n");
    expect(r.ours).toEqual({
      status: 128,
      stdout: "",
      stderr: "fatal: this operation must be run in a work tree\n",
    });
    expect(r["ours-index"]).toEqual(r["native-index"]);
  });

  it('t6060-merge-index.sh: "merge-one-file respects GIT_WORK_TREE"', async () => {
    const r = await bareTwins(true);
    expect(r.native?.status).toBe(0);
    expect(r["native-file"]?.stdout).toBe("1\ntwo\n3\n4\n5\n6\n7\n8\n9\nten\n");
  });

  it('t6060-merge-index.sh: "merge-one-file respects core.worktree"', async () => {
    const n = counter++;
    const fixture = join(root, `f${n}`);
    mkdirSync(fixture);
    sh(fixture, `git init -q -b main\n${diverging}mkdir subdir\ngit clone -q . subdir/child\n`);
    const outcomes: Record<string, Outcome> = {};
    for (const side of ["native", "ours"] as const) {
      const dir = join(root, `${side[0]}${n}`);
      execFileSync("cp", ["-a", fixture, dir]);
      const subdir = join(dir, "subdir");
      const vars = { GIT_DIR: join(subdir, "child", ".git") };
      run(subdir, ["config", "core.worktree", join(subdir, "child")], vars);
      run(subdir, ["read-tree", "-i", "-m", "base", "ten", "two"], vars);
      const args = ["merge-index", "git-merge-one-file", "-a"];
      if (side === "native") outcomes[side] = run(subdir, args, vars);
      else {
        const { git } = await openOursFromEnvironment(root, subdir, vars);
        outcomes[side] = await oursOn(git, args);
      }
      outcomes[`${side}-index`] = run(subdir, ["ls-files", "-s"], vars);
      outcomes[`${side}-file`] = {
        status: 0,
        stdout: readFileSync(join(subdir, "child", "file"), "latin1"),
        stderr: "",
      };
    }
    expect(outcomes.native?.status).toBe(0);
    for (const key of ["", "-index", "-file"]) {
      expect(outcomes[`ours${key}`]).toEqual(outcomes[`native${key}`]);
    }
  });

  describe("merge-one-file's cases", () => {
    const MOF = ["merge-index", "git-merge-one-file", "-a"];
    const MOF_O = ["merge-index", "-o", "git-merge-one-file", "-a"];

    it("deleted in both", async () => {
      await twins(`o=$(blob base)\n${stages(["100644 $o 1\tgone"])}`, MOF);
    });

    it("deleted by them, unchanged ours: removed with its emptied directories", async () => {
      await twins(
        `o=$(blob base)\nmkdir -p d/e && printf base >d/e/f\n${stages(["100644 $o 1\td/e/f", "100644 $o 2\td/e/f"])}`,
        MOF,
      );
    });

    it("deleted by them, unchanged ours: a directory still holding files stays", async () => {
      await twins(
        `o=$(blob base)\nmkdir -p d/e && printf base >d/e/f && printf x >d/keep\n${stages(["100644 $o 1\td/e/f", "100644 $o 2\td/e/f"])}`,
        MOF,
      );
    });

    it("deleted by us, unchanged theirs", async () => {
      await twins(`o=$(blob base)\n${stages(["100644 $o 1\tf", "100644 $o 3\tf"])}`, MOF);
    });

    it("deleted by us, unchanged theirs, with an unrelated file there", async () => {
      await twins(
        `o=$(blob base)\nprintf unrelated >f\n${stages(["100644 $o 1\tf", "100644 $o 3\tf"])}`,
        MOF,
      );
    });

    it("deleted on one side, permissions changed on the other", async () => {
      await twins(
        `o=$(blob base)\nprintf base >f\nchmod +x f\n${stages(["100644 $o 1\tf", "100755 $o 2\tf"])}`,
        MOF,
      );
      await twins(`o=$(blob base)\n${stages(["100644 $o 1\tf", "100755 $o 3\tf"])}`, MOF);
    });

    it("added by us", async () => {
      await twins(`a=$(blob ours)\nprintf ours >f\n${stages(["100644 $a 2\tf"])}`, MOF);
    });

    it("added by them", async () => {
      await twins(`b=$(blob theirs)\n${stages(["100755 $b 3\tsub/f"])}`, MOF);
    });

    it("added by them over an untracked file", async () => {
      await twins(`b=$(blob theirs)\nprintf mine >f\n${stages(["100644 $b 3\tf"])}`, MOF);
    });

    it("added identically in both", async () => {
      await twins(
        `a=$(blob same)\nprintf same >f\n${stages(["100644 $a 2\tf", "100644 $a 3\tf"])}`,
        MOF,
      );
    });

    it("added identically in both, permissions conflicting", async () => {
      await twins(
        `a=$(blob same)\nprintf same >f\n${stages(["100644 $a 2\tf", "100755 $a 3\tf"])}`,
        MOF,
      );
    });

    it("added differently in both (empty blob stored)", async () => {
      await twins(
        `blob '' >/dev/null\na=$(blob 'a\n')\nb=$(blob 'b\n')\nprintf 'a\\n' >f\n${stages(["100644 $a 2\tf", "100644 $b 3\tf"])}`,
        MOF,
      );
    });

    it("added differently in both (no empty blob)", async () => {
      await twins(
        `a=$(blob 'a\n')\nb=$(blob 'b\n')\nprintf 'a\\n' >f\n${stages(["100644 $a 2\tf", "100644 $b 3\tf"])}`,
        MOF,
      );
    });

    const threeWay = (ours: string, theirs: string, modes = ["100644", "100644", "100644"]) =>
      `o=$(blob '${BASE}')\na=$(blob '${ours}')\nb=$(blob '${theirs}')\nprintf '${ours.replace(/\n/g, "\\n")}' >f\n${modes[1] === "100755" ? "chmod +x f\n" : ""}${stages([`${modes[0]} $o 1\tf`, `${modes[1]} $a 2\tf`, `${modes[2]} $b 3\tf`])}`;

    it("modified in both, merging cleanly", async () => {
      await twins(threeWay(BASE.replace("2\n", "two\n"), BASE.replace("10\n", "ten\n")), MOF);
    });

    it("modified in both, conflicting", async () => {
      await twins(threeWay(BASE.replace("5\n", "five\n"), BASE.replace("5\n", "FIVE\n")), MOF);
    });

    it("modified in both, conflicting, merge.conflictStyle=diff3", async () => {
      await twins(
        `git config merge.conflictStyle diff3\n${threeWay(BASE.replace("5\n", "five\n"), BASE.replace("5\n", "FIVE\n"))}`,
        MOF,
      );
    });

    it("modified in both, merging cleanly, permissions conflicting", async () => {
      await twins(
        threeWay(BASE.replace("2\n", "two\n"), BASE.replace("10\n", "ten\n"), [
          "100644",
          "100755",
          "100644",
        ]),
        MOF,
      );
    });

    it("modified in both, conflicting, permissions conflicting", async () => {
      await twins(
        threeWay(BASE.replace("5\n", "five\n"), BASE.replace("5\n", "FIVE\n"), [
          "100644",
          "100644",
          "100755",
        ]),
        MOF,
      );
    });

    it("only the mode changed, the same way on both sides", async () => {
      await twins(threeWay(BASE, BASE, ["100644", "100755", "100755"]), MOF);
    });

    it("binary files modified in both", async () => {
      await twins(
        `o=$(printf 'a\\0b' | git hash-object -w --stdin)\na=$(printf 'a\\0c' | git hash-object -w --stdin)\nb=$(printf 'a\\0d' | git hash-object -w --stdin)\nprintf 'a\\0c' >f\n${stages(["100644 $o 1\tf", "100644 $a 2\tf", "100644 $b 3\tf"])}`,
        MOF,
      );
    });

    it("symbolic links modified in both", async () => {
      await twins(
        `o=$(blob t0)\na=$(blob t1)\nb=$(blob t2)\nln -s t1 f\n${stages(["120000 $o 1\tf", "120000 $a 2\tf", "100644 $b 3\tf"])}`,
        MOF,
      );
    });

    it("submodules modified in both", async () => {
      await twins(
        `git commit -q --allow-empty -m one\no=$(git rev-parse HEAD)\ngit commit -q --allow-empty -m two\na=$(git rev-parse HEAD)\ngit commit -q --allow-empty -m three\nb=$(git rev-parse HEAD)\n${stages(["160000 $o 1\ts", "160000 $a 2\ts", "160000 $b 3\ts"])}`,
        MOF,
      );
    });

    it("modified by us, deleted by them (not handled)", async () => {
      await twins(
        `o=$(blob base)\na=$(blob ours)\nprintf ours >f\n${stages(["100644 $o 1\tf", "100644 $a 2\tf"])}`,
        MOF,
      );
    });

    it("several paths with -o: failures do not stop the others", async () => {
      await twins(
        `o=$(blob base)\na=$(blob ours)\nb=$(blob theirs)\nprintf ours >a\nprintf ours >c\n${stages(
          [
            "100644 $o 1\ta",
            "100644 $a 2\ta",
            "100644 $b 3\tb",
            "100644 $o 1\tc",
            "100644 $a 2\tc",
            "100644 $o 1\td",
          ],
        )}`,
        MOF_O,
      );
    });

    it("merge-one-file run directly", async () => {
      const setup = `o=$(blob '${BASE}')\na=$(blob '${BASE.replace("2\n", "two\n")}')\nb=$(blob '${BASE.replace("10\n", "ten\n")}')\nprintf '%s %s %s' $o $a $b >.ids\n${stages(["100644 $o 1\tf", "100644 $a 2\tf", "100644 $b 3\tf"])}`;
      // the blob ids are the same in every fixture: compute them once
      const ids = spawnSync(
        "bash",
        [
          "-c",
          `for t in '${BASE}' '${BASE.replace("2\n", "two\n")}' '${BASE.replace("10\n", "ten\n")}'; do printf '%s' "$t" | git hash-object --stdin; done`,
        ],
        { env: env() },
      )
        .stdout.toString()
        .trim()
        .split("\n");
      expect(ids).toHaveLength(3);
      await twins(setup, [
        "merge-one-file",
        ids[0] ?? "",
        ids[1] ?? "",
        ids[2] ?? "",
        "f",
        "100644",
        "100644",
        "100644",
      ]);
      await twins(setup, ["merge-one-file", "a", "b"]);
    });
  });

  describe("merge-one-file's `test -f`, arguments and unreadable blobs", () => {
    const MOF = ["merge-index", "git-merge-one-file", "-a"];

    it("a symbolic link deleted by them, unchanged ours, is removed", async () => {
      await twins(
        `o=$(blob target)\nprintf x >target && git add target\nln -s target link\n${stages(["120000 $o 1\tlink", "120000 $o 2\tlink"])}`,
        MOF,
      );
    });

    it("added by them over an untracked symbolic link to a file", async () => {
      await twins(
        `b=$(blob theirs)\nprintf a >a && git add a\nln -s a f\n${stages(["100644 $b 3\tf"])}`,
        MOF,
      );
    });

    it("added by them over a dangling symbolic link", async () => {
      await twins(`b=$(blob theirs)\nln -s nowhere f\n${stages(["100644 $b 3\tf"])}`, MOF);
    });

    it("bad ids and modes given to merge-one-file directly", async () => {
      const id = spawnSync("git", ["hash-object", "--stdin"], { input: "x", env: env() })
        .stdout.toString()
        .trim();
      const setup = "blob x >/dev/null\n";
      await twins(setup, ["merge-one-file", "", "nothex", "", "f", "", "100644", ""]);
      await twins(setup, ["merge-one-file", "", id, "", "f", "", "xyz", ""]);
      await twins(setup, ["merge-one-file", "", id, "", "f", "", "100644junk", ""]);
      await twins(setup, ["merge-one-file", "", id, "", "f", "", "0100644", ""]);
      await twins(setup, ["merge-one-file", "", id.toUpperCase(), "", "f", "", "100644", ""]);
    });

    it("a stage blob the repository lacks", async () => {
      const missing = "1111111111111111111111111111111111111111";
      await twins(
        `o=$(blob '${BASE}')\nb=$(blob '${BASE.replace("10\n", "ten\n")}')\nprintf '${BASE.replace(/\n/g, "\\n")}' >f\n${stages(["100644 $o 1\tf", `100644 $o 2\tf`, "100644 $b 3\tf"])}git update-index --index-info <<EOF\n100644 ${missing} 1\tf\nEOF\n`,
        MOF,
      );
      await twins(`o=$(blob base)\n`, [
        "merge-one-file",
        "",
        missing,
        "4c7f4d3e2b6e3fa1c86bd3b8e7cf6e2b6a43b2c1",
        "g",
        "",
        "100644",
        "100644",
      ]);
    });
  });

  describe("a custom merge program", () => {
    const program = `cat >log.sh <<'EOF'
#!/bin/sh
echo "args: $*" >>merge.log
echo "out $4"
echo "err $4" >&2
case "$4" in fail*) exit 3 ;; esac
exit 0
EOF
chmod +x log.sh
o=$(blob base)
a=$(blob ours)
b=$(blob theirs)
${stages([
  "100644 $o 1\ta",
  "100755 $a 2\ta",
  "100644 $b 3\ta",
  "100644 $o 1\tfail-one",
  "100644 $a 2\tfail-one",
  "100644 $a 2\tfail-two",
  "100644 $b 3\tfail-two",
  "100644 $o 1\tz",
  "100644 $b 3\tz",
])}
printf ok >ok && git add ok
`;

    for (const options of [[], ["-o"], ["-q"], ["-o", "-q"]]) {
      it(`-a ${options.join(" ")}`, async () => {
        await twins(program, ["merge-index", ...options, "./log.sh", "-a"]);
      });
    }

    it("named paths, a merged one, a path not in the index", async () => {
      await twins(program, ["merge-index", "-o", "./log.sh", "z", "ok", "a", "--", "-a", "a"]);
      await twins(program, ["merge-index", "./log.sh", "z", "nope", "a"]);
      await twins(program, ["merge-index", "./log.sh", "zz"]);
    });

    it("options git refuses", async () => {
      await twins(program, ["merge-index", "./log.sh", "-x"]);
      await twins(program, ["merge-index", "-q", "-o", "./log.sh", "-a"]);
      await twins(program, ["merge-index", "./log.sh"]);
      await twins(program, ["merge-index", "-h"]);
    });

    it("a program that cannot start", async () => {
      await twins(program, ["merge-index", "no-such-merge-program", "-a"]);
      await twins(program, ["merge-index", "-o", "-q", "./missing.sh", "a"]);
    });
  });
});

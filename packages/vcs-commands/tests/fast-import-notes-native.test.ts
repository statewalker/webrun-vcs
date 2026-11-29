/**
 * `git fast-import`'s notes (`N`, builtin/fast-import.c's note_change_n and its fanout,
 * do_change_note_fanout) against native git, over t9300-fast-import.sh's series Q and
 * t9301-fast-import-notes.sh. Native git imports each stream into one repository and ours
 * into its twin, step after step: refs, objects, exported marks, stdout, stderr and exit
 * status must agree, and `git notes show` / `git log` with notes read from our twin must
 * print what native git prints.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { marksFilesOf } from "../src/index.js";
import { gitOk, openOurs } from "./merge-native-helpers.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

const ZERO_OID = "0".repeat(40);

let root: string;
let compatibility: "2.43" | "2.56" = "2.56";
let tick = 0;

/** test_tick's committer line */
function committer(): string {
  tick++;
  return `committer C O Mitter <committer@example.com> ${1112911993 + 60 * tick} -0700`;
}

function env(): Record<string, string> {
  return {
    ...nativeGitEnv(root),
    GIT_AUTHOR_NAME: "A U Thor",
    GIT_AUTHOR_EMAIL: "author@example.com",
    GIT_COMMITTER_NAME: "C O Mitter",
    GIT_COMMITTER_EMAIL: "committer@example.com",
  };
}

function gitIn(cwd: string, args: string[], input?: Uint8Array | string, extra = {}) {
  const r = spawnSync("git", args, {
    cwd,
    env: { ...env(), ...extra },
    input,
    encoding: "latin1",
    maxBuffer: 1 << 28,
  });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function repositoryState(dir: string) {
  const refs = gitIn(dir, ["for-each-ref", "--format=%(refname) %(objectname)"]).stdout;
  const objects = gitIn(dir, ["cat-file", "--batch-all-objects", "--batch-check"]).stdout;
  return { refs, objects };
}

/** A pair of repositories native git and ours import into, step by step. */
class Twins {
  readonly native: string;
  readonly ours: string;

  constructor(name: string) {
    this.native = join(root, `${name}-native`);
    this.ours = join(root, `${name}-ours`);
    for (const dir of [this.native, this.ours]) gitOk(root, root, "init", "-q", "-b", "main", dir);
  }

  /** `git fast-import --quiet [--export-marks=marks.out] <args>` in both, compared. */
  async import(stream: string, args: string[] = []) {
    const input = Buffer.from(stream, "latin1");
    const expected = gitIn(
      this.native,
      ["fast-import", "--quiet", "--export-marks=marks.out", ...args],
      input,
    );
    const git = await openOurs(this.ours);
    const cmd = git
      .fastImport()
      .setInput(new Uint8Array(input))
      .setCompatibility(compatibility)
      .setExportMarks("marks.out")
      .setMarksFiles(marksFilesOf(createNodeFilesApi({ rootDir: this.ours })));
    for (const arg of args) {
      if (arg.startsWith("--active-branches=")) continue;
      throw new Error(`unmapped fast-import option ${arg}`);
    }
    const out = await cmd.callOutput();
    expect(Buffer.from(out.stdout).toString("latin1")).toBe(expected.stdout);
    expect(out.stderr).toBe(
      expected.stderr
        .split("\n")
        .filter((l) => !l.startsWith("fast-import: dumping crash report"))
        .join("\n"),
    );
    expect(out.exitCode).toBe(expected.status);
    const ours = repositoryState(this.ours);
    const native = repositoryState(this.native);
    expect(ours.refs).toBe(native.refs);
    expect(ours.objects.split("\n").sort()).toEqual(native.objects.split("\n").sort());
    const marks = (dir: string) =>
      existsSync(join(dir, "marks.out")) ? readFileSync(join(dir, "marks.out"), "latin1") : "";
    expect(marks(this.ours)).toBe(marks(this.native));
    return expected;
  }

  /** `GIT_NOTES_REF=<ref> git log <rev>` natively, and ours with the same notes ref shown. */
  async log(ref: string, rev: string) {
    const expected = gitIn(this.native, ["log", rev], undefined, { GIT_NOTES_REF: ref });
    expect(expected.status).toBe(0);
    const git = await openOurs(this.ours);
    const id = gitOk(root, this.ours, "rev-parse", rev).trim();
    const text = await git
      .log()
      .add(id, rev)
      .callText({ notes: true, notesRefs: [ref] });
    expect(text).toBe(expected.stdout);
    return expected.stdout;
  }

  /** `git notes --ref=<ref> show <object>` natively and ours. */
  async notesShow(ref: string, object: string) {
    const expected = gitIn(this.native, ["notes", `--ref=${ref}`, "show", object]);
    const git = await openOurs(this.ours);
    const result = await git.notes(ref).show().setObject(object).call();
    expect(result.output).toBe(expected.stdout);
    return expected.stdout;
  }

  rev(name: string): string {
    return gitOk(root, this.native, "rev-parse", name).trim();
  }

  lsTree(args: string[]): string[] {
    const n = gitIn(this.native, ["ls-tree", ...args]).stdout;
    expect(gitIn(this.ours, ["ls-tree", ...args]).stdout).toBe(n);
    return n.split("\n").filter(Boolean);
  }
}

/** The lines of a log message (`grep "^    "`), as t9301 compares them */
function messageLines(log: string): string {
  return log
    .split("\n")
    .filter((l) => l.startsWith("    "))
    .map((l) => `${l}\n`)
    .join("");
}

describeGit("git fast-import notes (t9300 series Q)", () => {
  let t: Twins;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "fast-import-notes-"));
    const version = gitOk(root, root, "--version");
    compatibility = /git version 2\.(\d+)/.exec(version)?.[1] === "43" ? "2.43" : "2.56";
    t = new Twins("q");
  });

  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  const note1 = "The first note for the first commit";
  const note2 = "The first note for the second commit";
  const note3 = "The first note for the third commit";
  const note1b = "The second note for the first commit";
  const note1c = "The third note for the first commit";
  const note2b = "The second note for the second commit";

  it('t9300-fast-import.sh: "Q: commit notes", "Q: verify first commit", "Q: verify second commit", "Q: verify third commit", "Q: verify first notes commit", "Q: verify first notes tree", "Q: verify first note for first commit", "Q: verify first note for second commit", "Q: verify first note for third commit", "Q: verify second notes commit", "Q: verify second notes tree", "Q: verify second note for first commit", "Q: verify third notes commit", "Q: verify third notes tree", "Q: verify third note for first commit", "Q: verify fourth notes commit", "Q: verify fourth notes tree", "Q: verify second note for second commit"', async () => {
    const c = committer();
    const stream = `blob
mark :2
data <<EOF
file2
second line of EOF
EOF

commit refs/heads/notes-test
mark :3
${c}
data <<COMMIT
first (:3)
COMMIT

M 644 :2 file2

blob
mark :4
data 4
abcd
commit refs/heads/notes-test
mark :5
${c}
data <<COMMIT
second (:5)
COMMIT

M 644 :4 file4

commit refs/heads/notes-test
mark :6
${c}
data <<COMMIT
third (:6)
COMMIT

M 644 inline file5
data <<EOF
an inline file.
  we should see it later.
EOF

M 755 inline file6
data <<EOF
#!/bin/sh
echo "$@"
EOF

blob
mark :7
data <<EOF
${note1}
EOF

blob
mark :8
data <<EOF
${note2}
EOF

commit refs/notes/foobar
mark :9
${c}
data <<COMMIT
notes (:9)
COMMIT

N :7 :3
N :8 :5
N inline :6
data <<EOF
${note3}
EOF

commit refs/notes/foobar
mark :10
${c}
data <<COMMIT
notes (:10)
COMMIT

N inline :3
data <<EOF
${note1b}
EOF

commit refs/notes/foobar2
mark :11
${c}
data <<COMMIT
notes (:11)
COMMIT

N inline :3
data <<EOF
${note1c}
EOF

commit refs/notes/foobar
mark :12
${c}
data <<COMMIT
notes (:12)
COMMIT

deleteall
N inline :5
data <<EOF
${note2b}
EOF

`;
    await t.import(stream);
    const commit1 = t.rev("notes-test~2");
    const commit2 = t.rev("notes-test^");
    const commit3 = t.rev("notes-test");
    // Q: verify first notes tree, second, third, fourth
    const names = (tree: string) => t.lsTree(["--name-only", tree]).sort();
    expect(names("refs/notes/foobar~2")).toEqual([commit1, commit2, commit3].sort());
    expect(names("refs/notes/foobar^")).toEqual([commit1, commit2, commit3].sort());
    expect(names("refs/notes/foobar2")).toEqual([commit1]);
    expect(names("refs/notes/foobar")).toEqual([commit2]);
    // the notes themselves, through git notes show and git log
    expect(await t.notesShow("refs/notes/foobar2", commit1)).toBe(`${note1c}\n`);
    expect(await t.notesShow("refs/notes/foobar", commit2)).toBe(`${note2b}\n`);
    await t.notesShow("refs/notes/foobar", commit1);
    await t.log("refs/notes/foobar", "notes-test");
    await t.log("refs/notes/foobar2", "notes-test");
  });

  it('t9300-fast-import.sh: "Q: deny note on empty branch"', async () => {
    const stream = `reset refs/heads/Q0

commit refs/heads/note-Q0
${committer()}
data <<COMMIT
Note for an empty branch.
COMMIT

N inline refs/heads/Q0
data <<NOTE
some note
NOTE
`;
    const r = await t.import(stream);
    expect(r.status).toBe(128);
  });

  it('t9300-fast-import.sh: "Q: commit notes" (git\'s deaths in N commands)', async () => {
    const commit = t.rev("notes-test");
    const head = (body: string) =>
      `blob\nmark :1\ndata 2\nx\ncommit refs/notes/bad\n${committer()}\ndata 2\nb\n${body}\n`;
    const cases = [
      `N :1x ${commit}`,
      `N :1 ${commit}x`,
      `N :9 ${commit}`,
      `N 12345 ${commit}`,
      `N ${"1".repeat(40)}x ${commit}`,
      `N ${"1".repeat(40)} ${commit}`,
      `N ${commit} ${commit}`,
      `N :1 :1`,
      `N :1 refs/heads/no-such-branch`,
      `N :1 ${t.rev("notes-test^{tree}")}`,
      `N :1 ${"2".repeat(40)}`,
      `N inline ${commit}\nM 644 :1 x`,
      `N inline ${commit}\ncat-blob :1`,
    ];
    for (const body of cases) await t.import(head(body));
  });

  it('t9300-fast-import.sh: "Q: commit notes" (M, D and N on one notes tree)', async () => {
    const commit1 = t.rev("notes-test~2");
    const commit2 = t.rev("notes-test^");
    const commit3 = t.rev("notes-test");
    const stream = `commit refs/notes/mixed
${committer()}
data 2
m
M 644 inline ${commit1}
data 2
m
M 644 inline ${commit2.slice(0, 2)}/${commit2.slice(2)}
data 2
n
N inline ${commit2}
data 2
o
N ${ZERO_OID} ${commit1}
N ${ZERO_OID} ${commit3}
M 644 inline ${commit3.slice(0, 2)}/${commit3.slice(2, 4)}/${commit3.slice(4)}
data 2
p
D ${commit2.slice(0, 2)}/${commit2.slice(2)}
N inline refs/heads/notes-test
data 2
q

commit refs/notes/mixed
${committer()}
data 2
n
from refs/notes/mixed^0
N inline refs/heads/notes-test~2
data 2
r
N ${ZERO_OID} refs/heads/notes-test

`;
    await t.import(stream);
    t.lsTree(["-r", "refs/notes/mixed~1"]);
    t.lsTree(["-r", "refs/notes/mixed"]);
    await t.log("refs/notes/mixed", "notes-test");
  });
});

describeGit("git fast-import notes (t9301-fast-import-notes.sh)", () => {
  let t: Twins;
  let commit1: string;
  let commit2: string;
  let commit3: string;
  let commit4: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "fast-import-notes-"));
    const version = gitOk(root, root, "--version");
    compatibility = /git version 2\.(\d+)/.exec(version)?.[1] === "43" ? "2.43" : "2.56";
    t = new Twins("t9301");
  });

  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  const notesLog = async (ref: string, rev: string) => messageLines(await t.log(ref, rev));

  it('t9301-fast-import-notes.sh: "set up main branch"', async () => {
    const c = committer();
    await t.import(`commit refs/heads/main
${c}
data <<COMMIT
first commit
COMMIT

M 644 inline foo
data <<EOF
file foo in first commit
EOF

M 755 inline bar
data <<EOF
file bar in first commit
EOF

M 644 inline baz/xyzzy
data <<EOF
file baz/xyzzy in first commit
EOF

commit refs/heads/main
${c}
data <<COMMIT
second commit
COMMIT

M 644 inline foo
data <<EOF
file foo in second commit
EOF

M 755 inline baz/xyzzy
data <<EOF
file baz/xyzzy in second commit
EOF

commit refs/heads/main
${c}
data <<COMMIT
third commit
COMMIT

M 644 inline foo
data <<EOF
file foo in third commit
EOF

commit refs/heads/main
${c}
data <<COMMIT
fourth commit
COMMIT

M 755 inline bar
data <<EOF
file bar in fourth commit
EOF

`);
    commit4 = t.rev("refs/heads/main");
    commit3 = t.rev(`${commit4}^`);
    commit2 = t.rev(`${commit4}~2`);
    commit1 = t.rev(`${commit4}~3`);
  });

  it('t9301-fast-import-notes.sh: "add notes with simple M command"', async () => {
    await t.import(`commit refs/notes/test
${committer()}
data <<COMMIT
first notes commit
COMMIT

M 644 inline ${commit1}
data <<EOF
first note for first commit
EOF

M 755 inline ${commit2}
data <<EOF
first note for second commit
EOF

`);
    expect(await notesLog("refs/notes/test", "main")).toBe(
      "    fourth commit\n    third commit\n    second commit\n    first note for second commit\n    first commit\n    first note for first commit\n",
    );
  });

  it('t9301-fast-import-notes.sh: "add notes with simple N command"', async () => {
    await t.import(`feature notes
commit refs/notes/test
${committer()}
data <<COMMIT
second notes commit
COMMIT

from refs/notes/test^0
N inline ${commit3}
data <<EOF
first note for third commit
EOF

N inline ${commit4}
data <<EOF
first note for fourth commit
EOF

`);
    expect(await notesLog("refs/notes/test", "main")).toBe(
      "    fourth commit\n    first note for fourth commit\n    third commit\n    first note for third commit\n    second commit\n    first note for second commit\n    first commit\n    first note for first commit\n",
    );
  });

  it('t9301-fast-import-notes.sh: "update existing notes with N command"', async () => {
    const notes = [commit1, commit2, commit3, commit4]
      .map(
        (c, i) =>
          `N inline ${c}\ndata <<EOF\nsecond note for ${["first", "second", "third", "fourth"][i]} commit\nEOF\n\n`,
      )
      .join("");
    await t.import(`commit refs/notes/test
${committer()}
data <<COMMIT
third notes commit
COMMIT

from refs/notes/test^0
${notes}`);
    await notesLog("refs/notes/test", "main");
  });

  it('t9301-fast-import-notes.sh: "add concatenation notes with M command"', async () => {
    const split1 = (c: string) => `${c.slice(0, 2)}/${c.slice(2)}`;
    const notes = [commit1, commit2, commit3, commit4]
      .map(
        (c, i) =>
          `N inline ${c}\ndata <<EOF\nthird note for ${["first", "second", "third", "fourth"][i]} commit\nEOF\n\n`,
      )
      .join("");
    await t.import(`commit refs/notes/test
${committer()}
data <<COMMIT
fourth notes commit
COMMIT

from refs/notes/test^0
M 644 inline ${split1(commit3)}
data <<EOF
prefix of note for third commit
EOF

M 644 inline ${split1(commit4)}
data <<EOF
prefix of note for fourth commit
EOF

M 644 inline ${commit4.slice(0, 2)}/${commit4.slice(2, 4)}/${commit4.slice(4)}
data <<EOF
pre-prefix of note for fourth commit
EOF

${notes}`);
    expect(await notesLog("refs/notes/test", "main")).toBe(
      [
        "    fourth commit",
        "    pre-prefix of note for fourth commit",
        "    ",
        "    prefix of note for fourth commit",
        "    ",
        "    third note for fourth commit",
        "    third commit",
        "    prefix of note for third commit",
        "    ",
        "    third note for third commit",
        "    second commit",
        "    third note for second commit",
        "    first commit",
        "    third note for first commit",
        "",
      ].join("\n"),
    );
  });

  it('t9301-fast-import-notes.sh: "verify that deleteall also removes notes"', async () => {
    await t.import(`commit refs/notes/test
${committer()}
data <<COMMIT
fifth notes commit
COMMIT

from refs/notes/test^0
deleteall

`);
    expect(await notesLog("refs/notes/test", "main")).toBe(
      "    fourth commit\n    third commit\n    second commit\n    first commit\n",
    );
  });

  it('t9301-fast-import-notes.sh: "verify that later N commands override earlier M commands"', async () => {
    await t.import(`commit refs/notes/test
${committer()}
data <<COMMIT
sixth notes commit
COMMIT

from refs/notes/test^0
M 644 inline ${commit1}
data <<EOF
third note for first commit
EOF

M 644 inline ${commit3}
data <<EOF
third note for third commit
EOF

N inline ${commit1}
data <<EOF
fourth note for first commit
EOF

N inline ${commit3}
data <<EOF
fourth note for third commit
EOF

`);
    expect(await notesLog("refs/notes/test", "main")).toBe(
      "    fourth commit\n    third commit\n    fourth note for third commit\n    second commit\n    first commit\n    fourth note for first commit\n",
    );
  });

  /** fast_import_commits */
  function fastImportCommits(ref: string, count: number): string {
    let out = "";
    for (let i = 1; i <= count; i++) {
      out += `commit ${ref}\nmark :${i}\n${committer()}\ndata <<COMMIT\ncommit #${i}\nCOMMIT\n\nM 644 inline file\ndata <<EOF\nfile contents in commit #${i}\nEOF\n\n`;
    }
    return out;
  }

  /** fast_import_notes */
  function fastImportNotes(ref: string, count: number, append = ""): string {
    let out = `commit ${ref}\n${committer()}\ndata <<COMMIT\ncommitting ${count} notes\nCOMMIT\n\n`;
    for (let i = 1; i <= count; i++) {
      out += `N inline :${i}\ndata <<EOF\nnote for commit #${i}${append}\nEOF\n\n`;
    }
    return out;
  }

  const numCommits = 400;

  it('t9301-fast-import-notes.sh: "add lots of commits and notes", "verify that lots of notes trigger a fanout scheme"', async () => {
    const input = `${fastImportCommits("refs/heads/many_commits", numCommits)}${fastImportNotes(
      "refs/notes/many_notes",
      numCommits,
    )}commit refs/notes/many_notes
${committer()}
data <<COMMIT
committing some non-notes to the notes tree
COMMIT

M 755 inline foobar/non-note.txt
data <<EOF
This is not a note, but rather a regular file residing in a notes tree
EOF

M 644 inline deadbeef
data <<EOF
Non-note file
EOF

M 644 inline de/adbeef
data <<EOF
Another non-note file
EOF

`;
    await t.import(input);
    let expected = "";
    for (let i = numCommits; i > 0; i--)
      expected += `    commit #${i}\n    note for commit #${i}\n`;
    expect(await notesLog("refs/notes/many_notes", "refs/heads/many_commits")).toBe(expected);
    for (const path of t.lsTree(["--name-only", "refs/notes/many_notes"])) {
      expect(path.length).toBeLessThan(40);
    }
  });

  it('t9301-fast-import-notes.sh: "verify that importing a notes tree respects the fanout scheme", "verify that non-notes are untouched by a fanout change"', async () => {
    // the script's num_commit (sic) is unset: its commit is "#1" and the note goes on mark :1
    const tree = gitOk(
      root,
      t.native,
      "log",
      "--no-walk",
      "--format=%T",
      "refs/notes/many_notes",
    ).trim();
    await t.import(`commit refs/heads/other_commits
${committer()}
data <<COMMIT
commit #1
COMMIT

from refs/heads/many_commits
M 644 inline file
data <<EOF
file contents in commit #1
EOF

commit refs/notes/other_notes
${committer()}
data <<COMMIT
committing one more note on a tree imported from a previous notes tree
COMMIT

M 040000 ${tree}${" "}
N inline :1
data <<EOF
note for commit #1
EOF

`);
    for (const path of t.lsTree(["--name-only", "refs/notes/other_notes"])) {
      expect(path.length).toBeLessThan(40);
    }
    for (const path of ["foobar/non-note.txt", "deadbeef", "de/adbeef"]) {
      expect(gitIn(t.ours, ["cat-file", "-p", `refs/notes/many_notes:${path}`]).stdout).toBe(
        gitIn(t.native, ["cat-file", "-p", `refs/notes/many_notes:${path}`]).stdout,
      );
    }
  });

  it('t9301-fast-import-notes.sh: "change a few existing notes", "verify that changing notes respect existing fanout"', async () => {
    let input = `commit refs/notes/many_notes\n${committer()}\ndata <<COMMIT\nchanging notes for the top three commits\nCOMMIT\nfrom refs/notes/many_notes^0\n`;
    for (let j = 0; j < 3; j++) {
      input += `N inline refs/heads/many_commits~${j}\ndata <<EOF\nchanged note for commit #${numCommits - j}\nEOF\n\n`;
    }
    await t.import(input);
    await notesLog("refs/notes/many_notes", "refs/heads/many_commits");
    for (const path of t.lsTree(["--name-only", "refs/notes/many_notes"])) {
      expect(path.length).toBeLessThan(40);
    }
  });

  it('t9301-fast-import-notes.sh: "remove lots of notes", "verify that removing notes trigger fanout consolidation", "verify that non-notes are untouched by a fanout change"', async () => {
    const remaining = 10;
    let input = `commit refs/notes/many_notes\n${committer()}\ndata <<COMMIT\nremoving all notes but ${remaining}\nCOMMIT\nfrom refs/notes/many_notes^0\n`;
    const ids = gitIn(t.native, [
      "rev-list",
      "-n",
      `${numCommits - remaining}`,
      "refs/heads/many_commits",
    ])
      .stdout.split("\n")
      .filter(Boolean);
    for (const id of ids) input += `N ${ZERO_OID} ${id}\n`;
    await t.import(input);
    await notesLog("refs/notes/many_notes", "refs/heads/many_commits");
    for (const path of t.lsTree(["--name-only", "-r", "refs/notes/many_notes"])) {
      if (["foobar/non-note.txt", "deadbeef", "de/adbeef"].includes(path)) continue;
      expect(path.length).toBe(40);
    }
  });

  it('t9301-fast-import-notes.sh: "add notes to $num_commits commits in each of $num_notes_refs refs"', async () => {
    const numRefs = 10;
    let input = fastImportCommits("refs/heads/more_commits", 16);
    for (let i = 1; i <= numRefs; i++) input += fastImportNotes(`refs/notes/more_notes_${i}`, 16);
    for (let i = 1; i <= numRefs; i++) {
      input += fastImportNotes(`refs/notes/more_notes_${i}`, 8, " (2)");
    }
    await t.import(input, ["--active-branches=5"]);
    let expected = "";
    for (let i = 16; i > 0; i--) {
      expected += `    commit #${i}\n    note for commit #${i}${i <= 8 ? " (2)" : ""}\n`;
    }
    expect(await notesLog("refs/notes/more_notes_1", "refs/heads/more_commits")).toBe(expected);
  });

  it('t9301-fast-import-notes.sh: "verify that removing notes trigger fanout consolidation" (a notes ref loaded from its tree counts its notes)', async () => {
    // 300 notes written by M alone (fanout 0), then one N: the count is taken from the tree
    const ids = gitIn(t.native, ["rev-list", "-n", "300", "refs/heads/many_commits"])
      .stdout.split("\n")
      .filter(Boolean);
    let input = `blob\nmark :1\ndata 2\nm\ncommit refs/notes/flat\n${committer()}\ndata 2\nf\n`;
    for (const id of ids) input += `M 644 :1 ${id}\n`;
    input += `\ncommit refs/notes/flat\n${committer()}\ndata 2\ng\nfrom refs/notes/flat^0\nN :1 ${t.rev("refs/heads/main")}\n\n`;
    await t.import(input);
    t.lsTree(["refs/notes/flat~1"]);
    t.lsTree(["refs/notes/flat"]);
  });

  it("re-fan skips a note moved into a dead tree slot (fast-import.c's tree_content_remove tombstones, statewalker/webrun-vcs#632)", async () => {
    // P's own path at fanout 1 is written by M, so the first N counts it with P's note; c2
    // deletes it (a tombstone at pp's index, revived by the re-fan's move of P, which git
    // never visits); c3's count decides whether it re-fans
    const ids = gitIn(t.native, ["rev-list", "-n", "256", "refs/heads/many_commits"])
      .stdout.split("\n")
      .filter(Boolean);
    const [p, ...rest] = ids;
    const others = rest.slice(0, 253);
    const [q, r] = rest.slice(253);
    const pDir = `${p.slice(0, 2)}/${p.slice(2)}`;
    let input = `commit refs/notes/x\n${committer()}\ndata 3\nc1\nM 100644 inline ${pDir}\ndata 2\nf\n`;
    for (const id of [p, ...others]) input += `N inline ${id}\ndata 2\nn\n`;
    input += `\ncommit refs/notes/x\n${committer()}\ndata 3\nc2\nD ${pDir}\nN inline ${q}\ndata 2\nq\n\n`;
    input += `commit refs/notes/x\n${committer()}\ndata 3\nc3\nN inline ${r}\ndata 2\nr\n\n`;
    await t.import(input);
    for (const rev of ["refs/notes/x~2", "refs/notes/x~1", "refs/notes/x"]) {
      t.lsTree(["-r", "-t", rev]);
    }
  });
});

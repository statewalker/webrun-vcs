/**
 * `git fast-export` and `git fast-import` against native git (builtin/fast-export.c,
 * builtin/fast-import.c), over t9350-fast-export.sh's history and t9300-fast-import.sh's
 * streams: an export's stdout must be native git's byte for byte (and its exit status and
 * stderr equal); an import, run by native git in one copy of a repository and by ours in
 * another, must leave the same refs and objects, print the same stdout, and die with the
 * same `fatal:` line.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type FastExportCommand,
  type FastImportCommand,
  type FastMarksFiles,
  marksFilesOf,
} from "../src/index.js";
import { gitOk, openOurs, put } from "./merge-native-helpers.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

let root: string;
let repo: string;
let tick = 0;
let compatibility: "2.43" | "2.56" = "2.56";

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
    GIT_EDITOR: "true",
  };
}

/** test_tick, then git */
function g(cwd: string, ...args: string[]): string {
  tick++;
  return execFileSync("git", args, { cwd, env: env(), encoding: "latin1" });
}

function gitIn(cwd: string, args: string[], input?: Uint8Array | string) {
  const r = spawnSync("git", args, { cwd, env: env(), input, encoding: "latin1" });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** Marks files relative to `dir`, as git opens them from its current directory. */
function marksFiles(dir: string): FastMarksFiles {
  return marksFilesOf(createNodeFilesApi({ rootDir: dir }));
}

/** `git fast-export <args>` mapped onto the command (the options t9350 uses). */
function exportArgs(cmd: FastExportCommand, args: string[]): FastExportCommand {
  for (const arg of args) {
    const [opt, value] = arg.includes("=")
      ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]
      : [arg, ""];
    if (opt === "--signed-tags") cmd.setSignedTags(value as "strip");
    else if (opt === "--signed-commits") cmd.setSignedCommits(value as "strip");
    else if (opt === "--tag-of-filtered-object") cmd.setTagOfFilteredObject(value as "drop");
    else if (opt === "--reencode") cmd.setReencode(value as "yes");
    else if (opt === "--export-marks") cmd.setExportMarks(value);
    else if (opt === "--import-marks") cmd.setImportMarks(value);
    else if (opt === "--import-marks-if-exists") cmd.setImportMarks(value, { ifExists: true });
    else if (opt === "--fake-missing-tagger") cmd.setFakeMissingTagger(true);
    else if (opt === "--full-tree") cmd.setFullTree(true);
    else if (opt === "--use-done-feature") cmd.setUseDoneFeature(true);
    else if (opt === "--no-data") cmd.setNoData(true);
    else if (opt === "--refspec") cmd.addRefspec(value);
    else if (opt === "--reference-excluded-parents") cmd.setReferenceExcludedParents(true);
    else if (opt === "--show-original-ids") cmd.setShowOriginalIds(true);
    else if (opt === "--mark-tags") cmd.setMarkTags(true);
    else if (opt === "--progress") cmd.setProgressEvery(Number(value));
    else if (opt === "--find-copies-harder") cmd.setFindCopiesHarder(true);
    else if (opt === "--anonymize") cmd.setAnonymize(true);
    else if (opt === "--anonymize-map") cmd.addAnonymizeMap(value);
    else if (/^-M/.test(arg)) cmd.setFindRenames(arg.slice(2) || true);
    else if (/^-C/.test(arg)) cmd.setFindCopies(arg.slice(2) || true);
    else cmd.addArgument(arg);
  }
  return cmd;
}

function importArgs(cmd: FastImportCommand, args: string[]): FastImportCommand {
  for (const arg of args) {
    const [opt, value] = arg.includes("=")
      ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]
      : [arg, ""];
    if (opt === "--quiet") continue;
    if (opt === "--force") cmd.setForce(true);
    else if (opt === "--done") cmd.setDone(true);
    else if (opt === "--date-format") cmd.setDateFormat(value as "raw");
    else if (opt === "--export-marks") cmd.setExportMarks(value);
    else if (opt === "--import-marks") cmd.setImportMarks(value);
    else if (opt === "--import-marks-if-exists") cmd.setImportMarks(value, { ifExists: true });
    else if (opt === "--allow-unsafe-features") cmd.setAllowUnsafeFeatures(true);
    else if (opt === "--signed-tags") cmd.setSignedTags(value as "strip");
    else if (opt === "--signed-commits") cmd.setSignedCommits(value as "strip");
    else throw new Error(`unmapped fast-import option ${arg}`);
  }
  return cmd;
}

/** git's stderr without fast-import's crash report line */
function stderrLines(text: string): string {
  return text
    .split("\n")
    .filter((l) => !l.startsWith("fast-import: dumping crash report"))
    .join("\n");
}

async function oursExport(dir: string, args: string[], marksDir = dir) {
  const git = await openOurs(dir);
  const cmd = exportArgs(git.fastExport(), args)
    .setCompatibility(compatibility)
    .setMarksFiles(marksFiles(marksDir));
  const out = await cmd.callOutput();
  return {
    status: out.exitCode,
    stdout: Buffer.from(out.stdout).toString("latin1"),
    stderr: out.stderr,
  };
}

/** Runs `git fast-export <args>` natively and ours in `dir`; both must agree. */
async function exportTwin(args: string[], dir = repo) {
  const expected = gitIn(dir, ["fast-export", ...args]);
  const marksFile = args.find((a) => a.startsWith("--export-marks="))?.slice(15);
  const nativeMarks =
    marksFile && existsSync(join(dir, marksFile))
      ? readFileSync(join(dir, marksFile), "latin1")
      : undefined;
  if (marksFile) rmSync(join(dir, marksFile), { force: true });
  const actual = await oursExport(dir, args);
  const ourMarks =
    marksFile && existsSync(join(dir, marksFile))
      ? readFileSync(join(dir, marksFile), "latin1")
      : undefined;
  expect(actual.stdout).toBe(expected.stdout);
  expect(actual.status).toBe(expected.status);
  // a usage error: git's usage line, not its option list
  if (expected.status === 129) {
    expect(actual.stderr.split("\n")[0]).toBe(expected.stderr.split("\n")[0]);
  } else expect(actual.stderr).toBe(expected.stderr);
  expect(ourMarks).toBe(nativeMarks);
  return expected;
}

/** Every ref (HEAD included) and every object of a repository, as native git lists them. */
function repositoryState(dir: string) {
  const refs = gitIn(dir, ["for-each-ref", "--format=%(refname) %(objectname)"]).stdout;
  const objects = gitIn(dir, ["cat-file", "--batch-all-objects", "--batch-check"]).stdout;
  return { refs, objects: objects.split("\n").sort().join("\n") };
}

/** Copies `base` twice, imports `stream` natively into one and with ours into the other. */
async function importTwin(
  base: string,
  stream: string | Uint8Array,
  args: string[] = [],
  options: { files?: string[] } = {},
) {
  const id = `imp-${Math.random().toString(36).slice(2, 8)}`;
  const nativeDir = join(root, `${id}-native`);
  const oursDir = join(root, `${id}-ours`);
  execFileSync("cp", ["-a", base, nativeDir]);
  execFileSync("cp", ["-a", base, oursDir]);
  const input = typeof stream === "string" ? Buffer.from(stream, "latin1") : stream;
  const expected = gitIn(nativeDir, ["fast-import", "--quiet", ...args], input);
  const git = await openOurs(oursDir);
  const cmd = importArgs(git.fastImport(), args)
    .setInput(new Uint8Array(input))
    .setCompatibility(compatibility)
    .setMarksFiles(marksFiles(oursDir));
  const out = await cmd.callOutput();
  expect(Buffer.from(out.stdout).toString("latin1")).toBe(expected.stdout);
  expect(out.exitCode).toBe(expected.status);
  expect(out.stderr).toBe(stderrLines(expected.stderr));
  expect(repositoryState(oursDir)).toEqual(repositoryState(nativeDir));
  for (const f of options.files ?? []) {
    const a = existsSync(join(oursDir, f)) ? readFileSync(join(oursDir, f), "latin1") : undefined;
    const b = existsSync(join(nativeDir, f))
      ? readFileSync(join(nativeDir, f), "latin1")
      : undefined;
    expect(a).toBe(b);
  }
  return { expected, nativeDir, oursDir };
}

function emptyRepo(name: string): string {
  const dir = join(root, name);
  gitOk(root, root, "init", "-q", "-b", "main", dir);
  return dir;
}

describeGit("git fast-export against native git", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "fast-export-native-"));
    const version = gitOk(root, root, "--version");
    compatibility = /git version 2\.(\d+)/.exec(version)?.[1] === "43" ? "2.43" : "2.56";
    repo = join(root, "repo");
    gitOk(root, root, "init", "-q", "-b", "main", repo);
    // t9350's setup
    put(repo, "file0", "break it\n");
    g(repo, "add", "file0");
    put(repo, "file", "Wohlauf\n");
    g(repo, "add", "file");
    g(repo, "commit", "-q", "-m", "initial");
    put(repo, "file", "die Luft\n");
    put(repo, "file2", "geht frisch\n");
    g(repo, "add", "file", "file2");
    g(repo, "commit", "-q", "-m", "second");
    put(repo, "file2", "und\n");
    g(repo, "commit", "-q", "-m", "third", "file2");
    g(repo, "tag", "rein");
    g(repo, "checkout", "-q", "-b", "wer", "HEAD^");
    put(repo, "file2", "lange\n");
    g(repo, "commit", "-q", "-m", "sitzt", "file2");
    g(repo, "tag", "-a", "-m", "valentin", "muss");
    g(repo, "merge", "-q", "-s", "ours", "main");
  });

  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  it('t9350-fast-export.sh: "fast-export | fast-import"', async () => {
    const { stdout } = await exportTwin(["--all"]);
    await importTwin(emptyRepo("new"), stdout);
  });

  it('t9350-fast-export.sh: "fast-export ^muss^{commit} muss"', async () => {
    await exportTwin(["--tag-of-filtered-object=rewrite", "^muss^{commit}", "muss"]);
  });

  it('t9350-fast-export.sh: "fast-export --mark-tags ^muss^{commit} muss"', async () => {
    await exportTwin(["--mark-tags", "--tag-of-filtered-object=rewrite", "^muss^{commit}", "muss"]);
  });

  it('t9350-fast-export.sh: "fast-export main~2..main"', async () => {
    await exportTwin(["main~2..main"]);
  });

  it('t9350-fast-export.sh: "fast-export --reference-excluded-parents main~2..main"', async () => {
    await exportTwin(["--reference-excluded-parents", "main~2..main"]);
  });

  it('t9350-fast-export.sh: "fast-export --show-original-ids"', async () => {
    await exportTwin(["--show-original-ids", "main"]);
    await exportTwin(["--show-original-ids", "main", "muss"]);
  });

  it('t9350-fast-export.sh: "import/export-marks"', async () => {
    await exportTwin(["--export-marks=tmp-marks", "HEAD"]);
    gitIn(repo, ["fast-export", "--export-marks=tmp-marks", "HEAD"]);
    await exportTwin(["--import-marks=tmp-marks", "--export-marks=tmp-marks2", "HEAD"]);
    await exportTwin(["--import-marks=tmp-marks", "HEAD"]);
    await exportTwin([
      "--import-marks-if-exists=no-such-marks",
      "--export-marks=tmp-marks3",
      "main",
    ]);
  });

  it('t9350-fast-export.sh: "fast-export | fast-import when main is tagged"', async () => {
    g(repo, "tag", "-m", "msg", "last");
    await exportTwin(["-C", "-C", "--signed-tags=strip", "--all"].filter((a) => a !== "-C"));
    g(repo, "tag", "-d", "last");
  });

  it('t9350-fast-export.sh: "signed-tags=abort", "signed-tags=verbatim", "signed-tags=warn", "signed-tags=strip", "signed-tags=warn-strip"', async () => {
    const head = gitOk(root, repo, "rev-parse", "HEAD").trim();
    const signed = `object ${head}\ntype commit\ntag sign-your-name\ntagger C O Mitter <committer@example.com> 1112911993 -0700\n\nA message for a sign\n-----BEGIN PGP SIGNATURE-----\nVersion: GnuPG v1.4.5 (GNU/Linux)\n\nfakedsignaturefakedsignaturefakedsignaturefakedsignaturfakedsign\naturefakedsignaturefake=\n=/59v\n-----END PGP SIGNATURE-----\n`;
    const id = gitIn(repo, ["mktag"], signed).stdout.trim();
    g(repo, "update-ref", "refs/tags/sign-your-name", id);
    // git 2.43 knows no `warn-verbatim` (its `warn` is that mode)
    const modes = ["abort", "verbatim", "warn", "strip", "warn-strip"];
    if (compatibility !== "2.43") modes.push("warn-verbatim");
    for (const mode of modes) {
      await exportTwin([`--signed-tags=${mode}`, "sign-your-name"]);
    }
    g(repo, "update-ref", "-d", "refs/tags/sign-your-name");
  });

  it('t9350-fast-export.sh: "signed-commits default is same as strip", "signed-commits=abort", "signed-commits=verbatim", "signed-commits=warn-verbatim", "signed-commits=strip", "signed-commits=warn-strip"', async () => {
    const dir = join(root, "signed");
    execFileSync("cp", ["-a", repo, dir]);
    const head = gitOk(root, dir, "rev-parse", "HEAD").trim();
    const tree = gitOk(root, dir, "rev-parse", "HEAD^{tree}").trim();
    const signed = `tree ${tree}\nparent ${head}\nauthor A U Thor <author@example.com> 1112912473 -0700\ncommitter C O Mitter <committer@example.com> 1112912473 -0700\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n fakedsignature\n -----END PGP SIGNATURE-----\n\nsigned commit\n`;
    const id = gitIn(dir, ["hash-object", "-t", "commit", "-w", "--stdin"], signed).stdout.trim();
    g(dir, "update-ref", "refs/heads/signed", id);
    const { stdout } = await exportTwin(["signed~1..signed"], dir);
    // the signature modes are git 2.50+ (2.43 strips signatures without an option)
    if (compatibility === "2.43") {
      await importTwin(dir, stdout.replace(/refs\/heads\/signed/g, "refs/heads/copy"));
      return;
    }
    for (const mode of ["abort", "verbatim", "warn-verbatim", "strip", "warn-strip"]) {
      await exportTwin([`--signed-commits=${mode}`, "signed~1..signed"], dir);
    }
    const verbatim = gitIn(dir, [
      "fast-export",
      "--signed-commits=verbatim",
      "--reference-excluded-parents",
      "signed~1..signed",
    ]).stdout;
    const copy = verbatim.replace(/refs\/heads\/signed/g, "refs/heads/copy");
    for (const mode of [
      [],
      ["--signed-commits=strip"],
      ["--signed-commits=warn-strip"],
      ["--signed-commits=abort"],
      ["--signed-commits=warn-verbatim"],
    ]) {
      await importTwin(dir, copy, mode);
    }
  });

  it('t9350-fast-export.sh: "fast-export | fast-import" (ours both ways)', async () => {
    const git = await openOurs(repo);
    const out = await git
      .fastExport()
      .addArgument("--all")
      .setCompatibility(compatibility)
      .callOutput();
    const target = emptyRepo("ours-both");
    const ours = await openOurs(target);
    const r = await ours
      .fastImport()
      .setInput(out.stdout)
      .setCompatibility(compatibility)
      .callOutput();
    expect(r.exitCode).toBe(0);
    const refs = (d: string) =>
      gitIn(d, ["for-each-ref", "--format=%(refname) %(objectname)"]).stdout;
    expect(refs(target)).toBe(refs(repo));
  });

  it('t9350-fast-export.sh: "fast-export | fast-import" (Web Streams)', async () => {
    const git = await openOurs(repo);
    const pipe = new TransformStream<Uint8Array, Uint8Array>();
    const target = emptyRepo("streams");
    const ours = await openOurs(target);
    const exporting = git
      .fastExport()
      .addArgument("--all")
      .setCompatibility(compatibility)
      .setOutput(pipe.writable)
      .call()
      .then(async (r) => {
        await pipe.writable.close();
        return r;
      });
    const importing = ours
      .fastImport()
      .setInput(pipe.readable)
      .setCompatibility(compatibility)
      .call();
    const [exported, imported] = await Promise.all([exporting, importing]);
    expect(exported.exitCode).toBe(0);
    expect(imported.exitCode).toBe(0);
    const refs = (d: string) =>
      gitIn(d, ["for-each-ref", "--format=%(refname) %(objectname)"]).stdout;
    expect(refs(target)).toBe(refs(repo));
  });

  it('t9300-fast-import.sh: "R: print blob mid-commit" (a frontend waiting for the answer on an open stream)', async () => {
    const target = emptyRepo("interactive");
    const ours = await openOurs(target);
    const input = new TransformStream<Uint8Array, Uint8Array>();
    const output = new TransformStream<Uint8Array, Uint8Array>();
    const enc = new TextEncoder();
    const writer = input.writable.getWriter();
    const reader = output.readable.getReader();
    let received = "";
    const drained = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        received += new TextDecoder().decode(value);
      }
    })();
    const run = ours.fastImport().setInput(input.readable).setOutput(output.writable).call();
    // a frontend that waits for each answer before it writes on
    await writer.write(enc.encode("blob\nmark :1\ndata 3\nhi\n\ncat-blob :1\n"));
    while (!/^[0-9a-f]{40} blob 3\nhi\n\n$/.test(received)) {
      await new Promise((r) => setTimeout(r, 5));
    }
    await writer.write(
      enc.encode(
        `commit refs/heads/main\n${"committer C O Mitter <committer@example.com> 1112912473 -0700"}\ndata 2\nx\nM 644 :1 hi\n\n`,
      ),
    );
    await writer.close();
    expect((await run).exitCode).toBe(0);
    await output.writable.close();
    await drained;
    expect(gitIn(target, ["cat-file", "-p", "main:hi"]).stdout).toBe("hi\n");
  });

  it("setCatBlobOutput: a locked answers stream fails the call and leaves the input stream unlocked", async () => {
    const target = emptyRepo("locked-answers");
    const ours = await openOurs(target);
    const input = new TransformStream<Uint8Array, Uint8Array>();
    const answers = new TransformStream<Uint8Array, Uint8Array>();
    const held = answers.writable.getWriter();
    await expect(
      ours.fastImport().setInput(input.readable).setCatBlobOutput(answers.writable).call(),
    ).rejects.toThrow(TypeError);
    expect(input.readable.locked).toBe(false);
    held.releaseLock();
  });

  it('t9350-fast-export.sh: "cope with tagger-less tags"', async () => {
    const head = gitOk(root, repo, "rev-parse", "HEAD").trim();
    const id = gitIn(
      repo,
      ["mktag", "--no-strict"],
      `object ${head}\ntype commit\ntag tagger-less\n\nno tagger\n`,
    ).stdout.trim();
    g(repo, "update-ref", "refs/tags/tagger-less", id);
    await exportTwin(["tagger-less"]);
    await exportTwin(["--fake-missing-tagger", "tagger-less"]);
    g(repo, "update-ref", "-d", "refs/tags/tagger-less");
  });

  it('t9350-fast-export.sh: "tree_tag", "tree_tag-obj", "tag-obj_tag", "tag-obj_tag-obj", "handling tags of blobs", "handling nested tags"', async () => {
    const dir = join(root, "tags");
    execFileSync("cp", ["-a", repo, dir]);
    const tree = gitOk(root, dir, "rev-parse", "HEAD^{tree}").trim();
    g(dir, "tag", "-a", "-m", "tagging a tree", "tree_tag-obj", tree);
    g(dir, "tag", "-a", "-m", "tagging a tag", "tag-obj_tag-obj", "muss");
    g(dir, "tag", "tree_tag", tree);
    g(dir, "tag", "tag-obj_tag", "muss");
    await exportTwin(["tree_tag"], dir);
    await exportTwin(["tree_tag-obj"], dir);
    await exportTwin(["tag-obj_tag"], dir);
    await exportTwin(["tag-obj_tag-obj"], dir);
    await exportTwin(["--mark-tags", "tag-obj_tag-obj"], dir);
    const blob = gitIn(dir, ["hash-object", "-w", "--stdin"], "die Luft\n").stdout.trim();
    g(dir, "tag", "-a", "-m", "Tag of a blob", "blobtag", blob);
    await exportTwin(["blobtag"], dir);
    // handling nested tags
    g(dir, "tag", "-m", "nested", "nested", "tag-obj_tag-obj");
    await exportTwin(["--mark-tags", "nested"], dir);
    await exportTwin(["--mark-tags", "--all"], dir);
  });

  it('t9350-fast-export.sh: "use refspec", "delete refspec", "delete ref because entire history excluded"', async () => {
    await exportTwin(
      ["--refspec", "refs/heads/main:refs/heads/foobar", "main"].flatMap((a) =>
        a === "--refspec" ? [] : [a.startsWith("refs/") ? `--refspec=${a}` : a],
      ),
    );
    await exportTwin(["--refspec=:refs/heads/to-delete"]);
    await exportTwin(["main", "^main"]);
    await exportTwin(["--reference-excluded-parents", "main", "^main"]);
  });

  it('t9350-fast-export.sh: "full-tree re-shows unmodified files"', async () => {
    await exportTwin(["--full-tree", "main"]);
    await exportTwin(["--no-data", "--use-done-feature", "--progress=2", "wer"]);
  });

  it("takes setup_revisions' walk options as native git applies them (statewalker/webrun-vcs#643)", async () => {
    for (const args of [
      ["--simplify-by-decoration", "main", "wer"],
      ["--simplify-by-decoration", "--all"],
      ["--dense", "main"],
      ["--sparse", "main", "wer"],
      ["--show-pulls", "wer"],
      ["--author=Thor", "--all"],
      ["--author", "nobody", "--all"],
      ["--grep=sitzt", "--all"],
      ["--grep", "i", "wer"],
      ["--committer=Mitter", "main"],
      ["--grep=e", "--grep=s", "--all-match", "--all"],
      ["--grep=e", "--grep=s", "--all"],
      ["--invert-grep", "--grep=sitzt", "--all"],
      ["-i", "--grep=SITZT", "--all"],
      ["--regexp-ignore-case", "--author=thor", "wer"],
      ["-E", "--grep=s(i|e)", "--all"],
      ["-F", "--grep=s.", "--all"],
      ["--basic-regexp", "--grep=th.rd", "--all"],
      ["--cherry-pick", "main...wer"],
      ["--left-only", "main...wer"],
      ["--right-only", "main...wer"],
      ["--cherry-mark", "main...wer"],
      ["--cherry", "main...wer"],
      ["--merges", "--all"],
      ["--min-parents=2", "--all"],
      ["--max-parents=0", "--all"],
      ["--max-parents=1", "wer"],
      ["--merges", "--no-min-parents", "--all"],
      ["--no-merges", "--no-max-parents", "wer"],
      ["--min-parents=1", "--max-parents=1", "--all"],
      ["--min-parents=x", "--all"],
      ["--max-count=-1", "main"],
      ["-1", "--max-count=-1", "wer"],
      ["-n", "-2", "main"],
      ["--max-parents=1x", "wer"],
      ["--remove-empty", "main"],
      ["--do-walk", "main"],
      ["--no-walk", "--do-walk", "rein", "muss"],
    ]) {
      await exportTwin(args);
    }
  });

  it("refuses the walk options it cannot apply yet as not supported, never with git's usage", async () => {
    for (const [args, option] of [
      [["--reflog", "main"], "--reflog"],
      [["--no-walk", "main", "wer"], "--no-walk"],
      [["--no-walk=unsorted", "main"], "--no-walk"],
      [["--remove-empty", "main", "--", "file"], "--remove-empty"],
      [["--objects", "main"], "--objects"],
      [["-p", "main"], "-p"],
      [["--relative=sub", "main"], "--relative"],
      [["--no-renames", "main"], "--no-renames"],
      [["-m", "main"], "-m"],
      [["--cc", "main"], "--cc"],
      [["--diff-merges=off", "main"], "--diff-merges"],
    ] as const) {
      // native git takes each of them
      expect(gitIn(repo, ["fast-export", ...args]).status).toBe(0);
      const actual = await oursExport(repo, [...args]);
      expect(actual.status, args.join(" ")).toBe(128);
      expect(actual.stdout).toBe("");
      expect(actual.stderr).toBe(
        `fatal: fast-export option '${option}' is not supported by webrun-vcs\n`,
      );
    }
    // options setup_revisions does not take stay git's usage error
    for (const args of [
      ["--use-bitmap-index", "main"],
      ["--bogus", "main"],
      ["--no-tags", "main"],
      ["--no-reflog", "main"],
      ["--no-topo-order", "main"],
    ])
      await exportTwin(args);
  });

  it("reads revisions from --stdin as setup_revisions does", async () => {
    for (const [args, input] of [
      [["--stdin"], "main\n^rein\n"],
      [["--stdin", "wer"], "--not\nmain\n"],
      [["--stdin"], ""],
      [["--all", "--stdin"], "^muss\n"],
    ] as const) {
      const expected = gitIn(repo, ["fast-export", ...args], input);
      const git = await openOurs(repo);
      const out = await exportArgs(git.fastExport(), [...args])
        .setCompatibility(compatibility)
        .setStdin(input)
        .callOutput();
      expect(Buffer.from(out.stdout).toString("latin1")).toBe(expected.stdout);
      expect(out.stderr).toBe(expected.stderr);
      expect(out.exitCode).toBe(expected.status);
    }
  });

  it('t9350-fast-export.sh: "avoid uninteresting refs", "refs are updated even if no commits need to be exported"', async () => {
    gitIn(repo, ["fast-export", "--export-marks=tmp-marks-u", "main"]);
    await exportTwin(["--import-marks=tmp-marks-u", "main", "wer"]);
    await exportTwin(["--import-marks=tmp-marks-u", "main"]);
  });

  it('t9350-fast-export.sh: "reencoding iso-8859-7", "aborting on iso-8859-7", "preserving iso-8859-7"', async () => {
    const dir = join(root, "i18n");
    execFileSync("cp", ["-a", repo, dir]);
    g(dir, "config", "i18n.commitencoding", "iso-8859-7");
    put(dir, "file", "rosten\n");
    put(dir, "msg", Buffer.from("Pi \xf0 in iso-8859-7\n", "latin1"));
    g(dir, "commit", "-q", "-F", "msg", "file");
    await exportTwin(["--reencode=yes", "wer^..wer"], dir);
    await exportTwin(["--reencode=abort", "wer^..wer"], dir);
    await exportTwin(["--reencode=no", "wer^..wer"], dir);
  });

  it('t9350-fast-export.sh: "directory becomes symlink", "fast-export quotes pathnames"', async () => {
    const dir = join(root, "paths");
    gitOk(root, root, "init", "-q", "-b", "main", dir);
    put(dir, "foo/world", "hello\n");
    put(dir, "bar/world", "bye\n");
    put(dir, "path with spaces", "a\n");
    put(dir, 'path with "quote"', "b\n");
    put(dir, "path with\nnewline", "c\n");
    put(dir, "café", "d\n");
    g(dir, "add", ".");
    g(dir, "commit", "-q", "-m", "paths");
    g(dir, "rm", "-q", "-r", "foo");
    execFileSync("ln", ["-s", "bar", join(dir, "foo")]);
    g(dir, "add", "foo");
    g(dir, "commit", "-q", "-m", "symlink");
    const blob = gitOk(root, dir, "rev-parse", "HEAD:bar/world").trim();
    g(dir, "update-index", "--add", "--cacheinfo", `160000,${blob.replace(/./, "1")},sub`);
    g(dir, "commit", "-q", "-m", "gitlink");
    const { stdout } = await exportTwin(["main"], dir);
    await importTwin(emptyRepo("paths-import"), stdout);
  });
});

describeGit("git fast-import against native git", () => {
  let base: string;
  let commitA: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "fast-import-native-"));
    const version = gitOk(root, root, "--version");
    compatibility = /git version 2\.(\d+)/.exec(version)?.[1] === "43" ? "2.43" : "2.56";
    base = emptyRepo("base");
    put(base, "a.txt", "a\n");
    g(base, "add", ".");
    g(base, "commit", "-q", "-m", "A");
    commitA = gitOk(root, base, "rev-parse", "HEAD").trim();
  });

  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  const C = "committer C O Mitter <committer@example.com> 1112912473 -0700";
  const A = "author A U Thor <author@example.com> 1112912473 -0700";

  it('t9300-fast-import.sh: "A: create pack from stdin"', async () => {
    const stream = `blob
mark :2
data <<EOF
file2
second line of EOF
EOF

blob
mark :3
data <<END
file3 data
END

blob
mark :4
data 9
file4 tgz
commit refs/heads/main
mark :5
${C}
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

tag series-A-blob
from :3
data <<EOF
An annotated tag that annotates a blob.
EOF
`;
    await importTwin(emptyRepo("a"), stream, ["--export-marks=marks.out"], {
      files: ["marks.out"],
    });
  });

  it('t9300-fast-import.sh: "A: verify marks import", "A: tag blob by sha1"', async () => {
    const stream = `commit refs/heads/verify--import-marks
${C}
data <<COMMIT
recreate from :5
COMMIT

from :5
M 755 :2 copy-of-file2

`;
    const { nativeDir, oursDir } = await importTwin(
      emptyRepo("a2"),
      "blob\nmark :2\ndata 3\nab\ncommit refs/heads/main\nmark :5\n" +
        `${C}\ndata 2\nx\nM 644 :2 file2\n`,
      ["--export-marks=marks.out"],
      { files: ["marks.out"] },
    );
    for (const dir of [nativeDir, oursDir])
      execFileSync("cp", [join(dir, "marks.out"), join(dir, "marks.in")]);
    // the second import over each twin's own marks
    const native2 = gitIn(nativeDir, ["fast-import", "--quiet", "--import-marks=marks.in"], stream);
    const git = await openOurs(oursDir);
    const ours2 = await git
      .fastImport()
      .setInput(stream)
      .setImportMarks("marks.in")
      .setMarksFiles(marksFiles(oursDir))
      .callOutput();
    expect(ours2.exitCode).toBe(native2.status);
    expect(repositoryState(oursDir)).toEqual(repositoryState(nativeDir));
  });

  it(`t9300-fast-import.sh: "B: fail on invalid blob sha1", 'B: accept branch name "TEMP_TAG"'`, async () => {
    await importTwin(
      base,
      `commit refs/heads/branch\nmark :1\n${C}\ndata <<COMMIT\ncorrupt\nCOMMIT\n\nfrom refs/heads/main\nM 755 0000000000000000000000000000000000000001 zero1\n\n`,
    );
    await importTwin(
      base,
      `commit TEMP_TAG\n${C}\ndata <<COMMIT\ntag base\nCOMMIT\n\nfrom refs/heads/main\n\n`,
    );
  });

  it('t9300-fast-import.sh: "B: fail on invalid file path of .", "B: fail on invalid file path of .."', async () => {
    for (const path of [".", "..", "a/./b", ".git/x"]) {
      await importTwin(
        base,
        `commit refs/heads/invalid\n${C}\ndata <<COMMIT\nbad\nCOMMIT\nfrom refs/heads/main\nM 100644 inline ${path}\ndata 4\nbad\n\n`,
      );
    }
  });

  it('t9300-fast-import.sh: "C: incremental import create pack from stdin", "C: validate rename result"', async () => {
    const stream = `blob
mark :6
data 10
newdata!!
commit refs/heads/branch
${C}
data <<COMMIT
second
COMMIT

from refs/heads/main
M 644 :6 file2/newf
M 644 inline file2/oldf
data <<EOF
old
EOF
R a.txt renamed
C renamed copied
D nonexistent

`;
    await importTwin(base, stream);
  });

  it('t9300-fast-import.sh: "E: rfc2822 date, --date-format=raw", "E: rfc2822 date, --date-format=rfc2822"', async () => {
    const stream = `commit refs/heads/branch
author ${"A U Thor <author@example.com> Tue Feb 6 11:22:18 2007 -0500"}
committer ${"C O Mitter <committer@example.com> Tue Feb 6 12:35:02 2007 -0500"}
data <<COMMIT
RFC 2822 type date
COMMIT

from refs/heads/main

`;
    await importTwin(base, stream);
    await importTwin(base, stream, ["--date-format=rfc2822"]);
  });

  it('t9300-fast-import.sh: "F: non-fast-forward update skips", "F: verify other commit"', async () => {
    const stream = `commit refs/heads/main
${C}
data <<COMMIT
losing things already?
COMMIT

from ${commitA}^0
M 644 inline other
data 6
other

reset refs/heads/other
from ${commitA}

`;
    await importTwin(base, stream.replace(`from ${commitA}^0\n`, ""));
    await importTwin(base, stream.replace(`from ${commitA}^0\n`, ""), ["--force"]);
    await importTwin(base, stream);
  });

  it('t9300-fast-import.sh: "H: deletall, add 1", "I: export-pack-edges", "K: reinit branch with from"', async () => {
    const stream = `commit refs/heads/H
${C}
data <<COMMIT
third
COMMIT

from refs/heads/main
deleteall
M 644 inline h/e/l/lo
data <<EOF
$file5_data
EOF
D h/e/l/lo

commit refs/heads/K
${C}
data 2
K
from refs/heads/main

commit refs/heads/K
${C}
data 2
K
from refs/heads/main

`;
    await importTwin(base, stream);
  });

  it('t9300-fast-import.sh: "L: verify internal tree sorting", "M: rename subdirectory to new subdirectory", "N: copy directory by id"', async () => {
    const stream = `blob
mark :1
data <<EOF
some data
EOF

blob
mark :2
data <<EOF
other data
EOF

commit refs/heads/L
${C}
data <<COMMIT
create L
COMMIT

M 644 :1 b.
M 644 :1 b/other
M 644 :1 ba

commit refs/heads/L
${C}
data <<COMMIT
update L
COMMIT

M 644 :2 b.
M 644 :2 b/other
M 644 :2 ba
R b dir/b
C dir/b dir2
M 040000 4b825dc642cb6eb9a060e54bf8d69288fbee4904 dir

commit refs/heads/N
${C}
data 2
N
from refs/heads/L
C "dir2" "new dir"
M 040000 ${"4b825dc642cb6eb9a060e54bf8d69288fbee4904"} "new dir"
C ba ""

`;
    await importTwin(emptyRepo("l"), stream);
  });

  it('t9300-fast-import.sh: "F: non-fast-forward update skips" (through the symbolic ref HEAD)', async () => {
    const stream = `commit HEAD\n${C}\ndata 2\nH\nfrom refs/heads/main\nM 644 inline f\ndata 2\nf\n\nreset HEAD\nfrom refs/heads/main\n\n`;
    await importTwin(base, stream);
    await importTwin(base, `commit HEAD\n${C}\ndata 2\nH\nM 644 inline f\ndata 2\nf\n\n`, [
      "--force",
    ]);
    const head = (d: string) => readFileSync(join(d, ".git/HEAD"), "latin1");
    const { nativeDir, oursDir } = await importTwin(
      base,
      `commit HEAD\n${C}\ndata 2\nH\nfrom refs/heads/main\nM 644 inline g\ndata 2\ng\n\n`,
    );
    expect(head(oursDir)).toBe(head(nativeDir));
  });

  it('t9300-fast-import.sh: "O: comments are all skipped", "P: superproject & submodule mix", "Q: commit notes" (merge)', async () => {
    const stream = `#we will
commit refs/heads/O1
# -- ignore all of this text
${C}
data <<COMMIT
dirty directory copy
COMMIT

# do not forget the import blank line!
#
# yes, we started from our usual base of branch^0.
# i like branch^0.
from refs/heads/main
# and we need to reuse file2/file5 from topic2:
M 644 inline file2/file5
data 6
file5

commit refs/heads/O2
${C}
data 4
O2
from refs/heads/main
merge refs/heads/O1
M 160000 ${"1".repeat(40)} sub

`;
    await importTwin(base, stream);
  });

  it('t9300-fast-import.sh: "S: initialize for S tests", "S: filemodify with garbage after mark must fail", "S: from with garbage after mark must fail"', async () => {
    await importTwin(
      base,
      `blob\nmark :1\ndata 2\nx\ncommit refs/heads/S\nmark :2\n${C}\ndata 2\nS\nM 100644 :1x file\n\n`,
    );
    await importTwin(base, `commit refs/heads/S\nmark :2\n${C}\ndata 2\nS\nfrom :1x\n\n`);
    await importTwin(base, `commit refs/heads/S\n${C}\ndata 2\nS\nfrom :1\n\n`);
    await importTwin(base, `commit refs/heads/S\ndata 2\nS\n\n`);
    await importTwin(
      base,
      `blob\nmark :1\ndata 2\nx\ncommit refs/heads/S\n${C}\ndata 2\nS\nM 777 :1 file\n\n`,
    );
    await importTwin(base, `commit refs/heads/S\n${A}x\n${C}\ndata 2\nS\n\n`);
    await importTwin(base, `bogus command\n`);
  });

  it(`t9300-fast-import.sh: "R: abort on unsupported feature", "R: export-marks feature forbidden by default", 'R: feature done means terminating "done" is mandatory'`, async () => {
    await importTwin(base, "feature no-such-feature-exists\n");
    await importTwin(base, "feature export-marks=git.marks\n");
    await importTwin(base, "feature done\nblob\ndata 2\nx\n");
    await importTwin(base, "feature done\nblob\ndata 2\nx\ndone\n");
    await importTwin(base, "blob\ndata 2\nx\n", ["--done"]);
    await importTwin(base, "blob\ndata 2\nx\nfeature force\n");
    await importTwin(
      base,
      "option git quiet\noption foo bar\nprogress one\nblob\nmark :1\ndata 2\nx\nget-mark :1\ncat-blob :1\nprogress two\n",
    );
  });

  it('t9300-fast-import.sh: "R: export-marks feature results in a marks file being created", "R: feature import-marks-if-exists"', async () => {
    await importTwin(
      base,
      "feature export-marks=git.marks\nblob\nmark :1\ndata 3\nhi\n\n",
      ["--allow-unsafe-features"],
      { files: ["git.marks"] },
    );
    await importTwin(
      base,
      "feature import-marks-if-exists=no.marks\nfeature export-marks=io.marks\nblob\nmark :1\ndata 3\nhi\n\n",
      ["--allow-unsafe-features"],
      { files: ["io.marks"] },
    );
  });

  it('t9300-fast-import.sh: "Q: deny note on empty branch" (tag of reset branch), "W: get-mark & ls"', async () => {
    const stream = `blob
mark :1
data 3
hi
commit refs/heads/W
mark :2
${C}
data 2
W
M 644 :1 dir/file
ls "dir/file"
ls "missing"
ls dir

ls :2 dir/file
ls ${commitA} a.txt
tag W1
from :2
${"tagger T A Gger <tagger@example.com> 1112912473 -0700"}
data 3
w1
reset refs/tags/W1
from 0000000000000000000000000000000000000000

reset refs/heads/gone
from refs/heads/main

checkpoint

`;
    await importTwin(base, stream);
  });
});

/** test_commit: `<name>.t` (or `file`) holding `content`, committed as `name`, tagged `name`. */
function testCommit(dir: string, name: string, file = `${name}.t`, content = name): void {
  put(dir, file, `${content}\n`);
  g(dir, "add", file);
  g(dir, "commit", "-q", "-m", name);
  g(dir, "tag", name);
}

/** Imports both streams natively into empty repositories: both must give the same history. */
function roundTripTwin(ours: string, native: string, args: string[] = []): void {
  const a = emptyRepo(`rt-${Math.random().toString(36).slice(2, 8)}`);
  const b = emptyRepo(`rt-${Math.random().toString(36).slice(2, 8)}`);
  const ra = gitIn(a, ["fast-import", "--quiet", ...args], Buffer.from(ours, "latin1"));
  const rb = gitIn(b, ["fast-import", "--quiet", ...args], Buffer.from(native, "latin1"));
  expect(ra.status).toBe(rb.status);
  expect(repositoryState(a)).toEqual(repositoryState(b));
}

/** exportTwin, then our stream and native git's both fed to native fast-import. */
async function exportRoundTrip(args: string[], dir: string, importArgs: string[] = []) {
  const expected = await exportTwin(args, dir);
  const ours = await oursExport(dir, args);
  roundTripTwin(ours.stdout, expected.stdout, importArgs);
  return expected;
}

describeGit("git fast-export path limiting against native git", () => {
  let limit: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "fast-export-paths-native-"));
    const version = gitOk(root, root, "--version");
    compatibility = /git version 2\.(\d+)/.exec(version)?.[1] === "43" ? "2.43" : "2.56";
    // t9350's 'setup for limiting exports by PATH'
    limit = emptyRepo("limit-by-paths");
    put(limit, "there", "hi\n");
    g(limit, "add", "there");
    g(limit, "commit", "-q", "-m", "First file");
    put(limit, "bar", "foo\n");
    g(limit, "add", "bar");
    g(limit, "commit", "-q", "-m", "Second file");
    g(limit, "tag", "-a", "-m", "msg", "mytag");
    put(limit, "bar", "foo\nmorefoo\n");
    g(limit, "add", "bar");
    g(limit, "commit", "-q", "-m", "Change to second file");
  });

  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  it('t9350-fast-export.sh: "dropping tag of filtered out object"', async () => {
    await exportRoundTrip(["--tag-of-filtered-object=drop", "mytag", "--", "there"], limit);
  });

  it('t9350-fast-export.sh: "rewriting tag of filtered out object"', async () => {
    const { stdout } = await exportRoundTrip(
      ["--tag-of-filtered-object=rewrite", "mytag", "--", "there"],
      limit,
    );
    expect(stdout).toContain("tag mytag\nfrom :2\n");
  });

  it("aborts on a tag of a filtered out object by default", async () => {
    const { status, stderr } = await exportTwin(["mytag", "--", "there"], limit);
    expect(status).toBe(128);
    expect(stderr).toContain("tags unexported object");
  });

  it('t9350-fast-export.sh: "rewrite tag predating pathspecs to nothing"', async () => {
    const dir = emptyRepo("rewrite_tag_predating_pathspecs");
    testCommit(dir, "initial");
    g(dir, "tag", "-a", "-m", "Some old tag", "v0.0.0.0.0.0.1");
    testCommit(dir, "bar");
    const { stdout } = await exportRoundTrip(
      ["--tag-of-filtered-object=rewrite", "--all", "--", "bar.t"],
      dir,
    );
    expect(stdout).toContain(`from ${"0".repeat(40)}`);
    await exportTwin(["--tag-of-filtered-object=drop", "--all", "--", "bar.t"], dir);
  });

  it('t9350-fast-export.sh: "path limiting with import-marks does not lose unmodified files", "path limiting works"', async () => {
    // t9350's history up to 'import/export-marks': simple starts at marks~2 (main~1)
    const dir = emptyRepo("simple");
    put(dir, "file0", "break it\n");
    put(dir, "file", "Wohlauf\n");
    g(dir, "add", "file0", "file");
    g(dir, "commit", "-q", "-m", "initial");
    put(dir, "file", "die Luft\n");
    put(dir, "file2", "geht frisch\n");
    g(dir, "add", "file", "file2");
    g(dir, "commit", "-q", "-m", "second");
    put(dir, "file2", "und\n");
    g(dir, "commit", "-q", "-m", "third", "file2");
    g(dir, "checkout", "-q", "-b", "simple", "main~1");
    await exportTwin(["--export-marks=marks", "simple", "--", "file"], dir);
    gitIn(dir, ["fast-export", "--export-marks=marks", "simple", "--", "file"]);
    put(dir, "file", "die Luft\nmore content\n");
    g(dir, "commit", "-q", "-m", "next", "file");
    const { stdout } = await exportTwin(
      ["--import-marks=marks", "simple", "--", "file", "file0"],
      dir,
    );
    expect(stdout).toContain("file0");
    const limited = await exportRoundTrip(["simple", "--", "file"], dir);
    const files = new Set(
      limited.stdout
        .split("\n")
        .filter((l) => l.startsWith("M "))
        .map((l) => l.slice(l.lastIndexOf(" ") + 1)),
    );
    expect([...files]).toEqual(["file"]);
    // parse_options takes the first `--`: what follows must be a revision or an existing
    // file (verify_filename), unless a second `--` comes
    await exportTwin(["simple", "file"], dir);
    await exportTwin(["simple", "--", "no-such-file"], dir);
    await exportTwin(["simple", "--", "--", "no-such-file"], dir);
    await exportTwin(["--", "simple", "file"], dir);
    // no revision: nothing is exported (no default revision), whatever the paths
    await exportTwin(["--", "file"], dir);
    await exportTwin(["file"], dir);
    // parse_options stops at `--end-of-options`: a `--` after it is setup_revisions'
    await exportTwin(["--end-of-options", "simple", "--", "no-such-file"], dir);
    await exportTwin(["--end-of-options", "simple", "--", "--", "file"], dir);
  });

  it('t9350-fast-export.sh: "avoid corrupt stream with non-existent mark"', async () => {
    const dir = emptyRepo("avoid_non_existent_mark");
    testCommit(dir, "important-path");
    testCommit(dir, "ignored");
    g(dir, "branch", "A");
    g(dir, "branch", "B");
    put(dir, "important-path.t", "important-path\nfoo\n");
    g(dir, "add", "important-path.t");
    testCommit(dir, "more", "changes.t", "changes");
    await exportRoundTrip(["--all", "--", "important-path.t"], dir, ["--force"]);
  });

  it("limits merges, directories and wildcards, rewriting parents past filtered commits", async () => {
    const dir = emptyRepo("merges");
    testCommit(dir, "base", "d/a.t");
    testCommit(dir, "other", "e/b.t");
    g(dir, "checkout", "-q", "-b", "side");
    testCommit(dir, "side1", "d/c.t");
    testCommit(dir, "side2", "e/b.t", "side");
    g(dir, "checkout", "-q", "main");
    testCommit(dir, "main1", "d/a.t", "main");
    testCommit(dir, "main2", "f.t");
    g(dir, "merge", "-q", "--no-ff", "-m", "merge side", "side");
    testCommit(dir, "after", "e/b.t", "after");
    g(dir, "tag", "-a", "-m", "on other", "annotated", "other");
    g(dir, "branch", "only-e", "other");
    for (const paths of [["d"], ["e/b.t"], ["*.t"], ["d/a.t", "f.t"], [":(exclude)d"]]) {
      await exportRoundTrip(["--tag-of-filtered-object=rewrite", "--all", "--", ...paths], dir);
      await exportTwin(["--tag-of-filtered-object=drop", "main", "side", "--", ...paths], dir);
    }
    await exportTwin(["--tag-of-filtered-object=rewrite", "main~1..main", "--", "e"], dir);
    await exportTwin(
      [
        "--reference-excluded-parents",
        "--tag-of-filtered-object=rewrite",
        "main~1..main",
        "--",
        "e",
      ],
      dir,
    );
    await exportTwin(["--full-tree", "main", "--", "e"], dir);
  });
});

describeGit("git fast-export rename and copy detection against native git", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "fast-export-copies-native-"));
    const version = gitOk(root, root, "--version");
    compatibility = /git version 2\.(\d+)/.exec(version)?.[1] === "43" ? "2.43" : "2.56";
  });

  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  it('t9350-fast-export.sh: "setup copies", "fast-export -C -C | fast-import"', async () => {
    // t9350's history up to 'rein', then 'setup copies'
    const dir = emptyRepo("copies");
    put(dir, "file0", "break it\n");
    put(dir, "file", "Wohlauf\n");
    g(dir, "add", "file0", "file");
    g(dir, "commit", "-q", "-m", "initial");
    put(dir, "file", "die Luft\n");
    put(dir, "file2", "geht frisch\n");
    g(dir, "add", "file", "file2");
    g(dir, "commit", "-q", "-m", "second");
    put(dir, "file2", "und\n");
    g(dir, "commit", "-q", "-m", "third", "file2");
    g(dir, "tag", "rein");
    g(dir, "checkout", "-q", "-b", "copy", "rein");
    g(dir, "mv", "file", "file3");
    g(dir, "commit", "-q", "-m", "move1");
    put(dir, "file4", "und\n");
    g(dir, "add", "file4");
    g(dir, "mv", "file2", "file5");
    g(dir, "commit", "-q", "-m", "copy1");
    put(dir, "file6", "die Luft\n");
    g(dir, "add", "file6");
    g(dir, "commit", "-q", "-m", "copy2");
    put(dir, "file6", "die Luft\nmore text\neven more text\n");
    g(dir, "add", "file6");
    g(dir, "commit", "-q", "-m", "modify");
    put(dir, "file7", "die Luft\nmore text\neven more text\ntest\n");
    g(dir, "add", "file7");
    g(dir, "commit", "-q", "-m", "copy_modify");
    const { stdout } = await exportRoundTrip(["-C", "-C", "--signed-tags=strip", "--all"], dir);
    expect(stdout).toMatch(/^C file2 file4$/m);
    await exportRoundTrip(["-C", "--all"], dir);
    await exportRoundTrip(["-M", "--all"], dir);
    await exportRoundTrip(["--find-copies-harder", "-C", "copy~3..copy"], dir);
    await exportTwin(["-C", "-C", "--no-data", "copy"], dir);
    // imported marks name commits only: -C -C lists the unchanged paths' blobs again
    gitIn(dir, ["fast-export", "--export-marks=cmarks", "copy~2"]);
    await exportTwin(["-C", "-C", "--import-marks=cmarks", "copy"], dir);
  });

  it('t9350-fast-export.sh: "when using -C, do not declare copy when source of copy is also modified"', async () => {
    const dir = emptyRepo("src");
    put(dir, "file.txt", "a_line\n");
    g(dir, "add", "file.txt");
    g(dir, "commit", "-q", "-m", "1st_commit");
    put(dir, "file2.txt", "a_line\n");
    put(dir, "file.txt", "a_line\nanother_line\n");
    g(dir, "add", "file.txt", "file2.txt");
    g(dir, "commit", "-q", "-m", "2nd_commit");
    await exportRoundTrip(["--all", "-C"], dir);
    await exportRoundTrip(["--all", "-C", "-C"], dir);
  });

  it("writes renames, copies, renames with changes and quoted paths as git does", async () => {
    const dir = emptyRepo("renames");
    const text = (n: number) =>
      Array.from({ length: 20 }, (_, i) => `line ${i} of file ${n}`).join("\n") + "\n";
    put(dir, "a.txt", text(1));
    put(dir, "d/b.txt", text(2));
    put(dir, "d/c.txt", text(3));
    put(dir, "keep.txt", text(4));
    g(dir, "add", ".");
    g(dir, "commit", "-q", "-m", "base");
    g(dir, "mv", "a.txt", "path with space.txt");
    g(dir, "commit", "-q", "-m", "plain rename to a quoted path");
    execFileSync("mkdir", ["-p", join(dir, "e")]);
    g(dir, "mv", "d/b.txt", "e/b.txt");
    put(dir, "e/b.txt", `${text(2)}one more line\n`);
    g(dir, "add", "-A");
    g(dir, "commit", "-q", "-m", "rename with a change");
    put(dir, "caf\u00e9.txt", text(4));
    put(dir, 'copy"quote.txt', `${text(3)}x\n`);
    g(dir, "add", "-A");
    g(dir, "commit", "-q", "-m", "copies of an unchanged path");
    g(dir, "mv", "d", "moved");
    g(dir, "commit", "-q", "-m", "directory rename");
    put(dir, "keep.txt", `${text(4)}changed\n`);
    put(dir, "keep-copy.txt", text(4));
    g(dir, "add", "-A");
    g(dir, "commit", "-q", "-m", "copy of a changed path");
    g(dir, "mv", "e/b.txt", "b.txt");
    g(dir, "rm", "-q", "path with space.txt");
    put(dir, "e/b.txt", "replaced\n");
    g(dir, "add", "-A");
    g(dir, "commit", "-q", "-m", "rename and a new file in its place");
    for (const opts of [["-M"], ["-M90%"], ["-C"], ["-C", "-C"], ["-C30"], ["-M", "-C"]]) {
      await exportRoundTrip([...opts, "main"], dir);
    }
    await exportTwin(["-M", "main", "--", "e", "b.txt"], dir);
    await exportTwin(["-C", "-C", "main", "--", "moved", 'copy"quote.txt'], dir);
  });

  it("takes the last of -M and -C as git's option parser does, and reads no diff.renameLimit", async () => {
    const dir = emptyRepo("option-order");
    const text = (n: number) =>
      Array.from({ length: 20 }, (_, i) => `line ${i} of file ${n}`).join("\n") + "\n";
    put(dir, "a1.txt", text(1));
    put(dir, "a2.txt", text(2));
    g(dir, "add", ".");
    g(dir, "commit", "-q", "-m", "base");
    put(dir, "a1.txt", `${text(1)}changed\n`);
    put(dir, "c1.txt", `${text(1)}near copy\n`);
    g(dir, "mv", "a2.txt", "b2.txt");
    put(dir, "b2.txt", `${text(2)}edited\n`);
    g(dir, "add", "-A");
    g(dir, "commit", "-q", "-m", "modify, copy and rename");
    for (const opts of [
      ["-C", "-M"],
      ["-C30", "-M"],
      ["-M90%", "-C"],
      ["-C", "-C", "-M"],
      ["--find-copies-harder", "-M"],
      ["--find-copies-harder"],
    ]) {
      await exportTwin([...opts, "main"], dir);
    }
    g(dir, "config", "diff.renameLimit", "1");
    await exportTwin(["-M", "main"], dir);
    await exportTwin(["-C", "main"], dir);
  });
});

describeGit(
  "git fast-export rev-list options and t9350's remaining cases against native git",
  () => {
    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), "fast-export-revs-native-"));
      const version = gitOk(root, root, "--version");
      compatibility = /git version 2\.(\d+)/.exec(version)?.[1] === "43" ? "2.43" : "2.56";
    });

    afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

    /** t9350's history up to 'rein' */
    function t9350History(name: string): string {
      const dir = emptyRepo(name);
      put(dir, "file0", "break it\n");
      put(dir, "file", "Wohlauf\n");
      g(dir, "add", "file0", "file");
      g(dir, "commit", "-q", "-m", "initial");
      put(dir, "file", "die Luft\n");
      put(dir, "file2", "geht frisch\n");
      g(dir, "add", "file", "file2");
      g(dir, "commit", "-q", "-m", "second");
      put(dir, "file2", "und\n");
      g(dir, "commit", "-q", "-m", "third", "file2");
      g(dir, "tag", "rein");
      return dir;
    }

    it('t9350-fast-export.sh: "fast-export --first-parent outputs all revisions output by revision walk"', async () => {
      const dir = emptyRepo("first-parent");
      testCommit(dir, "A");
      g(dir, "checkout", "-q", "-b", "topic1");
      testCommit(dir, "B");
      g(dir, "checkout", "-q", "main");
      g(dir, "merge", "-q", "--no-ff", "--no-edit", "topic1");
      g(dir, "checkout", "-q", "-b", "topic2");
      testCommit(dir, "C");
      g(dir, "checkout", "-q", "main");
      g(dir, "merge", "-q", "--no-ff", "--no-edit", "topic2");
      testCommit(dir, "D");
      const plain = await exportRoundTrip(["main", "--", "--first-parent"], dir);
      const reversed = await exportTwin(["main", "--", "--first-parent", "--reverse"], dir);
      expect(reversed.stdout).toBe(plain.stdout);
      await exportTwin(["--first-parent", "main"], dir);
      await exportTwin(["--reference-excluded-parents", "main", "--", "--first-parent"], dir);
      await exportTwin(["main", "--", "--first-parent", "--", "A.t"], dir);
      await exportTwin(["--all", "--", "--no-merges"], dir);
      await exportTwin(["main", "--", "--full-history", "--", "B.t"], dir);
    });

    it("takes setup_revisions' walk options with values and orders as git does", async () => {
      const dir = emptyRepo("walk-options");
      testCommit(dir, "A");
      g(dir, "checkout", "-q", "-b", "topic1");
      testCommit(dir, "B");
      g(dir, "checkout", "-q", "main");
      testCommit(dir, "C");
      g(dir, "merge", "-q", "--no-ff", "--no-edit", "topic1");
      testCommit(dir, "D");
      const at = (rev: string) => g(dir, "log", "-1", "--format=%ct", rev).trim();
      for (const args of [
        ["--glob", "refs/heads/*"],
        ["--exclude", "topic1", "--branches"],
        ["--glob=refs/heads/t*"],
        ["--ancestry-path=B", "A..main"],
        ["--max-count=1", "main"],
        ["-n", "2", "main"],
        ["-n2", "main"],
        ["-3", "main"],
        ["--skip=1", "main"],
        ["--date-order", "main"],
        ["--author-date-order", "main"],
        ["--date-order", "--topo-order", "main"],
        [`--since=@${at("C")}`, "main"],
        ["--since", `@${at("C")}`, "main"],
        [`--until=@${at("B")}`, "main"],
        [`--max-age=${at("C")}`, "main"],
        [`--min-age=${at("B")}`, "main"],
      ]) {
        await exportTwin(args, dir);
      }
    });

    it('t9350-fast-export.sh: "merge commit gets exported with --import-marks"', async () => {
      const dir = emptyRepo("merging");
      testCommit(dir, "initial");
      g(dir, "checkout", "-q", "-b", "topic");
      testCommit(dir, "on-topic");
      g(dir, "checkout", "-q", "main");
      testCommit(dir, "on-main");
      g(dir, "merge", "-q", "--no-ff", "-m", "Yeah", "topic");
      put(dir, "marks", `:1 ${gitOk(root, dir, "rev-parse", "HEAD^^").trim()}\n`);
      const { stdout } = await exportTwin(["--import-marks=marks", "main"], dir);
      expect(stdout).toContain("Yeah");
      await exportTwin(["--import-marks=marks", "--export-marks=marks-out", "main"], dir);
    });

    it('t9350-fast-export.sh: "test bidirectionality"', async () => {
      const base = t9350History("bidi");
      const nativeDir = join(root, "bidi-native");
      const oursDir = join(root, "bidi-ours");
      execFileSync("cp", ["-a", base, nativeDir]);
      execFileSync("cp", ["-a", base, oursDir]);
      const fileText = (dir: string, f: string) =>
        existsSync(join(dir, f)) ? readFileSync(join(dir, f), "latin1") : undefined;
      const there = [
        "--export-marks=marks-cur",
        "--import-marks-if-exists=marks-cur",
        "--branches",
      ];
      const back = ["--export-marks=marks-new", "--import-marks-if-exists=marks-new", "--branches"];
      for (let round = 0; round < 2; round++) {
        const native = gitIn(nativeDir, ["fast-export", ...there]);
        const ours = await oursExport(oursDir, there);
        expect(ours.stdout).toBe(native.stdout);
        expect(ours.status).toBe(native.status);
        expect(fileText(oursDir, "marks-cur")).toBe(fileText(nativeDir, "marks-cur"));
        for (const [dir, stream] of [
          [nativeDir, native.stdout],
          [oursDir, ours.stdout],
        ] as const) {
          if (!existsSync(join(dir, "marks-test"))) gitOk(root, dir, "init", "-q", "marks-test");
          const imported = gitIn(
            dir,
            [
              "--git-dir=marks-test/.git",
              "fast-import",
              "--quiet",
              "--export-marks=marks-new",
              "--import-marks-if-exists=marks-new",
            ],
            Buffer.from(stream, "latin1"),
          );
          expect(imported.status).toBe(0);
        }
        tick++;
        for (const dir of [nativeDir, oursDir]) {
          const test = join(dir, "marks-test");
          gitIn(test, ["reset", "-q", "--hard"]);
          put(test, "file", `Wohlauf ${round}\n`);
          gitIn(test, ["commit", "-q", "-a", "-m", `back in time ${round}`]);
        }
        const nativeBack = gitIn(nativeDir, ["--git-dir=marks-test/.git", "fast-export", ...back]);
        const oursBack = await oursExport(join(oursDir, "marks-test"), back, oursDir);
        expect(oursBack.stdout).toBe(nativeBack.stdout);
        expect(fileText(oursDir, "marks-new")).toBe(fileText(nativeDir, "marks-new"));
        for (const [dir, stream] of [
          [nativeDir, nativeBack.stdout],
          [oursDir, oursBack.stdout],
        ] as const) {
          const imported = gitIn(
            dir,
            [
              "fast-import",
              "--quiet",
              "--export-marks=marks-cur",
              "--import-marks-if-exists=marks-cur",
            ],
            Buffer.from(stream, "latin1"),
          );
          expect(imported.status).toBe(0);
        }
        expect(repositoryState(oursDir)).toEqual(repositoryState(nativeDir));
        expect(fileText(oursDir, "marks-cur")).toBe(fileText(nativeDir, "marks-cur"));
      }
    });

    it('t9350-fast-export.sh: "setup submodule", "submodule fast-export | fast-import"', async () => {
      const dir = t9350History("with-sub");
      const sub = join(dir, "sub");
      gitOk(root, dir, "init", "-q", "-b", "main", "sub");
      put(sub, "file", "test file\n");
      g(sub, "add", "file");
      g(sub, "commit", "-q", "-m", "sub_initial");
      g(dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub");
      g(dir, "commit", "-q", "-m", "initial");
      put(sub, "file", "test file\nmore data\n");
      g(sub, "add", "file");
      g(sub, "commit", "-q", "-m", "sub_second");
      g(dir, "add", "sub");
      g(dir, "commit", "-q", "-m", "second");
      const { stdout } = await exportRoundTrip(["--signed-tags=strip", "--all"], dir);
      expect(stdout).toMatch(/^M 160000 [0-9a-f]{40} sub$/m);
      await exportTwin(["-C", "-C", "--no-data", "--all"], dir);
      await exportTwin(["--full-tree", "main~1..main"], dir);
    });

    it('t9350-fast-export.sh: "fast-export handles --end-of-options"', async () => {
      const dir = t9350History("dashes");
      g(dir, "update-ref", "refs/heads/nodash", "HEAD");
      g(dir, "update-ref", "refs/heads/--dashes", "HEAD");
      const expect1 = await exportTwin(["--end-of-options", "nodash"], dir);
      const actual = await exportTwin(["--end-of-options", "--dashes"], dir);
      // git 2.43's parse_options drops `--end-of-options`: `--dashes` is then an unknown option
      if (compatibility === "2.43") expect(actual.status).toBe(129);
      else expect(actual.stdout.replaceAll("--dashes", "nodash")).toBe(expect1.stdout);
      await exportTwin(["--end-of-options", "--first-parent"], dir);
      await exportTwin(["--end-of-options", "nodash", "--", "file"], dir);
      // an option setup_revisions does not know: fast-export's usage
      await exportTwin(["--dashes"], dir);
      await exportTwin(["main", "--", "--no-such-option"], dir);
    });
  },
);

describeGit("git fast-export --anonymize against native git", () => {
  let dir: string;
  let stream: string;
  let anonDir: string;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "fast-export-anon-native-"));
    const version = gitOk(root, root, "--version");
    compatibility = /git version 2\.(\d+)/.exec(version)?.[1] === "43" ? "2.43" : "2.56";
    // t9351's 'setup simple repo'
    dir = emptyRepo("simple");
    testCommit(dir, "base");
    testCommit(dir, "foo");
    testCommit(dir, "retain-me");
    g(dir, "checkout", "-q", "-b", "other", "HEAD^");
    execFileSync("mkdir", ["-p", join(dir, "subdir")]);
    testCommit(dir, "subdir/bar");
    testCommit(dir, "subdir/xyzzy");
    const fake = "a".padEnd(40, "0");
    g(dir, "update-index", "--add", "--cacheinfo", `160000,${fake},link1`);
    g(dir, "update-index", "--add", "--cacheinfo", `160000,${fake},link2`);
    g(dir, "commit", "-q", "-m", "add gitlink");
    g(dir, "tag", "-m", "annotated tag", "mytag");
    g(dir, "tag", "-m", "annotated tag with long message", "longtag");
  });

  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  it('t9351-fast-export-anonymize.sh: "setup simple repo", "export anonymized stream"', async () => {
    const { stdout } = await exportTwin(
      [
        "--anonymize",
        "--all",
        "--anonymize-map=retain-me",
        "--anonymize-map=xyzzy:should-not-appear",
        "--anonymize-map=xyzzy:custom-name",
        "--anonymize-map=other",
      ],
      dir,
    );
    stream = stdout;
  });

  it('t9351-fast-export-anonymize.sh: "stream omits path names", "stream contains user-specified names", "stream omits gitlink oids", "stream retains other as refname", "stream omits other refnames", "stream omits identities", "stream omits tag message"', () => {
    for (const word of ["base", "foo", "subdir", "bar", "xyzzy", "should-not-appear"]) {
      expect(stream).not.toContain(word);
    }
    expect(stream).toContain("retain-me");
    expect(stream).toContain("custom-name");
    expect(stream).not.toContain("a000000000000000000");
    expect(stream).toContain("other");
    for (const word of ["main", "mytag", "longtag", "annotated tag"]) {
      expect(stream).not.toContain(word);
    }
    for (const word of ["C O Mitter", "committer@example.com", "A U Thor", "author@example.com"]) {
      expect(stream).not.toContain(word);
    }
  });

  it('t9351-fast-export-anonymize.sh: "import stream to new repository", "result has two branches", "repo has original shape and timestamps", "root tree has original shape", "paths in subdir ended up in one tree", "identical gitlinks got identical oid", "all tags point to branch tip", "idents are shared"', () => {
    anonDir = emptyRepo("new");
    const imported = gitIn(anonDir, ["fast-import", "--quiet"], Buffer.from(stream, "latin1"));
    expect(imported.status).toBe(0);
    const branches = gitIn(anonDir, ["for-each-ref", "--format=%(refname)", "refs/heads"])
      .stdout.trim()
      .split("\n");
    expect(branches).toHaveLength(2);
    const other = "refs/heads/other";
    const main = branches.find((b) => b !== other) as string;
    const shape = (cwd: string, range: string) =>
      gitIn(cwd, ["log", "--format=%m %ct", "--left-right", "--boundary", range]).stdout;
    expect(shape(anonDir, `${main}...${other}`)).toBe(shape(dir, "main...other"));
    const types = (cwd: string, tree: string) =>
      gitIn(cwd, ["ls-tree", tree])
        .stdout.trim()
        .split("\n")
        .map((l) => l.split(" ")[1])
        .sort();
    expect(types(anonDir, other)).toEqual(types(dir, "HEAD"));
    const root = gitIn(anonDir, ["ls-tree", other]).stdout;
    const subtree = (/tree [0-9a-f]+\t(.*)/.exec(root) as RegExpExecArray)[1];
    expect(types(anonDir, `${other}:${subtree}`)).toEqual(types(dir, "other:subdir"));
    const commits = new Set(
      root
        .split("\n")
        .filter((l) => l.includes(" commit "))
        .map((l) => l.split(/\s+/)[2]),
    );
    expect(commits.size).toBe(1);
    const tip = gitIn(anonDir, ["rev-parse", other]).stdout.trim();
    const peeled = new Set(
      gitIn(anonDir, ["for-each-ref", "--format=%(*objectname)"])
        .stdout.split("\n")
        .filter(Boolean),
    );
    expect([...peeled]).toEqual([tip]);
    const authors = gitIn(anonDir, ["log", "--all", "--format=%an <%ae>"]).stdout;
    const committers = gitIn(anonDir, ["log", "--all", "--format=%cn <%ce>"]).stdout;
    expect(new Set(authors.trim().split("\n")).size).toBe(1);
    expect(new Set(committers.trim().split("\n")).size).toBe(1);
    expect(authors).not.toBe(committers);
  });

  it("anonymizes tags, merges, symlinks, gitlinks, renames, paths and ids as git does", async () => {
    const rich = emptyRepo("rich");
    testCommit(rich, "one", "d/one.t");
    execFileSync("ln", ["-s", "d/one.t", join(rich, "link")]);
    g(rich, "add", "link");
    g(rich, "commit", "-q", "-m", "symlink");
    g(rich, "checkout", "-q", "-b", "topic");
    testCommit(rich, "two", "d/two.t");
    g(rich, "checkout", "-q", "main");
    g(rich, "mv", "d/one.t", "d/renamed.t");
    g(rich, "commit", "-q", "-m", "rename\n\nwith a body naming 1234567");
    g(rich, "merge", "-q", "--no-ff", "-m", "merge topic", "topic");
    g(rich, "update-index", "--add", "--cacheinfo", `160000,${"b".repeat(40)},sub/mod`);
    g(rich, "commit", "-q", "-m", "gitlink");
    g(rich, "tag", "-a", "-m", "release\n\nnotes", "v1.0", "HEAD~1");
    g(rich, "tag", "-a", "-m", "release\n\nnotes", "v1.0-again", "HEAD");
    g(rich, "branch", "remotes-like", "topic");
    g(rich, "update-ref", "refs/remotes/origin/main", "main");
    g(rich, "update-ref", "refs/custom/x", "topic");
    put(rich, "caf\u00e9 file.t", "x\n");
    g(rich, "add", "-A");
    g(rich, "-c", "i18n.commitEncoding=ISO-8859-1", "commit", "-q", "-m", "latin1");
    for (const extra of [
      [],
      ["-M"],
      ["--no-data"],
      ["--mark-tags"],
      ["--anonymize-map=d:dir", "--anonymize-map=main"],
      ["--fake-missing-tagger", "--use-done-feature", "--progress=3"],
    ]) {
      await exportRoundTrip(["--anonymize", "--all", ...extra], rich);
    }
    await exportTwin(["--anonymize", "--reference-excluded-parents", "main~2..main"], rich);
    await exportTwin(
      ["--anonymize", "--tag-of-filtered-object=rewrite", "--all", "--", "d/two.t"],
      rich,
    );
  });

  it("refuses bad --anonymize-map options as git does", async () => {
    await exportTwin(["--anonymize-map=x", "main"], dir);
    await exportTwin(["--anonymize", "--anonymize-map=:x", "main"], dir);
    await exportTwin(["--anonymize", "--anonymize-map=x:", "main"], dir);
  });
});

/**
 * `git cat-file --textconv` / `--filters` / `--path` (builtin/cat-file.c), native twins:
 * t8007-cat-file-textconv's scenarios plus the batch modes' transform (`print_object_or_die`:
 * the path is the line's rest, the header keeps the object's own size), worktree conversion
 * (smudge filters, `eol`, `ident`) and the usage refusals. Native git runs the configured
 * commands; ours runs the host drivers of `host-drivers-native-support.ts` over the same
 * repository.
 */

import { cpSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createNodeGitHostEnvironment } from "@statewalker/vcs-utils-node/files";
import { type FilterDriverRegistry, installContentFilter } from "@statewalker/vcs-working-tree";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type Git, installTextconvRunner } from "../src/index.js";
import { catFileArgs, catFileTwin } from "./cat-file-native-support.js";
import { Shell } from "./describe-native-support.js";
import { shellFilterDriver, shellTextconvRunner } from "./host-drivers-native-support.js";
import { openOurs } from "./merge-native-helpers.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

const HELPER = `#!/bin/sh
grep -q '^bin: ' "$1" || { echo "E: $1 is not \\"binary\\" file" 1>&2; exit 1; }
sed 's/^bin: /converted: /' "$1"
`;

let root: string;
let shell: Shell;
let repo: string;

/** Our Git over `dir`, with the host's textconv runner and filter drivers. */
async function openWithDrivers(dir: string, filters: string[] = []): Promise<Git> {
  const env = { ...nativeGitEnv(shell.home), ...shell.dates() };
  const environment = createNodeGitHostEnvironment({ env });
  const git = await openOurs(dir, environment);
  const wc = git.workingCopy;
  const filterDrivers: FilterDriverRegistry = Object.fromEntries(
    filters.map((name) => [name, shellFilterDriver(dir, env)]),
  );
  installContentFilter(
    { history: wc.history, checkout: wc.checkout, worktree: wc.worktree, config: wc.config },
    { filterDrivers, environment },
  );
  installTextconvRunner(wc, shellTextconvRunner(dir, env));
  return git;
}

/** Both sides compared; a usage error (129) by its first stderr line. */
async function check(
  argv: string[],
  input?: string | Uint8Array,
  dir = repo,
  filters: string[] = [],
): Promise<void> {
  const twin = await catFileTwin(shell, dir, argv, input, () => openWithDrivers(dir, filters));
  if (twin.native.status === 129) {
    expect(twin.ours.status).toBe(129);
    expect(twin.ours.stderr.split("\n")[0]).toBe(twin.native.stderr.split("\n")[0]);
    return;
  }
  expect({ ...twin.ours, stdout: twin.ours.stdout.toString("latin1") }).toEqual({
    ...twin.native,
    stdout: twin.native.stdout.toString("latin1"),
  });
}

describeGit("git cat-file --textconv / --filters, native twins", () => {
  let plain: string;
  const ids: Record<string, string> = {};

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "cat-file-textconv-"));
    shell = new Shell(root);
    // t8007 "setup "
    plain = join(root, "plain");
    shell.ok(root, "init", "-q", "-b", "main", plain);
    writeFileSync(join(plain, "helper"), HELPER, { mode: 0o755 });
    writeFileSync(join(plain, "one.bin"), "bin: test\n");
    symlinkSync("one.bin", join(plain, "symlink.bin"));
    shell.ok(plain, "add", ".");
    shell.tick();
    shell.ok(plain, "commit", "-q", "-a", "-m", "First");
    writeFileSync(join(plain, "one.bin"), "bin: test version 2\n");
    shell.tick();
    shell.ok(plain, "commit", "-q", "-a", "-m", "Second");
    // t8007 "setup textconv filters", in a copy (the plain one keeps no driver)
    repo = join(root, "repo");
    cpSync(plain, repo, { recursive: true, verbatimSymlinks: true });
    writeFileSync(join(repo, "x.fail"), "anything\n");
    writeFileSync(join(repo, "a.rot"), "hello world\n");
    writeFileSync(join(repo, "b.crlf"), "one\ntwo\n");
    writeFileSync(join(repo, "c.id"), "$Id$\nbody\n");
    writeFileSync(join(repo, "d.bad"), "bad\n");
    writeFileSync(join(repo, "e.txt"), "plain\n");
    // stored as they are, before the attributes and drivers below
    shell.ok(repo, "add", ".");
    shell.tick();
    shell.ok(repo, "commit", "-q", "-m", "Third");
    writeFileSync(
      join(repo, ".gitattributes"),
      "*.bin diff=test\n*.fail diff=fail\n*.rot filter=rot13\n*.crlf eol=crlf\n*.id ident\n*.bad filter=bad\n",
    );
    shell.ok(repo, "config", "diff.test.textconv", "./helper");
    shell.ok(repo, "config", "diff.test.cachetextconv", "false");
    shell.ok(repo, "config", "diff.fail.textconv", "false");
    shell.ok(repo, "config", "filter.rot13.smudge", "tr a-zA-Z n-za-mN-ZA-M");
    shell.ok(repo, "config", "filter.rot13.clean", "tr a-zA-Z n-za-mN-ZA-M");
    shell.ok(repo, "config", "filter.bad.smudge", "false");
    shell.ok(repo, "config", "filter.bad.required", "true");
    for (const name of ["one.bin", "symlink.bin", "a.rot", "b.crlf", "c.id", "e.txt"]) {
      ids[name] = shell.ok(repo, "rev-parse", `HEAD:${name}`).trim();
    }
    ids.tree = shell.ok(repo, "rev-parse", "HEAD^{tree}").trim();
  });
  afterAll(async () => {
    await removeTempDir(root);
  }, CLEANUP_TIMEOUT);

  it('t8007-cat-file-textconv.sh: "usage: <bad rev>", "usage: <bad rev>:<bad path>", "usage: <rev>:<bad path>", "usage: <rev> with no <path>", "usage: <bad rev>:<good (in HEAD) path>"', async () => {
    for (const name of ["HEAD2", "HEAD2:two.bin", "HEAD:two.bin", "HEAD", "HEAD2:one.bin"]) {
      await check(["--textconv", name], undefined, plain);
      await check(["--filters", name], undefined, plain);
    }
  });

  it('t8007-cat-file-textconv.sh: "no filter specified"', async () => {
    await check(["--textconv", ":one.bin"], undefined, plain);
    await check(["--filters", ":one.bin"], undefined, plain);
  });

  it('t8007-cat-file-textconv.sh: "cat-file without --textconv", "cat-file without --textconv on previous commit"', async () => {
    await check(["blob", ":one.bin"]);
    await check(["-p", "HEAD^:one.bin"]);
  });

  it('t8007-cat-file-textconv.sh: "cat-file --textconv on last commit", "cat-file --textconv on previous commit"', async () => {
    await check(["--textconv", ":one.bin"]);
    await check(["--textconv", "HEAD:one.bin"]);
    await check(["--textconv", "HEAD^:one.bin"]);
  });

  it('t8007-cat-file-textconv.sh: "cat-file without --textconv (symlink)", "cat-file --textconv on index (symlink)", "cat-file --textconv on HEAD (symlink)"', async () => {
    await check(["blob", ":symlink.bin"]);
    await check(["--textconv", ":symlink.bin"]);
    await check(["--textconv", "HEAD:symlink.bin"]);
    await check(["--filters", "HEAD:symlink.bin"]);
  });

  it("--path names the path of a bare object id", async () => {
    await check(["--textconv", `--path=one.bin`, ids["one.bin"] as string]);
    await check(["--textconv", `--path=e.txt`, ids["one.bin"] as string]);
    await check(["--textconv", `--path=x.fail`, "HEAD:e.txt"]);
    await check(["--textconv", `--path=one.bin`, "HEAD:symlink.bin"]);
    await check(["--filters", `--path=a.rot`, ids["a.rot"] as string], undefined, repo, ["rot13"]);
    await check(["--filters", `--path=a.rot`, "0123456789012345678901234567890123456789"]);
  });

  it("--textconv and --filters of trees and commits", async () => {
    await check(["--textconv", "HEAD:"]);
    await check(["--filters", "HEAD:"]);
    await check(["--filters", "--path=a.rot", "HEAD"]);
  });

  it("--filters: smudge filter, eol=crlf, ident", async () => {
    await check(["--filters", "HEAD:a.rot"], undefined, repo, ["rot13"]);
    await check(["--filters", ":a.rot"], undefined, repo, ["rot13"]);
    await check(["--filters", "HEAD:b.crlf"]);
    await check(["--filters", "HEAD:c.id"]);
    await check(["--filters", "HEAD:e.txt"]);
    await check(["--filters", "HEAD:one.bin"]);
    await check(["--filters", "HEAD:d.bad"], undefined, repo, ["bad"]);
  });

  it("--textconv with a failing textconv command", async () => {
    await check(["--textconv", "HEAD:x.fail"]);
  });

  it("--batch and --batch-check with --textconv / --filters", async () => {
    const one = ids["one.bin"] as string;
    await check(["--batch", "--textconv"], `${one} one.bin\n${one}\tone.bin\n`);
    await check(["--batch", "--filters"], `HEAD:symlink.bin a.rot\n`, repo, ["rot13"]);
    await check(["--batch", "--textconv"], `${one} e.txt\nHEAD:x.fail x.fail\n`);
    await check(["--batch", "--textconv"], `${ids.tree} one.bin\nHEAD x.bin\nnope one.bin\n`);
    await check(["--batch", "--textconv"], `${one}\n`);
    await check(["--batch", "--textconv"], `${one} \n`);
    await check(["--batch-check", "--textconv"], `${one} one.bin\nHEAD:one.bin\n`);
    await check(["--batch-check=%(objectsize) %(rest)", "--filters"], `${one} one.bin\n`);
    await check(["--batch", "--filters"], `${ids["a.rot"]} a.rot\n`, repo, ["rot13"]);
    await check(["--batch", "--filters"], `${ids["b.crlf"]} b.crlf\n${ids["c.id"]} c.id\n`);
    await check(["--batch", "--filters", "--path=a.rot"], `${ids["b.crlf"]} b.crlf\n`);
    await check(["--batch-command", "--textconv"], `contents ${one}\n`);
    await check(["--batch-command", "--textconv"], `info ${one}\ncontents HEAD\n`);
    await check(["--batch", "--textconv", "HEAD"], `${one} one.bin\n`);
    await check(["--batch-check", "--filters", "blob", "HEAD"], `${one} one.bin\n`);
    await check(["--batch", "-p", "HEAD"], `${one}\n`);
  });

  it("usage refusals of --textconv, --filters and --path", async () => {
    await check(["--textconv"]);
    await check(["--filters"]);
    await check(["--textconv", "HEAD:one.bin", "HEAD:one.bin"]);
    await check(["--path=one.bin", "-p", "HEAD:one.bin"]);
    await check(["--path=one.bin", "blob", "HEAD:one.bin"]);
    await check(["--path=one.bin", "--batch"], "HEAD:one.bin\n");
    await check(["--batch", "--textconv", "--batch-all-objects"]);
    await check(["--batch-all-objects", "--batch-check", "--filters"]);
  });

  it("diff.<driver>.cachetextconv: the notes cache as git writes it", async () => {
    const twins = ["native", "ours"].map((name) => {
      const dir = join(root, `cache-${name}`);
      cpSync(repo, dir, { recursive: true, verbatimSymlinks: true });
      shell.ok(dir, "config", "diff.test.cachetextconv", "true");
      return dir;
    });
    const [nativeDir, oursDir] = twins as [string, string];
    const native = shell.git(nativeDir, ["cat-file", "--textconv", "HEAD:one.bin"]);
    const nativeBatch = shell.git(nativeDir, ["cat-file", "--batch", "--textconv"], {
      input: `${ids["one.bin"]} one.bin\nHEAD^^:one.bin one.bin\n`,
    });
    const git = await openWithDrivers(oursDir);
    const ours = await catFileOf(git, ["--textconv", "HEAD:one.bin"]);
    const oursBatch = await catFileOf(
      await openWithDrivers(oursDir),
      ["--batch", "--textconv"],
      `${ids["one.bin"]} one.bin\nHEAD^^:one.bin one.bin\n`,
    );
    expect(ours).toEqual(native.stdout);
    expect(oursBatch).toEqual(nativeBatch.stdout);
    const notes = (dir: string) =>
      shell.git(dir, ["log", "--format=%H %T %s", "refs/notes/textconv/test"]).stdout;
    expect(notes(oursDir)).toBe(notes(nativeDir));
    expect(notes(nativeDir)).not.toBe("");
  });
});

async function catFileOf(git: Git, argv: string[], input?: string): Promise<string> {
  const out = await catFileArgs(git, argv, input, "2.56").callOutput();
  return new TextDecoder().decode(out.stdout);
}

/**
 * Native twins of a packed-refs whose last line has no newline (statewalker/webrun-vcs#626).
 *
 * packed-backend.c's `verify_buffer_safe` refuses such a file whenever packed-refs is read
 * (`die_unterminated_line`: `fatal: unterminated line in <path>: <line>`, the line cut to 75
 * characters and `...` from 80 on), in git 2.43, 2.5x and master: every command reading
 * refs dies with exit 128 and the file stays as it was. The path is git's `packed-refs`
 * path: `.git/packed-refs` from a worktree (git runs from its top), `./packed-refs` in a bare
 * repository, the common directory's absolute path from a linked worktree.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createGitFilesBackend,
  openGitLinkedWorktrees,
  PackedRefsUnterminatedLineError,
} from "@statewalker/vcs-store-files";
import { encodeGitPath } from "@statewalker/vcs-utils/encoding";
import { createNodeGitHostEnvironment } from "@statewalker/vcs-utils-node";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Git } from "../src/index.js";
import { openOursGc } from "./gc-native-twins-support.js";
import { nativeGitEnv } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "packed-unterminated-"));
});
afterEach(() => removeTempDir(root), CLEANUP_TIMEOUT);

const env = () => nativeGitEnv(root);

function git(cwd: string, args: string[]) {
  // (latin1: stderr compared byte for byte, a line cut inside a UTF-8 sequence included)
  const r = spawnSync("git", args, { cwd, env: env(), encoding: "latin1" });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function g(cwd: string, args: string[]): string {
  const r = git(cwd, args);
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

/** A repository with one commit on master (loose) and a twin copy of it; the commit's id. */
function setup(options: { bare?: boolean } = {}): { theirs: string; ours: string; id: string } {
  const work = join(root, "work");
  g(root, ["init", "-q", "-b", "master", "work"]);
  g(work, ["commit", "-q", "--allow-empty", "-m", "one"]);
  const id = g(work, ["rev-parse", "HEAD"]).trim();
  const theirs = join(root, "theirs");
  const ours = join(root, "ours");
  for (const dir of [theirs, ours]) {
    g(root, ["clone", "-q", "--no-local", ...(options.bare ? ["--bare"] : []), work, dir]);
  }
  return { theirs, ours, id };
}

function packedPath(dir: string, bare = false): string {
  return bare ? join(dir, "packed-refs") : join(dir, ".git", "packed-refs");
}

/** Our outcome of a command: its exit status and git's stderr. */
async function outcome(run: () => Promise<unknown>): Promise<{ status: number; stderr: string }> {
  try {
    await run();
    return { status: 0, stderr: "" };
  } catch (error) {
    const e = error as { exitCode?: number; message: string };
    const bytes = encodeGitPath(`${e.message}\n`);
    return { status: e.exitCode ?? -1, stderr: String.fromCharCode(...bytes) };
  }
}

/** The native commands and our counterparts, compared by stderr and exit status. */
async function expectDeaths(
  theirs: string,
  open: () => Promise<Git>,
  options: { bare?: boolean; id: string },
) {
  const cases: [string[], (git: Git) => Promise<unknown>][] = [
    [["for-each-ref"], (ours) => ours.forEachRef().call()],
    [["rev-parse", "x"], (ours) => ours.revParse().setRevision("x").call()],
    [["pack-refs", "--all"], (ours) => ours.packRefs().setAll(true).call()],
    [["branch", "y", options.id], (ours) => ours.branchCreate().setName("y").call()],
  ];
  for (const [args, run] of cases) {
    const native = git(theirs, args);
    const ours = await outcome(async () => run(await open()));
    expect(ours, args.join(" ")).toEqual({ status: native.status, stderr: native.stderr });
    expect(native.status, args.join(" ")).toBe(128);
  }
}

describe("packed-refs with an unterminated last line (packed-backend.c verify_buffer_safe)", () => {
  const contents: [string, (id: string) => string][] = [
    ["a ref line", (id) => `${id} refs/tags/x`],
    ["after a terminated line", (id) => `${id} refs/tags/x\n${id} refs/tags/z`],
    ["the header alone", () => "# pack-refs with: peeled fully-peeled sorted "],
    ["a line of 80 characters or more (cut)", (id) => `${id} refs/tags/${"n".repeat(40)}`],
    ["a carriage return last", (id) => `${id} refs/tags/x\r`],
    ["80 bytes but fewer characters (cut by bytes)", (id) => `${id} refs/tags/${"é".repeat(15)}`],
    ["a cut inside a UTF-8 sequence", (id) => `${id} refs/tags/a${"é".repeat(15)}`],
  ];
  for (const [label, content] of contents) {
    it(`commands die as git does: ${label}`, async () => {
      const { theirs, ours, id } = setup();
      for (const dir of [theirs, ours]) writeFileSync(packedPath(dir), content(id));
      await expectDeaths(theirs, () => openOursGc(root, root, "ours"), { id });
      for (const dir of [theirs, ours]) {
        expect(readFileSync(packedPath(dir), "utf8"), "packed-refs unchanged").toBe(content(id));
      }
    });
  }

  it("a bare repository names ./packed-refs", async () => {
    const { theirs, ours, id } = setup({ bare: true });
    for (const dir of [theirs, ours]) writeFileSync(packedPath(dir, true), `${id} refs/tags/x`);
    await expectDeaths(theirs, () => openOursGc(root, root, "ours"), { bare: true, id });
  });

  it("a linked worktree names the common directory's absolute path", async () => {
    const { theirs, ours, id } = setup();
    for (const dir of [theirs, ours]) g(dir, ["worktree", "add", "-q", "--detach", "wt"]);
    for (const dir of [theirs, ours]) writeFileSync(packedPath(dir), `${id} refs/tags/x`);
    const open = async () => {
      const files = createNodeFilesApi({ rootDir: "/" });
      const environment = createNodeGitHostEnvironment({ env: env() });
      const gitDir = join(ours, ".git").slice(1);
      const { history } = await createGitFilesBackend({ files, gitDir, environment });
      const linked = await openGitLinkedWorktrees({
        files,
        gitDir: `${gitDir}/worktrees/wt`,
        history,
        environment,
      });
      return Git.fromWorkingCopy(await linked.openCurrent());
    };
    // the twins' paths differ: compare with ours' directory put in
    const theirsWt = join(theirs, "wt");
    for (const args of [["for-each-ref"], ["pack-refs", "--all"]]) {
      const native = git(theirsWt, args);
      const r = await outcome(async () => {
        const o = await open();
        return args[0] === "for-each-ref"
          ? o.forEachRef().call()
          : o.packRefs().setAll(true).call();
      });
      expect(r).toEqual({ status: 128, stderr: native.stderr.split(theirs).join(ours) });
    }
  });

  it("the store refuses the file (no command)", async () => {
    const { ours, id } = setup();
    mkdirSync(join(ours, ".git", "refs", "tags"), { recursive: true });
    writeFileSync(packedPath(ours), `${id} refs/tags/x`);
    const files = createNodeFilesApi({ rootDir: ours });
    const { history } = await createGitFilesBackend({ files, gitDir: ".git" });
    const refused = await history.refs.set("refs/heads/y", id).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(PackedRefsUnterminatedLineError);
    expect((refused as PackedRefsUnterminatedLineError).line).toBe(`${id} refs/tags/x`);
    const listing = async () => {
      for await (const _ of history.refs.list()) {
        // a listing reads packed-refs
      }
    };
    await expect(listing()).rejects.toBeInstanceOf(PackedRefsUnterminatedLineError);
    expect(readFileSync(packedPath(ours), "utf8")).toBe(`${id} refs/tags/x`);
  });
});

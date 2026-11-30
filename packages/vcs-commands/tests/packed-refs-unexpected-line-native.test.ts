/**
 * Native twins of a packed-refs file holding a line too short to be a ref
 * (statewalker/webrun-vcs#672).
 *
 * packed-backend.c's `create_snapshot` refuses such a file whenever packed-refs is read, in
 * git 2.43, 2.5x and master, through `die_invalid_line` (`fatal: unexpected line in <path>:
 * <line>`, the line cut to 75 bytes and `...` from 80 on, exit 128):
 * - a first line starting with `#` that is not `# pack-refs with:`;
 * - `verify_buffer_safe`: the last record (a ref line and the `^` line after it), newline
 *   included, shorter than the hash's hex width plus 2;
 * - `sort_snapshot`, in a file whose header does not claim `sorted`: any record's first line
 *   shorter than the hex width plus 2.
 * The hex width is the repository's (64 in a SHA-256 repository).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitFilesBackend, PackedRefsUnexpectedLineError } from "@statewalker/vcs-store-files";
import { encodeGitPath } from "@statewalker/vcs-utils/encoding";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Git } from "../src/index.js";
import { openOursGc } from "./gc-native-twins-support.js";
import { nativeGitEnv } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "packed-unexpected-"));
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
function setup(options: { sha256?: boolean } = {}): { theirs: string; ours: string; id: string } {
  const work = join(root, "work");
  const format = options.sha256 ? ["--object-format=sha256"] : [];
  g(root, ["init", "-q", "-b", "master", ...format, "work"]);
  g(work, ["commit", "-q", "--allow-empty", "-m", "one"]);
  const id = g(work, ["rev-parse", "HEAD"]).trim();
  const theirs = join(root, "theirs");
  const ours = join(root, "ours");
  for (const dir of [theirs, ours]) g(root, ["clone", "-q", "--no-local", work, dir]);
  return { theirs, ours, id };
}

const packedPath = (dir: string) => join(dir, ".git", "packed-refs");

/** Our outcome of a command: its exit status, stdout and git's stderr. */
async function outcome(
  run: () => Promise<string>,
): Promise<{ status: number; stdout: string; stderr: string }> {
  try {
    return { status: 0, stdout: await run(), stderr: "" };
  } catch (error) {
    const e = error as { exitCode?: number; message: string };
    const bytes = encodeGitPath(`${e.message}\n`);
    return { status: e.exitCode ?? -1, stdout: "", stderr: String.fromCharCode(...bytes) };
  }
}

/** The native commands and our counterparts, compared by stdout, stderr and exit status. */
async function expectSame(theirs: string, open: () => Promise<Git>, id: string) {
  const cases: [string[], (git: Git) => Promise<string>][] = [
    [["for-each-ref"], async (ours) => (await ours.forEachRef().call()).output],
    [["rev-parse", "x"], async (ours) => `${await ours.revParse().setRevision("x").call()}\n`],
    // (no update-ref command of ours: a branch creation is the same ref transaction)
    [
      ["update-ref", "refs/heads/y", id],
      async (ours) => {
        await ours.branchCreate().setName("y").call();
        return "";
      },
    ],
    [
      ["branch", "z", id],
      async (ours) => {
        await ours.branchCreate().setName("z").call();
        return "";
      },
    ],
  ];
  for (const [args, run] of cases) {
    const native = git(theirs, args);
    const ours = await outcome(async () => run(await open()));
    expect(ours, args.join(" ")).toEqual({
      status: native.status,
      stdout: native.stdout,
      stderr: native.stderr,
    });
    expect(native.status, args.join(" ")).toBe(128);
  }
}

describe("packed-refs with a line too short to be a ref (packed-backend.c die_invalid_line)", () => {
  const contents: [string, (id: string) => string][] = [
    ["a short last line (the issue's file)", (id) => `${id} refs/tags/x\nabc\n`],
    ["a short line in an unsorted file", (id) => `${id} refs/tags/x\nabc\n${id} refs/tags/y\n`],
    [
      "a short line under a header without `sorted`",
      (id) => `# pack-refs with: peeled \n${id} refs/tags/x\nabc\n${id} refs/tags/y\n`,
    ],
    ["a hex-wide line plus one, last", (id) => `${id} refs/tags/x\n${id}x\n`],
    [
      "a hex-wide line plus one, unsorted",
      (id) => `${id} refs/tags/x\n${id}x\n${id} refs/tags/y\n`,
    ],
    ["a second peel line", (id) => `${id} refs/tags/x\n^${id}\n^${id}\n`],
    ["a peel line first", (id) => `^${id}\n${id} refs/tags/x\n`],
    ["a first line that is no header", (id) => `#junk\n${id} refs/tags/x\n`],
    // (the last record, its `^` line unterminated: `unexpected`, naming the ref line)
    ["an unterminated peel line", (id) => `${id} refs/tags/x\n^${id}`],
    [
      "an unterminated peel line under a header",
      (id) => `# pack-refs with: peeled \n${id} refs/tags/x\n^${id}`,
    ],
    [
      "a line one byte short of the hex width plus 2",
      (id) => `${id} refs/tags/x\n${"a".repeat(41)}\n`,
    ],
    ["the header alone, then a short line", () => "# pack-refs with: sorted \nabc\n"],
  ];
  for (const [label, content] of contents) {
    it(`commands die as git does: ${label}`, async () => {
      const { theirs, ours, id } = setup();
      for (const dir of [theirs, ours]) writeFileSync(packedPath(dir), content(id));
      await expectSame(theirs, () => openOursGc(root, root, "ours"), id);
      for (const dir of [theirs, ours]) {
        expect(readFileSync(packedPath(dir), "utf8"), "packed-refs unchanged").toBe(content(id));
      }
    });
  }

  it("a header line of 79, 80 and 100 bytes is cut as git cuts it", async () => {
    for (const length of [79, 80, 100]) {
      const { theirs, ours, id } = setup();
      const header = `#${"h".repeat(length - 1)}`;
      for (const dir of [theirs, ours])
        writeFileSync(packedPath(dir), `${header}\n${id} refs/tags/x\n`);
      await expectSame(theirs, () => openOursGc(root, root, "ours"), id);
      await removeTempDir(root);
      mkdirSync(root, { recursive: true });
    }
  });

  it("a SHA-256 repository measures lines by its hex width", async () => {
    const { theirs, ours, id } = setup({ sha256: true });
    // 60 characters: long enough for SHA-1, too short for SHA-256
    const content = `${id} refs/tags/x\n${"a".repeat(60)}\n`;
    for (const dir of [theirs, ours]) writeFileSync(packedPath(dir), content);
    await expectSame(theirs, () => openOursGc(root, root, "ours"), id);
  });

  it("the store refuses the file (no command)", async () => {
    const { ours, id } = setup();
    mkdirSync(join(ours, ".git", "refs", "tags"), { recursive: true });
    writeFileSync(packedPath(ours), `${id} refs/tags/x\nabc\n`);
    const files = createNodeFilesApi({ rootDir: ours });
    const { history } = await createGitFilesBackend({ files, gitDir: ".git" });
    const refused = await history.refs.set("refs/heads/y", id).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(PackedRefsUnexpectedLineError);
    expect((refused as PackedRefsUnexpectedLineError).line).toBe("abc");
    const listing = async () => {
      for await (const _ of history.refs.list()) {
        // a listing reads packed-refs
      }
    };
    await expect(listing()).rejects.toBeInstanceOf(PackedRefsUnexpectedLineError);
    await expect(history.refs.get("refs/tags/x")).rejects.toBeInstanceOf(
      PackedRefsUnexpectedLineError,
    );
  });
});

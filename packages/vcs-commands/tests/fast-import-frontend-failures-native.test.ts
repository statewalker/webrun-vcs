/**
 * `git fast-import` when its frontend goes away, and `--export-pack-edges` files git cannot
 * open (statewalker/webrun-vcs#741), against native git.
 *
 * A frontend that closes its end of `--cat-blob-fd` (or of stdout) and writes on: git is
 * killed by SIGPIPE at its next answer (common-main.c resets SIGPIPE to the default), so it
 * prints nothing, writes no marks file and moves no ref; ours returns 141 with the same
 * outcome. A pack-edges file `xfopen(fn, "a")` cannot open dies through die_nicely
 * (`fatal: could not open '<path>' for writing: <strerror>`, marks dumped, exit 128).
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type FastImportCommand, marksFilesOf } from "../src/index.js";
import { openOurs } from "./merge-native-helpers.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

let root: string;
let base: string;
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

function git(cwd: string, args: string[], input?: string) {
  const r = spawnSync("git", args, { cwd, env: env(), input, encoding: "latin1" });
  return { status: r.status ?? 1, signal: r.signal, stdout: r.stdout ?? "", stderr: r.stderr };
}

/** Two copies of the base repository. */
let twinCount = 0;
function twins(): { nativeDir: string; oursDir: string } {
  const id = `t${++twinCount}`;
  const nativeDir = join(root, `${id}-native`);
  const oursDir = join(root, `${id}-ours`);
  execFileSync("cp", ["-a", base, nativeDir]);
  execFileSync("cp", ["-a", base, oursDir]);
  return { nativeDir, oursDir };
}

function refs(dir: string): string {
  return git(dir, ["for-each-ref", "--format=%(refname) %(objectname)"]).stdout;
}

function fileOf(dir: string, name: string): string | undefined {
  return existsSync(join(dir, name)) ? readFileSync(join(dir, name), "latin1") : undefined;
}

/** git's stderr without fast-import's crash report line */
function stderrLines(text: string): string {
  return text
    .split("\n")
    .filter((l) => !l.startsWith("fast-import: dumping crash report"))
    .join("\n");
}

const COMMIT = `commit refs/heads/main
mark :1
committer C O Mitter <committer@example.com> 1112911993 -0700
data 3
one
M 100644 inline file
data 4
abc

`;

/**
 * The frontend's script: the first part, then (once one answer arrived on `which`) the
 * frontend closes its end of it and sends the rest.
 */
const FIRST = `${COMMIT}cat-blob :2\n`;
const BLOB = "blob\nmark :2\ndata 4\nabc\n";
const REST = "cat-blob :2\nreset refs/heads/other\nfrom :1\n\ndone\n";

/** Native git with a frontend closing its read end of fd 3 (or stdout) after one answer. */
function nativeFrontendGone(dir: string, which: "cat-blob" | "stdout", first: string) {
  const args = ["fast-import", "--quiet", "--export-marks=marks.out", "--done"];
  if (which === "cat-blob") args.push("--cat-blob-fd=3");
  const child = spawn("git", args, {
    cwd: dir,
    env: env(),
    stdio: ["pipe", "pipe", "pipe", "pipe"],
  });
  const answers = (which === "cat-blob" ? child.stdio[3] : child.stdout) as NodeJS.ReadableStream &
    import("node:net").Socket;
  let stderr = "";
  child.stderr?.on("data", (d) => {
    stderr += d.toString("latin1");
  });
  child.stdin?.on("error", () => undefined);
  child.stdin?.write(first);
  answers.once("data", () => {
    answers.destroy();
    child.stdin?.end(REST);
  });
  return new Promise<{ status: number | null; signal: NodeJS.Signals | null; stderr: string }>(
    (resolve) => child.on("close", (status, signal) => resolve({ status, signal, stderr })),
  );
}

/** Ours with the same frontend: the answers' stream cancelled after the first chunk. */
async function oursFrontendGone(dir: string, which: "cat-blob" | "stdout", first: string) {
  const g = await openOurs(dir);
  const enc = new TextEncoder();
  let feed!: ReadableStreamDefaultController<Uint8Array>;
  const input = new ReadableStream<Uint8Array>({
    start(c) {
      feed = c;
      c.enqueue(enc.encode(first));
    },
  });
  const answers = new TransformStream<Uint8Array, Uint8Array>();
  const reader = answers.readable.getReader();
  const frontend = (async () => {
    await reader.read();
    await reader.cancel();
    feed.enqueue(enc.encode(REST));
    feed.close();
  })();
  const cmd: FastImportCommand = g
    .fastImport()
    .setInput(input)
    .setCompatibility(compatibility)
    .setExportMarks("marks.out")
    .setDone(true)
    .setMarksFiles(marksFilesOf(createNodeFilesApi({ rootDir: dir })));
  if (which === "cat-blob") cmd.setCatBlobOutput(answers.writable);
  else cmd.setOutput(answers.writable);
  const result = await cmd.call();
  await frontend;
  return result;
}

describeGit("fast-import: a frontend that goes away, pack-edges files git cannot open", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "fast-import-frontend-"));
    base = join(root, "base");
    execFileSync("git", ["init", "-q", base], { env: env() });
    mkdirSync(join(base, "dir"));
    const v = /git version (\d+)\.(\d+)/.exec(git(base, ["--version"]).stdout);
    compatibility = v && Number(v[1]) === 2 && Number(v[2]) < 50 ? "2.43" : "2.56";
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  for (const which of ["cat-blob", "stdout"] as const) {
    const what = which === "cat-blob" ? "--cat-blob-fd" : "stdout (a progress line)";
    const first = which === "cat-blob" ? `${BLOB}${FIRST}` : `${BLOB}${COMMIT}progress one\n`;
    it(`the frontend closes ${what} after one answer: killed by SIGPIPE, no marks, no ref`, async () => {
      const { nativeDir, oursDir } = twins();
      const expected = await nativeFrontendGone(nativeDir, which, first);
      expect(expected.signal).toBe("SIGPIPE");
      const actual = await oursFrontendGone(oursDir, which, first);
      expect(actual.exitCode).toBe(141);
      expect(actual.stderr).toBe(expected.stderr);
      expect(fileOf(oursDir, "marks.out")).toBe(fileOf(nativeDir, "marks.out"));
      expect(fileOf(oursDir, "marks.out")).toBeUndefined();
      expect(refs(oursDir)).toBe(refs(nativeDir));
      expect(refs(oursDir)).toBe("");
    });
  }

  const PACK_EDGES: { name: string; args: string[]; stream: string }[] = [
    { name: "a directory", args: ["--export-pack-edges=dir"], stream: "" },
    { name: "a missing directory's file", args: ["--export-pack-edges=missing/x"], stream: "" },
    {
      name: "a directory, after --export-marks",
      args: ["--export-marks=marks.out", "--export-pack-edges=dir"],
      stream: "",
    },
    {
      name: "option git export-pack-edges=<missing>/x, after feature export-marks",
      args: ["--allow-unsafe-features"],
      stream: "feature export-marks=marks.out\noption git export-pack-edges=missing/x\n",
    },
    {
      name: "option git export-pack-edges=<dir>",
      args: ["--allow-unsafe-features"],
      stream: "option git export-pack-edges=dir\n",
    },
  ];
  for (const t of PACK_EDGES) {
    it(`--export-pack-edges naming ${t.name}: git's could not open death`, async () => {
      const { nativeDir, oursDir } = twins();
      const stream = `${t.stream}${BLOB}`;
      const expected = git(nativeDir, ["fast-import", "--quiet", ...t.args], stream);
      const g = await openOurs(oursDir);
      const cmd = g
        .fastImport()
        .setInput(stream)
        .setCompatibility(compatibility)
        .setMarksFiles(marksFilesOf(createNodeFilesApi({ rootDir: oursDir })));
      for (const arg of t.args) {
        const value = arg.slice(arg.indexOf("=") + 1);
        if (arg.startsWith("--export-pack-edges=")) cmd.setExportPackEdges(value);
        else if (arg.startsWith("--export-marks=")) cmd.setExportMarks(value);
        else if (arg === "--allow-unsafe-features") cmd.setAllowUnsafeFeatures(true);
      }
      const out = await cmd.callOutput();
      expect(expected.status).toBe(128);
      expect(out.exitCode).toBe(expected.status);
      expect(out.stderr).toBe(stderrLines(expected.stderr));
      expect(fileOf(oursDir, "marks.out")).toBe(fileOf(nativeDir, "marks.out"));
      expect(existsSync(join(oursDir, "missing"))).toBe(existsSync(join(nativeDir, "missing")));
    });
  }

  it("--export-pack-edges without setMarksFiles refuses as --export-marks does", async () => {
    const { oursDir } = twins();
    const marks = await (await openOurs(oursDir))
      .fastImport()
      .setInput("done\n")
      .setExportMarks("m")
      .call()
      .catch((e: Error) => e.message);
    const edges = await (await openOurs(oursDir))
      .fastImport()
      .setInput("done\n")
      .setExportPackEdges("e")
      .call()
      .catch((e: Error) => e.message);
    expect(typeof edges).toBe("string");
    expect(edges).toBe(marks);
  });

  it("a large cat-blob answer arrives byte for byte, in three chunks", async () => {
    const { oursDir } = twins();
    const size = 3 * 1024 * 1024 + 7;
    const content = new Uint8Array(size);
    for (let i = 0; i < size; i++) content[i] = (i * 31 + (i >> 9)) & 0xff;
    const head = new TextEncoder().encode(`blob\nmark :1\ndata ${size}\n`);
    const tail = new TextEncoder().encode("\ncat-blob :1\n");
    const stream = new Uint8Array(head.length + size + tail.length);
    stream.set(head, 0);
    stream.set(content, head.length);
    stream.set(tail, head.length + size);
    const chunks: Uint8Array[] = [];
    await (await openOurs(oursDir))
      .fastImport()
      .setInput(stream)
      .setCatBlobOutput(
        new WritableStream({
          write(c) {
            chunks.push(c);
          },
        }),
      )
      .call();
    const got = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of chunks) {
      got.set(c, at);
      at += c.length;
    }
    const id = new TextDecoder().decode(got.subarray(0, 40));
    const header = new TextEncoder().encode(`${id} blob ${size}\n`);
    expect(chunks.length).toBe(3);
    expect(got.length).toBe(header.length + size + 1);
    expect(Buffer.from(got.subarray(0, header.length)).equals(Buffer.from(header))).toBe(true);
    expect(
      Buffer.from(got.subarray(header.length, header.length + size)).equals(Buffer.from(content)),
    ).toBe(true);
    expect(got[got.length - 1]).toBe(10);
  });
});

/**
 * JGit's `PatchTest` and `FileHeaderTest` (org.eclipse.jgit.test/tst/org/eclipse/jgit/patch)
 * ported as twins of `git apply`. JGit supplies the patches: `PatchTest`'s fixture files
 * (copied into `tests/fixtures/jgit-patch/`) and the header texts `FileHeaderTest` hands to
 * its parser, put after `diff --git `. Native git decides every result: for each patch, native
 * `git apply` and our `ApplyCommand` run `--numstat`, `--summary`, `--stat`, `--check` and a
 * real apply on twin repositories holding the patch's pre-image, and their exit status,
 * stdout, stderr and worktree must be equal. JGit's parsed fields have no git counterpart of
 * their own: what git makes of a header shows in these outputs (paths, modes, renames, copies,
 * binary sizes) or in its refusal.
 *
 * The pre-image of a text patch is built from its hunks: each hunk's old lines at the line its
 * header names, the lines between them filler, so the patch applies where it says.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createGitFilesBackend, openGitLinkedWorktrees } from "@statewalker/vcs-store-files";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Git } from "../src/index.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { gitAtLeast } from "./native-git-working-copy.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "jgit-patch");

/** A patch, and the files the twins hold before it is applied (committed). */
interface Case {
  patch: Buffer;
  files?: Record<string, Buffer | string>;
  /** Paths made executable in the pre-image */
  executable?: string[];
}

/** git's C quoting undone (`"a/\303\205"`), for the pre-image's paths. */
function unquote(path: string): string {
  if (!path.startsWith('"')) return path;
  const bytes: number[] = [];
  const escapes: Record<string, number> = { n: 10, t: 9, '"': 34, "\\": 92, a: 7, b: 8 };
  for (let i = 1; i < path.length - 1; i++) {
    const c = path[i] as string;
    if (c !== "\\") {
      bytes.push(c.charCodeAt(0));
      continue;
    }
    const next = path[i + 1] as string;
    if (/[0-7]/.test(next)) {
      bytes.push(Number.parseInt(path.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(escapes[next] ?? next.charCodeAt(0));
      i++;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/** The pre-image of every text file a patch modifies or deletes, from its hunks. */
function preimageOf(patch: Buffer): Record<string, string> {
  const files: Record<string, string> = {};
  const lines = patch.toString("latin1").split("\n");
  let path: string | undefined;
  let content: string[] = [];
  let noNewline = false;
  const flush = () => {
    if (path === undefined || content.length === 0) return;
    const text = content.map((l, i) => l ?? `filler ${i + 1}`).join("\n");
    files[path] = noNewline ? text : `${text}\n`;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (line.startsWith("diff --git ")) {
      flush();
      path = undefined;
      content = [];
      noNewline = false;
    } else if (line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) {
      const name = unquote(line.slice(4));
      path = name === "/dev/null" ? undefined : name.replace(/^a\//, "");
    } else if (line.startsWith("@@ ") && path !== undefined) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line) as RegExpExecArray;
      let at = Number(m[1]) - 1;
      let left = m[2] === undefined ? 1 : Number(m[2]);
      let last = "";
      for (i++; i < lines.length; i++) {
        const body = lines[i] as string;
        if (body.startsWith(" ") || body.startsWith("-")) {
          if (left === 0) break;
          content[at++] = body.slice(1);
          left--;
          last = "old";
        } else if (body.startsWith("+")) last = "new";
        else if (body.startsWith("\\")) noNewline ||= last === "old";
        else break;
      }
      i--;
    }
  }
  flush();
  return files;
}

const fixture = (name: string): Case => {
  const patch = readFileSync(join(FIXTURES, `${name}.patch`));
  return { patch, files: preimageOf(patch) };
};

/** `FileHeaderTest`'s header text as the start of a `diff --git` patch. */
const header = (data: string, files?: Record<string, string>): Case => ({
  patch: Buffer.from(`diff --git ${data}`, "latin1"),
  ...(files ? { files } : {}),
});

const ANGSTROM = "Ångström";
const OID = "78981922613b2afb6025042ff6bd878ac1994e85";
const NID = "61780798228d17af2d34fce4cfbdf35556832472";

/** `FileHeaderTest`'s `header(path)`: `a/<path> b/<path>\n--- <path>\n`. */
const gitLine = (path: string) => `a/${path} b/${path}\n`;
const dqGitLine = (path: string) => `"a/${path}" "b/${path}"\n`;

const CASES: Record<string, Case> = {
  // PatchTest
  "PatchTest#testParse_ConfigCaseInsensitive": fixture("testParse_ConfigCaseInsensitive"),
  "PatchTest#testParse_NoBinary": fixture("testParse_NoBinary"),
  "PatchTest#testParse_GitBinaryLiteral": fixture("testParse_GitBinaryLiteral"),
  "PatchTest#testParse_GitBinaryDelta": {
    patch: readFileSync(join(FIXTURES, "testParse_GitBinaryDelta.patch")),
    // the delta's base: 4096 zero bytes are blob 08e7df17..., the patch's old id
    files: { "zero.bin": Buffer.alloc(4096) },
  },
  "PatchTest#testParse_FixNoNewline": fixture("testParse_FixNoNewline"),
  "PatchTest#testParse_AddNoNewline": fixture("testParse_AddNoNewline"),
  // FileHeaderTest
  "FileHeaderTest#testParseGitFileName_Empty": header(""),
  "FileHeaderTest#testParseGitFileName_NoLF": header("a/ b/"),
  "FileHeaderTest#testParseGitFileName_NoSecondLine": header("\n"),
  "FileHeaderTest#testParseGitFileName_EmptyHeader": header("\n\n"),
  "FileHeaderTest#testParseGitFileName_Foo": header(`${gitLine("foo")}--- foo\n`, { foo: "x\n" }),
  "FileHeaderTest#testParseGitFileName_FailFooBar": header("a/foo b/bar\n-", { foo: "x\n" }),
  "FileHeaderTest#testParseGitFileName_FooSpBar": header(`${gitLine("foo bar")}--- foo bar\n`, {
    "foo bar": "x\n",
  }),
  "FileHeaderTest#testParseGitFileName_DqFooTabBar": header(
    `${dqGitLine("foo\\tbar")}--- foo\\tbar\n`,
    { "foo\tbar": "x\n" },
  ),
  "FileHeaderTest#testParseGitFileName_DqFooSpLfNulBar": header(
    `${dqGitLine("foo \\n\\0bar")}--- foo \\n\\0bar\n`,
  ),
  "FileHeaderTest#testParseGitFileName_SrcFooC": header(
    `${gitLine("src/foo/bar/argh/code.c")}--- src/foo/bar/argh/code.c\n`,
    { "src/foo/bar/argh/code.c": "x\n" },
  ),
  "FileHeaderTest#testParseGitFileName_SrcFooCNonStandardPrefix": header(
    "project-v-1.0/src/foo/bar/argh/code.c mydev/src/foo/bar/argh/code.c\n-",
    { "src/foo/bar/argh/code.c": "x\n" },
  ),
  "FileHeaderTest#testParseUnicodeName_NewFile": header(
    '"a/\\303\\205ngstr\\303\\266m" "b/\\303\\205ngstr\\303\\266m"\n' +
      "new file mode 100644\n" +
      "index 0000000..7898192\n" +
      "--- /dev/null\n" +
      '+++ "b/\\303\\205ngstr\\303\\266m"\n' +
      "@@ -0,0 +1 @@\n" +
      "+a\n",
  ),
  "FileHeaderTest#testParseUnicodeName_DeleteFile": header(
    '"a/\\303\\205ngstr\\303\\266m" "b/\\303\\205ngstr\\303\\266m"\n' +
      "deleted file mode 100644\n" +
      "index 7898192..0000000\n" +
      '--- "a/\\303\\205ngstr\\303\\266m"\n' +
      "+++ /dev/null\n" +
      "@@ -1 +0,0 @@\n" +
      "-a\n",
    { [ANGSTROM]: "a\n" },
  ),
  "FileHeaderTest#testParseModeChange": header("a/a b b/a b\nold mode 100644\nnew mode 100755\n", {
    "a b": "x\n",
  }),
  "FileHeaderTest#testParseRename100_NewStyle": header(
    "a/a b/ c/\\303\\205ngstr\\303\\266m\n" +
      "similarity index 100%\n" +
      "rename from a\n" +
      'rename to " c/\\303\\205ngstr\\303\\266m"\n',
    { a: "x\n" },
  ),
  "FileHeaderTest#testParseRename100_OldStyle": header(
    "a/a b/ c/\\303\\205ngstr\\303\\266m\n" +
      "similarity index 100%\n" +
      "rename old a\n" +
      'rename new " c/\\303\\205ngstr\\303\\266m"\n',
    { a: "x\n" },
  ),
  "FileHeaderTest#testParseCopy100": header(
    "a/a b/ c/\\303\\205ngstr\\303\\266m\n" +
      "similarity index 100%\n" +
      "copy from a\n" +
      'copy to " c/\\303\\205ngstr\\303\\266m"\n',
    { a: "x\n" },
  ),
  "FileHeaderTest#testParseFullIndexLine_WithMode": header(
    `a/a b/a\nindex ${OID}..${NID} 100644\n--- a/a\n+++ b/a\n`,
    { a: "a\n" },
  ),
  "FileHeaderTest#testParseFullIndexLine_NoMode": header(
    `a/a b/a\nindex ${OID}..${NID}\n--- a/a\n+++ b/a\n`,
    { a: "a\n" },
  ),
  "FileHeaderTest#testParseAbbrIndexLine_WithMode": header(
    `a/a b/a\nindex ${OID.slice(0, 6)}..${NID.slice(0, 6)} 100644\n--- a/a\n+++ b/a\n`,
    { a: "a\n" },
  ),
  "FileHeaderTest#testParseAbbrIndexLine_NoMode": header(
    `a/a b/a\nindex ${OID.slice(0, 6)}..${NID.slice(0, 6)}\n--- a/a\n+++ b/a\n`,
    { a: "a\n" },
  ),
};

/** JGit methods with no `git apply` counterpart, and why. */
const NOT_PORTABLE: Record<string, string> = {
  "PatchTest#testEmpty":
    "a Patch object nothing was parsed into: git apply has no patch before it reads one",
};

/** The `@Test` methods of both classes. */
const JGIT_METHODS = [...Object.keys(CASES), ...Object.keys(NOT_PORTABLE)];

/** `git apply` runs compared on each case; the real apply last. */
const RUNS: string[][] = [["--numstat"], ["--summary"], ["--stat"], ["--check"], []];

describe("JGit PatchTest and FileHeaderTest: every method is ported or listed as not portable", () => {
  it("covers the classes", () => {
    const count = (cls: string) => JGIT_METHODS.filter((m) => m.startsWith(`${cls}#`)).length;
    expect(count("PatchTest")).toBe(7);
    expect(count("FileHeaderTest")).toBe(21);
  });
});

describeGit("JGit PatchTest and FileHeaderTest twins (git apply)", () => {
  let root = "";
  let home = "";
  let modern = true;
  const env = () => nativeGitEnv(home);
  const run = (cwd: string, args: string[], input?: Buffer) => {
    const r = spawnSync("git", args, { cwd, env: env(), input: input ?? "" });
    return { status: r.status ?? 1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
  };

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "jgit-patch-native-"));
    home = join(root, "home");
    mkdirSync(home, { recursive: true });
    modern = gitAtLeast(run(root, ["--version"]).stdout, 2, 46);
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  /** The worktree (`.git` left out) as one comparable text. */
  const snapshot = (dir: string): string => {
    const out: string[] = [];
    const walk = (rel: string) => {
      for (const name of readdirSync(join(dir, rel)).sort()) {
        if (!rel && name === ".git") continue;
        const p = rel ? `${rel}/${name}` : name;
        const st = lstatSync(join(dir, p));
        if (st.isDirectory()) walk(p);
        else {
          const x = st.mode & 0o100 ? "x" : "-";
          out.push(`${p} ${x} ${readFileSync(join(dir, p)).toString("base64")}`);
        }
      }
    };
    walk("");
    return out.join("\n");
  };

  let n = 0;
  for (const [method, c] of Object.entries(CASES)) {
    it(`JGit ${method}`, async () => {
      const base = join(root, `c${n++}`);
      const twins = { native: join(base, "native"), ours: join(base, "ours") };
      for (const dir of Object.values(twins)) {
        mkdirSync(dir, { recursive: true });
        run(dir, ["init", "-q", "-b", "main"]);
        for (const [path, content] of Object.entries(c.files ?? {})) {
          mkdirSync(join(dir, path, ".."), { recursive: true });
          writeFileSync(join(dir, path), content);
          if (c.executable?.includes(path)) chmodSync(join(dir, path), 0o755);
        }
        run(dir, ["add", "-A"]);
        run(dir, ["commit", "-q", "--allow-empty", "-m", "base"]);
      }
      for (const args of RUNS) {
        const label = `${method}: git apply ${args.join(" ")}`;
        const native = run(twins.native, ["apply", ...args], c.patch);
        const files = createNodeFilesApi({ rootDir: twins.ours });
        const environment = createNodeGitHostEnvironment({ env: env() });
        const { history } = await createGitFilesBackend({ files, gitDir: ".git" });
        const worktrees = await openGitLinkedWorktrees({
          files,
          gitDir: ".git",
          history,
          environment,
        });
        const git = Git.fromWorkingCopy(await worktrees.openCurrent());
        let command = git.apply().addPatch(new Uint8Array(c.patch));
        if (!modern) command = command.setLegacyMessages(true);
        if (args[0] === "--numstat") command = command.setNumstat(true);
        if (args[0] === "--summary") command = command.setSummary(true);
        if (args[0] === "--stat") command = command.setStat(true);
        if (args[0] === "--check") command = command.setCheck(true);
        const r = await command.call();
        git.close();
        const ours = { status: r.exitCode, stdout: r.output, stderr: r.errors };
        expect(ours, label).toEqual(native);
        expect(snapshot(twins.ours), label).toBe(snapshot(twins.native));
      }
    });
  }
});

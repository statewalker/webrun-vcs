/**
 * The EOIE (end of index entries) and IEOT (index entry offset table) extensions against
 * native git (read-cache.c `do_write_index`, `record_eoie`, `record_ieot`): with each
 * combination of `index.recordEndOfIndexEntries`, `index.recordOffsetTable` and
 * `index.threads`, the index ours writes after `git add` / `git update-index` equals native
 * git's byte for byte. git's `t/` has no test of these writes (its suite unsets
 * `GIT_TEST_INDEX_THREADS` around them), so the scenarios are ours, native git the oracle.
 *
 * Every step runs twice in one directory from the same index file (its bytes and mtime put
 * back in between, and any shared index removed): once by native git, once by ours. The index
 * bytes (and the shared index files of a split index) must be equal, and native `git fsck`
 * and `git ls-files --debug` must read ours.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeGitHostEnvironment } from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { GitApiError } from "../src/index.js";
import { gitOk, openOurs, put } from "./merge-native-helpers.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

let root: string;
let counter = 0;
/** What the running scenario is, for failure messages. */
let label = "";

function run(cwd: string, args: string[], input?: string) {
  const r = spawnSync("git", args, {
    cwd,
    env: nativeGitEnv(root),
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    ...(input !== undefined ? { input } : {}),
  });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** A fresh repository: `config` set, `build` run, every file dated in the past, refreshed. */
function fixture(
  config: Record<string, string>,
  build: (dir: string) => void,
  initArgs: string[] = [],
): string {
  const dir = join(root, `r${counter++}`);
  gitOk(root, root, "init", "-q", "-b", "main", ...initArgs, dir);
  for (const [key, value] of Object.entries(config)) gitOk(root, dir, "config", key, value);
  build(dir);
  const past = new Date("2020-01-01T00:00:00Z");
  const date = (rel: string) => {
    for (const name of readdirSync(join(dir, rel))) {
      if (rel === "" && name === ".git") continue;
      const path = join(rel, name);
      if (statSync(join(dir, path)).isDirectory()) date(path);
      utimesSync(join(dir, path), past, past);
    }
  };
  date("");
  run(dir, ["update-index", "-q", "--refresh"]);
  return dir;
}

/** The index and the shared index files of `dir`, by name, as hex. */
function indexFiles(dir: string): Record<string, string> {
  const gitDir = join(dir, ".git");
  const out: Record<string, string> = {};
  for (const name of readdirSync(gitDir).sort()) {
    if (name === "index" || name.startsWith("sharedindex.")) {
      out[name] = readFileSync(join(gitDir, name)).toString("hex");
    }
  }
  return out;
}

type Step =
  | { kind: "add"; paths: string[] }
  | { kind: "update-index"; args: string[]; input?: string };

/** Our run of a step: its exit status and what it printed on stderr. */
async function ours(dir: string, s: Step): Promise<{ status: number; stderr: string }> {
  const git = await openOurs(dir);
  if (s.kind === "add") {
    const cmd = git.add();
    for (const p of s.paths) cmd.addFilepattern(p);
    try {
      const { warnings } = await cmd.call();
      return { status: 0, stderr: warnings.map((w) => `${w}\n`).join("") };
    } catch (error) {
      if (!(error instanceof GitApiError)) throw error;
      return { status: error.exitCode, stderr: `${error.message}\n` };
    }
  }
  const cmd = git.updateIndex();
  for (const arg of s.args) {
    if (arg === "--add") cmd.setAdd();
    else if (arg === "--index-info") cmd.setIndexInfo(s.input ?? "");
    else if (arg === "--force-write-index") cmd.setForceWriteIndex();
    else if (arg === "--fsmonitor") cmd.setFsmonitor(true);
    else cmd.addPath(arg);
  }
  try {
    const { exitCode, errors } = await cmd.call();
    return { status: exitCode, stderr: errors };
  } catch (error) {
    if (!(error instanceof GitApiError)) throw error;
    return { status: error.exitCode, stderr: `${error.message}\n` };
  }
}

/** One step: native git, the index files put back, ours; then both compared. */
async function step(dir: string, s: Step): Promise<Record<string, string>> {
  const index = join(dir, ".git", "index");
  const before = indexFiles(dir);
  const time = existsSync(index) ? statSync(index).mtime : undefined;
  const native =
    s.kind === "add"
      ? run(dir, ["add", ...s.paths])
      : run(dir, ["update-index", ...s.args], s.input);
  const expected = indexFiles(dir);
  const fsckArgs = ["fsck", "--no-dangling", "--connectivity-only", "--cache"];
  const nativeFsck = run(dir, fsckArgs).status;
  const restore = () => {
    for (const name of Object.keys(indexFiles(dir))) rmSync(join(dir, ".git", name));
    for (const [name, hex] of Object.entries(before)) {
      writeFileSync(join(dir, ".git", name), Buffer.from(hex, "hex"));
    }
    if (time) utimesSync(index, time, time);
  };
  restore();
  expect(await ours(dir, s), label).toEqual({ status: native.status, stderr: native.stderr });
  expect(indexFiles(dir), label).toEqual(expected);
  // a death (a value git cannot parse): nothing written, nothing more to read
  if (native.status !== 0) return expected;
  // native git reads ours (a sparse index: native fsck reports the root tree it left
  // uncomputed missing in its own index, where ours stored it)
  if (nativeFsck === 0) expect(run(dir, fsckArgs), label).toMatchObject({ status: 0 });
  const debug = run(dir, ["ls-files", "--debug"]);
  expect(debug.status, label).toBe(0);
  expect(debug.stderr, label).toBe("");
  return expected;
}

/** The extension signatures of an index file, in order (SHA-1 or `rawLength`-byte trailer). */
function extensionsOf(bytes: Buffer, rawLength = 20): string[] {
  const count = bytes.readUInt32BE(8);
  const version = bytes.readUInt32BE(4);
  let at = 12;
  let previous = 0;
  for (let i = 0; i < count; i++) {
    const flags = bytes.readUInt16BE(at + 40 + rawLength);
    const infoLen = 40 + rawLength + 2 + (flags & 0x4000 ? 2 : 0);
    if (version === 4) {
      let p = at + infoLen;
      let v = bytes[p] as number;
      let removed = v & 0x7f;
      while (v & 0x80) {
        v = bytes[++p] as number;
        removed = ((removed + 1) << 7) | (v & 0x7f);
      }
      const nul = bytes.indexOf(0, p + 1);
      previous = previous - removed + (nul - p - 1);
      at = nul + 1;
    } else {
      const nul = bytes.indexOf(0, at + infoLen);
      at += (nul - at + 8) & ~7;
    }
  }
  const out: string[] = [];
  while (at + 8 <= bytes.length - rawLength) {
    out.push(bytes.toString("latin1", at, at + 4));
    at += 8 + bytes.readUInt32BE(at + 4);
  }
  return out;
}

/** `n` files under a few directories, in the worktree. */
function manyFiles(dir: string, n: number, prefix = ""): void {
  for (let i = 0; i < n; i++) put(dir, `${prefix}d${i % 7}/f${i}.txt`, `${i}\n`);
}

const UNSET = undefined;
const BOOLS = [UNSET, "true", "false"] as const;
const THREADS = [UNSET, "true", "false", "0", "1", "2", "3", "-2"] as const;

describeGit("EOIE and IEOT index extensions against native git", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "index-offsets-native-"));
  });

  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  beforeEach(() => {
    label = expect.getState().currentTestName ?? "";
  });

  // Every combination of the three settings, one suite each (so no single test nears the
  // timeout on a loaded runner: statewalker/webrun-vcs#836): the fixture is built once per
  // combination, then `add` and `update-index --add` (which runs on add's result) are one
  // test each, both compared byte for byte with native git.
  const seen = new Set<string>();
  const combinations: Record<string, string>[] = [];
  for (const eoie of BOOLS) {
    for (const ieot of BOOLS) {
      for (const threads of THREADS) {
        const config: Record<string, string> = {};
        if (eoie !== UNSET) config["index.recordEndOfIndexEntries"] = eoie;
        if (ieot !== UNSET) config["index.recordOffsetTable"] = ieot;
        if (threads !== UNSET) config["index.threads"] = threads;
        combinations.push(config);
      }
    }
  }

  describe.each(combinations.map((config) => [JSON.stringify(config), config] as const))(
    "every combination of the three settings writes git's bytes: %s",
    (_name, config) => {
      let dir: string;
      beforeAll(() => {
        dir = fixture(config, (d) => {
          manyFiles(d, 11);
          gitOk(root, d, "add", ".");
        });
        put(dir, "new/one.txt", "one\n");
        put(dir, "new/two.txt", "two\n");
      });

      it("add", async () => {
        await step(dir, { kind: "add", paths: ["new/one.txt"] });
      });

      it("update-index", async () => {
        const after = await step(dir, { kind: "update-index", args: ["--add", "new/two.txt"] });
        seen.add(extensionsOf(Buffer.from(after.index as string, "hex")).join(","));
      });
    },
  );

  it("the combinations reach every shape: nothing, EOIE alone, IEOT alone, both", () => {
    expect([...seen].sort()).toEqual(["", "EOIE", "IEOT", "IEOT,EOIE"].sort());
  });

  it("version 4: each IEOT block starts its names afresh", async () => {
    for (const threads of ["2", "3", "5", "40"]) {
      const dir = fixture({ "index.version": "4", "index.threads": threads }, (d) => {
        manyFiles(d, 103);
        gitOk(root, d, "add", ".");
      });
      put(dir, "d3/zz.txt", "zz\n");
      await step(dir, { kind: "add", paths: ["d3/zz.txt"] });
    }
  });

  it("an index of many entries: several IEOT blocks under index.threads=true and a number", async () => {
    const entries = 24_000;
    const blob = gitOk(root, root, "hash-object", "--stdin").trim();
    const info = Array.from(
      { length: entries },
      (_, i) => `100644 ${blob}\tdir${Math.floor(i / 1000)}/file${i}`,
    ).join("\n");
    for (const config of <Record<string, string>[]>[
      { "index.threads": "true" },
      { "index.threads": "true", "index.version": "4" },
      { "index.threads": "4", "index.recordEndOfIndexEntries": "false" },
    ]) {
      label = JSON.stringify(config);
      // (the empty blob, written in each repository: native fsck checks the entries' objects)
      const dir = fixture(config, (d) => gitOk(root, d, "hash-object", "-w", "--stdin"));
      const after = await step(dir, {
        kind: "update-index",
        args: ["--add", "--index-info"],
        input: `${info}\n`,
      });
      const exts = extensionsOf(Buffer.from(after.index as string, "hex"));
      expect(exts).toContain("IEOT");
      // native threaded loading reads ours (the offsets must be right)
      const threaded = run(dir, ["-c", "index.threads=3", "ls-files"]);
      expect(threaded.status).toBe(0);
      expect(threaded.stdout.split("\n").length - 1).toBe(entries);
    }
  });

  it("with a split index, the shared index and the split file both carry them", async () => {
    const dir = fixture({ "core.splitIndex": "true", "index.threads": "2" }, (d) => {
      manyFiles(d, 9);
      gitOk(root, d, "add", ".");
    });
    put(dir, "extra.txt", "extra\n");
    await step(dir, { kind: "add", paths: ["extra.txt"] });
    put(dir, "d1/more.txt", "more\n");
    await step(dir, { kind: "update-index", args: ["--add", "d1/more.txt"] });
    const files = indexFiles(dir);
    expect(Object.keys(files).some((n) => n.startsWith("sharedindex."))).toBe(true);
    expect(extensionsOf(Buffer.from(files.index as string, "hex"))).toEqual([
      "IEOT",
      "link",
      "EOIE",
    ]);
  });

  it("with a sparse index and an untracked cache, in git's order", async () => {
    const dir = fixture(
      {
        "index.threads": "2",
        "core.untrackedCache": "true",
        "core.sparseCheckout": "true",
        "core.sparseCheckoutCone": "true",
        "index.sparse": "true",
        // (2.5x hints when a command expands the sparse index; 2.43 has no such advice)
        "advice.sparseIndexExpanded": "false",
      },
      (d) => {
        manyFiles(d, 14, "in/");
        manyFiles(d, 14, "out/");
        gitOk(root, d, "add", ".");
        gitOk(root, d, "commit", "-q", "-m", "base");
        gitOk(root, d, "sparse-checkout", "set", "in");
      },
    );
    put(dir, "in/new.txt", "new\n");
    const after = await step(dir, { kind: "add", paths: ["in/new.txt"] });
    expect(extensionsOf(Buffer.from(after.index as string, "hex"))).toEqual([
      "IEOT",
      "TREE",
      "UNTR",
      "sdir",
      "EOIE",
    ]);
  });

  it("with an fsmonitor extension (core.fsmonitor=true, no daemon: builtin:fake)", async () => {
    const dir = fixture({ "index.threads": "2", "core.fsmonitor": "true" }, (d) => {
      manyFiles(d, 8);
      gitOk(root, d, "add", ".");
    });
    const after = await step(dir, { kind: "update-index", args: ["--fsmonitor"] });
    expect(extensionsOf(Buffer.from(after.index as string, "hex"))).toEqual([
      "IEOT",
      "FSMN",
      "EOIE",
    ]);
  });

  it("a corrupt EOIE or IEOT is ignored by readers and written afresh", async () => {
    for (const signature of ["EOIE", "IEOT"]) {
      const dir = fixture({ "index.threads": "3" }, (d) => {
        manyFiles(d, 12);
        gitOk(root, d, "add", ".");
      });
      const index = join(dir, ".git", "index");
      const bytes = readFileSync(index);
      const at = bytes.lastIndexOf(Buffer.from(signature, "latin1"));
      expect(at).toBeGreaterThan(0);
      // the extension's payload garbled (EOIE's hash, IEOT's version), the trailer fixed up
      bytes.writeUInt32BE(0xdeadbeef, at + 8 + (signature === "EOIE" ? 4 : 0));
      const body = bytes.subarray(0, bytes.length - 20);
      createHash("sha1")
        .update(body)
        .digest()
        .copy(bytes, bytes.length - 20);
      writeFileSync(index, bytes);
      expect(run(dir, ["ls-files", "--debug"]).status).toBe(0);
      const listed = await (await openOurs(dir)).lsFiles().callOutput();
      const native = run(dir, ["ls-files"]);
      expect(new TextDecoder().decode(listed.stdout)).toBe(native.stdout);
      expect(listed.stderr).toBe(native.stderr);
      put(dir, "late.txt", "late\n");
      await step(dir, { kind: "add", paths: ["late.txt"] });
    }
  });

  it("ours reads an index native git wrote with both", async () => {
    const dir = fixture({ "index.threads": "4" }, (d) => {
      manyFiles(d, 40);
      gitOk(root, d, "add", ".");
    });
    expect(extensionsOf(readFileSync(join(dir, ".git", "index")))).toEqual(["IEOT", "EOIE"]);
    const { stdout } = await (await openOurs(dir)).lsFiles().setStage(true).callOutput();
    expect(new TextDecoder().decode(stdout)).toBe(run(dir, ["ls-files", "--stage"]).stdout);
  });

  it("SHA-256: EOIE's hash and the trailer are 32 bytes", async () => {
    const dir = fixture(
      { "index.threads": "3" },
      (d) => {
        manyFiles(d, 10);
        gitOk(root, d, "add", ".");
      },
      ["--object-format=sha256"],
    );
    put(dir, "sha.txt", "sha\n");
    const after = await step(dir, { kind: "add", paths: ["sha.txt"] });
    expect(extensionsOf(Buffer.from(after.index as string, "hex"), 32)).toEqual(["IEOT", "EOIE"]);
  });
});

/**
 * `dir`'s index with its IEOT garbled as read-cache.c's `read_ieot_extension` refuses it:
 * `version` writes another version word, `empty` leaves the version alone and no entries
 * (an extension of 4 bytes); the EOIE's hash of the headers and the trailer are made again,
 * so the EOIE stays valid and git goes on to the IEOT.
 */
function garbleIeot(dir: string, how: "version" | "empty", rawLength = 20): void {
  const hashName = rawLength === 32 ? "sha256" : "sha1";
  const index = join(dir, ".git", "index");
  const bytes = readFileSync(index);
  const at = bytes.lastIndexOf(Buffer.from("IEOT", "latin1"));
  expect(at).toBeGreaterThan(0);
  const size = bytes.readUInt32BE(at + 4);
  const ext =
    how === "version"
      ? Buffer.concat([
          bytes.subarray(at, at + 8),
          Buffer.from([0, 0, 0, 7]),
          bytes.subarray(at + 12, at + 8 + size),
        ])
      : Buffer.concat([Buffer.from("IEOT", "latin1"), Buffer.from([0, 0, 0, 4, 0, 0, 0, 1])]);
  let out = Buffer.concat([
    bytes.subarray(0, at),
    ext,
    bytes.subarray(at + 8 + size, bytes.length - rawLength),
  ]);
  const eoie = out.lastIndexOf(Buffer.from("EOIE", "latin1"));
  const start = out.readUInt32BE(eoie + 8);
  const hash = createHash(hashName);
  for (let p = start; p < eoie; p += 8 + out.readUInt32BE(p + 4))
    hash.update(out.subarray(p, p + 8));
  hash.digest().copy(out, eoie + 12);
  out = Buffer.concat([out, createHash(hashName).update(out).digest()]);
  writeFileSync(index, out);
}

describeGit("index reads and writes against git's IEOT errors and config deaths", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "index-offsets-errors-native-"));
  });

  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  beforeEach(() => {
    label = expect.getState().currentTestName ?? "";
  });

  /** A repository whose index native git wrote with IEOT and EOIE, `config` set after. */
  function threaded(config: Record<string, string> = {}): string {
    const dir = fixture({ "index.threads": "3" }, (d) => {
      manyFiles(d, 12);
      gitOk(root, d, "add", ".");
    });
    gitOk(root, dir, "config", "--unset", "index.threads");
    for (const [key, value] of Object.entries(config)) gitOk(root, dir, "config", key, value);
    return dir;
  }

  async function oursStatus(
    dir: string,
  ): Promise<{ status: number; stdout: string; stderr: string }> {
    try {
      const out = await (await openOurs(dir)).status().callText({ format: "porcelain" });
      return { status: 0, stdout: out.text, stderr: out.warnings.map((w) => `${w}\n`).join("") };
    } catch (error) {
      if (!(error instanceof GitApiError)) throw error;
      return { status: error.exitCode, stdout: "", stderr: `${error.message}\n` };
    }
  }

  async function oursLsFiles(
    dir: string,
  ): Promise<{ status: number; stdout: string; stderr: string }> {
    const out = await (await openOurs(dir)).lsFiles().callOutput();
    return {
      status: out.exitCode,
      stdout: new TextDecoder().decode(out.stdout),
      stderr: out.stderr,
    };
  }

  it("a garbled IEOT version or no IEOT entries under index.threads (status, ls-files)", async () => {
    for (const how of ["version", "empty"] as const) {
      // 3 threads: one for the EOIE, two left, so the IEOT is read; 2 and true (few entries) never
      for (const threads of ["3", "2", "true", "-1"]) {
        label = `${how} index.threads=${threads}`;
        const dir = threaded({ "index.threads": threads });
        garbleIeot(dir, how);
        const before = readFileSync(join(dir, ".git", "index"));
        const nativeStatus = run(dir, ["status", "--porcelain"]);
        if (threads === "3") expect(nativeStatus.stderr, label).toMatch(/^error: invalid /);
        writeFileSync(join(dir, ".git", "index"), before);
        expect(await oursStatus(dir), label).toEqual(nativeStatus);
        writeFileSync(join(dir, ".git", "index"), before);
        const nativeLs = run(dir, ["ls-files"]);
        expect(await oursLsFiles(dir), label).toEqual(nativeLs);
      }
    }
  });

  it("SHA-256: git's reader takes no EOIE (EOIE_SIZE is SHA-1's), so a garbled IEOT prints nothing", async () => {
    const dir = fixture(
      { "index.threads": "3" },
      (d) => {
        manyFiles(d, 12);
        gitOk(root, d, "add", ".");
      },
      ["--object-format=sha256"],
    );
    garbleIeot(dir, "version", 32);
    const nativeStatus = run(dir, ["status", "--porcelain"]);
    expect(nativeStatus.stderr).toBe("");
    expect(await oursStatus(dir)).toEqual(nativeStatus);
    expect(await oursLsFiles(dir)).toEqual(run(dir, ["ls-files"]));
  });

  it("an index.threads past an int dies 'out of range'", async () => {
    for (const value of ["4294967296", "3g", "-3000000000"]) {
      label = value;
      const dir = threaded({ "index.threads": value });
      const native = run(dir, ["ls-files"]);
      expect(native.stderr, label).toMatch(/out of range\n$/);
      expect(await oursLsFiles(dir), label).toEqual(native);
      put(dir, "new.txt", "new\n");
      await step(dir, { kind: "add", paths: ["new.txt"] });
    }
  });

  it("index.threads digits past intmax_t with a bad unit: strtoimax's ERANGE first (#661)", async () => {
    for (const value of [
      "99999999999999999999x",
      "0xFFFFFFFFFFFFFFFFFz",
      "10000000000000000000x",
      "-99999999999999999999x",
      "9999999999x",
      "1constructor",
      "1\u212a", // a Kelvin sign: strcasecmp folds ASCII only
    ]) {
      label = value;
      const dir = threaded({ "index.threads": value });
      const native = run(dir, ["ls-files"]);
      expect(native.status, label).toBe(128);
      expect(await oursLsFiles(dir), label).toEqual(native);
      expect(await oursStatus(dir), label).toEqual(run(dir, ["status", "--porcelain"]));
    }
  });

  it("an index.threads git cannot parse dies on every index read and write", async () => {
    const dir = threaded({ "index.threads": "bogus" });
    const index = join(dir, ".git", "index");
    const before = readFileSync(index);
    const nativeStatus = run(dir, ["status", "--porcelain"]);
    expect(nativeStatus.status).toBe(128);
    expect(await oursStatus(dir)).toEqual(nativeStatus);
    expect(await oursLsFiles(dir)).toEqual(run(dir, ["ls-files"]));
    put(dir, "new.txt", "new\n");
    await step(dir, { kind: "add", paths: ["new.txt"] });
    await step(dir, { kind: "update-index", args: ["--add", "new.txt"] });
    expect(readFileSync(index).equals(before)).toBe(true);
    // no index file: nothing read, the write dies
    rmSync(index);
    const nativeLs = run(dir, ["ls-files"]);
    expect(nativeLs.status).toBe(0);
    expect(await oursLsFiles(dir)).toEqual(nativeLs);
    await step(dir, { kind: "add", paths: ["new.txt"] });
    expect(existsSync(index)).toBe(false);
  });

  it("from the command line (-c): git's line names no file", async () => {
    const dir = threaded();
    const cl = (key: string, value: string) => ({
      ...nativeGitEnv(root),
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_2: key,
      GIT_CONFIG_VALUE_2: value,
    });
    const index = join(dir, ".git", "index");
    const before = readFileSync(index);
    put(dir, "new.txt", "new\n");
    for (const [key, value, args] of <[string, string, string[]][]>[
      ["index.threads", "bogus", ["ls-files"]],
      ["index.threads", "bogus", ["add", "new.txt"]],
      ["index.recordOffsetTable", "bogus", ["ls-files"]],
      ["index.recordOffsetTable", "bogus", ["add", "new.txt"]],
      ["index.recordEndOfIndexEntries", "bogus", ["add", "new.txt"]],
    ]) {
      label = `-c ${key}=${value} ${args[0]}`;
      writeFileSync(index, before);
      const env = cl(key, value);
      const native = spawnSync("git", args, { cwd: dir, env, encoding: "utf8" });
      const theirs = readFileSync(index);
      writeFileSync(index, before);
      const git = await openOurs(dir, createNodeGitHostEnvironment({ env }));
      let got: { status: number; stderr: string };
      if (args[0] === "ls-files") {
        const out = await git.lsFiles().callOutput();
        got = { status: out.exitCode, stderr: out.stderr };
      } else {
        try {
          const { warnings } = await git.add().addFilepattern("new.txt").call();
          got = { status: 0, stderr: warnings.map((w) => `${w}\n`).join("") };
        } catch (error) {
          if (!(error instanceof GitApiError)) throw error;
          got = { status: error.exitCode, stderr: `${error.message}\n` };
        }
      }
      expect(got, label).toEqual({ status: native.status, stderr: native.stderr });
      if (native.status !== 0) expect(readFileSync(index).equals(theirs), label).toBe(true);
    }
  });

  it("index.recordOffsetTable and index.recordEndOfIndexEntries git cannot parse die on a write", async () => {
    for (const config of <Record<string, string>[]>[
      { "index.recordOffsetTable": "bogus" },
      { "index.recordOffsetTable": "bogus", "index.threads": "2" },
      { "index.recordOffsetTable": "bogus", "index.threads": "false" },
      { "index.recordEndOfIndexEntries": "bogus" },
      {
        "index.recordEndOfIndexEntries": "bogus",
        "index.recordOffsetTable": "bogus",
        "index.threads": "4",
      },
      { "index.recordEndOfIndexEntries": "bogus", "index.threads": "bogus" },
    ]) {
      label = JSON.stringify(config);
      const dir = threaded(config);
      // a read alone (ls-files) never dies on them
      expect(await oursLsFiles(dir), label).toEqual(run(dir, ["ls-files"]));
      put(dir, "new.txt", "new\n");
      await step(dir, { kind: "add", paths: ["new.txt"] });
      await step(dir, { kind: "update-index", args: ["--add", "new.txt"] });
    }
  });
});

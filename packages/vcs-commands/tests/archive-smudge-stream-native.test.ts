/**
 * `git archive` of files a filter driver smudges as a stream (`FilterDriver.smudgeStream`,
 * statewalker/webrun-vcs#914): Git LFS pointers archived through `createLfsFilterDriver`,
 * the objects read from `.git/lfs/objects` as they are written, never held whole. Native git
 * runs an equivalent `filter.lfs.smudge` script (no git-lfs needed); tar and tgz archives
 * must be git's bytes, zip ones too while the file is not above `core.bigFileThreshold`
 * (above it ours writes a streamed entry with a data descriptor, a deliberate divergence:
 * git would hold the file whole). With a worktree (the content filter) and bare (host
 * drivers through `setFilterDrivers`).
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createFilesLfsStore,
  createLfsFilterDriver,
  formatLfsPointer,
} from "@statewalker/vcs-transport-lfs";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
} from "@statewalker/vcs-utils-node/files";
import {
  type FilterDriver,
  type FilterDriverContext,
  installContentFilter,
} from "@statewalker/vcs-working-tree";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Git } from "../src/index.js";
import {
  archiveEnv,
  genrandom,
  nativeArchive,
  normalizeTgz,
  normalizeZip,
  openArchiveRepo,
  oursArchive,
} from "./archive-native-support.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

const BIG = 3 * 1024 * 1024;

let root = "";
let home = "";

function git(dir: string, args: string[]): string {
  return execFileSync("git", args, { cwd: dir, env: archiveEnv(home), encoding: "latin1" });
}

/** What the recording driver saw: whole smudges, streamed ones and their chunks. */
interface DriverLog {
  smudged: string[];
  streamed: string[];
  largestChunk: number;
  events: string[];
}

/** The LFS driver over `<dir>/<gitDir>/lfs`, recording what it hands over. */
function lfsDriver(dir: string, gitDir: string, log: DriverLog): FilterDriver {
  const inner = createLfsFilterDriver(
    createFilesLfsStore(createNodeFilesApi({ rootDir: dir }), gitDir),
  );
  return {
    required: true,
    smudge: async (content: Uint8Array, context: FilterDriverContext) => {
      log.smudged.push(context.path);
      return inner.smudge(content, context);
    },
    smudgeStream: async (content: Uint8Array, context: FilterDriverContext) => {
      const out = await inner.smudgeStream(content, context);
      if (!out) return out;
      log.streamed.push(context.path);
      async function* recorded() {
        for await (const chunk of out?.stream ?? []) {
          log.largestChunk = Math.max(log.largestChunk, chunk.length);
          log.events.push(`driver:${context.path}`);
          yield chunk;
        }
      }
      return { size: out.size, stream: recorded() };
    },
  };
}

const newLog = (): DriverLog => ({ smudged: [], streamed: [], largestChunk: 0, events: [] });

/** A repository of LFS pointers (`big.bin`, `small.bin`) and a plain file, objects stored. */
function lfsRepo(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  const objects = join(dir, ".git", "lfs", "objects");
  const pointer = (content: Buffer) => {
    const oid = createHash("sha256").update(content).digest("hex");
    const at = join(objects, oid.slice(0, 2), oid.slice(2, 4));
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, oid), content);
    return formatLfsPointer({ oid, size: content.length });
  };
  writeFileSync(join(dir, "big.bin"), pointer(genrandom("big", BIG)));
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "small.bin"), pointer(genrandom("small", 1000)));
  writeFileSync(join(dir, "plain.txt"), "plain\n");
  git(dir, ["add", "."]);
  // added before the attributes: the pointers are the blobs
  writeFileSync(join(dir, ".gitattributes"), "*.bin filter=lfs\n");
  git(dir, ["add", ".gitattributes"]);
  git(dir, ["commit", "-q", "-m", "lfs"]);
  return dir;
}

/** `filter.lfs.smudge`: native git's equivalent of the driver (the object for a pointer). */
function configureNativeSmudge(dir: string, objects: string): void {
  const script = join(root, "lfs-smudge.sh");
  writeFileSync(
    script,
    [
      'oid=$(sed -n "s/^oid sha256://p")',
      'a=$(printf %s "$oid" | cut -c1-2)',
      'b=$(printf %s "$oid" | cut -c3-4)',
      'exec cat "$1/$a/$b/$oid"',
      "",
    ].join("\n"),
  );
  git(dir, ["config", "filter.lfs.smudge", `sh ${script} ${objects}`]);
  git(dir, ["config", "filter.lfs.required", "true"]);
}

/** Our working copy given the LFS driver through its content filter. */
function withContentFilter(driver: FilterDriver) {
  return (ours: Git) => {
    const wc = ours.workingCopy;
    installContentFilter(
      { history: wc.history, checkout: wc.checkout, worktree: wc.worktree, config: wc.config },
      {
        filterDrivers: { lfs: driver },
        environment: createNodeGitHostEnvironment({ env: archiveEnv(home) }),
      },
    );
  };
}

/**
 * Our `callStream()` of `HEAD` in `format`, each chunk it gives logged beside the driver's,
 * so the log shows whether the archive left before the driver's stream ended.
 */
async function streamedRun(
  dir: string,
  format: string,
  log: DriverLog,
  setup: { prepare?: (git: Git) => void; driver?: FilterDriver },
): Promise<Buffer> {
  const ours = await openArchiveRepo(home, dir);
  setup.prepare?.(ours);
  const cmd = ours.archive().setFormat(format).setTree("HEAD");
  if (setup.driver) cmd.setFilterDrivers({ lfs: setup.driver });
  const chunks: Buffer[] = [];
  for await (const chunk of cmd.callStream()) {
    log.events.push("out");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/**
 * `big.bin`'s stream was written as it came: archive bytes left between its first chunk
 * and its last, so the file was never held whole.
 */
function expectInterleaved(log: DriverLog): void {
  const first = log.events.indexOf("driver:big.bin");
  const last = log.events.lastIndexOf("driver:big.bin");
  expect(first).toBeGreaterThanOrEqual(0);
  expect(log.events.slice(first, last)).toContain("out");
  expect(log.largestChunk).toBeGreaterThan(0);
  expect(log.largestChunk).toBeLessThan(BIG);
}

describeGit("git archive of streamed smudges (LFS) against native git", () => {
  let repo = "";
  let bare = "";

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "archive-smudge-stream-"));
    home = join(root, "home");
    mkdirSync(home);
    repo = lfsRepo("repo");
    configureNativeSmudge(repo, join(repo, ".git", "lfs", "objects"));
    bare = join(root, "bare.git");
    git(root, ["clone", "-q", "--bare", "--template=", repo, bare]);
    execFileSync("cp", ["-a", join(repo, ".git", "lfs"), join(bare, "lfs")]);
    configureNativeSmudge(bare, join(bare, "lfs", "objects"));
  });

  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  it("tar: a 3 MiB LFS file streams through callStream, git's bytes", async () => {
    const native = nativeArchive(home, repo, ["--format=tar", "HEAD"]);
    expect(native.status).toBe(0);
    for (const stream of [false, true]) {
      const log = newLog();
      const o = await oursArchive(home, repo, ["--format=tar", "HEAD"], {
        prepare: withContentFilter(lfsDriver(repo, ".git", log)),
        stream,
      });
      expect(o.err).toBe(native.err);
      expect(o.out.equals(native.out)).toBe(true);
      // every pointer went through the stream, none through the whole-buffer smudge
      expect(log.smudged).toEqual([]);
      expect(log.streamed.sort()).toEqual(["big.bin", "sub/small.bin"]);
    }
    const log = newLog();
    const out = await streamedRun(repo, "tar", log, {
      prepare: withContentFilter(lfsDriver(repo, ".git", log)),
    });
    expect(out.equals(native.out)).toBe(true);
    expectInterleaved(log);
  });

  it("tgz: the built-in gzip of a streamed smudge", async () => {
    const native = nativeArchive(home, repo, ["--format=tgz", "HEAD"]);
    expect(native.status).toBe(0);
    const log = newLog();
    const out = await streamedRun(repo, "tgz", log, {
      prepare: withContentFilter(lfsDriver(repo, ".git", log)),
    });
    expect(normalizeTgz(out)).toEqual(normalizeTgz(native.out));
    expectInterleaved(log);
  });

  it("a bare repository's host driver (setFilterDrivers) streams too", async () => {
    const native = nativeArchive(home, bare, ["--format=tar", "HEAD"]);
    expect(native.status).toBe(0);
    const log = newLog();
    const driver = lfsDriver(bare, ".", log);
    const o = await oursArchive(home, bare, ["--format=tar", "HEAD"], {
      filterDrivers: { lfs: driver },
    });
    expect(o.err).toBe(native.err);
    expect(o.out.equals(native.out)).toBe(true);
    expect(log.smudged).toEqual([]);
    const streamedLog = newLog();
    const out = await streamedRun(bare, "tar", streamedLog, {
      driver: lfsDriver(bare, ".", streamedLog),
    });
    expect(out.equals(native.out)).toBe(true);
    expectInterleaved(streamedLog);
  });

  it("zip below core.bigFileThreshold: the smudge is held whole, git's entries", async () => {
    for (const dir of [repo, bare]) {
      const native = nativeArchive(home, dir, ["--format=zip", "HEAD"]);
      expect(native.status).toBe(0);
      const log = newLog();
      const driver = lfsDriver(dir, dir === bare ? "." : ".git", log);
      const o = await oursArchive(
        home,
        dir,
        ["--format=zip", "HEAD"],
        dir === bare ? { filterDrivers: { lfs: driver } } : { prepare: withContentFilter(driver) },
      );
      expect(o.err).toBe(native.err);
      expect(normalizeZip(o.out)).toEqual(normalizeZip(native.out));
    }
  });

  it("zip above core.bigFileThreshold: the smudge streams (a data descriptor, not git's layout)", async () => {
    git(repo, ["config", "core.bigFileThreshold", "1m"]);
    try {
      const native = nativeArchive(home, repo, ["--format=zip", "HEAD"]);
      expect(native.status).toBe(0);
      const log = newLog();
      const out = await streamedRun(repo, "zip", log, {
        prepare: withContentFilter(lfsDriver(repo, ".git", log)),
      });
      expectInterleaved(log);
      const contents = (zip: Buffer) =>
        (normalizeZip(zip) as { records: { name: string; content: string }[] }).records.map(
          ({ name, content }) => ({ name, content }),
        );
      expect(contents(out)).toEqual(contents(native.out));
      // the big file is written as git writes a streamed blob: with a data descriptor
      const records = (normalizeZip(out) as { records: { name: string; descriptor?: string }[] })
        .records;
      expect(records.find((r) => r.name === "big.bin")?.descriptor).toBeDefined();
      expect(records.find((r) => r.name === "sub/small.bin")?.descriptor).toBeUndefined();
    } finally {
      git(repo, ["config", "--unset", "core.bigFileThreshold"]);
    }
  });

  it("a stream failing midway: git's death for a failed smudge", async () => {
    for (const dir of [repo, bare]) {
      const failing: FilterDriver = {
        required: true,
        smudgeStream: async () => ({
          size: BIG,
          stream: (async function* () {
            yield new Uint8Array(65536);
            throw new Error("object store went away");
          })(),
        }),
      };
      const o = await oursArchive(
        home,
        dir,
        ["--format=tar", "HEAD"],
        dir === bare
          ? { filterDrivers: { lfs: failing }, stream: true }
          : { prepare: withContentFilter(failing), stream: true },
      );
      expect(o.status).toBe(128);
      expect(o.err).toBe("fatal: big.bin: smudge filter lfs failed\n");
    }
  });

  it("a driver declining to stream (undefined) is smudged whole", async () => {
    const native = nativeArchive(home, repo, ["--format=tar", "HEAD"]);
    const log = newLog();
    const inner = lfsDriver(repo, ".git", log);
    const declining: FilterDriver = { ...inner, smudgeStream: async () => undefined };
    const o = await oursArchive(home, repo, ["--format=tar", "HEAD"], {
      prepare: withContentFilter(declining),
    });
    expect(o.out.equals(native.out)).toBe(true);
    expect(log.smudged.sort()).toEqual(["big.bin", "sub/small.bin"]);
  });
});

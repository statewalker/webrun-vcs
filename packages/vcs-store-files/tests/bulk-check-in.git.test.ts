/**
 * Bulk check-in (statewalker/webrun-vcs#884): a batch of new objects is written as one pack
 * (`.pack`, `.idx`, `.rev`, as `pack-objects` writes them) instead of one loose file each, and
 * a geometric repack after it keeps the pack count down. Native git decides: `fsck --strict`
 * accepts the repository and `cat-file --batch-all-objects` lists every object.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInMemoryFilesApi, type History, type ObjectId } from "@statewalker/vcs-core";
import { SHA256_OBJECT_FORMAT } from "@statewalker/vcs-utils/hash";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterAll, describe, expect, it } from "vitest";
import { beginBulkCheckIn, createGitFilesBackend } from "../src/index.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};
const git = (cwd: string, args: string[]) =>
  execFileSync("git", args, { cwd, env: GIT_ENV }).toString();

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await removeTempDir(d);
}, CLEANUP_TIMEOUT);
const repo = () => {
  const d = mkdtempSync(join(tmpdir(), "bulk-check-in-"));
  dirs.push(d);
  git(d, ["init", "-q", "--initial-branch=main", "."]);
  return d;
};
const backend = (dir: string) =>
  createGitFilesBackend({ files: createNodeFilesApi({ rootDir: dir }) });
const packFiles = (dir: string) => readdirSync(join(dir, ".git/objects/pack")).sort();
const looseCount = (dir: string) =>
  readdirSync(join(dir, ".git/objects"))
    .filter((d) => /^[0-9a-f]{2}$/.test(d))
    .reduce((n, d) => n + readdirSync(join(dir, ".git/objects", d)).length, 0);

const person = { name: "A", email: "a@example.com", timestamp: 1700000000, tzOffset: "+0000" };
const enc = new TextEncoder();

/** One step: `files` new blobs in a tree, a commit on `parent`. */
async function step(
  history: History,
  n: number,
  parent: ObjectId | undefined,
  files = 3,
): Promise<ObjectId> {
  const entries = [];
  for (let f = 0; f < files; f++) {
    const id = await history.blobs.store([enc.encode(`step ${n} file ${f}\n`)]);
    entries.push({ name: `f${f}.txt`, mode: 0o100644, id });
  }
  const tree = await history.trees.store(entries);
  return history.commits.store({
    tree,
    parents: parent ? [parent] : [],
    author: person,
    committer: person,
    message: `step ${n}\n`,
  });
}

describe("beginBulkCheckIn", () => {
  it("writes the batch as one pack with .idx and .rev, no loose objects", async () => {
    const dir = repo();
    const b = await backend(dir);
    const bulk = beginBulkCheckIn(b);
    const commit = await step(bulk.history, 0, undefined);
    // invisible to the store until committed, visible through the batch
    expect(await b.objects.has(commit)).toBe(false);
    expect(await bulk.history.commits.has(commit)).toBe(true);
    const result = await bulk.commit();
    expect(result.count).toBe(5);
    expect(result.pack?.packId).toMatch(/^[0-9a-f]{40}$/);
    await b.history.refs.set("refs/heads/main", commit);

    const id = result.pack?.packId;
    expect(packFiles(dir)).toEqual([`pack-${id}.idx`, `pack-${id}.pack`, `pack-${id}.rev`]);
    expect(looseCount(dir)).toBe(0);
    expect(await b.objects.has(commit)).toBe(true);
    git(dir, ["fsck", "--strict", "--no-dangling"]);
    expect(
      git(dir, ["cat-file", "--batch-all-objects", "--batch-check"]).trim().split("\n"),
    ).toHaveLength(5);
    expect(git(dir, ["log", "--format=%s", "main"]).trim()).toBe("step 0");
  });

  it("skips objects the store already has, and writes nothing for an empty batch", async () => {
    const dir = repo();
    const b = await backend(dir);
    const first = beginBulkCheckIn(b);
    const c0 = await step(first.history, 0, undefined);
    await first.commit();
    const again = beginBulkCheckIn(b);
    // the same objects again: all published already
    expect(await step(again.history, 0, undefined)).toBe(c0);
    expect(await again.commit()).toEqual({ count: 0 });
    expect(packFiles(dir).filter((f) => f.endsWith(".pack"))).toHaveLength(1);
  });

  it("discard() writes nothing", async () => {
    const dir = repo();
    const b = await backend(dir);
    const bulk = beginBulkCheckIn(b);
    const c = await step(bulk.history, 0, undefined);
    await bulk.discard();
    expect(await b.objects.has(c)).toBe(false);
    expect(packFiles(dir)).toEqual([]);
    expect(looseCount(dir)).toBe(0);
    await expect(bulk.commit()).rejects.toThrow(/closed/);
  });

  it("a geometric repack after each check-in keeps the pack count down", async () => {
    const dir = repo();
    const b = await backend(dir);
    let tip: ObjectId | undefined;
    for (let n = 0; n < 16; n++) {
      const bulk = beginBulkCheckIn(b, { geometric: 2 });
      tip = await step(bulk.history, n, tip, 1);
      await bulk.commit();
      await b.history.refs.set("refs/heads/main", tip);
    }
    // 16 check-ins of 3 objects each: a geometric progression of factor 2 has at most
    // log2(48) + 1 packs; without the repack there would be 16
    const packs = packFiles(dir).filter((f) => f.endsWith(".pack"));
    expect(packs.length).toBeLessThanOrEqual(6);
    expect(looseCount(dir)).toBe(0);
    git(dir, ["fsck", "--strict", "--no-dangling"]);
    expect(git(dir, ["rev-list", "--count", "main"]).trim()).toBe("16");
    expect(
      git(dir, ["cat-file", "--batch-all-objects", "--batch-check"]).trim().split("\n"),
    ).toHaveLength(48);
  });

  it("refuses a repository with extensions.compatObjectFormat (packs get no compat ids)", async () => {
    const files = createInMemoryFilesApi();
    const created = await createGitFilesBackend({
      files,
      create: true,
      objectFormat: SHA256_OBJECT_FORMAT,
    });
    await created.history.initialize();
    const chunks: Uint8Array[] = [];
    for await (const c of files.read(".git/config")) chunks.push(c);
    const config = Buffer.concat(chunks).toString();
    await files.write(".git/config", [
      enc.encode(config.replace(/\[extensions\]\n/, "[extensions]\n\tcompatObjectFormat = sha1\n")),
    ]);
    const b = await createGitFilesBackend({ files });
    expect(() => beginBulkCheckIn(b)).toThrow(/compatObjectFormat/);
  });
});

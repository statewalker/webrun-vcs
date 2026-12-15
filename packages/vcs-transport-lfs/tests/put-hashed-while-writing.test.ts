/**
 * LFS `put` without an oid (statewalker/webrun-vcs#887): the store hashes the content while
 * writing it and stores it under the oid it computed, in one pass. An oid or size, when given,
 * is checked: a mismatch (a stream shorter or longer than the size) fails the put and leaves
 * no object and no temporary file.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FilesApi } from "@statewalker/vcs-utils/files";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { afterAll, describe, expect, it } from "vitest";
import {
  contentStoreLfsObjects,
  createFilesLfsStore,
  type LfsObjectStore,
  sha256Hex,
} from "../src/index.js";
import { collect, makeStore, memResolver, prng } from "./helpers.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await removeTempDir(d);
}, CLEANUP_TIMEOUT);

async function listAll(files: FilesApi, path: string): Promise<string[]> {
  const out: string[] = [];
  if (!(await files.exists(path))) return out;
  for await (const e of files.list(path, { recursive: true }))
    if (e.kind === "file") out.push(e.path);
  return out;
}

async function* chunked(bytes: Uint8Array, size: number) {
  for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
}

describe.each([
  ["MemFilesApi", () => new MemFilesApi() as FilesApi],
  [
    "NodeFilesApi",
    () => {
      const d = mkdtempSync(join(tmpdir(), "lfs-put-hashed-"));
      dirs.push(d);
      return createNodeFilesApi({ rootDir: d });
    },
  ],
])("createFilesLfsStore on %s: put without an oid", (_name, makeFiles) => {
  it("hashes while writing and stores under the computed oid", async () => {
    const files = makeFiles();
    const store = createFilesLfsStore(files, ".git");
    const bytes = prng(70_000, 7);
    const oid = await sha256Hex(bytes);
    expect(await store.put(chunked(bytes, 4096))).toEqual({ ok: true, oid, size: bytes.length });
    expect(await collect(store.read(oid))).toEqual(bytes);
    expect(await listAll(files, ".git/lfs/tmp")).toEqual([]);
    // the same content again: stored already, same answer
    expect(await store.put(chunked(bytes, 1000), { size: bytes.length })).toEqual({
      ok: true,
      oid,
      size: bytes.length,
    });
  });

  it("a declared size the stream does not match (shorter or longer) fails, leaving nothing", async () => {
    const files = makeFiles();
    const store = createFilesLfsStore(files, ".git");
    const bytes = prng(9000, 8);
    for (const size of [8999, 9001])
      expect(await store.put(chunked(bytes, 1024), { size })).toEqual({
        ok: false,
        reason: "size mismatch",
      });
    expect(await listAll(files, ".git/lfs")).toEqual([]);
  });
});

describe("contentStoreLfsObjects: put without an oid", () => {
  const make = (): LfsObjectStore => contentStoreLfsObjects(makeStore(), memResolver());

  it("records the content under the oid computed while storing it", async () => {
    const store = make();
    const bytes = prng(20_000, 9);
    const oid = await sha256Hex(bytes);
    expect(await store.put(chunked(bytes, 3000))).toEqual({ ok: true, oid, size: bytes.length });
    expect(await store.size(oid)).toBe(bytes.length);
    expect(await collect(store.read(oid))).toEqual(bytes);
  });

  it("a declared size the stream does not match fails, and nothing is recorded", async () => {
    const store = make();
    const bytes = prng(5000, 10);
    const oid = await sha256Hex(bytes);
    for (const size of [4999, 5001])
      expect(await store.put(chunked(bytes, 512), { size })).toEqual({
        ok: false,
        reason: "size mismatch",
      });
    expect(await store.size(oid)).toBeUndefined();
  });
});

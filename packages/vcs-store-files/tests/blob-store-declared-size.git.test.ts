/**
 * A declared size is enforced (statewalker/webrun-vcs#887): `Blobs.store(content, size)` reads
 * the content once, and fails with `SizeMismatchError` when the stream is shorter or longer than
 * `size`, leaving nothing stored: no object, no temporary file. Native git checks the
 * repository afterwards (`fsck`, `count-objects`).
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryHistory, type History } from "@statewalker/vcs-core";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterAll, describe, expect, it } from "vitest";
import { createGitFilesBackend } from "../src/index.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
const git = (cwd: string, args: string[]) =>
  execFileSync("git", args, { cwd, env: GIT_ENV }).toString();

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await removeTempDir(d);
}, CLEANUP_TIMEOUT);

/** `n` chunks of 64 KiB, streamed */
async function* chunks(n: number): AsyncGenerator<Uint8Array> {
  for (let i = 0; i < n; i++) yield new Uint8Array(64 * 1024).fill(i & 255);
}
const KIB64 = 64 * 1024;
/** every entry under objects/, but the empty info/ and pack/ directories */
const objectFiles = (dir: string) =>
  readdirSync(join(dir, ".git/objects"), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name));

describe("Blobs.store(content, size) enforces the size", () => {
  const cases = [
    ["shorter", 40, 41 * KIB64],
    ["longer", 41, 40 * KIB64],
    ["shorter, small", 1, KIB64 + 1],
    ["longer, small", 2, KIB64 + 1],
  ] as const;

  for (const [name, n, size] of cases) {
    it(`files backend: a ${name} stream fails and leaves no object, no temporary file`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "declared-size-"));
      dirs.push(dir);
      git(dir, ["init", "-q", "."]);
      const { history } = await createGitFilesBackend({
        files: createNodeFilesApi({ rootDir: dir }),
      });
      await expect(history.blobs.store(chunks(n), size)).rejects.toMatchObject({
        name: "SizeMismatchError",
      });
      expect(objectFiles(dir)).toEqual([]);
      expect(git(dir, ["count-objects"]).trim()).toBe("0 objects, 0 kilobytes");
      git(dir, ["fsck", "--strict"]);
    });

    it(`memory backend: a ${name} stream fails and stores nothing`, async () => {
      const history: History = createMemoryHistory();
      await history.initialize();
      await expect(history.blobs.store(chunks(n), size)).rejects.toMatchObject({
        name: "SizeMismatchError",
      });
      const left: string[] = [];
      for await (const id of history.blobs.keys()) left.push(id);
      expect(left).toEqual([]);
    });
  }
});

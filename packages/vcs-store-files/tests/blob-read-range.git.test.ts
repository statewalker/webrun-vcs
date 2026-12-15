/**
 * A seekable blob read (statewalker/webrun-vcs#888) against native git: `Blobs.read(id,
 * { start, length })` gives exactly the bytes `git cat-file blob <id> | dd iflag=skip_bytes,
 * count_bytes skip=<start> count=<length>` gives, for loose objects, whole packed entries (in
 * memory, and streamed above 1 MiB) and deltas.
 */
import { execFileSync, execSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterAll, describe, expect, it } from "vitest";
import { createGitFilesBackend } from "../src/index.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "A",
  GIT_AUTHOR_EMAIL: "a@example.com",
  GIT_COMMITTER_NAME: "A",
  GIT_COMMITTER_EMAIL: "a@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};
const git = (cwd: string, args: string[]) =>
  execFileSync("git", args, { cwd, env: GIT_ENV }).toString().trim();
/** native git and dd decide the expected bytes */
const nativeRange = (cwd: string, id: string, start: number, length: number) =>
  new Uint8Array(
    execSync(
      `git cat-file blob ${id} | dd iflag=skip_bytes,count_bytes,fullblock skip=${start} count=${length} status=none`,
      { cwd, env: GIT_ENV, maxBuffer: 1 << 26 },
    ),
  );

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await removeTempDir(d);
}, CLEANUP_TIMEOUT);

const text = (n: number, salt: string) =>
  Array.from({ length: n }, (_, i) => `line ${i} ${salt} ${(i * 2654435761) % 1000003}`).join("\n");

describe("Blobs.read against git cat-file | dd", () => {
  it("reads ranges of loose, packed, deltified and streamed blobs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "blob-read-range-"));
    dirs.push(dir);
    git(dir, ["init", "-q", "--initial-branch=main", "."]);
    const base = text(4000, "v1");
    writeFileSync(join(dir, "a.txt"), base);
    writeFileSync(join(dir, "big.bin"), text(60_000, "big")); // > 1 MiB: streamed when packed
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "one"]);
    writeFileSync(join(dir, "a.txt"), `${base.replace("line 2000 ", "LINE 2000 ")}\nmore\n`);
    git(dir, ["commit", "-q", "-am", "two"]);
    const ids = [
      git(dir, ["rev-parse", "HEAD~1:a.txt"]),
      git(dir, ["rev-parse", "HEAD:a.txt"]),
      git(dir, ["rev-parse", "HEAD:big.bin"]),
    ];

    const check = async () => {
      const { history } = await createGitFilesBackend({
        files: createNodeFilesApi({ rootDir: dir }),
      });
      for (const id of ids) {
        const size = Number(git(dir, ["cat-file", "-s", id]));
        for (const [start, length] of [
          [0, 100],
          [12345, 7000],
          [size - 50, 50],
          [size - 10, 100],
          [size, 10],
          [Math.floor(size / 2), 1],
        ]) {
          const chunks: Uint8Array[] = [];
          for await (const c of (await history.blobs.read?.(id, { start, length })) ?? [])
            chunks.push(c);
          const got = Buffer.concat(chunks);
          const want = nativeRange(dir, id, start, length);
          expect({ id, start, length, same: got.equals(want) }).toEqual({
            id,
            start,
            length,
            same: true,
          });
        }
      }
    };

    await check(); // loose
    git(dir, ["gc", "-q", "--aggressive"]);
    // one a.txt version is a delta of the other
    const bases = execSync("git cat-file --batch-check='%(deltabase)'", {
      cwd: dir,
      env: GIT_ENV,
      input: `${ids[0]}\n${ids[1]}\n`,
    })
      .toString()
      .trim()
      .split("\n");
    expect(bases.some((b) => !/^0+$/.test(b))).toBe(true);
    await check(); // packed: whole entries, a delta, a streamed entry
  });
});

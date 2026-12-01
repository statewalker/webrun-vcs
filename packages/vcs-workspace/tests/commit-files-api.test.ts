/**
 * `commitFilesApi(history, commitId)`: a commit of a bare repository read as a read-only
 * FilesApi, with no checkout. Native git decides what the files are: a repository native git
 * built (nested directories, an executable, a symbolic link, a submodule, a name that is not
 * UTF-8) is served by native `git http-backend` behind a loopback HTTP server, fetched into a
 * bare in-memory repository over smart HTTP, and the view of its commit must equal native
 * `git clone`'s checkout of that commit (paths as bytes, kinds, sizes, contents, link targets,
 * executable bits), in SHA-1 and SHA-256 repositories.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryHistory } from "@statewalker/vcs-core";
import {
  createRepositoryFacade,
  createTransportRefStore,
  fetch as fetchOverHttp,
} from "@statewalker/vcs-transport";
import { encodeGitPath } from "@statewalker/vcs-utils/encoding";
import { SHA1_OBJECT_FORMAT, SHA256_OBJECT_FORMAT } from "@statewalker/vcs-utils/hash";
import { afterAll, describe, expect, it } from "vitest";
import { commitFilesApi } from "../src/net/index.js";
import { gitHttpBackendHandler, nativeEnv } from "./native-http-backend.js";
import { serveLoopback } from "./net-helpers.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await removeTempDir(d);
}, CLEANUP_TIMEOUT);
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "commit-files-"));
  dirs.push(d);
  return d;
}

const git = (cwd: string, args: string[]): string =>
  execFileSync("git", args, { cwd, env: nativeEnv(cwd), maxBuffer: 1 << 28 }).toString("latin1");

/** A served repository `<root>/repo.git` and the commit native git made in it. */
function nativeFixture(objectFormat: "sha1" | "sha256"): { root: string; commit: string } {
  const root = tmp();
  const work = join(root, "work");
  mkdirSync(join(work, "src/deep/deeper"), { recursive: true });
  git(work, ["init", "-q", `--object-format=${objectFormat}`, "--initial-branch=main", "."]);
  writeFileSync(join(work, "README.md"), "hello\n");
  writeFileSync(join(work, "empty.txt"), "");
  writeFileSync(join(work, "src/a.txt"), "a\n");
  writeFileSync(join(work, "src/deep/b.txt"), "b\n");
  writeFileSync(join(work, "src/deep/deeper/c.txt"), "c\n".repeat(1000));
  writeFileSync(join(work, "src/run.sh"), "#!/bin/sh\necho hi\n");
  chmodSync(join(work, "src/run.sh"), 0o755);
  symlinkSync("src/deep/b.txt", join(work, "link"));
  symlinkSync("../README.md", join(work, "src/up"));
  execFileSync("sh", ["-c", "printf 'latin1\\n' > \"$(printf 'caf\\351')\""], { cwd: work });
  git(work, ["add", "-A"]);
  const gitlink = objectFormat === "sha1" ? "1".repeat(40) : "1".repeat(64);
  git(work, ["update-index", "--add", "--cacheinfo", `160000,${gitlink},sub`]);
  git(work, ["commit", "-q", "-m", "fixture"]);
  const commit = git(work, ["rev-parse", "HEAD"]).trim();
  git(root, ["clone", "-q", "--bare", "work", "repo.git"]);
  return { root, commit };
}

interface Seen {
  kind: "file" | "directory" | "symlink";
  /** Content, or a link's target, as latin1 */
  bytes?: string;
  executable?: boolean;
}

/** What a native checkout holds, by path bytes (latin1), `.git` left out. */
function nativeCheckout(
  dir: Buffer,
  prefix = "",
  out = new Map<string, Seen>(),
): Map<string, Seen> {
  for (const name of readdirSync(dir, { encoding: "buffer" })) {
    const rel = prefix + name.toString("latin1");
    if (rel === ".git") continue;
    const full = Buffer.concat([dir, Buffer.from("/"), name]);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) {
      out.set(rel, { kind: "symlink", bytes: readlinkSync(full, "buffer").toString("latin1") });
    } else if (stat.isDirectory()) {
      out.set(rel, { kind: "directory" });
      nativeCheckout(full, `${rel}/`, out);
    } else {
      out.set(rel, {
        kind: "file",
        bytes: readFileSync(full).toString("latin1"),
        executable: (stat.mode & 0o111) !== 0,
      });
    }
  }
  return out;
}

async function collect(chunks: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  for await (const chunk of chunks) parts.push(chunk);
  return Buffer.concat(parts);
}

const latin1 = (path: string) => Buffer.from(encodeGitPath(path)).toString("latin1");

for (const objectFormat of ["sha1", "sha256"] as const) {
  describe(`commitFilesApi over a bare clone fetched through smart HTTP (${objectFormat})`, () => {
    it("lists, stats and reads what native git checks out, and refuses every write", async () => {
      const { root, commit } = nativeFixture(objectFormat);
      const server = await serveLoopback(gitHttpBackendHandler(root));
      const history = createMemoryHistory({
        objectFormat: objectFormat === "sha1" ? SHA1_OBJECT_FORMAT : SHA256_OBJECT_FORMAT,
      });
      await history.initialize();
      try {
        await fetchOverHttp({
          url: `${server.baseUrl}/repo.git`,
          repository: createRepositoryFacade({ history }),
          refStore: createTransportRefStore(history.refs),
          refspecs: ["+refs/heads/*:refs/heads/*"],
        });
      } finally {
        await server.close();
      }
      expect((await history.refs.resolve("refs/heads/main"))?.objectId).toBe(commit);

      git(root, ["clone", "-q", "repo.git", "checkout"]);
      const expected = nativeCheckout(Buffer.from(join(root, "checkout")));

      const files = await commitFilesApi(history, commit);
      const seen = new Map<string, Seen>();
      for await (const info of files.list("/", { recursive: true })) {
        const rel = info.path.replace(/^\//, "");
        const stats = await files.lstat(info.path);
        if (!stats) throw new Error(`no lstat for ${info.path}`);
        expect(await files.exists(info.path)).toBe(true);
        expect((await files.stats(info.path))?.kind).toBe(info.kind);
        if (stats.kind === "symlink") {
          const target = await files.readlink(info.path);
          expect(stats.size).toBe(target?.length);
          seen.set(latin1(rel), {
            kind: "symlink",
            bytes: Buffer.from(target ?? []).toString("latin1"),
          });
        } else if (stats.kind === "directory") {
          seen.set(latin1(rel), { kind: "directory" });
        } else {
          const bytes = await collect(files.read(info.path));
          expect(info.kind === "file" && info.size).toBe(bytes.length);
          expect(stats.size).toBe(bytes.length);
          seen.set(latin1(rel), {
            kind: "file",
            bytes: bytes.toString("latin1"),
            executable: ((stats.mode ?? 0) & 0o111) !== 0,
          });
        }
      }
      const sorted = (m: Map<string, Seen>) => [...m].sort(([a], [b]) => (a < b ? -1 : 1));
      expect(sorted(seen)).toEqual(sorted(expected));
      // the fixture's shapes are all there
      expect(expected.get("caf\xe9")?.kind).toBe("file");
      expect(expected.get("src/deep/deeper/c.txt")?.kind).toBe("file");
      expect(expected.get("src/run.sh")?.executable).toBe(true);
      expect(expected.get("link")?.kind).toBe("symlink");
      expect(expected.get("sub")?.kind).toBe("directory");

      // a ranged read, a path beneath a link, a missing path
      expect(
        (await collect(files.read("/src/deep/deeper/c.txt", { start: 2, length: 4 }))).toString(),
      ).toBe("c\nc\n");
      expect(await files.exists("/link/x")).toBe(false);
      expect(await files.stats("/missing")).toBeUndefined();

      const bytes = [new TextEncoder().encode("x")];
      const refusals: Array<() => Promise<unknown>> = [
        () => files.write("/README.md", bytes),
        () => files.write("/new.txt", bytes),
        () => files.createExclusive("/new.txt", bytes),
        () => files.append("/README.md", bytes),
        () => files.mkdir("/d"),
        () => files.remove("/README.md"),
        () => files.move("/README.md", "/moved.md"),
        () => files.copy("/README.md", "/copy.md"),
        () => files.touch("/README.md"),
        () => files.chmod("/src/run.sh", 0o644),
        () => files.symlink(new Uint8Array([97]), "/l2"),
        () => files.rmdir("/src"),
      ];
      for (const refuse of refusals) {
        await expect(refuse()).rejects.toMatchObject({ code: "EROFS" });
      }
      expect(await files.exists("/new.txt")).toBe(false);
      expect((await collect(files.read("/README.md"))).toString()).toBe("hello\n");
    });

    it("refuses an id that names no commit", async () => {
      const history = createMemoryHistory({
        objectFormat: objectFormat === "sha1" ? SHA1_OBJECT_FORMAT : SHA256_OBJECT_FORMAT,
      });
      await history.initialize();
      const blob = await history.blobs.store([new TextEncoder().encode("x\n")]);
      const tree = await history.trees.store([{ name: "x.txt", mode: 0o100644, id: blob }]);
      await expect(commitFilesApi(history, tree)).rejects.toThrow(/not a commit/);
      await expect(commitFilesApi(history, blob)).rejects.toThrow(/not a commit/);
    });
  });
}

/**
 * How often a bundle's pack is read (statewalker/webrun-vcs#1001): `bundle create` of a whole
 * repository and a fetch of that bundle, over a storage that unpacks a block of a file for each
 * read and keeps a few of them, as a compressing one does. The repository is packed by native
 * git, which checks the bundle made and lends its own to import.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FilesApi } from "@statewalker/vcs-core";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { bundleFile } from "../src/commands/bundle/index.js";
import { Git } from "../src/index.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { testEnv } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

const BLOCK = 32 * 1024;
const BLOCKS_KEPT = 8;
const COMMITS = 250;

let home: string;

function native(cwd: string, args: string[], input?: string): string {
  const r = spawnSync("git", args, { cwd, env: testEnv(home), input, maxBuffer: 2 ** 28 });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.toString("utf8");
}

/** Lines of digits that compress to about half, the same for a seed. */
function lines(seed: number, count: number): string[] {
  let x = Math.imul(seed + 1, 0x9e3779b1) | 1;
  return Array.from({ length: count }, () => {
    let line = "";
    for (let i = 0; i < 6; i++) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      line += (x >>> 0).toString(36);
    }
    return line;
  });
}

/** A history of COMMITS commits over 40 files in 8 directories, each commit changing a few. */
function history(): string {
  const files = Array.from({ length: 40 }, (_, f) => lines(f, 300));
  const out: string[] = [];
  for (let c = 0; c < COMMITS; c++) {
    const changed = c === 0 ? files.map((_, f) => f) : [c % 40, (c * 7) % 40, (c * 13) % 40];
    out.push(
      `commit refs/heads/main\ncommitter C <c@example.com> ${1_700_000_000 + c * 60} +0000\n`,
    );
    out.push(`data ${String(c).length + 7}\ncommit ${c}\n`);
    for (const f of new Set(changed)) {
      const file = files[f] as string[];
      file.splice((c * 11) % 250, 20, ...lines(1000 + c * 40 + f, 20));
      const text = `${file.join("\n")}\n`;
      out.push(`M 100644 inline dir-${f % 8}/file-${f}.txt\ndata ${text.length}\n${text}\n`);
    }
  }
  return out.join("");
}

/** `files` counting the bytes of the blocks of packs and bundles that reads unpack. */
function unpacking(files: FilesApi) {
  const counter = { bytes: 0 };
  const kept = new Map<string, true>();
  const wrap = (inner: FilesApi): FilesApi =>
    new Proxy(inner, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop === "withLstatCache") {
          return value && (() => wrap((value as () => FilesApi).call(target)));
        }
        if (prop !== "read") return typeof value === "function" ? value.bind(target) : value;
        return async function* (path: string, options?: { start?: number; length?: number }) {
          let at = options?.start ?? 0;
          for await (const chunk of target.read(path, options)) {
            if (/pack-|tmp_pack|bundle/.test(path)) {
              for (let b = Math.floor(at / BLOCK); b * BLOCK < at + chunk.length; b++) {
                const key = `${path}:${b}`;
                if (!kept.delete(key)) counter.bytes += BLOCK;
                kept.set(key, true);
                if (kept.size > BLOCKS_KEPT) kept.delete(kept.keys().next().value as string);
              }
              at += chunk.length;
            }
            yield chunk;
          }
        };
      },
    });
  return { files: wrap(files), counter };
}

describeGit("a bundle's pack is read about once or twice", () => {
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "bundle-pack-reads-"));
    writeFileSync(join(home, ".gitconfig"), "");
    native(home, ["init", "-q", "--bare", "-b", "main", "source.git"]);
    const source = join(home, "source.git");
    native(source, ["fast-import", "--quiet"], history());
    native(source, ["repack", "-adfq", "--depth=20", "--window=10"]);
    native(source, ["bundle", "create", "-q", join(home, "native.bundle"), "main"]);
  }, 60_000);
  afterAll(() => removeTempDir(home), CLEANUP_TIMEOUT);

  it("bundle create --branches", async () => {
    const { files, counter } = unpacking(createNodeFilesApi({ rootDir: home }));
    const { git } = await Git.init()
      .setFilesApi(files)
      .setGitDir("/source.git")
      .setBare(true)
      .setMemoryProfile({ packWindows: 2 ** 20 })
      .call();
    const { bundle } = await git.bundleCreate().addArgument("--branches").callStream();
    if (!bundle) throw new Error("no bundle");
    await files.write("/ours.bundle", bundle);
    const size = statSync(join(home, "ours.bundle")).size;
    expect(size).toBeGreaterThan(20 * BLOCK);
    // once for the commits, trees and headers, once for the copy
    expect(counter.bytes / size).toBeLessThan(2.5);

    native(home, ["init", "-q", "--bare", "check.git"]);
    const check = join(home, "check.git");
    native(check, ["fetch", "-q", join(home, "ours.bundle"), "main:main"]);
    native(check, ["fsck", "--strict"]);
    expect(native(check, ["rev-parse", "main"])).toBe(
      native(join(home, "source.git"), ["rev-parse", "main"]),
    );
  });

  it("fetch of a bundle into an empty repository", async () => {
    const { files, counter } = unpacking(createNodeFilesApi({ rootDir: home }));
    const { git } = await Git.init().setFilesApi(files).setDirectory("/dest").call();
    const size = statSync(join(home, "native.bundle")).size;
    counter.bytes = 0;
    await git
      .fetch()
      .addBundle("native", bundleFile(files, "/native.bundle"))
      .setRemote("native")
      .setRefSpecs("refs/heads/main:refs/heads/imported")
      .call();
    // the bundle itself, and what little of the stored pack is looked at again
    expect(counter.bytes / size).toBeLessThan(2);
    const dest = join(home, "dest");
    expect(native(dest, ["rev-parse", "imported"])).toBe(
      native(join(home, "source.git"), ["rev-parse", "main"]),
    );
    native(dest, ["fsck", "--strict"]);
  });
});

/**
 * gc's FilesApi calls per loose object stay bounded (statewalker/webrun-vcs#900): on a slow
 * FilesApi (OPFS) the number of calls is gc's whole cost. A small repository of loose objects
 * (commits over files in sub-directories, plus unreachable blobs) is collected with cruft packs
 * on; the bounds pin the calls per loose object, method by method. The full-size profile is
 * `gc-profile.test.ts` (run only explicitly). The result is native git's: `git fsck` accepts
 * it, and the gc twins (`gc-native-twins*.test.ts`) compare the layouts.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fsck, gcEnv, openOursGc } from "./gc-native-twins-support.js";
import {
  buildLooseRepository,
  type CallCounts,
  countedFiles,
  type LooseRepository,
  totalCalls,
} from "./gc-profile-support.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

describe.skipIf(!nativeGitAvailable())("gc's FilesApi calls per loose object", () => {
  let root = "";
  let repo: LooseRepository;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "gc-calls-"));
    repo = buildLooseRepository(root, join(root, "repo"), {
      commits: 40,
      files: 20,
      dirs: 5,
      perCommit: 3,
      unreachable: 300,
    });
  }, 60_000);
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  it("gc with cruft packs: each loose object read once, removed once", async () => {
    const counts: CallCounts = {};
    const git = await openOursGc(root, root, "repo", {}, (f) => countedFiles(f, counts));
    for (const k of Object.keys(counts)) delete counts[k];
    await git.gc().setQuiet(true).call();
    const loose = repo.loose;
    // costs per fan-out directory (objects/00 .. objects/ff) are fixed: 256 each
    const FANOUT = 256;
    const message = `${loose} loose objects, FilesApi calls: ${JSON.stringify(counts)}`;
    // each loose object read once: the walk, the delta search and the pack writes share it
    expect(counts.read ?? 0, message).toBeLessThan(1.2 * loose);
    // each loose object removed once, and the emptied fan-out directories (prune-packed)
    expect(counts.remove ?? 0, message).toBeLessThan(loose + FANOUT + 20);
    // sizes and times come from the listings: no stat per object, nor per fan-out directory
    expect(counts.stats ?? 0, message).toBeLessThan(0.1 * loose + 60);
    // the fan-out directories are listed once per run (statewalker/webrun-vcs#908), not once
    // per step (the counts, the repack, the cruft pack, prune-packed, the prune)
    expect(counts.list ?? 0, message).toBeLessThan(0.1 * loose + 1.3 * FANOUT);
    // the emptied ones go through rmdir, unlisted
    expect(counts.rmdir ?? 0, message).toBeLessThanOrEqual(FANOUT);
    expect(totalCalls(counts), message).toBeLessThan(2.5 * loose + 3 * FANOUT);
    // what native git accepts
    expect(fsck(root, join(root, "repo")).status).toBe(0);
    const r = spawnSync("git", ["count-objects", "-v"], {
      cwd: join(root, "repo"),
      env: gcEnv(root),
      encoding: "utf8",
    });
    expect(r.stdout).toMatch(/^count: 0$/m);
  });
});

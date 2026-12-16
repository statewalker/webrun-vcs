/**
 * gc's profile (statewalker/webrun-vcs#900), run only explicitly: `GC_PROFILE=1 npx vitest run
 * tests/gc-profile.test.ts` (`GC_PROFILE_DELAY_MS=2` waits 2 ms per FilesApi call, as a slow
 * OPFS would). The repository: 400 commits over 50 files in 10 directories, plus 3000
 * unreachable blobs, all loose. It prints native git's wall time, ours, and our FilesApi calls
 * per method (`GC_PROFILE_CALLERS=list` also counts that method's calls per calling site). CI's bound on the calls per object is `gc-filesapi-calls.test.ts`.
 */

import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { gcEnv, openOursGc } from "./gc-native-twins-support.js";
import {
  buildLooseRepository,
  type CallCounts,
  callSites,
  countedFiles,
  type LooseRepository,
  totalCalls,
} from "./gc-profile-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const delayMs = Number(process.env.GC_PROFILE_DELAY_MS ?? "0");

describe.skipIf(!process.env.GC_PROFILE)("gc profile (#900)", () => {
  let root = "";
  let repo: LooseRepository;
  let n = 0;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "gc-profile-"));
    repo = buildLooseRepository(root, join(root, "template", "repo"), {
      commits: 400,
      files: 50,
      dirs: 10,
      perCommit: 5,
      unreachable: 3000,
    });
    console.log(`loose objects: ${repo.loose}, reachable: ${repo.reachable}`);
  }, 600_000);
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  const copy = () => {
    const dir = join(root, `run-${n++}`);
    cpSync(join(root, "template"), dir, { recursive: true });
    return dir;
  };

  for (const [name, args] of [
    ["gc", [] as string[]],
    ["gc --auto (gc.auto=100)", ["--auto"]],
  ] as const) {
    it(name, async () => {
      // gc.auto=100 after the test environment's gc.auto=0 (`-c` would come before it)
      const env: Record<string, string> = args.includes("--auto")
        ? { GIT_CONFIG_COUNT: "3", GIT_CONFIG_KEY_2: "gc.auto", GIT_CONFIG_VALUE_2: "100" }
        : {};
      const theirs = copy();
      const t0 = performance.now();
      // gc.autoDetach=false: native git's --auto runs in the foreground, as ours
      const r = spawnSync("git", ["-c", "gc.autoDetach=false", "gc", "-q", ...args], {
        cwd: join(theirs, "repo"),
        env: gcEnv(root, env),
      });
      const nativeMs = performance.now() - t0;
      if (r.status !== 0) throw new Error(r.stderr.toString());

      const ours = copy();
      const counts: CallCounts = {};
      const git = await openOursGc(root, ours, "repo", env, (f) =>
        countedFiles(f, counts, delayMs),
      );
      for (const k of Object.keys(counts)) delete counts[k];
      callSites.clear();
      const t1 = performance.now();
      const gc = git.gc().setQuiet(true);
      if (args.includes("--auto")) gc.setAuto(true);
      await gc.call();
      const oursMs = performance.now() - t1;
      const total = totalCalls(counts);
      console.log(
        `${name}: native ${nativeMs.toFixed(0)} ms, ours ${oursMs.toFixed(0)} ms` +
          `${delayMs ? ` (${delayMs} ms per call)` : ""}, FilesApi calls ${total}` +
          ` (${(total / repo.loose).toFixed(2)} per loose object): ${JSON.stringify(counts)}`,
      );
      if (callSites.size > 0) {
        const sites = [...callSites].sort((a, b) => b[1] - a[1]);
        console.log(sites.map(([site, count]) => `  ${count}\t${site}`).join("\n"));
        callSites.clear();
      }
    }, 1_800_000);
  }
});

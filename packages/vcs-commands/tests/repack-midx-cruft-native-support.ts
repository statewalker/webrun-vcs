/**
 * `git repack --write-midx` with `repack.midxMustContainCruft=false` outside a geometric repack,
 * against native git: t7704's setup_cruft_exclude_tests repository (`two` once cruft, reachable
 * again under `four`), copied (`cp -a`), then the repack under test run by native git in one copy
 * and by our `RepackCommand` in the other. Compared: which kinds of packs the midx names
 * (`cruft`, `pack`), whether a midx bitmap was written, git's warnings, and `rev-list
 * --test-bitmap` where native wrote a bitmap.
 *
 * Versions differ (builtin/repack.c, repack-midx.c's `midx_included_packs`): 2.43 has no
 * `repack.midxMustContainCruft` (the cruft pack always stays in the midx); 2.5x leaves the cruft
 * pack out, so a bitmap over a pack that reaches once-cruft objects fails; git master after 2.56
 * keeps it for an incremental (`-d` without `-a`) repack, and for a full one with kept packs.
 *
 * Run by `repack-midx-cruft-native.test.ts` (the git on PATH) and
 * `repack-midx-cruft-git3-native.test.ts` (`$GIT3`, git master, its directory put first on PATH).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RepackCommand } from "../src/commands/repack-command.js";
import { copyTwin, fsck, gcEnv, initRepo, newCase, openOursGc } from "./gc-native-twins-support.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

/** The git on PATH: 2.43, 2.5x, or git master after 2.56 (an untagged `2.56.GIT` or later). */
function nativeVersion(): "2.43" | "2.56" | "2.57" {
  const r = spawnSync("git", ["--version"], { encoding: "utf8" });
  const m = /(\d+)\.(\d+)\S*/.exec(r.stdout ?? "");
  if (!m) return "2.43";
  const minor = Number(m[2]);
  if (minor >= 57 || (minor === 56 && /\.GIT$/.test(m[0]))) return "2.57";
  return minor >= 50 ? "2.56" : "2.43";
}

let root: string;

/** The kinds of the packs a twin's midx names (`cruft` or `pack`), sorted. */
function midxKinds(twin: string): string[] {
  const packDir = join(twin, "repo/.git/objects/pack");
  const path = join(packDir, "multi-pack-index");
  if (!existsSync(path)) return [];
  const bytes = readFileSync(path);
  const chunks = bytes[6] as number;
  for (let i = 0; i < chunks; i++) {
    const at = 12 + i * 12;
    if (bytes.toString("latin1", at, at + 4) !== "PNAM") continue;
    const start = Number(bytes.readBigUInt64BE(at + 4));
    const end = Number(bytes.readBigUInt64BE(at + 16));
    return bytes
      .toString("latin1", start, end)
      .split("\0")
      .filter(Boolean)
      .map((n) => (existsSync(join(packDir, n.replace(/idx$/, "mtimes"))) ? "cruft" : "pack"))
      .sort();
  }
  return [];
}

const midxBitmaps = (twin: string) =>
  readdirSync(join(twin, "repo/.git/objects/pack")).filter((n) =>
    /^multi-pack-index-.*\.bitmap$/.test(n),
  ).length;

/** t7704's setup_cruft_exclude_tests (every commit at the fixed date of `initRepo`'s env). */
function cruftExcludeRepo(name: string) {
  const caseDir = newCase(root, name);
  const r = initRepo(root, caseDir);
  r.git(["config", "repack.midxMustContainCruft", "false"]);
  r.commit("one", { "one.t": "one\n" });
  r.git(["tag", "one"]);
  const two = r.commit("two", { "two.t": "two\n" });
  r.commit("three", { "three.t": "three\n" });
  r.git(["reset", "-q", "--hard", "one"]);
  r.git(["reflog", "expire", "--all", "--expire=all"]);
  r.git(["repack", "-q", "--cruft", "-d"], { env: { GIT_TEST_MULTI_PACK_INDEX: "0" } });
  r.git(["merge", "-q", two]);
  r.commit("four", { "four.t": "four\n" });
  r.git(["tag", "four"]);
  return { caseDir, r };
}

async function twins(
  caseDir: string,
  args: string[],
  ours: (c: RepackCommand) => RepackCommand,
  compatibility: "2.43" | "2.56" | "2.57",
) {
  const native = copyTwin(caseDir, "native");
  const oursDir = copyTwin(caseDir, "ours");
  const theirs = spawnSync("git", ["repack", ...args], {
    cwd: join(native, "repo"),
    env: gcEnv(root, { GIT_TEST_MULTI_PACK_INDEX: "0" }),
  });
  const git = await openOursGc(root, oursDir);
  const command = ours(git.repack());
  let status = 0;
  let lines: string[] = [];
  try {
    const result = await (compatibility === "2.57"
      ? command.setCompatibility("2.57")
      : command
    ).call();
    lines = result.warnings;
  } catch (e) {
    status = (e as { exitCode?: number }).exitCode ?? -1;
    lines = (e as Error).message.split("\n");
  }
  const nativeWarnings = theirs.stderr.toString().split("\n").filter(Boolean);
  expect({ status, lines }).toEqual({ status: theirs.status, lines: nativeWarnings });
  if (process.env.TWIN_DEBUG)
    for (const t of [native, oursDir])
      console.log(t, readdirSync(join(t, "repo/.git/objects/pack")), midxKinds(t));
  expect(midxKinds(oursDir)).toEqual(midxKinds(native));
  expect(midxBitmaps(oursDir)).toBe(midxBitmaps(native));
  // a failed midx write stops the repack before -d removes anything: the same packs stay
  const packsOf = (t: string) =>
    readdirSync(join(t, "repo/.git/objects/pack")).filter((n) => n.endsWith(".pack")).length;
  expect(packsOf(oursDir)).toBe(packsOf(native));
  const ok = fsck(root, join(oursDir, "repo"));
  expect(ok.status, ok.out).toBe(0);
  if (midxBitmaps(native) > 0) {
    const v = spawnSync("git", ["rev-list", "--test-bitmap", "HEAD"], {
      cwd: join(oursDir, "repo"),
      env: gcEnv(root),
    });
    expect(v.status, v.stderr.toString()).toBe(0);
  }
  return { native, ours: oursDir, nativeWarnings };
}

export function midxCruftTwins(title: string, git3?: string | null): void {
  const runs =
    nativeGitAvailable() && process.platform === "linux" && (git3 === undefined || git3 !== null);
  (runs ? describe : describe.skip)(title, () => {
    let version: "2.43" | "2.56" | "2.57" = "2.43";
    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), "repack-midx-cruft-"));
      version = nativeVersion();
    });
    afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

    it('t7704-repack-cruft.sh: "incremental repack includes cruft for MIDX bitmaps"', async () => {
      const { caseDir } = cruftExcludeRepo("incremental");
      const { native, nativeWarnings } = await twins(
        caseDir,
        ["-d", "--write-midx", "--write-bitmap-index"],
        (c) => c.setDeleteRedundant(true).setWriteMidx(true).setWriteBitmaps(true),
        version,
      );
      // 2.5x leaves the cruft pack out and cannot close the bitmap: no midx at all, the repack
      // fails (exit 255) before -d; 2.43 and master keep the cruft pack
      if (version === "2.56") {
        expect(midxKinds(native)).toEqual([]);
        expect(nativeWarnings.at(-1)).toBe("error: could not write multi-pack bitmap");
      } else {
        expect(midxKinds(native)).toEqual(["cruft", "pack", "pack"]);
        expect(nativeWarnings).toEqual([]);
      }
    });

    it('t7704-repack-cruft.sh: "full repack retains cruft pack in MIDX for unreachable kept objects"', async () => {
      const { caseDir, r } = cruftExcludeRepo("kept");
      const packDir = join(r.gitDir, "objects/pack");
      const pack = r
        .git(["pack-objects", "-q", "--revs", join(packDir, "pack")], { input: "HEAD^..HEAD\n" })
        .trim();
      writeFileSync(join(packDir, `pack-${pack}.keep`), "");
      // the kept commit unreachable: the full repack leaves its parent in a cruft pack
      r.git(["reset", "-q", "--hard", "one"]);
      r.git(["tag", "-d", "four"]);
      r.git(["reflog", "expire", "--all", "--expire=all"]);
      // something new to pack (else native's full repack rewrites the pack already there, which
      // ours writes in other bytes under another name)
      r.commit("five", { "five.t": "five\n" });
      const { native } = await twins(
        caseDir,
        ["-a", "--write-midx", "--write-bitmap-index"],
        (c) => c.setAll(true).setWriteMidx(true).setWriteBitmaps(true),
        version,
      );
      // 2.5x leaves the cruft pack out of the midx; 2.43 and master keep it
      expect(midxKinds(native).includes("cruft")).toBe(version !== "2.56");
    });
  });
}

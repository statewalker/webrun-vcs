/**
 * `git repack --write-midx=incremental` (git 2.55+) against native git: t7705's scenarios, each
 * built with native git (`test_commit`, `test_commit_bulk`, repacks and `multi-pack-index write
 * --incremental --bitmap` as t7705 runs them), copied (`cp -a`), then the step under test run by
 * native git in one copy and by our `RepackCommand` in the other.
 *
 * Compared: the chain (as many layers; a layer native git kept from before is kept by ours,
 * same checksum; when no new pack was written the whole chain is byte-identical), every layer's
 * packs by their objects (pack names differ where our pack bytes do), the packs and loose
 * objects left (`gcSnapshot`), stdout, and git's deaths (line and status). Native `fsck
 * --strict` and `multi-pack-index verify` must accept ours.
 *
 * Every layer written with `--bitmap` has its bitmap (`multi-pack-index.d/*.bitmap`) on both
 * sides; a layer of the same checksum (the same packs) has the same bitmap bytes, and native
 * `rev-list --test-bitmap HEAD` accepts ours (t7705 runs it after an incremental repack).
 *
 * Run by `repack-incremental-midx-native.test.ts` (the git on PATH, skipped before 2.55; locally
 * `PATH=<git 2.55+>/bin:$PATH`) and `repack-incremental-midx-git3-native.test.ts` (`$GIT3`, git
 * master, its directory put first on PATH, on the files ref backend).
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RepackCommand } from "../src/commands/repack-command.js";
import { GitApiError } from "../src/errors/index.js";
import {
  copyTwin,
  fsck,
  type GcSnapshot,
  gcEnv,
  gcSnapshot,
  genrandom,
  initRepo,
  type NativeRepo,
  newCase,
  openOursGc,
} from "./gc-native-twins-support.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

/** Whether the git on PATH is 2.55+ (`repack --write-midx=incremental`). */
function pathGitIs255(): boolean {
  const r = spawnSync("git", ["--version"], { encoding: "utf8" });
  const m = /(\d+)\.(\d+)/.exec(r.stdout ?? "");
  if (!m) return false;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major > 2 || (major === 2 && minor >= 55);
}

/**
 * Whether the native git is git master after 2.56 (an untagged build says `2.56.GIT` or later):
 * ours then follows master (`setCompatibility("2.57")`).
 */
function nativeIsMaster(): boolean {
  const r = spawnSync("git", ["--version"], { encoding: "utf8" });
  const m = /(\d+)\.(\d+)\S*/.exec(r.stdout ?? "");
  if (!m) return false;
  return Number(m[2]) >= 57 || (Number(m[2]) === 56 && /\.GIT$/.test(m[0]));
}
let master = false;
const oursRepack = (git: { repack(): RepackCommand }) =>
  master ? git.repack().setCompatibility("2.57") : git.repack();

let root: string;
/** twins get fresh names, so a scenario can twin several steps */
let twinCount = 0;

/** test_tick's clock: 1112911993, then a minute per tick */
let tick = 1112911993;
const nextTick = () => {
  tick += 60;
  return tick;
};

/** t7705's helpers over one native repository. */
class T7705 {
  constructor(readonly r: NativeRepo) {}

  get packDir() {
    return join(this.r.gitDir, "objects", "pack");
  }

  /** dates the pack files written since the last call a tick apart (git orders packs by mtime) */
  private datePacks() {
    const t = nextTick();
    for (const n of readdirSync(this.packDir))
      if (/^pack-.*\.(pack|idx|rev|bitmap|keep)$/.test(n)) {
        const p = join(this.packDir, n);
        if (!this.dated.has(n)) {
          utimesSync(p, t, t);
          this.dated.add(n);
        }
      }
  }
  private dated = new Set<string>();

  git(args: string[], input?: string) {
    const out = this.r.git(args, input !== undefined ? { input } : {});
    if (
      args.includes("repack") ||
      args.includes("multi-pack-index") ||
      args.includes("pack-objects")
    )
      this.datePacks();
    return out;
  }

  /** test_commit <msg>: `<msg>.t` holding `<msg>`, committed and tagged at the next tick */
  commit(msg: string) {
    const t = nextTick();
    this.r.put(`${msg}.t`, `${msg}\n`);
    this.r.git(["add", `${msg}.t`]);
    this.r.git(["commit", "-q", "-m", msg], {
      env: { GIT_AUTHOR_DATE: `${t} -0700`, GIT_COMMITTER_DATE: `${t} -0700` },
    });
    this.r.git(["tag", msg]);
  }

  /** test_commit_bulk --message=<message> <n>: n commits of `<i>.t` = `content <i>` (fast-import) */
  bulk(message: string, n: number) {
    const has = spawnSync("git", ["rev-parse", "--quiet", "--verify", "HEAD"], {
      cwd: this.r.dir,
      env: gcEnv(root),
    });
    let from = has.status === 0;
    let stream = "";
    for (let i = 1; i <= n; i++) {
      const t = nextTick();
      stream += "commit HEAD\n";
      stream += `author A U Thor <author@example.com> ${t} -0700\n`;
      stream += `committer C O Mitter <committer@example.com> ${t} -0700\n`;
      stream += `data <<EOF\n${message.includes("%s") ? message.replace("%s", String(i)) : message}\nEOF\n`;
      if (from) {
        stream += "from HEAD^0\n";
        from = false;
      }
      stream += `M 644 inline ${i}.t\ndata <<EOF\ncontent ${i}\nEOF\n\n`;
    }
    this.r.git(["-c", "fastimport.unpacklimit=0", "fast-import", "--quiet"], { input: stream });
    this.r.git(["reset", "-q", "--hard"]);
    this.datePacks();
  }

  /** create_layer: test_commit_bulk, then a new layer with a bitmap */
  layer(message: string, n: number) {
    this.bulk(message, n);
    this.git(["multi-pack-index", "write", "--incremental", "--bitmap"]);
  }

  /** create_geometric_packs */
  geometricPacks() {
    this.commit("small");
    this.git(["repack", "-d"]);
    this.bulk("medium", 2);
    this.bulk("large", 6);
    this.git(["repack", "--geometric=2", "-d", "--write-midx=incremental", "--write-bitmap-index"]);
  }
}

/** A scenario's native repository `<case>/src/repo`, with maintenance.auto off. */
function scenario(name: string): { caseDir: string; t: T7705 } {
  const caseDir = newCase(root, name);
  const r = initRepo(root, caseDir);
  const t = new T7705(r);
  r.git(["config", "maintenance.auto", "false"]);
  return { caseDir, t };
}

const chainDir = (gitDir: string) => join(gitDir, "objects", "pack", "multi-pack-index.d");
function chainOf(gitDir: string): string[] {
  const p = join(chainDir(gitDir), "multi-pack-index-chain");
  return existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean) : [];
}

/** The ids of a pack index, sorted. */
function idxIds(idx: string): string[] {
  const r = spawnSync("git", ["show-index"], { input: readFileSync(idx) });
  return r.stdout
    .toString()
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split(" ")[1] as string)
    .sort();
}

/** A midx file's PNAM names. */
function pnam(path: string): string[] {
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
      .filter((n) => n.length > 0);
  }
  return [];
}

/** Each layer of the chain (oldest first): its packs as sorted id lists, in a stable order. */
function layerPacks(gitDir: string): string[][][] {
  const packDir = join(gitDir, "objects", "pack");
  return chainOf(gitDir).map((h) =>
    pnam(join(chainDir(gitDir), `multi-pack-index-${h}.midx`))
      .map((n) => idxIds(join(packDir, n)))
      .sort((a, b) => a.join(",").localeCompare(b.join(","))),
  );
}

/** The packs of a git directory (`pack-*.idx` names). */
const packNames = (gitDir: string) =>
  existsSync(join(gitDir, "objects", "pack"))
    ? readdirSync(join(gitDir, "objects", "pack"))
        .filter((n) => n.endsWith(".idx"))
        .sort()
    : [];

interface Twins {
  native: string;
  ours: string;
  nativeChain: string[];
  oursChain: string[];
  before: string[];
}

/** git repack <args> natively and `ours` in twins of the scenario, compared (module comment). */
async function repackTwins(
  caseDir: string,
  args: string[],
  ours: (c: RepackCommand) => RepackCommand,
): Promise<Twins> {
  const n = ++twinCount;
  const nativeTwin = copyTwin(caseDir, `native-${n}`);
  const oursTwin = copyTwin(caseDir, `ours-${n}`);
  const gitDirOf = (twin: string) => join(twin, "repo", ".git");
  const before = chainOf(join(caseDir, "src", "repo", ".git"));
  const theirs = spawnSync("git", ["repack", ...args], {
    cwd: join(nativeTwin, "repo"),
    env: gcEnv(root),
  });
  expect(theirs.status, `native repack: ${theirs.stderr}`).toBe(0);
  const git = await openOursGc(root, oursTwin, "repo");
  const result = await ours(oursRepack(git)).call();
  expect(result.output).toEqual(theirs.stdout.toString().split("\n").filter(Boolean));

  const a = gitDirOf(nativeTwin);
  const b = gitDirOf(oursTwin);
  const nativeChain = chainOf(a);
  const oursChain = chainOf(b);
  expect(oursChain.length).toBe(nativeChain.length);
  // the layers native git kept are ours too; with the same packs, the same chain
  nativeChain.forEach((h, i) => {
    if (before.includes(h)) expect(oursChain[i]).toBe(h);
  });
  if (JSON.stringify(packNames(a)) === JSON.stringify(packNames(b)))
    expect(oursChain).toEqual(nativeChain);
  expect(layerPacks(b)).toEqual(layerPacks(a));
  const plain = (gitDir: string) => existsSync(join(gitDir, "objects", "pack", "multi-pack-index"));
  expect(plain(b)).toBe(plain(a));
  const sorted = (s: GcSnapshot): GcSnapshot => ({
    ...s,
    infoFiles: s.infoFiles.filter((l) => !l.startsWith("objects/info/packs")),
    packs: [...s.packs].sort((x, y) =>
      `${x.kind} ${x.ids.join(",")}`.localeCompare(`${y.kind} ${y.ids.join(",")}`),
    ),
  });
  expect(sorted(gcSnapshot(b, oursTwin))).toEqual(sorted(gcSnapshot(a, nativeTwin)));
  // native git accepts ours
  const ok = fsck(root, join(oursTwin, "repo"));
  expect(ok.status, ok.out).toBe(0);
  if (nativeChain.length > 0 || plain(a)) {
    const v = spawnSync("git", ["multi-pack-index", "verify", "--no-progress"], {
      cwd: join(oursTwin, "repo"),
      env: gcEnv(root),
    });
    expect(v.status, `multi-pack-index verify: ${v.stderr}`).toBe(0);
  }
  // every layer's bitmap: present where native's is, the same bytes for the same layer
  const bitmapOf = (gitDir: string, h: string) =>
    join(chainDir(gitDir), `multi-pack-index-${h}.bitmap`);
  const hasBitmaps = (gitDir: string) =>
    chainOf(gitDir).map((h) => existsSync(bitmapOf(gitDir, h)));
  expect(hasBitmaps(b)).toEqual(hasBitmaps(a));
  nativeChain.forEach((h, i) => {
    if (oursChain[i] !== h || !existsSync(bitmapOf(a, h))) return;
    expect(readFileSync(bitmapOf(b, h)).equals(readFileSync(bitmapOf(a, h))), h).toBe(true);
  });
  // native's own result passes --test-bitmap only when HEAD's layer has a bitmap: ours as it
  if (hasBitmaps(a).some(Boolean)) {
    const testBitmap = (twin: string) =>
      spawnSync("git", ["rev-list", "--test-bitmap", "HEAD"], {
        cwd: join(twin, "repo"),
        env: gcEnv(root),
      });
    const t = testBitmap(oursTwin);
    expect(t.status, `rev-list --test-bitmap: ${t.stderr}`).toBe(testBitmap(nativeTwin).status);
  }
  return { native: nativeTwin, ours: oursTwin, nativeChain, oursChain, before };
}

/** git repack <args> must die: ours with the same line and status. */
async function dieTwins(
  caseDir: string,
  args: string[],
  ours: (c: RepackCommand) => RepackCommand,
  config: string[] = [],
) {
  const n = ++twinCount;
  const nativeTwin = copyTwin(caseDir, `native-${n}`);
  const oursTwin = copyTwin(caseDir, `ours-${n}`);
  const theirs = spawnSync("git", [...config.flatMap((c) => ["-c", c]), "repack", ...args], {
    cwd: join(nativeTwin, "repo"),
    env: gcEnv(root),
    encoding: "utf8",
  });
  expect(theirs.status).not.toBe(0);
  const env: Record<string, string> = {};
  config.forEach((c, i) => {
    const at = c.indexOf("=");
    env[`GIT_CONFIG_KEY_${i + 2}`] = c.slice(0, at);
    env[`GIT_CONFIG_VALUE_${i + 2}`] = c.slice(at + 1);
  });
  if (config.length) env.GIT_CONFIG_COUNT = String(config.length + 2);
  const git = await openOursGc(root, oursTwin, "repo", env);
  let error: unknown;
  try {
    await ours(oursRepack(git)).call();
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(GitApiError);
  // a usage error (129): git's line, not its usage text
  const expected =
    theirs.status === 129 ? (theirs.stderr.split("\n")[0] as string) : theirs.stderr.trimEnd();
  expect((error as GitApiError).message).toBe(expected);
  expect((error as GitApiError).exitCode).toBe(theirs.status);
}

const geometricIncremental = (c: RepackCommand) =>
  c.setGeometric(2).setDeleteRedundant(true).setWriteMidx("incremental").setWriteBitmaps(true);

/**
 * t7705's twins against the git on PATH; `git3` (`$GIT3`'s binary, null when unset: skipped)
 * when the caller has put that build first on PATH.
 */
export function incrementalMidxTwins(title: string, git3?: string | null): void {
  const runs =
    nativeGitAvailable() &&
    process.platform === "linux" &&
    (git3 === undefined ? pathGitIs255() : git3 !== null);
  master = runs && nativeIsMaster();
  (runs ? describe : describe.skip)(title, () => {
    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), "repack-incr-midx-"));
    });
    afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);
    twinCases();
  });
}

function twinCases(): void {
  it('t7705-repack-incremental-midx.sh: "--write-midx=incremental without --geometric"', async () => {
    const { caseDir, t } = scenario("without-geometric");
    t.commit("first");
    t.git(["repack", "-d"]);
    t.commit("second");
    // the first incremental repack: a chain of one layer
    const first = await repackTwins(caseDir, ["--write-midx=incremental"], (c) =>
      c.setWriteMidx("incremental"),
    );
    expect(first.nativeChain).toHaveLength(1);
    t.git(["repack", "--write-midx=incremental"]);
    t.commit("third");
    // a second one appends a layer, the first kept
    const second = await repackTwins(caseDir, ["--write-midx=incremental"], (c) =>
      c.setWriteMidx("incremental"),
    );
    expect(second.nativeChain).toHaveLength(2);
    expect(second.oursChain[0]).toBe(second.before[0]);
  });

  it('t7705-repack-incremental-midx.sh: "below layer threshold, tip packs excluded"', async () => {
    const { caseDir, t } = scenario("below-threshold");
    t.git(["config", "repack.midxnewlayerthreshold", "4"]);
    t.git(["config", "repack.midxsplitfactor", "2"]);
    t.geometricPacks();
    t.commit("extra");
    const r = await repackTwins(
      caseDir,
      ["--geometric=2", "-d", "--write-midx=incremental", "--write-bitmap-index"],
      geometricIncremental,
    );
    expect(r.oursChain).toHaveLength(2);
    expect(r.oursChain[0]).toBe(r.before[0]);
  });

  it('t7705-repack-incremental-midx.sh: "above layer threshold, tip packs repacked"', async () => {
    const { caseDir, t } = scenario("above-threshold-repacked");
    t.git(["config", "repack.midxnewlayerthreshold", "2"]);
    t.git(["config", "repack.midxsplitfactor", "2"]);
    t.geometricPacks();
    t.commit("extra");
    t.git(["repack", "-d"]);
    const r = await repackTwins(
      caseDir,
      ["--geometric=2", "-d", "--write-midx=incremental", "--write-bitmap-index"],
      geometricIncremental,
    );
    expect(r.oursChain).toHaveLength(1);
    expect(r.oursChain).not.toEqual(r.before);
  });

  it('t7705-repack-incremental-midx.sh: "above layer threshold, tip layer preserved"', async () => {
    const { caseDir, t } = scenario("above-threshold-layer-preserved");
    t.git(["config", "repack.midxnewlayerthreshold", "2"]);
    t.git(["config", "repack.midxsplitfactor", "2"]);
    t.bulk("medium", 2);
    t.bulk("large", 6);
    t.git(["repack", "--geometric=2", "-d", "--write-midx=incremental", "--write-bitmap-index"]);
    t.bulk("small", 1);
    const r = await repackTwins(
      caseDir,
      ["--geometric=2", "-d", "--write-midx=incremental", "--write-bitmap-index"],
      geometricIncremental,
    );
    expect(r.oursChain).toHaveLength(2);
    expect(r.oursChain[0]).toBe(r.before[0]);
  });

  it('t7705-repack-incremental-midx.sh: "above layer threshold, tip packs preserved"', async () => {
    const { caseDir, t } = scenario("above-threshold-packs-preserved");
    t.git(["config", "repack.midxnewlayerthreshold", "2"]);
    t.git(["config", "repack.midxsplitfactor", "2"]);
    t.geometricPacks();
    t.bulk("huge", 18);
    const r = await repackTwins(
      caseDir,
      ["--geometric=2", "-d", "--write-midx=incremental", "--write-bitmap-index"],
      geometricIncremental,
    );
    expect(r.oursChain).toHaveLength(1);
  });

  it('t7705-repack-incremental-midx.sh: "new tip absorbs multiple layers"', async () => {
    const { caseDir, t } = scenario("absorbs-layers");
    t.git(["config", "repack.midxnewlayerthreshold", "1"]);
    t.git(["config", "repack.midxsplitfactor", "2"]);
    t.layer("L0", 25);
    t.layer("L1", 7);
    t.layer("L2", 3);
    t.layer("L3", 1);
    t.commit("new");
    const r = await repackTwins(
      caseDir,
      ["--geometric=2", "-d", "--write-midx=incremental", "--write-bitmap-index"],
      geometricIncremental,
    );
    expect(r.before).toHaveLength(4);
    expect(r.oursChain).toHaveLength(2);
  });

  it('t7705-repack-incremental-midx.sh: "compaction of older layers"', async () => {
    const { caseDir, t } = scenario("older-layers");
    t.git(["config", "repack.midxnewlayerthreshold", "1"]);
    t.git(["config", "repack.midxsplitfactor", "2"]);
    t.layer("one", 2);
    t.layer("two", 4);
    t.layer("barrier", 54);
    t.commit("another");
    const r = await repackTwins(
      caseDir,
      ["--geometric=2", "-d", "--write-midx=incremental", "--write-bitmap-index"],
      geometricIncremental,
    );
    expect(r.oursChain).toHaveLength(2);
  });

  it('t7705-repack-incremental-midx.sh: "geometric rollup with surviving tip packs"', async () => {
    const { caseDir, t } = scenario("surviving-tip-packs");
    t.git(["config", "repack.midxnewlayerthreshold", "1"]);
    t.git(["config", "repack.midxsplitfactor", "2"]);
    t.layer("big", 5);
    t.commit("small-1");
    t.git(["repack", "-d"]);
    const r = await repackTwins(
      caseDir,
      ["--geometric=2", "-d", "--write-midx=incremental", "--write-bitmap-index"],
      geometricIncremental,
    );
    expect(r.oursChain).not.toEqual(r.before);
  });

  it('t7705-repack-incremental-midx.sh: "kept packs are excluded from repack"', async () => {
    const { caseDir, t } = scenario("kept-packs");
    t.git(["config", "repack.midxnewlayerthreshold", "1"]);
    t.git(["config", "repack.midxsplitfactor", "2"]);
    for (const c of ["A", "B"]) {
      t.commit(c);
      t.git(["repack", "-d"]);
    }
    const keep = packNames(t.r.gitDir)[0] as string;
    t.r.put(join(".git/objects/pack", keep.replace(/\.idx$/, ".keep")), "");
    const r = await repackTwins(caseDir, ["--geometric=2", "-d", "--write-midx=incremental"], (c) =>
      c.setGeometric(2).setDeleteRedundant(true).setWriteMidx("incremental"),
    );
    const layers = layerPacks(join(r.ours, "repo", ".git"));
    // git master: the kept pack too (its objects may be needed for the layer's bitmap)
    expect(layers.flat()).toHaveLength(master ? 2 : 1);
  });

  it.runIf(master)(
    't7705-repack-incremental-midx.sh: "kept packs are excluded from repack but included in MIDX"',
    async () => {
      const { caseDir, t } = scenario("kept-packs-in-midx");
      t.git(["config", "repack.midxnewlayerthreshold", "1"]);
      t.git(["config", "repack.midxsplitfactor", "2"]);
      for (const c of ["A", "B"]) {
        t.commit(c);
        t.git(["repack", "-d"]);
      }
      const keep = packNames(t.r.gitDir)[0] as string;
      t.r.put(join(".git/objects/pack", keep.replace(/\.idx$/, ".keep")), "");
      const r = await repackTwins(
        caseDir,
        ["--geometric=2", "-d", "--write-midx=incremental", "--write-bitmap-index"],
        geometricIncremental,
      );
      expect(layerPacks(join(r.ours, "repo", ".git")).flat()).toHaveLength(2);
    },
  );

  it.runIf(master)("git master: included packs count toward absorbing the tip layer", async () => {
    // a kept pack outside the chain, larger than half the tip layer: git master's new layer
    // takes it before the merging condition is checked, so the tip is absorbed, not copied
    const { caseDir, t } = scenario("included-packs-absorb");
    t.layer("tip", 10);
    t.bulk("kept", 20);
    t.git(["repack", "-d"]);
    const inChain = new Set(
      chainOf(t.r.gitDir).flatMap((h) =>
        pnam(join(chainDir(t.r.gitDir), `multi-pack-index-${h}.midx`)),
      ),
    );
    const kept = packNames(t.r.gitDir).find((n) => !inChain.has(n)) as string;
    t.r.put(join(".git/objects/pack", kept.replace(/\.idx$/, ".keep")), "");
    t.commit("fresh");
    const r = await repackTwins(caseDir, ["--geometric=2", "-d", "--write-midx=incremental"], (c) =>
      c.setGeometric(2).setDeleteRedundant(true).setWriteMidx("incremental"),
    );
    expect(r.oursChain).toHaveLength(1);
    expect(r.oursChain).not.toEqual(r.before);
  });

  it.runIf(master)(
    't7705-repack-incremental-midx.sh: "incremental MIDX includes cruft without a new pack"',
    async () => {
      const { caseDir, t } = scenario("cruft-without-new-pack");
      t.git(["config", "repack.midxMustContainCruft", "false"]);
      t.commit("base");
      t.r.blob("cruft\n");
      t.git(["repack", "--cruft", "-d"]);
      t.commit("cruft");
      t.git(["repack", "-d"]);
      await repackTwins(caseDir, ["--write-midx=incremental", "--write-bitmap-index"], (c) =>
        c.setWriteMidx("incremental").setWriteBitmaps(true),
      );
    },
  );

  it.runIf(master)(
    't7705-repack-incremental-midx.sh: "geometric incremental MIDX retains cruft when replacing its tip"',
    async () => {
      const { caseDir, t } = scenario("cruft-replacing-tip");
      t.git(["config", "repack.midxNewLayerThreshold", "1"]);
      t.commit("base");
      t.r.blob("cruft\n");
      t.git(["repack", "--cruft", "-d"]);
      t.git(["multi-pack-index", "write", "--incremental", "--bitmap"]);
      t.commit("cruft");
      t.git(["repack", "-d"]);
      const r = await repackTwins(
        caseDir,
        ["--geometric=2", "--write-midx=incremental", "--write-bitmap-index"],
        (c) => c.setGeometric(2).setWriteMidx("incremental").setWriteBitmaps(true),
      );
      expect(r.oursChain).toHaveLength(1);
    },
  );

  it('t7705-repack-incremental-midx.sh: "noop repack preserves valid MIDX chain"', async () => {
    const { caseDir, t } = scenario("noop");
    t.git(["config", "repack.midxnewlayerthreshold", "1"]);
    t.git(["config", "repack.midxsplitfactor", "2"]);
    t.layer("base", 1);
    const r = await repackTwins(
      caseDir,
      ["--geometric=2", "-d", "--write-midx=incremental", "--write-bitmap-index"],
      geometricIncremental,
    );
    expect(r.oursChain).toEqual(r.before);
  });

  it('t7705-repack-incremental-midx.sh: "repack -ad removes stale incremental chain"', async () => {
    const { caseDir, t } = scenario("ad-removes-chain");
    t.git(["config", "repack.midxnewlayerthreshold", "1"]);
    t.git(["config", "repack.midxsplitfactor", "2"]);
    t.layer("one", 1);
    t.layer("two", 1);
    const r = await repackTwins(caseDir, ["-ad"], (c) => c.setAll(true).setDeleteRedundant(true));
    expect(r.oursChain).toEqual([]);
    const midxDir = chainDir(join(r.ours, "repo", ".git"));
    expect(existsSync(midxDir) ? readdirSync(midxDir) : []).toEqual([]);
  });

  it('t7705-repack-incremental-midx.sh: "repack -ad --write-midx=incremental is safe"', async () => {
    const { caseDir, t } = scenario("ad-incremental");
    t.commit("first");
    t.git(["repack", "-d"]);
    t.commit("second");
    t.git(["repack", "-d", "--write-midx=incremental"]);
    t.commit("third");
    const r = await repackTwins(caseDir, ["-ad", "--write-midx=incremental"], (c) =>
      c.setAll(true).setDeleteRedundant(true).setWriteMidx("incremental"),
    );
    expect(r.oursChain).toHaveLength(2);
  });

  it('t7705-repack-incremental-midx.sh: "repack rejects invalid midxSplitFactor"', async () => {
    const { caseDir, t } = scenario("bad-split-factor");
    t.commit("base");
    for (const v of ["0", "1", "-1"])
      await dieTwins(
        caseDir,
        ["-d", "--geometric=2", "--write-midx=incremental"],
        (c) => c.setDeleteRedundant(true).setGeometric(2).setWriteMidx("incremental"),
        [`repack.midxSplitFactor=${v}`],
      );
  });

  it('t7705-repack-incremental-midx.sh: "repack rejects invalid midxNewLayerThreshold"', async () => {
    const { caseDir, t } = scenario("bad-layer-threshold");
    t.commit("base");
    for (const v of ["0", "-1"])
      await dieTwins(
        caseDir,
        ["-d", "--geometric=2", "--write-midx=incremental"],
        (c) => c.setDeleteRedundant(true).setGeometric(2).setWriteMidx("incremental"),
        [`repack.midxNewLayerThreshold=${v}`],
      );
  });

  it("dies on a split factor that is no number, an unknown --write-midx value, and a bad setting without a midx", async () => {
    const { caseDir, t } = scenario("bad-values");
    t.commit("base");
    await dieTwins(caseDir, ["-d"], (c) => c.setDeleteRedundant(true), [
      "repack.midxSplitFactor=x",
    ]);
    await dieTwins(caseDir, ["--write-midx=foo"], (c) => c.setWriteMidx("foo"));
    // git checks the settings whatever the mode
    await dieTwins(caseDir, ["-d"], (c) => c.setDeleteRedundant(true), [
      "repack.midxSplitFactor=1",
    ]);
  });

  it("a plain multi-pack-index becomes the chain's first layer", async () => {
    const { caseDir, t } = scenario("plain-midx");
    t.commit("first");
    t.git(["repack", "-d"]);
    t.git(["multi-pack-index", "write", "--bitmap"]);
    t.commit("second");
    await repackTwins(caseDir, ["--write-midx=incremental"], (c) => c.setWriteMidx("incremental"));
  });

  it('t7705-repack-incremental-midx.sh: "incremental MIDX with --max-pack-size"', async () => {
    const { caseDir, t } = scenario("max-pack-size");
    t.git(["config", "repack.midxnewlayerthreshold", "1"]);
    t.git(["config", "repack.midxsplitfactor", "2"]);
    t.layer("base", 1);
    writeFileSync(join(t.r.dir, "big1"), genrandom("foo", 1024 * 1024));
    writeFileSync(join(t.r.dir, "big2"), genrandom("bar", 1024 * 1024));
    t.r.git(["add", "big1", "big2"]);
    t.r.git(["commit", "-q", "-m", "big blobs"]);
    t.git(["repack", "-d"]);
    const { nativeChain } = await repackTwins(
      caseDir,
      [
        "--geometric=2",
        "-d",
        "--write-midx=incremental",
        "--write-bitmap-index",
        "--max-pack-size=1M",
      ],
      (c) =>
        c
          .setGeometric(2)
          .setDeleteRedundant(true)
          .setWriteMidx("incremental")
          .setWriteBitmaps(true)
          .setMaxPackSize(1024 * 1024),
    );
    expect(nativeChain.length).toBe(1);
  });

  it("dies on the first unparsable repack.midx* value in config order, whichever key it is", async () => {
    const { caseDir, t } = scenario("bad-values-order");
    t.commit("base");
    await dieTwins(caseDir, ["-d"], (c) => c.setDeleteRedundant(true), [
      "repack.midxNewLayerThreshold=x",
      "repack.midxSplitFactor=y",
    ]);
  });
}

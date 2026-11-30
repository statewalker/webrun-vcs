/**
 * gc's cruft packs against native git, after git's t5329-pack-objects-cruft and t6500-gc:
 * the same repository (copied with its file times) is gc'ed by native `git gc` and by ours,
 * and both end with the same objects in the same kinds of packs (one pack of what is
 * reachable, cruft packs of what is not), the same `.mtimes` times for the same objects, and
 * the same objects pruned. The packs' bytes are not compared: delta choices may differ.
 * `gc.pruneExpire` is pinned to a number of seconds, so both gcs expire at the same instant.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodePackMtimes, parsePackMtimes } from "@statewalker/vcs-core";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterAll, describe, expect, it } from "vitest";
import { createGitFilesBackend, gc, repack } from "../src/index.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const DAY = 24 * 3600;
const now = Math.floor(Date.now() / 1000);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "A U Thor",
  GIT_AUTHOR_EMAIL: "author@example.com",
  GIT_COMMITTER_NAME: "C O Mitter",
  GIT_COMMITTER_EMAIL: "committer@example.com",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "gc.auto",
  GIT_CONFIG_VALUE_1: "0",
};
const git = (cwd: string, args: string[], input?: string | Buffer) =>
  execFileSync("git", args, { cwd, env: GIT_ENV, maxBuffer: 1 << 30, input }).toString();

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await removeTempDir(d);
}, CLEANUP_TIMEOUT);
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "cruft-"));
  dirs.push(d);
  return d;
};

/** Sets a file's mtime `daysAgo` days before now. */
const age = (path: string, daysAgo: number) => {
  const t = new Date((now - Math.round(daysAgo * DAY)) * 1000);
  utimesSync(path, t, t);
};
const looseOf = (dir: string, id: string) => join(dir, ".git/objects", id.slice(0, 2), id.slice(2));
const blob = (dir: string, content: string | Buffer) =>
  git(dir, ["hash-object", "-w", "--stdin"], content).trim();

/** A commit no ref names, on `parent`, holding `files` (written loose). */
function danglingCommit(dir: string, parent: string, files: Record<string, string>): string[] {
  const ids: string[] = [];
  const entries = Object.entries(files).map(([name, content]) => {
    const id = blob(dir, content);
    ids.push(id);
    return `100644 blob ${id}\t${name}\n`;
  });
  const tree = git(dir, ["mktree"], entries.join("")).trim();
  const commit = git(dir, ["commit-tree", tree, "-p", parent, "-m", "dangling"]).trim();
  return [commit, tree, ...ids];
}

/**
 * A packed history, and unreachable objects of every age: loose ones young (2 days) and old
 * (30 days), an old one a young commit reaches, a young pack and an old pack of unreachable
 * objects. No reflog or ORIG_HEAD names them.
 */
function scenario(): { dir: string; young: string[]; old: string[]; reached: string } {
  const dir = join(tmp(), "repo");
  git(join(dir, ".."), ["init", "-q", "--initial-branch=main", "repo"]);
  for (let c = 0; c < 3; c++) {
    writeFileSync(join(dir, "file.txt"), `${"reachable ".repeat(50)}${c}\n`);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", `c${c}`]);
  }
  git(dir, ["repack", "-adq"]);
  const head = git(dir, ["rev-parse", "HEAD"]).trim();
  // an old blob, which a young dangling tree reaches: kept with the expiration as its time
  const reached = blob(dir, "old, but reached from a young object\n");
  age(looseOf(dir, reached), 30);
  const youngTree = git(dir, ["mktree"], `100644 blob ${reached}\tkept.txt\n`).trim();
  const young = [youngTree, ...danglingCommit(dir, head, { "young.txt": "young\n" })];
  for (const id of young) age(looseOf(dir, id), 2);
  const old = danglingCommit(dir, head, { "old.txt": "old\n" });
  for (const id of old) age(looseOf(dir, id), 30);
  // unreachable packed objects: in a young pack, and in an old one
  const inYoungPack = blob(dir, "in a young pack\n");
  const inOldPack = blob(dir, "in an old pack\n");
  for (const [id, days] of [
    [inYoungPack, 3],
    [inOldPack, 40],
  ] as const) {
    const name = git(dir, ["pack-objects", "-q", ".git/objects/pack/pack"], `${id}\n`).trim();
    for (const ext of ["pack", "idx", "rev"]) {
      const path = join(dir, ".git/objects/pack", `pack-${name}.${ext}`);
      try {
        age(path, days);
      } catch {
        // no .rev (pack.writeReverseIndex off)
      }
    }
    rmSync(looseOf(dir, id));
  }
  young.push(inYoungPack);
  old.push(inOldPack);
  rmSync(join(dir, ".git/logs"), { recursive: true, force: true });
  rmSync(join(dir, ".git/ORIG_HEAD"), { force: true });
  // both gcs expire at the same instant
  git(dir, ["config", "gc.pruneExpire", String(now - 14 * DAY)]);
  return { dir, young, old, reached };
}

/** A copy keeping every file's mtime. */
function copy(dir: string): string {
  const target = join(tmp(), "copy");
  execFileSync("cp", ["-a", dir, target]);
  return target;
}

/** The objects of each pack kind (`cruft` with their `.mtimes`), and the loose ones. */
function layout(dir: string) {
  const packDir = join(dir, ".git/objects/pack");
  const cruft = new Map<string, number>();
  const regular: string[] = [];
  let cruftPacks = 0;
  let regularPacks = 0;
  for (const name of readdirSync(packDir).filter((f) => f.endsWith(".idx"))) {
    const base = join(packDir, name.slice(0, -4));
    const ids = git(dir, ["show-index"], readFileSync(`${base}.idx`))
      .trim()
      .split("\n")
      .map((l) => l.split(" ")[1] as string)
      .sort();
    let mtimes: Uint32Array | undefined;
    try {
      mtimes = parsePackMtimes(new Uint8Array(readFileSync(`${base}.mtimes`)), ids.length, base);
    } catch {
      mtimes = undefined;
    }
    if (mtimes) {
      cruftPacks++;
      ids.forEach((id, i) => {
        cruft.set(id, mtimes[i] as number);
      });
    } else {
      regularPacks++;
      regular.push(...ids);
    }
  }
  const loose = git(dir, ["count-objects", "-v"]).match(/^count: (\d+)$/m)?.[1];
  return {
    regular: regular.sort(),
    cruft: Object.fromEntries([...cruft.entries()].sort(([a], [b]) => (a < b ? -1 : 1))),
    cruftPacks,
    regularPacks,
    loose: Number(loose),
  };
}

async function ourGc(dir: string, options: { maxCruftSize?: number } = {}) {
  const files = createNodeFilesApi({ rootDir: dir });
  const b = await createGitFilesBackend({ files });
  return gc({ history: b.history, files, ...options });
}

describe("gc writes cruft packs (t5329, t6500)", () => {
  it("unreachable objects go into a cruft pack with the times git gives them; expired ones are pruned", async () => {
    const { dir, young, old, reached } = scenario();
    const native = copy(dir);
    const ours = copy(dir);
    git(native, ["gc", "-q"]);
    const r = await ourGc(ours);
    expect(r.repack?.cruftPacks?.length).toBe(1);

    const theirs = layout(native);
    const mine = layout(ours);
    expect(mine).toEqual(theirs);
    // what the scenario means: young and reached objects kept, old ones gone
    for (const id of [...young, reached]) expect(theirs.cruft[id]).toBeDefined();
    for (const id of old) expect(theirs.cruft[id]).toBeUndefined();
    expect(theirs.cruft[reached]).toBe(now - 14 * DAY);
    expect(theirs.regularPacks).toBe(1);
    expect(theirs.loose).toBe(0);
    git(ours, ["fsck", "--no-progress"]);
    // fsck accepts our .mtimes, and native gc goes on from our cruft pack
    git(ours, ["gc", "-q"]);
    expect(layout(ours)).toEqual(theirs);
  });

  it("a second gc keeps an existing cruft pack's times (t5329 'cruft packs tolerate ...')", async () => {
    const { dir } = scenario();
    git(dir, ["gc", "-q"]);
    // a new unreachable object beside the cruft pack, then both gc again
    const extra = blob(dir, "unreachable after the first gc\n");
    age(looseOf(dir, extra), 1);
    const native = copy(dir);
    const ours = copy(dir);
    git(native, ["gc", "-q"]);
    await ourGc(ours);
    const theirs = layout(native);
    expect(theirs.cruft[extra]).toBeDefined();
    expect(layout(ours)).toEqual(theirs);
  });

  it("our cruft pack read by our next gc: times kept, expired ones dropped", async () => {
    const { dir } = scenario();
    const ours = copy(dir);
    const native = copy(dir);
    await ourGc(ours);
    git(native, ["gc", "-q"]);
    // the expiry moves past the young objects' times: both drop them from the cruft pack
    for (const d of [ours, native]) git(d, ["config", "gc.pruneExpire", String(now - DAY)]);
    await ourGc(ours);
    git(native, ["gc", "-q"]);
    expect(layout(ours)).toEqual(layout(native));
  });

  it("--prune=now writes no cruft pack: everything unreachable is pruned", async () => {
    const { dir } = scenario();
    git(dir, ["config", "gc.pruneExpire", "now"]);
    const native = copy(dir);
    const ours = copy(dir);
    git(native, ["gc", "-q"]);
    const r = await ourGc(ours);
    expect(r.repack?.cruftPacks).toBeUndefined();
    const theirs = layout(native);
    expect(theirs.cruftPacks).toBe(0);
    expect(layout(ours)).toEqual(theirs);
  });

  it("gc.cruftPacks=false keeps the unreachable objects loose, as git gc does", async () => {
    const { dir } = scenario();
    git(dir, ["config", "gc.cruftPacks", "false"]);
    const native = copy(dir);
    const ours = copy(dir);
    git(native, ["gc", "-q"]);
    await ourGc(ours);
    const theirs = layout(native);
    const mine = layout(ours);
    expect(mine.cruftPacks).toBe(0);
    expect(theirs.cruftPacks).toBe(0);
    expect(mine.regular).toEqual(theirs.regular);
    const objects = (d: string) =>
      git(d, ["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"]).trim().split("\n");
    expect(objects(ours)).toEqual(objects(native));
  });

  it("gc.maxCruftSize splits the cruft objects into packs no larger (t5329 '--max-cruft-size')", async () => {
    const { dir } = scenario();
    // incompressible unreachable blobs, about 3 MiB in all
    for (let i = 0; i < 6; i++) age(looseOf(dir, blob(dir, randomBytes(512 * 1024))), 1);
    git(dir, ["config", "gc.maxCruftSize", "1m"]);
    const native = copy(dir);
    const ours = copy(dir);
    git(native, ["gc", "-q"]);
    const r = await ourGc(ours);
    const theirs = layout(native);
    const mine = layout(ours);
    expect(mine.cruft).toEqual(theirs.cruft);
    expect(mine.regular).toEqual(theirs.regular);
    expect(r.repack?.cruftPacks?.length).toBeGreaterThan(1);
    for (const name of r.repack?.cruftPacks ?? [])
      expect(statSync(join(ours, ".git/objects/pack", `${name}.pack`)).size).toBeLessThanOrEqual(
        1024 * 1024,
      );
    git(ours, ["fsck", "--no-progress"]);
  });
});

describe("a repack writing a pack of a name already there (repack.c generated_pack_install)", () => {
  const packDirOf = (dir: string) => join(dir, ".git/objects/pack");
  const packFilesOf = (dir: string) => readdirSync(packDirOf(dir)).sort();
  const packNameOf = (dir: string) =>
    (packFilesOf(dir).find((f) => f.endsWith(".pack")) as string).replace(/\.pack$/, "");
  const ourRepack = async (dir: string, extra: { writeBitmaps?: boolean } = {}) =>
    repack({
      ...(await createGitFilesBackend({ files: createNodeFilesApi({ rootDir: dir }) })),
      ...extra,
    });
  /** The pack's object count, from the `.idx` header's fan-out table. */
  const countOf = (dir: string, name: string) =>
    readFileSync(join(packDirOf(dir), `${name}.idx`)).readUInt32BE(8 + 255 * 4);

  /**
   * Three commits, copied for our twin; each twin packs them with its own `repack -a -d` (our
   * pack bytes are not git's), `mark` changes the pack's files, then `repack -a -d` runs
   * `rounds` times in each twin: both end with the same files, `<name>` for the first pack.
   */
  async function twins(
    mark: (dir: string, name: string, ours: boolean) => void | Promise<void>,
    {
      config = [],
      rounds = 1,
      bitmaps = false,
    }: { config?: string[]; rounds?: number; bitmaps?: boolean } = {},
  ) {
    const native = join(tmp(), "repo");
    git(join(native, ".."), ["init", "-q", "--initial-branch=main", "repo"]);
    for (let c = 0; c < 3; c++) {
      writeFileSync(join(native, "file.txt"), `${"content ".repeat(50)}${c}\n`);
      git(native, ["add", "-A"]);
      git(native, ["commit", "-q", "-m", `commit ${c}`]);
    }
    const ours = join(tmp(), "repo");
    execFileSync("cp", ["-a", `${native}/.`, ours]);
    git(native, ["repack", "-adq"]);
    await ourRepack(ours);
    const names = new Map<string, string>();
    for (const dir of [native, ours]) {
      names.set(dir, packNameOf(dir));
      await mark(dir, packNameOf(dir), dir === ours);
      for (const kv of config) {
        const [key, value] = kv.split("=");
        git(dir, ["config", key as string, value as string]);
      }
    }
    const seen = (dir: string) =>
      packFilesOf(dir).map((f) =>
        f.replace(names.get(dir) as string, "<name>").replace(/^pack-[0-9a-f]{40}/, "<new>"),
      );
    // our pack bytes are not git's, so whether a pack takes an earlier name is checked in each
    // twin (`steps`, `ourSteps`), the file sets across twins
    const anyName = (files: string[]) => files.map((f) => f.replace(/^<(name|new)>/, "<pack>"));
    const before = seen(native);
    expect(seen(ours)).toEqual(before);
    const steps: string[][] = [];
    const ourSteps: string[][] = [];
    for (let r = 0; r < rounds; r++) {
      git(native, [...(bitmaps ? ["-c", "repack.writeBitmaps=true"] : []), "repack", "-adq"]);
      await ourRepack(ours, bitmaps ? { writeBitmaps: true } : {});
      steps.push(seen(native));
      ourSteps.push(seen(ours));
      expect(anyName(ourSteps[r] as string[])).toEqual(anyName(steps[r] as string[]));
      git(ours, ["fsck", "--strict", "--no-progress"]);
    }
    return { before, steps, ourSteps, native, ours };
  }

  it("a cruft pack's stale .mtimes is unlinked: the pack is no cruft pack any more", async () => {
    const { before, steps, ourSteps } = await twins((dir, pack) => {
      const mtimes = encodePackMtimes(
        new Array(countOf(dir, pack)).fill(1700000000),
        pack.slice("pack-".length),
      );
      writeFileSync(join(packDirOf(dir), `${pack}.mtimes`), mtimes);
    });
    expect(before).toEqual(["<name>.idx", "<name>.mtimes", "<name>.pack", "<name>.rev"]);
    // the same objects in the same order: the new pack takes the cruft pack's name and loses
    // its .mtimes
    expect(steps).toEqual([["<name>.idx", "<name>.pack", "<name>.rev"]]);
    expect(ourSteps).toEqual(steps);
  });

  it("a promisor pack: its objects go into a promisor pack, which the next repack writes under its own name, .promisor kept", async () => {
    const { steps, ourSteps, native, ours } = await twins(
      (dir, pack) => writeFileSync(join(packDirOf(dir), `${pack}.promisor`), ""),
      { rounds: 2, config: ["remote.origin.url=../nowhere", "remote.origin.promisor=true"] },
    );
    // repack_promisor_objects (-a): a new promisor pack, then the same pack again, named as the
    // one already there, its .promisor written anew
    const files = (name: string) => [".idx", ".pack", ".promisor", ".rev"].map((e) => name + e);
    expect(steps).toEqual([files("<new>"), files("<new>")]);
    // ours hands the promisor objects over in index order too (statewalker/webrun-vcs#653), so
    // its first promisor pack is a new one as well
    expect(ourSteps).toEqual(steps);
    for (const dir of [native, ours]) {
      const [promisor] = packFilesOf(dir).filter((f) => f.endsWith(".promisor"));
      expect(readFileSync(join(packDirOf(dir), promisor as string)).length).toBe(0);
    }
  });

  it("a stale .bitmap is unlinked when no bitmap is written, a stale .rev under pack.writeReverseIndex=false", async () => {
    const { before, steps, ourSteps } = await twins(
      async (dir, _pack, ours) => {
        if (ours) await ourRepack(dir, { writeBitmaps: true });
        else git(dir, ["-c", "repack.writeBitmaps=true", "repack", "-adq"]);
      },
      { config: ["pack.writeReverseIndex=false"] },
    );
    expect(before).toEqual(["<name>.bitmap", "<name>.idx", "<name>.pack", "<name>.rev"]);
    expect(steps).toEqual([["<name>.idx", "<name>.pack"]]);
    expect(ourSteps).toEqual(steps);
  });

  it("--cruft writing the cruft pack already there keeps its .mtimes and drops a stale .rev", async () => {
    const native = join(tmp(), "repo");
    git(join(native, ".."), ["init", "-q", "--initial-branch=main", "repo"]);
    writeFileSync(join(native, "kept.txt"), "kept\n");
    git(native, ["add", "-A"]);
    git(native, ["commit", "-q", "-m", "kept"]);
    git(native, ["checkout", "-q", "-b", "side"]);
    for (let c = 0; c < 3; c++) {
      writeFileSync(join(native, "file.txt"), `${"content ".repeat(50)}${c}\n`);
      git(native, ["add", "-A"]);
      git(native, ["commit", "-q", "-m", `side ${c}`]);
    }
    git(native, ["checkout", "-q", "main"]);
    git(native, ["branch", "-qD", "side"]);
    git(native, ["reflog", "expire", "--all", "--expire=all"]);
    const ours = join(tmp(), "repo");
    execFileSync("cp", ["-a", `${native}/.`, ours]);
    const cruftRepack = async (dir: string, ours: boolean) => {
      if (!ours) git(dir, ["repack", "-adq", "--cruft"]);
      else
        await repack({
          ...(await createGitFilesBackend({ files: createNodeFilesApi({ rootDir: dir }) })),
          cruft: true,
        });
    };
    const seen: Record<string, string[][]> = { native: [], ours: [] };
    for (const [key, dir] of [
      ["native", native],
      ["ours", ours],
    ] as const) {
      await cruftRepack(dir, key === "ours");
      const first = packFilesOf(dir);
      git(dir, ["config", "pack.writeReverseIndex", "false"]);
      await cruftRepack(dir, key === "ours");
      // each twin rewrites its own two packs under their names
      const second = packFilesOf(dir);
      expect(second).toEqual(first.filter((f) => !f.endsWith(".rev")));
      seen[key] = [first, second].map((files) =>
        files.map((f) => f.replace(/^pack-[0-9a-f]{40}/, "<pack>")).sort(),
      );
      git(dir, ["fsck", "--strict", "--no-progress"]);
    }
    expect(seen.ours).toEqual(seen.native);
    expect(seen.native?.[1]?.filter((f) => f.endsWith(".mtimes"))).toHaveLength(1);
  });

  /** A `.mtimes` for every object of pack `name`, as a cruft pack has. */
  const markCruft = (dir: string, name: string) =>
    writeFileSync(
      join(packDirOf(dir), `${name}.mtimes`),
      encodePackMtimes(new Array(countOf(dir, name)).fill(1700000000), name.slice("pack-".length)),
    );

  it("-b: a stale .mtimes goes, the .bitmap written for the pack stays (statewalker/webrun-vcs#659)", async () => {
    const { before, steps, ourSteps } = await twins(markCruft, { bitmaps: true });
    expect(before).toEqual(["<name>.idx", "<name>.mtimes", "<name>.pack", "<name>.rev"]);
    expect(steps).toEqual([["<name>.bitmap", "<name>.idx", "<name>.pack", "<name>.rev"]]);
    expect(ourSteps).toEqual(steps);
  });

  // native pseudo-merge groups are 2.46+ (2.43 ignores bitmapPseudoMerge.*); ours runs at its
  // default (2.5x) compatibility, so it dies whatever git is on PATH
  const [gitMajor = 0, gitMinor = 0] = (
    /(\d+)\.(\d+)/.exec(execFileSync("git", ["--version"], { encoding: "utf8" })) ?? []
  )
    .slice(1)
    .map(Number);
  const pseudoMerges = gitMajor > 2 || (gitMajor === 2 && gitMinor >= 46);

  it("a bitmap that cannot be written leaves the pack already there with its files: a same-named pack keeps its .mtimes (statewalker/webrun-vcs#659)", async () => {
    const native = join(tmp(), "repo");
    git(join(native, ".."), ["init", "-q", "--initial-branch=main", "repo"]);
    for (let c = 0; c < 3; c++) {
      writeFileSync(join(native, "file.txt"), `${"content ".repeat(50)}${c}\n`);
      git(native, ["add", "-A"]);
      git(native, ["commit", "-q", "-m", `commit ${c}`]);
    }
    const ours = join(tmp(), "repo");
    execFileSync("cp", ["-a", `${native}/.`, ours]);
    git(native, ["repack", "-adq"]);
    await ourRepack(ours);
    const before = new Map<string, string[]>();
    for (const dir of [native, ours]) {
      markCruft(dir, packNameOf(dir));
      // a pseudo-merge group without a pattern: pack-objects dies writing the bitmap
      git(dir, ["config", "bitmapPseudoMerge.bad.threshold", "1.week.ago"]);
      before.set(dir, packFilesOf(dir));
    }
    if (pseudoMerges) {
      let stderr = "";
      try {
        git(native, ["-c", "repack.writeBitmaps=true", "repack", "-adq"]);
      } catch (error) {
        stderr = String((error as { stderr?: Buffer }).stderr ?? "");
      }
      expect(stderr).toContain("pseudo-merge group 'bad' missing required pattern");
      // the dying pack-objects leaves its temporary pack behind
      expect(packFilesOf(native).filter((f) => !f.startsWith("tmp_"))).toEqual(before.get(native));
    }
    // ours writes the same pack under its name, then fails on the bitmap: the pack's
    // `.mtimes` goes only once a bitmap was written. The finished "Writing objects" phase shows
    // the failure came after the pack was written, not from reading the config early
    const finished: string[] = [];
    await expect(
      repack({
        ...(await createGitFilesBackend({ files: createNodeFilesApi({ rootDir: ours }) })),
        writeBitmaps: true,
        progress: ({ phase, finished: done }) => void (done && finished.push(phase)),
      }),
    ).rejects.toThrow("pseudo-merge group 'bad' missing required pattern");
    expect(finished).toContain("Writing objects");
    expect(packFilesOf(ours)).toEqual(before.get(ours));
  });

  /**
   * Runs native `git repack <nativeArgs>` and ours (`run`) each in two copies of `dir`: the
   * first copy shows which packs the run writes; in the second, `stale` files are put under
   * those names first (a state git does not reach by itself: no repack gives these packs such
   * a file), and the run must remove them, as generated_pack_install unlinks the extensions a
   * new pack lacks. Native git is the oracle: both runs must end where their plain run did,
   * and ours must write the files native git writes.
   */
  async function plantedTwins(
    dir: string,
    nativeArgs: string[],
    run: (dir: string) => Promise<void>,
    stale: string[],
  ) {
    const written: Record<string, string[]> = {};
    for (const side of ["native", "ours"] as const) {
      const go =
        side === "native"
          ? async (d: string) => void git(d, ["-c", "pack.threads=1", "repack", ...nativeArgs])
          : run;
      const first = join(tmp(), "repo");
      const second = join(tmp(), "repo");
      execFileSync("cp", ["-a", `${dir}/.`, first]);
      execFileSync("cp", ["-a", `${dir}/.`, second]);
      const old = new Set(packFilesOf(first));
      await go(first);
      const files = packFilesOf(first).filter((f) => !old.has(f));
      const names = [...new Set(files.map((f) => f.replace(/\.[a-z]+$/, "")))];
      expect(names.length).toBeGreaterThan(0);
      for (const name of names)
        for (const ext of stale) writeFileSync(join(packDirOf(second), `${name}.${ext}`), "stale");
      await go(second);
      expect(packFilesOf(second)).toEqual(packFilesOf(first));
      git(second, ["fsck", "--strict", "--no-progress"]);
      written[side] = files.map((f) => f.replace(/^pack-[0-9a-f]{40}/, "<pack>")).sort();
    }
    expect(written.ours).toEqual(written.native);
    return written.ours ?? [];
  }

  it("--cruft writing a cruft pack under a name with a stale .promisor and .bitmap removes them (statewalker/webrun-vcs#659)", async () => {
    const dir = join(tmp(), "repo");
    git(join(dir, ".."), ["init", "-q", "--initial-branch=main", "repo"]);
    writeFileSync(join(dir, "kept.txt"), "kept\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "kept"]);
    git(dir, ["checkout", "-q", "-b", "side"]);
    for (let c = 0; c < 3; c++) {
      writeFileSync(join(dir, "file.txt"), `${"content ".repeat(50)}${c}\n`);
      git(dir, ["add", "-A"]);
      git(dir, ["commit", "-q", "-m", `side ${c}`]);
    }
    git(dir, ["checkout", "-q", "main"]);
    git(dir, ["branch", "-qD", "side"]);
    git(dir, ["reflog", "expire", "--all", "--expire=all"]);
    const written = await plantedTwins(
      dir,
      ["--cruft", "-q"],
      async (d) => {
        await repack({
          ...(await createGitFilesBackend({ files: createNodeFilesApi({ rootDir: d }) })),
          cruft: true,
        });
      },
      ["promisor", "bitmap"],
    );
    expect(written.filter((f) => f.endsWith(".mtimes"))).toHaveLength(1);
  });

  it("--geometric writing a pack under a name with a stale .mtimes, .bitmap, .promisor and .rev removes them (pack.writeReverseIndex=false; statewalker/webrun-vcs#659)", async () => {
    const dir = join(tmp(), "repo");
    git(join(dir, ".."), ["init", "-q", "--initial-branch=main", "repo"]);
    for (let c = 0; c < 10; c++) {
      writeFileSync(join(dir, `f${c}.txt`), `${"content ".repeat(50)}${c}\n`);
      git(dir, ["add", "-A"]);
      git(dir, ["commit", "-q", "-m", `commit ${c}`]);
    }
    git(dir, ["repack", "-adq"]);
    writeFileSync(join(dir, "new.txt"), "new\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "new"]);
    git(dir, ["config", "pack.writeReverseIndex", "false"]);
    const written = await plantedTwins(
      dir,
      ["--geometric=2", "-q"],
      async (d) => {
        await repack({
          ...(await createGitFilesBackend({ files: createNodeFilesApi({ rootDir: d }) })),
          geometric: 2,
        });
      },
      ["mtimes", "bitmap", "promisor", "rev"],
    );
    // the loose objects rolled into a pack of their own, the big pack above the split
    expect(written).toEqual(["<pack>.idx", "<pack>.pack"]);
  });
});

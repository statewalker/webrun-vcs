/**
 * `multiPackIndexCompact` (`git multi-pack-index compact`, git 2.54+) and the incremental
 * write's `--base`/`--no-write-chain-file` (2.55+) against native git: each case builds an
 * incremental chain with native git (t5335's `write_packs`: one `pack-<name>-<hash>` pack per
 * commit, then `multi-pack-index write --incremental --bitmap`), copies it (`cp -a`), runs
 * native git in one copy and ours in the other, and compares the chain file, every layer's
 * bytes, stdout, stderr and the exit status. Native `multi-pack-index verify` and `fsck` must
 * accept ours.
 *
 * Every layer written with `--bitmap` has its bitmap (`multi-pack-index.d/*.bitmap`), compared
 * byte for byte too.
 *
 * The git on PATH must be 2.55+ (CI's); the cases are skipped otherwise. Locally:
 * `PATH=<git 2.55+>/bin:$PATH`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterAll, describe, expect, it } from "vitest";
import { multiPackIndexCompact, multiPackIndexWrite } from "../src/index.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "A U Thor",
  GIT_AUTHOR_EMAIL: "author@example.com",
  GIT_COMMITTER_NAME: "C O Mitter",
  GIT_COMMITTER_EMAIL: "committer@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "gc.auto",
  GIT_CONFIG_VALUE_1: "0",
};
const version = (() => {
  try {
    return execFileSync("git", ["--version"], { encoding: "utf8" });
  } catch {
    return "";
  }
})();
const [major = 0, minor = 0] = (/(\d+)\.(\d+)/.exec(version) ?? []).slice(1).map(Number);
const has255 = major > 2 || (major === 2 && minor >= 55);
const describe255 = has255 && process.platform === "linux" ? describe : describe.skip;

const git = (cwd: string, args: string[], env: Record<string, string> = {}) =>
  execFileSync("git", args, { cwd, env: { ...GIT_ENV, ...env }, stdio: ["pipe", "pipe", "pipe"] })
    .toString()
    .trim();
function gitRun(cwd: string, args: string[], input?: string) {
  const r = spawnSync("git", args, { cwd, env: GIT_ENV, input, encoding: "utf8" });
  return { status: r.status ?? -1, out: r.stdout, err: r.stderr };
}

const roots: string[] = [];
afterAll(async () => {
  for (const d of roots) await removeTempDir(d);
}, CLEANUP_TIMEOUT);

let tick = 1700000000;
/** t5335's write_packs: a commit, its objects in `pack-<c>-<hash>`, then a new chain layer. */
function writePacks(dir: string, ...names: string[]) {
  for (const c of names) {
    tick++;
    const date = `${tick} +0000`;
    execFileSync("sh", ["-c", `echo ${c} >${c}.t && git add ${c}.t`], { cwd: dir, env: GIT_ENV });
    git(dir, ["commit", "-q", "-m", c], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
    git(dir, ["tag", c]);
    git(dir, ["pack-objects", "-q", "--all", "--unpacked", `.git/objects/pack/pack-${c}`]);
    git(dir, ["prune-packed"]);
    // packs dated apart (git orders packs by mtime)
    for (const f of readdirSync(join(dir, ".git/objects/pack")))
      if (f.startsWith(`pack-${c}-`)) utimesSync(join(dir, ".git/objects/pack", f), tick, tick);
    git(dir, ["multi-pack-index", "write", "--incremental", "--bitmap"]);
  }
}

/** A new repository under a fresh root, built by `build`; returns the root. */
function fixture(build: (dir: string) => void): string {
  const root = mkdtempSync(join(tmpdir(), "midx-compact-"));
  roots.push(root);
  const dir = join(root, "src");
  execFileSync("git", ["init", "-q", "--initial-branch=main", dir], { env: GIT_ENV });
  build(dir);
  return root;
}

const chainDirOf = (dir: string) => join(dir, ".git/objects/pack/multi-pack-index.d");
const chainOf = (dir: string) => {
  const p = join(chainDirOf(dir), "multi-pack-index-chain");
  return existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean) : [];
};

/** The midx files of a twin: the pack directory's and the chain directory's, bitmaps too. */
function midxFiles(dir: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const packDir = join(dir, ".git/objects/pack");
  for (const f of readdirSync(packDir))
    if (f.startsWith("multi-pack-index") && f !== "multi-pack-index.d")
      out.set(f, readFileSync(join(packDir, f)));
  if (existsSync(chainDirOf(dir)))
    for (const f of readdirSync(chainDirOf(dir)))
      out.set(`d/${f}`, readFileSync(join(chainDirOf(dir), f)));
  return out;
}

function expectSameFiles(native: string, ours: string) {
  const a = midxFiles(native);
  const b = midxFiles(ours);
  expect([...b.keys()].sort()).toEqual([...a.keys()].sort());
  for (const [f, bytes] of a) expect(Buffer.from(b.get(f) as Buffer).equals(bytes), f).toBe(true);
}

/** The copy `name` of the fixture's repository. */
function twin(root: string, name: string): string {
  execFileSync("cp", ["-a", join(root, "src"), join(root, name)]);
  return join(root, name);
}

const files = (dir: string) => createNodeFilesApi({ rootDir: dir });

/** native stderr; of a usage error (129) only git's line, not its usage text */
const nativeStderr = (n: { status: number; err: string }) =>
  n.status === 129 ? (n.err.split("\n")[0] as string) : n.err.trimEnd();

interface CompactArgs {
  from: string;
  to: string;
  incremental?: boolean;
  writeChainFile?: boolean;
  base?: string;
  bitmap?: boolean;
  config?: string[];
}

function nativeArgs(a: CompactArgs): string[] {
  return [
    ...(a.config ?? []).flatMap((c) => ["-c", c]),
    "multi-pack-index",
    "compact",
    ...(a.incremental ? ["--incremental"] : []),
    ...(a.bitmap ? ["--bitmap"] : []),
    ...(a.writeChainFile === false ? ["--no-write-chain-file"] : []),
    ...(a.base !== undefined ? [`--base=${a.base}`] : []),
    a.from,
    a.to,
  ];
}

/** Native compact in one twin, ours in the other: the same files, output and status. */
async function compactTwins(root: string, args: (dir: string) => CompactArgs) {
  const native = twin(root, "native");
  const ours = twin(root, "ours");
  const a = args(native);
  const n = gitRun(native, nativeArgs(a));
  const o = await multiPackIndexCompact({
    files: files(ours),
    from: a.from,
    to: a.to,
    ...(a.incremental ? { incremental: true } : {}),
    ...(a.bitmap ? { bitmap: true } : {}),
    ...(a.writeChainFile === false ? { writeChainFile: false } : {}),
    ...(a.base !== undefined ? { base: a.base } : {}),
    ...(a.config
      ? {
          environment: {
            commandLineConfig: a.config.map((c) => {
              const at = c.indexOf("=");
              return { key: c.slice(0, at), value: c.slice(at + 1) };
            }),
          } as never,
        }
      : {}),
  });
  expect(o.stderr.join("\n")).toBe(nativeStderr(n));
  expect(o.exitCode).toBe(n.status);
  expect(o.stdout).toBe(n.out);
  expectSameFiles(native, ours);
  if (n.status === 0) {
    expect(gitRun(ours, ["multi-pack-index", "verify"]).status).toBe(0);
    const fsck = gitRun(ours, ["fsck", "--no-progress"]);
    expect(fsck.err).toBe("");
    expect(fsck.status).toBe(0);
  }
  return { native, ours };
}

describe255("multi-pack-index compact (t5335)", () => {
  it('t5335-compact-multi-pack-index.sh: "MIDX compaction with lex-ordered pack names"', async () => {
    const root = fixture((dir) => writePacks(dir, "A", "B", "C", "D", "E"));
    const { ours } = await compactTwins(root, (dir) => {
      const chain = chainOf(dir);
      return { from: chain[1] as string, to: chain[3] as string, incremental: true, bitmap: true };
    });
    expect(chainOf(ours)).toHaveLength(3);
  });

  it('t5335-compact-multi-pack-index.sh: "MIDX compaction with non-lex-ordered pack names"', async () => {
    const root = fixture((dir) => writePacks(dir, "D", "C", "A", "B", "E"));
    await compactTwins(root, (dir) => {
      const chain = chainOf(dir);
      return { from: chain[1] as string, to: chain[3] as string, incremental: true, bitmap: true };
    });
  });

  it("compacts without --bitmap (packs in layer order, no RIDX)", async () => {
    const root = fixture((dir) => writePacks(dir, "D", "C", "A", "B"));
    await compactTwins(root, (dir) => {
      const chain = chainOf(dir);
      return { from: chain[0] as string, to: chain[2] as string, incremental: true };
    });
  });

  it("compacts into a plain multi-pack-index without --incremental", async () => {
    const root = fixture((dir) => writePacks(dir, "A", "B", "C"));
    await compactTwins(root, (dir) => {
      const chain = chainOf(dir);
      return { from: chain[0] as string, to: chain[1] as string };
    });
  });

  it('t5335-compact-multi-pack-index.sh: "MIDX compaction with missing endpoints"', async () => {
    const root = fixture((dir) => writePacks(dir, "A", "B", "C"));
    await compactTwins(root, () => ({ from: "<missing>", to: "<missing>", incremental: true }));
    await compactTwins(
      fixture((dir) => writePacks(dir, "A", "B")),
      (dir) => ({
        from: "<missing>",
        to: chainOf(dir)[1] as string,
        incremental: true,
      }),
    );
    await compactTwins(
      fixture((dir) => writePacks(dir, "A", "B")),
      (dir) => ({
        from: chainOf(dir)[1] as string,
        to: "<missing>",
        incremental: true,
      }),
    );
  });

  it('t5335-compact-multi-pack-index.sh: "MIDX compaction with reversed endpoints"', async () => {
    const root = fixture((dir) => writePacks(dir, "A", "B", "C"));
    await compactTwins(root, (dir) => ({
      from: chainOf(dir)[2] as string,
      to: chainOf(dir)[0] as string,
      incremental: true,
    }));
  });

  it('t5335-compact-multi-pack-index.sh: "MIDX compaction with identical endpoints"', async () => {
    const root = fixture((dir) => writePacks(dir, "A", "B", "C"));
    await compactTwins(root, (dir) => ({
      from: chainOf(dir)[2] as string,
      to: chainOf(dir)[2] as string,
      incremental: true,
    }));
  });

  it('t5335-compact-multi-pack-index.sh: "MIDX compaction with midx.version=1"', async () => {
    const root = fixture((dir) => writePacks(dir, "A", "B", "C"));
    await compactTwins(root, (dir) => ({
      from: chainOf(dir)[0] as string,
      to: chainOf(dir)[1] as string,
      config: ["midx.version=1"],
    }));
  });

  it('t5335-compact-multi-pack-index.sh: "MIDX compaction preserves pack object selection"', async () => {
    const root = fixture((dir) => {
      for (const c of ["A", "B"]) {
        tick++;
        const date = `${tick} +0000`;
        execFileSync("sh", ["-c", `echo ${c} >${c}.t && git add ${c}.t`], {
          cwd: dir,
          env: GIT_ENV,
        });
        git(dir, ["commit", "-q", "-m", c], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
        git(dir, ["tag", c]);
      }
      // one pack of A's objects, another of every object (A's again), each a layer
      const pack = (rev: string, name: string) =>
        execFileSync(
          "git",
          ["pack-objects", "-q", "--revs", "--delta-base-offset", `.git/objects/pack/pack-${name}`],
          { cwd: dir, env: GIT_ENV, input: `${rev}\n` },
        )
          .toString()
          .trim();
      const p1 = pack("A", "1");
      const p0 = pack("B", "0");
      for (const [name, id] of [
        ["1", p1],
        ["0", p0],
      ] as const) {
        tick++;
        for (const ext of ["pack", "idx"])
          utimesSync(join(dir, `.git/objects/pack/pack-${name}-${id}.${ext}`), tick, tick);
        execFileSync(
          "git",
          ["multi-pack-index", "write", "--incremental", "--bitmap", "--stdin-packs"],
          { cwd: dir, env: GIT_ENV, input: `pack-${name}-${id}.idx\n` },
        );
      }
      writePacks(dir, "C");
    });
    await compactTwins(root, (dir) => ({
      from: chainOf(dir)[0] as string,
      to: chainOf(dir)[1] as string,
      incremental: true,
      bitmap: true,
    }));
  });

  it('t5335-compact-multi-pack-index.sh: "MIDX compaction with bitmaps (non-trivial)"', async () => {
    const root = fixture((dir) => {
      writePacks(dir, "A", "B", "C");
      git(dir, ["checkout", "-q", "-b", "side"]);
      writePacks(dir, "D");
      git(dir, ["checkout", "-q", "-b", "other", "B"]);
      writePacks(dir, "E", "F");
      git(dir, ["checkout", "-q", "main"]);
      writePacks(dir, "G");
    });
    await compactTwins(root, (dir) => ({
      from: chainOf(dir)[1] as string,
      to: chainOf(dir)[3] as string,
      incremental: true,
      bitmap: true,
    }));
  });

  it('t5335-compact-multi-pack-index.sh: "MIDX compaction with --no-write-chain-file"', async () => {
    const root = fixture((dir) => writePacks(dir, "A", "B", "C", "D"));
    const { ours } = await compactTwins(root, (dir) => {
      const chain = chainOf(dir);
      return {
        from: chain[1] as string,
        to: chain[2] as string,
        incremental: true,
        writeChainFile: false,
        base: chain[0] as string,
      };
    });
    expect(chainOf(ours)).toHaveLength(4);
  });

  it('t5335-compact-multi-pack-index.sh: "MIDX compaction with --base"', async () => {
    const root = fixture((dir) => writePacks(dir, "A", "B", "C", "D"));
    const { ours } = await compactTwins(root, (dir) => {
      const chain = chainOf(dir);
      return {
        from: chain[2] as string,
        to: chain[3] as string,
        incremental: true,
        base: chain[0] as string,
      };
    });
    expect(chainOf(ours)).toHaveLength(2);
  });

  it('t5335-compact-multi-pack-index.sh: "MIDX compaction with --base=none"', async () => {
    const root = fixture((dir) => writePacks(dir, "A", "B", "C", "D"));
    await compactTwins(root, (dir) => {
      const chain = chainOf(dir);
      return { from: chain[0] as string, to: chain[1] as string, incremental: true, base: "none" };
    });
  });

  it('t5335-compact-multi-pack-index.sh: "MIDX compaction with bogus --base checksum"', async () => {
    const root = fixture((dir) => writePacks(dir, "A", "B", "C"));
    await compactTwins(root, (dir) => {
      const chain = chainOf(dir);
      return {
        from: chain[1] as string,
        to: chain[2] as string,
        incremental: true,
        base: "deadbeef",
      };
    });
  });

  it("dies on a bad pack.writeBitmapHashCache or pack.writeBitmapLookupTable, as native", async () => {
    for (const config of ["pack.writeBitmapHashCache=maybe", "pack.writeBitmapLookupTable=2x"])
      await compactTwins(
        fixture((dir) => writePacks(dir, "A", "B")),
        (dir) => ({
          from: chainOf(dir)[0] as string,
          to: chainOf(dir)[1] as string,
          incremental: true,
          bitmap: true,
          config: [config],
        }),
      );
  });

  it("refuses --no-write-chain-file without --incremental", async () => {
    const root = fixture((dir) => writePacks(dir, "A", "B"));
    await compactTwins(root, (dir) => ({
      from: chainOf(dir)[0] as string,
      to: chainOf(dir)[1] as string,
      writeChainFile: false,
    }));
  });
});

describe255("multi-pack-index write --incremental --no-write-chain-file --base", () => {
  /** Native write in one twin, ours in the other, the same `.idx` names on stdin. */
  async function writeTwins(
    root: string,
    args: (dir: string) => { base?: string; noChain?: boolean; packs: string[]; bitmap?: boolean },
  ) {
    const native = twin(root, "native");
    const ours = twin(root, "ours");
    const a = args(native);
    const n = gitRun(
      native,
      [
        "multi-pack-index",
        "write",
        "--incremental",
        "--stdin-packs",
        ...(a.bitmap ? ["--bitmap"] : []),
        ...(a.noChain ? ["--no-write-chain-file"] : []),
        ...(a.base !== undefined ? [`--base=${a.base}`] : []),
      ],
      a.packs.map((p) => `${p}\n`).join(""),
    );
    const o = await multiPackIndexWrite({
      files: files(ours),
      incremental: true,
      stdinPacks: [...a.packs].sort(),
      ...(a.bitmap ? { bitmap: true } : {}),
      ...(a.noChain ? { writeChainFile: false } : {}),
      ...(a.base !== undefined ? { base: a.base } : {}),
    });
    expect(o.stderr.join("\n")).toBe(nativeStderr(n));
    expect(o.exitCode).toBe(n.status);
    expect(o.stdout).toBe(n.out);
    expectSameFiles(native, ours);
    return { native, ours };
  }

  /** Two layers, then two packs (`pack-X`, `pack-Y`) no layer names. */
  const twoLayersAndTwoPacks = () =>
    fixture((dir) => {
      writePacks(dir, "A", "B");
      for (const c of ["X", "Y"]) {
        tick++;
        const date = `${tick} +0000`;
        execFileSync("sh", ["-c", `echo ${c} >${c}.t && git add ${c}.t`], {
          cwd: dir,
          env: GIT_ENV,
        });
        git(dir, ["commit", "-q", "-m", c], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
        git(dir, ["pack-objects", "-q", "--all", "--unpacked", `.git/objects/pack/pack-${c}`]);
        git(dir, ["prune-packed"]);
        for (const f of readdirSync(join(dir, ".git/objects/pack")))
          if (f.startsWith(`pack-${c}-`)) utimesSync(join(dir, ".git/objects/pack", f), tick, tick);
      }
    });
  const idxOf = (dir: string, c: string) =>
    readdirSync(join(dir, ".git/objects/pack")).find(
      (f) => f.startsWith(`pack-${c}-`) && f.endsWith(".idx"),
    ) as string;

  it("writes a layer over a chosen base, printing its checksum, the chain untouched", async () => {
    await writeTwins(twoLayersAndTwoPacks(), (dir) => ({
      noChain: true,
      base: chainOf(dir)[0] as string,
      packs: [idxOf(dir, "X"), idxOf(dir, "Y"), idxOf(dir, "B")],
      bitmap: true,
    }));
  });

  it("writes a root layer with --base=none", async () => {
    await writeTwins(twoLayersAndTwoPacks(), (dir) => ({
      noChain: true,
      base: "none",
      packs: [idxOf(dir, "X")],
    }));
  });

  it("refuses --base without --no-write-chain-file, and an unknown base", async () => {
    await writeTwins(twoLayersAndTwoPacks(), (dir) => ({
      base: chainOf(dir)[0] as string,
      packs: [idxOf(dir, "X")],
    }));
    await writeTwins(twoLayersAndTwoPacks(), (dir) => ({
      noChain: true,
      base: "deadbeef",
      packs: [idxOf(dir, "X")],
    }));
  });
});

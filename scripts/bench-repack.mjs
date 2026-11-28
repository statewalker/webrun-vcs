#!/usr/bin/env node
// Delta search benchmark (`git repack -a -d -f`'s pack-objects), on the built bundles (`dist/`).
// Builds a bare repository with native git (fast-import, many small edits of text files, all
// objects loose so nothing is reused), then, in a fresh Node process per run, lists every
// object as repack does and writes one pack with the delta search on, timing `writePack` alone
// (wall and CPU time) and recording the pack's size. Configurations run interleaved (A, B, B,
// A, ...) so the machine's drift hits each alike; the medians are printed, with native
// `git pack-objects --threads=1 --no-reuse-delta` beside them.
//
//   node scripts/bench-repack.mjs <work-dir> [--commits 3000] [--runs 11]
//        [--configs git,dense] [--baseline <dir with packages/*/dist>] [--keep]
//
// A configuration is `git` or `dense` (writePack's `deltaSearch.deltaIndex`), or
// `baseline` (the `dist/` of another build under `--baseline <root>`, its default index).
// The work directory is removed afterwards unless --keep is given.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "gc.auto",
  GIT_CONFIG_VALUE_1: "0",
};

const git = (cwd, args, input) =>
  execFileSync("git", args, { cwd, env: ENV, input, maxBuffer: 1 << 30 });

/** mulberry32 */
function rng(seed) {
  let a = seed >>> 0;
  return (n) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}

/** A bare repository of `commits` commits over 300 text files (1 to 40 KiB), loose objects only. */
function buildSource(dir, commits) {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "--bare", "-b", "main"]);
  const r = rng(11);
  const files = [];
  for (let f = 0; f < 300; f++) {
    const lines = [];
    const n = 20 + r(800);
    for (let l = 0; l < n; l++) lines.push(`line ${l} of ${f}: ${"word ".repeat(1 + r(10))}`);
    files.push(lines);
  }
  const path = (f) => `src/m${f % 6}/d${f % 30}/file${f}.txt`;
  const chunks = [];
  for (let c = 0; c < commits; c++) {
    const touched = new Set();
    const count = c === 0 ? files.length : 1 + r(4);
    while (touched.size < count) touched.add(c === 0 ? touched.size : r(files.length));
    for (const f of touched) {
      const lines = files[f];
      if (c === 0) continue;
      for (let k = 0; k < 1 + r(3); k++) {
        const at = r(lines.length);
        if (r(3) === 0) lines.splice(at, 1);
        else if (r(2)) lines.splice(at, 0, `added in ${c}: ${"text ".repeat(1 + r(6))}`);
        else lines[at] = `changed in ${c}: ${"edit ".repeat(1 + r(6))}`;
      }
    }
    const message = `commit ${c}\n`;
    chunks.push(
      `commit refs/heads/main\ncommitter Bench <bench@example.com> ${1700000000 + c * 60} +0000\n`,
      `data ${message.length}\n${message}`,
    );
    for (const f of touched) {
      const data = Buffer.from(`${files[f].join("\n")}\n`);
      chunks.push(`M 100644 inline ${path(f)}\ndata ${data.length}\n${data.toString("latin1")}\n`);
    }
    chunks.push("\n");
  }
  git(dir, ["fast-import", "--quiet"], Buffer.from(chunks.join(""), "latin1"));
  // every object loose: the search sees them all, nothing is reused
  const pack = git(dir, ["pack-objects", "--all", "--stdout", "-q"], "");
  for (const p of git(dir, ["rev-parse", "--git-path", "objects/pack"])
    .toString()
    .trim()
    .split("\n"))
    rmSync(join(dir, p), { recursive: true, force: true });
  git(dir, ["unpack-objects", "-q"], pack);
  return Number(/count: (\d+)/.exec(git(dir, ["count-objects", "-v"]).toString())?.[1]);
}

// ---- one run, in a child process --------------------------------------------------------

async function child(config, work, baseline) {
  const root = config === "baseline" ? baseline : ROOT;
  const dist = (pkg, entry) => pathToFileURL(join(root, "packages", pkg, "dist", entry)).href;
  const [{ createGitFilesBackend }, core, nodeFiles] = await Promise.all([
    import(dist("vcs-store-files", "index.js")),
    import(dist("vcs-core", "index.js")),
    import(dist("vcs-utils-node", "files/index.js")),
  ]);
  const files = nodeFiles.createNodeFilesApi({ rootDir: join(work, "src.git") });
  const { history } = await createGitFilesBackend({ files, gitDir: "." });
  const wants = [];
  for await (const ref of history.refs.list()) {
    const id = ref.objectId ?? (await history.refs.resolve(ref.name))?.objectId;
    if (id) wants.push(id);
  }
  const listed = [];
  for await (const o of core.listObjects(history.objects, { wants })) listed.push(o);
  const deltaSearch = config === "baseline" ? {} : { deltaIndex: config };
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  let bytes = 0;
  for await (const chunk of core.writePack(history.objects, listed, {
    reuseObjects: false,
    reuseDeltas: false,
    deltaSearch,
  }))
    bytes += chunk.length;
  const wall = performance.now() - t0;
  const cpu = process.cpuUsage(cpu0);
  process.stdout.write(JSON.stringify({ wall, cpu: (cpu.user + cpu.system) / 1000, bytes }));
}

// ---- driver -----------------------------------------------------------------------------

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--child") return child(args[1], args[2], args[3]);
  const work = resolve(args[0] ?? "bench-repack-work");
  const opt = (name, fallback) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : fallback;
  };
  const commits = Number(opt("commits", "3000"));
  const runs = Number(opt("runs", "11"));
  const configs = opt("configs", "git,dense").split(",");
  const baseline = opt("baseline", undefined);
  if (configs.includes("baseline") && !baseline) throw new Error("--baseline <root> is needed");
  const src = join(work, "src.git");
  if (!existsSync(src)) {
    const t = performance.now();
    const objects = buildSource(src, commits);
    console.log(
      `source: ${objects} loose objects, built in ${Math.round(performance.now() - t)} ms`,
    );
  }
  const results = Object.fromEntries(configs.map((c) => [c, []]));
  for (let i = 0; i < runs; i++) {
    // A B B A ...: every configuration in each position as often
    const order = i % 2 === 0 ? configs : [...configs].reverse();
    for (const config of order) {
      const out = spawnSync(
        process.execPath,
        [fileURLToPath(import.meta.url), "--child", config, work, baseline ?? ""],
        { env: ENV, maxBuffer: 1 << 26 },
      );
      if (out.status !== 0) throw new Error(`${config}: ${out.stderr}`);
      results[config].push(JSON.parse(out.stdout.toString()));
    }
  }
  const native = [];
  for (let i = 0; i < Math.min(runs, 5); i++) {
    const t = performance.now();
    const pack = git(
      src,
      [
        "pack-objects",
        "--all",
        "--stdout",
        "-q",
        "--threads=1",
        "--no-reuse-delta",
        "--no-reuse-object",
      ],
      "",
    );
    native.push({ wall: performance.now() - t, bytes: pack.length });
  }
  console.log(`median of ${runs} fresh processes (writePack only)`);
  console.log("config     wall ms    cpu ms   pack bytes");
  for (const config of configs) {
    const r = results[config];
    const line = [
      config.padEnd(8),
      median(r.map((x) => x.wall))
        .toFixed(0)
        .padStart(9),
      median(r.map((x) => x.cpu))
        .toFixed(0)
        .padStart(9),
      String(median(r.map((x) => x.bytes))).padStart(12),
    ];
    console.log(line.join("  "));
  }
  console.log(
    `${"native".padEnd(8)}  ${median(native.map((x) => x.wall))
      .toFixed(0)
      .padStart(9)}  ${"".padStart(9)}  ${String(native[0].bytes).padStart(12)}`,
  );
  if (!args.includes("--keep")) rmSync(work, { recursive: true, force: true });
}

await main();

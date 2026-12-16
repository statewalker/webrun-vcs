/**
 * Measuring gc's FilesApi traffic (statewalker/webrun-vcs#900): a FilesApi that counts its
 * calls per method (and can wait on each, as a slow OPFS would), and a repository of loose
 * objects built by native git (commits over files in sub-directories, plus unreachable blobs).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FilesApi } from "@statewalker/vcs-utils/files";
import { gcEnv } from "./gc-native-twins-support.js";

/** FilesApi calls per method name. */
export type CallCounts = Record<string, number>;

/** The total of {@link CallCounts}. */
export function totalCalls(counts: CallCounts): number {
  return Object.values(counts).reduce((a, b) => a + b, 0);
}

/** With `GC_PROFILE_CALLERS=<method>`: that method's calls per calling site. */
export const callSites = new Map<string, number>();

const COUNTED = new Set([
  "read",
  "write",
  "mkdir",
  "remove",
  "stats",
  "list",
  "exists",
  "move",
  "copy",
  "rmdir",
]);

/**
 * `files` counting each call of the FilesApi methods into `counts` (an iteration counts once,
 * when it starts), waiting `delayMs` before each when given. The lstat-caching view
 * (`withLstatCache`) is counted too.
 */
export function countedFiles(files: FilesApi, counts: CallCounts, delayMs = 0): FilesApi {
  const wait = () => new Promise<void>((resolve) => setTimeout(resolve, delayMs));
  return new Proxy(files, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      if (key === "withLstatCache") {
        return () => countedFiles((value as () => FilesApi).call(target), counts, delayMs);
      }
      const name = String(key);
      const fn = value as (...a: unknown[]) => unknown;
      if (!COUNTED.has(name)) return fn.bind(target);
      if (name === process.env.GC_PROFILE_CALLERS) {
        // GC_PROFILE_CALLERS=<method>: count that method's calls per calling site too
        const site = (new Error().stack ?? "")
          .split("\n")
          .slice(2)
          .filter((l) => /packages\/vcs-[a-z-]+\/src\//.test(l) && !/files-api|shared-perm/.test(l))
          .slice(0, 2)
          .map((l) =>
            l
              .trim()
              .replace(/^at /, "")
              .replace(/\(?file:\/\/\S*packages\//, "("),
          )
          .join(" <- ");
        callSites.set(site ?? "?", (callSites.get(site ?? "?") ?? 0) + 1);
      }
      if (name === "read" || name === "list") {
        return (...args: unknown[]) => {
          counts[name] = (counts[name] ?? 0) + 1;
          const inner = fn.apply(target, args) as AsyncIterable<unknown>;
          if (!delayMs) return inner;
          return (async function* () {
            await wait();
            yield* inner;
          })();
        };
      }
      return async (...args: unknown[]) => {
        counts[name] = (counts[name] ?? 0) + 1;
        if (delayMs) await wait();
        return fn.apply(target, args);
      };
    },
  });
}

/** What {@link buildLooseRepository} made. */
export interface LooseRepository {
  /** loose objects in all */
  loose: number;
  /** of which reachable from the refs */
  reachable: number;
}

/**
 * A non-bare repository at `dir` whose objects are all loose: `commits` commits, each changing
 * `perCommit` of `files` files spread over `dirs` sub-directories, plus `unreachable` blobs no
 * ref reaches. Built by native git: fast-import, then the pack unpacked.
 */
export function buildLooseRepository(
  home: string,
  dir: string,
  shape: { commits: number; files: number; dirs: number; perCommit: number; unreachable: number },
): LooseRepository {
  const env = gcEnv(home);
  const git = (args: string[], input?: string | Buffer) => {
    const r = spawnSync("git", args, { cwd: dir, env, input, maxBuffer: 1 << 28 });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.toString();
  };
  mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "main"]);
  const lines: string[] = [];
  const at = 1112911993;
  for (let c = 0; c < shape.commits; c++) {
    lines.push("commit refs/heads/main", `committer T <t@example.com> ${at + c} +0000`);
    const msg = `commit ${c}`;
    lines.push(`data ${msg.length}`, msg);
    const count = c === 0 ? shape.files : shape.perCommit;
    for (let i = 0; i < count; i++) {
      const f = c === 0 ? i : (c * shape.perCommit + i * 7) % shape.files;
      const content = `file ${f} at commit ${c}\n${"x".repeat(40 + (f % 13) * 17)}\n`;
      lines.push(`M 100644 inline d${f % shape.dirs}/f${f}.txt`, `data ${content.length}`, content);
    }
  }
  git(["fast-import", "--quiet"], `${lines.join("\n")}\n`);
  // explode the pack fast-import wrote into loose objects
  const packDir = join(dir, ".git", "objects", "pack");
  const packs = readdirSync(packDir).filter((n) => n.endsWith(".pack"));
  for (const p of packs) {
    const bytes = readFileSync(join(packDir, p));
    for (const ext of [".pack", ".idx", ".rev"])
      rmSync(join(packDir, p.replace(/\.pack$/, ext)), { force: true });
    git(["unpack-objects", "-q"], bytes);
  }
  const reachable = git(["rev-list", "--objects", "--all"]).split("\n").filter(Boolean).length;
  const blobs: string[] = [];
  for (let i = 0; i < shape.unreachable; i++) blobs.push(`unreachable blob ${i}\n`);
  // loose, in one process: hash-object --stdin-paths over temporary files
  const tmp = join(dir, ".git", "unreachable-tmp");
  mkdirSync(tmp, { recursive: true });
  const paths: string[] = [];
  for (const [i, content] of blobs.entries()) {
    const p = join(tmp, `b${i}`);
    writeFileSync(p, content);
    paths.push(p);
  }
  git(["hash-object", "-w", "--stdin-paths"], `${paths.join("\n")}\n`);
  rmSync(tmp, { recursive: true, force: true });
  const loose = git(["count-objects", "-v"]).match(/^count: (\d+)$/m)?.[1];
  return { loose: Number(loose), reachable };
}

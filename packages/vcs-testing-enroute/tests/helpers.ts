/**
 * Shared pieces of the oracle tests: the ENROUTE=1 gate, the node (or its stand-in), native
 * git with a clean environment, an in-memory repository of ours wired for the transport, and
 * the export that lets native `git fsck` judge what ours holds.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryHistory, type History } from "@statewalker/vcs-core";
import {
  createRepositoryFacade,
  createTransportRefStore,
  type RefStore,
  type RepositoryFacade,
} from "@statewalker/vcs-transport";
import { SHA1_OBJECT_FORMAT, SHA256_OBJECT_FORMAT } from "@statewalker/vcs-utils/hash";
import { describe, expect, it } from "vitest";
import {
  type EnrouteServer,
  enrouteOracleEnabled,
  type StartEnrouteOptions,
  startEnroute,
} from "../src/index.js";
import { standInEnabled, startStandIn } from "./stand-in.js";
import { removeTempDir } from "./temp-dir-support.js";

/** The `beforeAll` limit for downloading Enroute once and starting a node. */
export const START_TIMEOUT = 600_000;

/**
 * The oracle's `describe`: skipped unless ENROUTE=1. With ENROUTE=1 an Enroute that cannot be
 * obtained or started fails the suite in `beforeAll`.
 */
export const describeEnroute = enrouteOracleEnabled() ? describe : describe.skip;

/** Whether this run talks to the `git http-backend` stand-in rather than Enroute. */
export const standIn = standInEnabled();

/** The node for a suite: Enroute, or the stand-in under `ENROUTE_STAND_IN=http-backend`. */
export function startServer(opts: StartEnrouteOptions = {}): Promise<EnrouteServer> {
  return standIn ? startStandIn() : startEnroute(opts);
}

/** With ENROUTE=1, native git is required: its absence fails, not skips. */
export function requireNativeGit() {
  it("native git is installed", () => {
    expect(spawnSync("git", ["--version"]).status, "git is required").toBe(0);
  });
}

export function tempDirs() {
  const dirs: string[] = [];
  return {
    make(prefix = "enroute-oracle-"): string {
      const d = mkdtempSync(join(tmpdir(), prefix));
      dirs.push(d);
      return d;
    },
    /** Removes every directory made, asynchronously (`removeTempDir`, CLAUDE.md's cleanup rule). */
    async cleanup() {
      for (const d of dirs.splice(0)) await removeTempDir(d);
    },
  };
}

/** A clean environment for native git: its own HOME, fixed identities and dates, no proxy for 127.0.0.1. */
export function nativeGitEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(https?_proxy|all_proxy|no_proxy|GIT_|ENROUTE)/i.test(k)) delete env[k];
  }
  return {
    ...env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Ada",
    GIT_AUTHOR_EMAIL: "ada@example.com",
    GIT_COMMITTER_NAME: "Ada",
    GIT_COMMITTER_EMAIL: "ada@example.com",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "maintenance.auto",
    GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "gc.auto",
    GIT_CONFIG_VALUE_1: "0",
    GIT_CONFIG_KEY_2: "init.defaultBranch",
    GIT_CONFIG_VALUE_2: "main",
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
  };
}

/** Native git; Enroute is another process, so a synchronous call does not hold up the server. */
export function nativeGit(env: NodeJS.ProcessEnv, cwd: string, args: string[]): string {
  try {
    return execFileSync("git", args, {
      cwd,
      env,
      maxBuffer: 1 << 30,
      stdio: ["ignore", "pipe", "pipe"],
    }).toString();
  } catch (e) {
    const err = e as Error & { stderr?: Buffer };
    throw new Error(`git ${args.join(" ")}: ${err.message}\n${err.stderr?.toString() ?? ""}`);
  }
}

/** A native repository with `count` commits on main (files f0..f4 changing), in `dir`. */
export function nativeHistory(
  env: NodeJS.ProcessEnv,
  dir: string,
  count: number,
  objectFormat: "sha1" | "sha256" = "sha1",
): string {
  nativeGit(env, tmpdir(), ["init", "-q", "-b", "main", `--object-format=${objectFormat}`, dir]);
  addNativeCommits(env, dir, count, 0);
  return nativeGit(env, dir, ["rev-parse", "HEAD"]).trim();
}

/** Appends `count` commits to the native repository's current branch. */
export function addNativeCommits(
  env: NodeJS.ProcessEnv,
  dir: string,
  count: number,
  from: number,
): string {
  for (let i = from; i < from + count; i++) {
    writeFileSync(join(dir, `f${i % 5}.txt`), `file ${i % 5}, version ${i}\n`);
    nativeGit(env, dir, ["add", "-A"]);
    // distinct dates, each after its parent's
    const date = `${1767225600 + i * 60} +0000`;
    nativeGit({ ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }, dir, [
      "commit",
      "-q",
      "-m",
      `c${i}`,
    ]);
  }
  return nativeGit(env, dir, ["rev-parse", "HEAD"]).trim();
}

/** Every commit reachable from `rev` in a native repository, sorted. */
export function nativeCommits(env: NodeJS.ProcessEnv, cwd: string, rev = "HEAD"): string[] {
  return nativeGit(env, cwd, ["rev-list", rev]).trim().split("\n").sort();
}

export interface OurRepo {
  history: History;
  facade: RepositoryFacade;
  refStore: RefStore;
  close(): Promise<void>;
}

/** An empty in-memory repository of ours, SHA-1 or SHA-256, with the transport's views. */
export async function ourRepo(objectFormat: "sha1" | "sha256" = "sha1"): Promise<OurRepo> {
  const history = createMemoryHistory({
    objectFormat: objectFormat === "sha256" ? SHA256_OBJECT_FORMAT : SHA1_OBJECT_FORMAT,
  });
  await history.initialize();
  return {
    history,
    facade: createRepositoryFacade({ history }),
    refStore: createTransportRefStore(history.refs),
    close: () => history.close(),
  };
}

const ident = (timestamp: number) => ({
  name: "Ada",
  email: "ada@example.com",
  timestamp,
  tzOffset: "+0000",
});

/** A commit of flat `files` on `refs/heads/main` (its parent: the current tip); its id. */
export async function commitFiles(
  repo: OurRepo,
  message: string,
  files: Record<string, string>,
): Promise<string> {
  const enc = new TextEncoder();
  const entries = [];
  for (const [name, content] of Object.entries(files)) {
    entries.push({
      name,
      mode: 0o100644,
      id: await repo.history.blobs.store([enc.encode(content)]),
    });
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const tree = await repo.history.trees.store(entries);
  const parent = await repo.refStore.get("refs/heads/main");
  const parents = parent ? [parent] : [];
  const when = 1767225600 + (await countAncestors(repo, parent)) * 60;
  const id = await repo.history.commits.store({
    tree,
    parents,
    author: ident(when),
    committer: ident(when),
    message: `${message}\n`,
  });
  await repo.refStore.update("refs/heads/main", id);
  return id;
}

async function countAncestors(repo: OurRepo, tip: string | undefined): Promise<number> {
  if (!tip) return 0;
  let n = 0;
  for await (const _ of repo.history.commits.walkAncestry(tip)) n++;
  return n;
}

/** Every commit reachable from `tip` in our repository, sorted. */
export async function ourCommits(repo: OurRepo, tip: string): Promise<string[]> {
  const ids: string[] = [];
  for await (const id of repo.history.commits.walkAncestry(tip)) ids.push(id);
  return ids.sort();
}

/**
 * Exports our repository (refs, objects reachable from them, shallow list) into a fresh bare
 * native repository of the same object format and runs `git fsck --strict` there: native git
 * judges what ours holds.
 */
export async function fsckExport(
  env: NodeJS.ProcessEnv,
  root: string,
  repo: OurRepo,
  options: { objectFormat?: "sha1" | "sha256" } = {},
): Promise<void> {
  const dir = mkdtempSync(join(root, "export-"));
  nativeGit(env, root, [
    "init",
    "-q",
    "--bare",
    `--object-format=${options.objectFormat ?? "sha1"}`,
    dir,
  ]);
  const refs = new Map<string, string>();
  for (const [name, oid] of await repo.refStore.listAll()) if (name !== "HEAD") refs.set(name, oid);
  const shallow = (await repo.refStore.getShallow?.()) ?? [];
  const chunks: Uint8Array[] = [];
  for await (const chunk of repo.facade.exportPack(new Set(refs.values()), new Set(), {
    shallow: new Set(shallow),
  })) {
    chunks.push(chunk);
  }
  execFileSync("git", ["index-pack", "--stdin"], { cwd: dir, env, input: Buffer.concat(chunks) });
  if (shallow.length > 0) writeFileSync(join(dir, "shallow"), `${shallow.join("\n")}\n`);
  for (const [name, oid] of refs) nativeGit(env, dir, ["update-ref", name, oid]);
  nativeGit(env, dir, ["fsck", "--strict", "--no-dangling"]);
}

/** A native clone of `url` into a fresh directory, checked with `git fsck --strict`; its path. */
export function cloneAndFsck(env: NodeJS.ProcessEnv, root: string, url: string): string {
  const dir = join(mkdtempSync(join(root, "clone-")), "c");
  nativeGit(env, root, ["clone", "-q", url, dir]);
  nativeGit(env, dir, ["fsck", "--strict", "--no-dangling"]);
  return dir;
}

/**
 * Runs `op` with a hang guard: an operation that does not settle within `ms` fails as a hang,
 * which is what the refusal tests must tell apart from a clean error.
 */
export async function settlesWithin<T>(
  ms: number,
  op: (signal: AbortSignal) => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: Error }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hang = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`HANG: no answer within ${ms} ms`));
    }, ms);
  });
  try {
    return { ok: true, value: await Promise.race([op(controller.signal), hang]) };
  } catch (e) {
    return { ok: false, error: e as Error };
  } finally {
    clearTimeout(timer);
  }
}

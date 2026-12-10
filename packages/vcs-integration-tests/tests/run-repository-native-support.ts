/**
 * What the run-repository native twins share (statewalker/webrun-vcs#876): a run repository
 * as the FSM process engine's run store writes one (statewalker/statewalker-root#650, "Run
 * history and storage"), and the native git calls that check it.
 *
 * The repository is created by our `init` over a Node FilesApi and written with the History
 * API only, never the git CLI: a run commit applies a set of changed paths to its parent's
 * tree, loading and storing only the trees on those paths, and keeps every other entry's id
 * ({@link writeRunCommit}). Files above 1 MiB are committed as Git LFS pointers, their content
 * stored in `.git/lfs/objects` where git-lfs keeps it. No index and no worktree are written:
 * native git reads the repository from a clone ({@link nativeClone}), whose LFS storage is the
 * run repository's own (`lfs.storage`).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Git } from "@statewalker/vcs-commands";
import type { History, ObjectId, TreeEntry } from "@statewalker/vcs-core";
import { createGitFilesBackend, openGitLinkedWorktrees } from "@statewalker/vcs-store-files";
import {
  createFilesLfsStore,
  createLfsPointer,
  formatLfsPointer,
} from "@statewalker/vcs-transport-lfs";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
} from "@statewalker/vcs-utils-node/files";

const MODE_FILE = 0o100644;
const MODE_TREE = 0o040000;
/** The spec's rule: a file above 1 MiB is committed as an LFS pointer. */
export const LFS_THRESHOLD = 1024 * 1024;
export const DAY = 86400;
/** "Now" of the run, in seconds; commits are dated before it, so no reflog entry expires. */
export const NOW = Math.floor(Date.now() / 1000);
const encoder = new TextEncoder();

export const RUN_AUTHOR = { name: "Run Store", email: "run-store@example.com" };

/** A temporary root with a home for native git and the run repository's directory. */
export interface NativeRun {
  root: string;
  home: string;
  /** The run repository (non-bare: `.git` inside), created by ours */
  repo: string;
}

export function newNativeRun(prefix: string): NativeRun {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const home = join(root, "home");
  const repo = join(root, "repo");
  mkdirSync(home);
  mkdirSync(repo);
  return { root, home, repo };
}

/**
 * Native git's environment: no user or system config, no background maintenance or auto gc
 * (git 2.5x detaches `maintenance run --auto` after some commands), identities and dates
 * fixed by the caller where they matter.
 */
export function nativeEnv(
  run: NativeRun,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: run.home,
    LANG: "C",
    LC_ALL: "C",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: RUN_AUTHOR.name,
    GIT_AUTHOR_EMAIL: RUN_AUTHOR.email,
    GIT_COMMITTER_NAME: RUN_AUTHOR.name,
    GIT_COMMITTER_EMAIL: RUN_AUTHOR.email,
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "maintenance.auto",
    GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "gc.auto",
    GIT_CONFIG_VALUE_1: "0",
    ...(process.env.TZ !== undefined ? { TZ: process.env.TZ } : {}),
    ...(process.env.GIT_EXEC_PATH ? { GIT_EXEC_PATH: process.env.GIT_EXEC_PATH } : {}),
    ...extra,
  };
}

export interface NativeResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Runs native git in `cwd`. */
export function nativeGit(
  run: NativeRun,
  cwd: string,
  ...args: (string | { env?: Record<string, string>; input?: string })[]
): NativeResult {
  const opts = args.find((a) => typeof a !== "string") as
    | { env?: Record<string, string>; input?: string }
    | undefined;
  const argv = args.filter((a): a is string => typeof a === "string");
  const r = spawnSync("git", argv, {
    cwd,
    env: nativeEnv(run, opts?.env),
    input: opts?.input,
    encoding: "latin1",
    maxBuffer: 1 << 28,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Whether native git-lfs is installed (`git lfs version` works). */
export function nativeGitLfsAvailable(): boolean {
  return spawnSync("git", ["lfs", "version"]).status === 0;
}

/** SHA-256 of bytes, hex: how file contents are compared. */
export function digest(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

/** A path's new content, or `null` to delete it. */
export type RunChanges = Map<string, Uint8Array | null>;

/** What {@link writeRunCommit} stored. */
export interface WrittenTree {
  tree: ObjectId;
  /** Trees stored (`trees.store` calls), the root's included */
  treesWritten: number;
  /** The directories (not the root) whose new tree was stored, sorted */
  rewrittenDirs: string[];
}

/**
 * Applies `changes` to `baseTree`: loads and stores only the trees on changed paths, keeps
 * every other entry's id, drops a directory left empty. A file above {@link LFS_THRESHOLD}
 * goes through `largeFile`, which stores its content and returns the blob to commit (an LFS
 * pointer).
 */
export async function writeRunTree(
  history: History,
  baseTree: ObjectId | undefined,
  changes: RunChanges,
  largeFile?: (content: Uint8Array) => Promise<Uint8Array>,
): Promise<WrittenTree> {
  const written: WrittenTree = { tree: "", treesWritten: 0, rewrittenDirs: [] };
  const tree = await applyChanges(history, baseTree, changes, "", written, largeFile);
  written.tree = tree ?? (await history.trees.store([]));
  if (tree === undefined) written.treesWritten++;
  written.rewrittenDirs.sort();
  return written;
}

async function applyChanges(
  history: History,
  baseTree: ObjectId | undefined,
  changes: RunChanges,
  prefix: string,
  written: WrittenTree,
  largeFile?: (content: Uint8Array) => Promise<Uint8Array>,
): Promise<ObjectId | undefined> {
  const here = new Map<string, Uint8Array | null>();
  const below = new Map<string, RunChanges>();
  for (const [path, content] of changes) {
    const slash = path.indexOf("/");
    if (slash < 0) {
      here.set(path, content);
      continue;
    }
    const head = path.slice(0, slash);
    const sub = below.get(head) ?? new Map<string, Uint8Array | null>();
    below.set(head, sub);
    sub.set(path.slice(slash + 1), content);
  }
  const entries = new Map<string, TreeEntry>();
  if (baseTree) {
    const loaded = await history.trees.load(baseTree);
    if (loaded) for await (const entry of loaded) entries.set(entry.name, entry);
  }
  for (const [name, content] of here) {
    if (content === null) {
      entries.delete(name);
      continue;
    }
    const blob = content.length > LFS_THRESHOLD && largeFile ? await largeFile(content) : content;
    entries.set(name, { name, mode: MODE_FILE, id: await history.blobs.store([blob]) });
  }
  for (const [name, sub] of below) {
    const previous = entries.get(name);
    const previousTree = previous?.mode === MODE_TREE ? previous.id : undefined;
    const path = prefix ? `${prefix}/${name}` : name;
    const id = await applyChanges(history, previousTree, sub, path, written, largeFile);
    if (id === undefined) entries.delete(name);
    else {
      entries.set(name, { name, mode: MODE_TREE, id });
      written.rewrittenDirs.push(path);
    }
  }
  if (entries.size === 0) return undefined;
  written.treesWritten++;
  return history.trees.store([...entries.values()]);
}

/** One run commit of a scenario. */
export interface RunCommit {
  id: ObjectId;
  tree: ObjectId;
  parent?: ObjectId;
  branch: string;
  message: string;
  /** Seconds since the epoch (author and committer) */
  time: number;
  /** The instances whose folders it changed */
  touched: string[];
  /** Every path of the commit and its committed blob (an LFS pointer for a large file) */
  blobs: Map<string, Uint8Array>;
  /** Every path and the digest of its content as a checkout with git-lfs writes it */
  files: Map<string, string>;
  /** Every path and the digest of its committed blob (what a checkout without git-lfs writes) */
  blobFiles: Map<string, string>;
  treesWritten: number;
  rewrittenDirs: string[];
}

export interface RunScenario {
  instances: string[];
  commits: RunCommit[];
  /** Each branch and its commits, oldest first, from the root commit */
  branches: Map<string, ObjectId[]>;
  /** The large files' contents by digest */
  large: Map<string, Uint8Array>;
  /** The writer's state after the scenario (to go on writing the run) */
  state: RunWriterState;
}

export interface RunScenarioOptions {
  /** Commits on `main` */
  commits: number;
  instances: number;
  /** The commit index on `main` the alternative `alt-1` starts from */
  branchAt: number;
  /** Commits on the alternative */
  branchCommits?: number;
  /** Commit files above 1 MiB as LFS pointers: at these `main` commit indexes, a large file */
  largeAt?: number[];
  /** The first commit's time, in seconds; every next commit a minute later */
  startTime?: number;
}

/**
 * The `.gitattributes` a run commit needs: the parent's, plus a `filter=lfs` line for every
 * file above {@link LFS_THRESHOLD} the changes add that it does not name yet; undefined when
 * nothing is added. Paths are anchored (`/path`) and the run store's paths need no quoting.
 */
export function lfsAttributes(
  previous: Uint8Array | undefined,
  changes: RunChanges,
): Uint8Array | undefined {
  const text = previous ? new TextDecoder().decode(previous) : "";
  const named = new Set(text.split("\n").map((line) => line.split(" ")[0]));
  const added = [...changes]
    .filter(
      ([path, content]) => content && content.length > LFS_THRESHOLD && !named.has(`/${path}`),
    )
    .map(([path]) => `/${path} filter=lfs diff=lfs merge=lfs -text\n`)
    .sort();
  return added.length > 0 ? encoder.encode(text + added.join("")) : undefined;
}

/** A deterministic byte pattern of `size` bytes. */
export function pattern(size: number, seed: number): Uint8Array {
  const out = new Uint8Array(size);
  let x = seed * 2654435761 + 1;
  for (let i = 0; i < size; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

/** Our `init` of a non-bare repository at `dir` (branch `main`), then its history. */
export async function initRunRepository(dir: string): Promise<History> {
  const files = createNodeFilesApi({ rootDir: dir });
  await Git.init().setFilesApi(files).setInitialBranch("main").call();
  return (await createGitFilesBackend({ files })).history;
}

/** What a run writer carries from one commit to the next. */
export interface RunWriterState {
  /** The commits written, in order */
  commits: RunCommit[];
  /** The large files' contents by digest */
  large: Map<string, Uint8Array>;
  /** The last log chunk number of each `<branch>/<instance>` */
  chunks: Map<string, number>;
  /** The next commit's time, in seconds */
  time: number;
}

/** A step's commit as the run store writes it. */
export type RunCommitter = (
  branch: string,
  parent: RunCommit | undefined,
  touched: string[],
  extra: RunChanges,
  step: number,
) => Promise<RunCommit>;

/**
 * The run store's writer over the repository at `dir`: a commit appends a log chunk and
 * rewrites the snapshot of each touched instance, rewrites `run.json`, applies `extra`, names
 * new large files in `.gitattributes`, and moves the branch.
 */
export function createRunWriter(
  dir: string,
  history: History,
  state: RunWriterState,
): RunCommitter {
  const files = createNodeFilesApi({ rootDir: dir });
  const lfs = createFilesLfsStore(files, ".git");
  const largeFile = async (content: Uint8Array) => {
    const pointer = await createLfsPointer(content);
    await lfs.put(content, { oid: pointer.oid, size: pointer.size });
    state.large.set(digest(content), content);
    return encoder.encode(formatLfsPointer(pointer));
  };
  return async (
    branch: string,
    parent: RunCommit | undefined,
    touched: string[],
    extra: RunChanges,
    step: number,
  ): Promise<RunCommit> => {
    const changes: RunChanges = new Map(extra);
    for (const instance of touched) {
      const key = `${branch}/${instance}`;
      const chunk = (state.chunks.get(key) ?? 0) + 1;
      state.chunks.set(key, chunk);
      const stamp = `${branch}-${step}-${instance}`;
      changes.set(
        `instances/${instance}/log/${branch}-${String(chunk).padStart(4, "0")}.jsonl`,
        encoder.encode(`{"stamp":"${stamp}","kind":"enter"}\n{"stamp":"${stamp}","kind":"exit"}\n`),
      );
      changes.set(
        `instances/${instance}/snapshot.json`,
        encoder.encode(`${JSON.stringify({ instance, step, branch, path: ["root", instance] })}\n`),
      );
    }
    changes.set("run.json", encoder.encode(`${JSON.stringify({ layout: 1, branch, step })}\n`));
    // git-lfs smudges only paths `.gitattributes` gives `filter=lfs`, and "above 1 MiB" is no
    // pattern: the run store names each large path it commits
    const attributes = lfsAttributes(parent?.blobs.get(".gitattributes"), changes);
    if (attributes) changes.set(".gitattributes", attributes);
    const written = await writeRunTree(
      history,
      parent ? parent.tree : undefined,
      changes,
      largeFile,
    );
    const message = `${branch} step ${step}: ${touched.join(", ")}\n`;
    const who = { ...RUN_AUTHOR, timestamp: state.time, tzOffset: "+0000" };
    const id = await history.commits.store({
      tree: written.tree,
      parents: parent ? [parent.id] : [],
      author: who,
      committer: who,
      message,
    });
    await history.refs.set(`refs/heads/${branch}`, id, { message: `commit: ${message.trim()}` });
    const blobs = new Map(parent?.blobs ?? []);
    const filesOf = new Map(parent?.files ?? []);
    for (const [path, content] of changes) {
      if (content === null) {
        blobs.delete(path);
        filesOf.delete(path);
        continue;
      }
      const isLarge = content.length > LFS_THRESHOLD;
      blobs.set(
        path,
        isLarge ? encoder.encode(formatLfsPointer(await createLfsPointer(content))) : content,
      );
      filesOf.set(path, digest(content));
    }
    const record: RunCommit = {
      id,
      tree: written.tree,
      parent: parent?.id,
      branch,
      message,
      time: state.time,
      touched,
      blobs,
      files: filesOf,
      blobFiles: new Map([...blobs].map(([p, b]) => [p, digest(b)])),
      treesWritten: written.treesWritten,
      rewrittenDirs: written.rewrittenDirs,
    };
    state.time += 60;
    state.commits.push(record);
    return record;
  };
}

/**
 * Builds a run in `dir` as the run store would: a first commit with `run.json`, every
 * instance's snapshot and first log chunk and the shared data; then commits each touching one
 * or two instances (a new log chunk, a rewritten snapshot, sometimes an uploaded input),
 * `run.json` and now and then the shared data (a file replaced, one deleted); optionally large
 * files; and an alternative `alt-1` branching from a middle commit.
 */
export async function buildRunScenario(
  dir: string,
  options: RunScenarioOptions,
): Promise<RunScenario> {
  const history = await initRunRepository(dir);
  const state: RunWriterState = {
    commits: [],
    large: new Map(),
    chunks: new Map(),
    time: options.startTime ?? NOW - 3 * DAY,
  };
  const commit = createRunWriter(dir, history, state);
  const instances = Array.from({ length: options.instances }, (_, i) => `i${i}`);
  const branches = new Map<string, ObjectId[]>();

  const main: RunCommit[] = [];
  let head: RunCommit | undefined;
  for (let step = 0; step < options.commits; step++) {
    const extra: RunChanges = new Map();
    let touched: string[];
    if (step === 0) {
      touched = instances;
      extra.set("shared/data.json", encoder.encode('{"items":[]}\n'));
      extra.set("shared/scratch.json", encoder.encode('{"tmp":true}\n'));
    } else {
      const first = instances[step % instances.length];
      const second = instances[(step * 3 + 1) % instances.length];
      touched = step % 3 === 0 && second !== first ? [first, second] : [first];
      if (step % 5 === 0) extra.set("shared/data.json", encoder.encode(`{"items":[${step}]}\n`));
      if (step === 4) extra.set("shared/scratch.json", null);
      if (step % 7 === 2) {
        extra.set(
          `instances/${first}/inputs/r${step}/answer.txt`,
          encoder.encode(`answer ${step}\n`),
        );
      }
    }
    const largeIndex = options.largeAt?.indexOf(step) ?? -1;
    if (largeIndex >= 0) {
      // a new large file, then (at the next one) a new version of the first
      const size = LFS_THRESHOLD + 1 + largeIndex * 4096;
      extra.set(`instances/${touched[0]}/data/model-${largeIndex}.bin`, pattern(size, step));
      if (largeIndex > 0)
        extra.set("instances/i0/data/model-0.bin", pattern(LFS_THRESHOLD + 7, step));
      // exactly 1 MiB stays a plain blob
      if (largeIndex === 0) extra.set("shared/exactly-1mib.bin", pattern(LFS_THRESHOLD, 99));
    }
    head = await commit("main", head, touched, extra, step);
    main.push(head);
  }
  branches.set(
    "main",
    main.map((c) => c.id),
  );
  let alt = main[options.branchAt];
  const altChain = main.slice(0, options.branchAt + 1).map((c) => c.id);
  for (let step = 0; step < (options.branchCommits ?? 5); step++) {
    const extra: RunChanges = new Map();
    if (step === 1 && options.largeAt?.length) {
      extra.set("instances/i1/data/alt-only.bin", pattern(LFS_THRESHOLD + 513, 1000 + step));
    }
    alt = await commit("alt-1", alt, [instances[(step + 1) % instances.length]], extra, step);
    altChain.push(alt.id);
  }
  branches.set("alt-1", altChain);
  return { instances, commits: state.commits, branches, large: state.large, state };
}

/**
 * Native git builds the twin of `commit` from the same blobs: in a repository borrowing ours
 * through alternates, `git add -A` of the committed files (LFS pointers as blobs: the twin has
 * no filter), `git write-tree`, then `git commit-tree` with our parent, identity, date and
 * message.
 */
export function nativeTwinCommit(
  run: NativeRun,
  commit: RunCommit,
): { tree: string; commit: string } {
  const twin = join(run.root, "twin");
  const work = join(twin, "work");
  if (!statSafe(join(twin, ".git"))) {
    mkdirSync(work, { recursive: true });
    check(nativeGit(run, twin, "init", "-q", "-b", "main"));
    writeFileSync(
      join(twin, ".git/objects/info/alternates"),
      `${join(run.repo, ".git/objects")}\n`,
    );
  }
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  for (const [path, blob] of commit.blobs) {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), blob);
  }
  const gitDir = join(twin, ".git");
  const env = { GIT_DIR: gitDir, GIT_WORK_TREE: work, GIT_INDEX_FILE: join(twin, "twin-index") };
  rmSync(env.GIT_INDEX_FILE, { force: true });
  check(nativeGit(run, work, "add", "-A", { env }));
  const tree = check(nativeGit(run, work, "write-tree", { env })).stdout.trim();
  const date = `${commit.time} +0000`;
  const parents = commit.parent ? ["-p", commit.parent] : [];
  const id = check(
    nativeGit(run, work, "commit-tree", tree, ...parents, {
      env: { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      input: commit.message,
    }),
  ).stdout.trim();
  return { tree, commit: id };
}

/**
 * A native clone of the run repository at `<root>/<name>`, not checked out. With `lfs`,
 * git-lfs is installed in it and reads objects from the run repository's own LFS storage.
 */
export function nativeClone(
  run: NativeRun,
  name: string,
  options: { lfs?: boolean; from?: string } = {},
): string {
  const dir = join(run.root, name);
  check(nativeGit(run, run.root, "clone", "-q", "--no-checkout", options.from ?? run.repo, dir));
  if (options.lfs) {
    check(nativeGit(run, dir, "lfs", "install", "--local"));
    check(nativeGit(run, dir, "config", "lfs.storage", join(options.from ?? run.repo, ".git/lfs")));
  }
  return dir;
}

/** Native `git checkout -f <rev>` in `dir`, then every file's content digest by path. */
export function checkoutFiles(run: NativeRun, dir: string, rev: string): Map<string, string> {
  const branch = rev.length === 40 || rev.length === 64 ? ["--detach", rev] : [rev];
  check(nativeGit(run, dir, "checkout", "-q", "-f", ...branch));
  const status = check(nativeGit(run, dir, "status", "--porcelain")).stdout;
  if (status !== "") throw new Error(`checkout of ${rev} left a dirty worktree:\n${status}`);
  return listFiles(dir);
}

/** Every file below `dir` but `.git`, and its content's digest. */
export function listFiles(dir: string, prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  for (const name of readdirSync(join(dir, prefix)).sort()) {
    const path = prefix ? `${prefix}/${name}` : name;
    if (path === ".git") continue;
    if (statSync(join(dir, path)).isDirectory()) {
      for (const [p, d] of listFiles(dir, path)) out.set(p, d);
    } else out.set(path, digest(readFileSync(join(dir, path))));
  }
  return out;
}

/** Our `Git` over the run repository at `dir` (for gc). */
export async function openOurs(dir: string, env: Record<string, string> = {}): Promise<Git> {
  const files = createNodeFilesApi({ rootDir: dir });
  const environment = createNodeGitHostEnvironment({ env });
  const { history } = await createGitFilesBackend({ files, environment });
  const worktrees = await openGitLinkedWorktrees({ files, gitDir: ".git", history, environment });
  return Git.fromWorkingCopy(await worktrees.openCurrent());
}

/** Throws with git's output unless it exited 0. */
export function check(result: NativeResult): NativeResult {
  if (result.status !== 0) {
    throw new Error(`git exited ${result.status}: ${result.stderr}${result.stdout}`);
  }
  return result;
}

function statSafe(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * An abandoned alternative: `alt-2` branches from `main`'s third commit, gets `count`
 * commits, and is deleted (its reflog with it), so its commits are unreachable. Returns its
 * last commit.
 */
export async function writeAbandonedAlternative(
  dir: string,
  scenario: RunScenario,
  count: number,
): Promise<ObjectId> {
  const files = createNodeFilesApi({ rootDir: dir });
  const { history } = await createGitFilesBackend({ files });
  const state: RunWriterState = {
    ...scenario.state,
    commits: [],
    chunks: new Map(scenario.state.chunks),
  };
  const commit = createRunWriter(dir, history, state);
  const fork = scenario.commits.find((c) => c.id === scenario.branches.get("main")?.[2]);
  let tip = fork;
  for (let step = 0; step < count; step++) {
    tip = await commit(
      "alt-2",
      tip,
      [scenario.instances[step % scenario.instances.length]],
      new Map(),
      step,
    );
  }
  await history.refs.remove("refs/heads/alt-2");
  scenario.state.time = state.time;
  if (!tip) throw new Error("no fork point");
  return tip.id;
}

/** The run goes on: `count` more commits on `main` of the repository at `dir`. */
export async function continueRun(
  dir: string,
  scenario: RunScenario,
  count: number,
): Promise<RunCommit[]> {
  const files = createNodeFilesApi({ rootDir: dir });
  const { history } = await createGitFilesBackend({ files });
  const state: RunWriterState = {
    ...scenario.state,
    commits: [],
    chunks: new Map(scenario.state.chunks),
  };
  const commit = createRunWriter(dir, history, state);
  const main = scenario.branches.get("main") ?? [];
  let tip = scenario.commits.find((c) => c.id === main[main.length - 1]);
  for (let step = 0; step < count; step++) {
    const instance = scenario.instances[step % scenario.instances.length];
    tip = await commit("main", tip, [instance], new Map(), 1000 + step);
  }
  return state.commits;
}

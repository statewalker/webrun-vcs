// The repositories the example pages' cells run git in: in memory, in the visitor's tab.
//
// A page is a sequence of steps. Each step forks the previous step's workspace (every file,
// `.git` included) and runs its commands on the copy, so a cell that runs again (an edit, an
// input) starts from the same state and never changes what another cell shows. Commits get a
// fixed author and dates one minute apart from 2026-01-01, so their ids are the ones native git
// gives the same content: every visitor sees the ids the page's prose quotes.
import { Git } from "@statewalker/vcs-commands";
import { createGitFilesBackend, openGitLinkedWorktrees } from "@statewalker/vcs-store-files";
import type { FilesApi } from "@statewalker/vcs-utils/files";
import { createInMemoryFilesApi } from "@statewalker/vcs-utils/files";

/** 2026-01-01T00:00:00Z: the first commit's date; each later commit is a minute later. */
export const FIRST_COMMIT_TIME = 1767225600;

export const AUTHOR = { name: "Ada", email: "ada@example.com" };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** One repository with a worktree, in a directory of its workspace's FilesApi. */
export interface Repo {
  /** The directory of the worktree (`/demo`); the repository is `<dir>/.git`. */
  readonly dir: string;
  readonly git: Git;
  readonly workspace: Workspace;
  /** Writes a worktree file (`path` relative to the worktree). */
  write(path: string, text: string): Promise<void>;
  read(path: string): Promise<string>;
  remove(path: string): Promise<void>;
  /** `git add -A && git commit -m <message>`, with the next fixed date. */
  commitAll(message: string): Promise<string>;
  /** `git commit -m <message>` of what is staged, with the next fixed date. */
  commit(message: string): Promise<string>;
}

/** The worktree's files, its status, its graph: what a step's cell shows. */
export interface Snapshot {
  dir: string;
  branch: string;
  /** Worktree files (no `.git`), path relative to the worktree, with their text. */
  files: { path: string; text: string }[];
  /** `git status`, git's own text. */
  status: string;
  /** `git log --graph --oneline --decorate --all`, git's own text ("" before the first commit). */
  log: string;
}

/** What a step returns: its workspace, its function's result and a snapshot of each repository. */
export interface Step<T = unknown> {
  label: string;
  workspace: Workspace;
  /** The step's default repository (`/demo`). */
  repo: Repo;
  output: T;
  snapshots: Snapshot[];
}

/** A FilesApi holding one or more repositories (a clone reaches its origin by local path). */
export class Workspace {
  private readonly repos = new Map<string, Repo>();
  private tick: number;

  private constructor(
    readonly files: FilesApi,
    tick: number,
  ) {
    this.tick = tick;
  }

  static create(): Workspace {
    return new Workspace(createInMemoryFilesApi(), 0);
  }

  /** The repository in `dir`, created (`git init -b main`) if there is none. */
  async repo(dir = "/demo"): Promise<Repo> {
    const known = this.repos.get(dir);
    if (known) return known;
    // `git init -b main`; on an existing repository it changes nothing and keeps its HEAD.
    await Git.init()
      .setFilesApi(this.files)
      .setDirectory(dir)
      .setInitialBranch("main")
      .setWorktree(true)
      .call();
    // Opened over its files, so what commands configure (a clone's `origin`, its branch's
    // upstream) is written to `.git/config` and a later step's copy still has it. The working
    // copy `Git.init()` returns keeps its configuration in memory only.
    const gitDir = `${dir}/.git`;
    const { history } = await createGitFilesBackend({ files: this.files, gitDir });
    await history.initialize();
    const worktrees = await openGitLinkedWorktrees({ files: this.files, gitDir, history });
    const repo = this.wrap(dir, Git.fromWorkingCopy(await worktrees.openCurrent()));
    this.repos.set(dir, repo);
    return repo;
  }

  /** The directories that hold a repository (`<dir>/.git/HEAD`). */
  async repositories(): Promise<string[]> {
    const dirs: string[] = [];
    for await (const entry of this.files.list("/", { recursive: true })) {
      if (entry.kind === "file" && entry.path.endsWith("/.git/HEAD")) {
        dirs.push(entry.path.slice(0, -"/.git/HEAD".length));
      }
    }
    return dirs.sort();
  }

  /** A copy of every file; its repositories open again on first use. */
  async fork(): Promise<Workspace> {
    const copy = createInMemoryFilesApi();
    for await (const entry of this.files.list("/", { recursive: true })) {
      if (entry.kind === "file")
        await copy.write(entry.path, [await readBytes(this.files, entry.path)]);
    }
    return new Workspace(copy, this.tick);
  }

  /** The next commit's author and committer: one minute after the previous commit. */
  nextIdent() {
    const timestamp = FIRST_COMMIT_TIME + 60 * this.tick++;
    return { ...AUTHOR, timestamp, tzOffset: "+0000" };
  }

  async snapshot(dir: string): Promise<Snapshot> {
    const repo = await this.repo(dir);
    const files: Snapshot["files"] = [];
    for await (const entry of this.files.list(dir, { recursive: true })) {
      const path = entry.path.slice(dir.length + 1);
      if (entry.kind !== "file" || path === ".git" || path.startsWith(".git/")) continue;
      files.push({ path, text: await repo.read(path) });
    }
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const status = (await repo.git.status().callText()).text;
    const log = await repo.git
      .log()
      .all()
      .callText({ graph: true, oneline: true, decorate: "short" })
      .catch(() => "");
    const branch = /^On branch (.+)$/m.exec(status)?.[1] ?? "(detached)";
    return { dir, branch, files, status, log };
  }

  private wrap(dir: string, git: Git): Repo {
    const at = (path: string) => `${dir}/${path.replace(/^\/+/, "")}`;
    const commit = async (message: string) => {
      const who = this.nextIdent();
      const result = await git
        .commit()
        .setMessage(message)
        .setAuthorIdent(who)
        .setCommitterIdent(who)
        .call();
      return result.id;
    };
    return {
      dir,
      git,
      workspace: this,
      write: (path, text) => this.files.write(at(path), [encoder.encode(text)]),
      read: async (path) => decoder.decode(await readBytes(this.files, at(path))),
      remove: async (path) => {
        await this.files.remove(at(path));
      },
      commit,
      commitAll: async (message) => {
        await git.add().addFilepattern(".").call();
        await git.add().addFilepattern(".").setUpdate(true).call();
        return commit(message);
      },
    };
  }
}

/**
 * Runs `fn` on a fork of `previous`'s workspace (or on a new one) and snapshots every repository
 * after it. `fn` gets the default repository (`/demo`, created on first use).
 */
export async function step<T>(
  previous: Step<unknown> | null,
  label: string,
  fn: (repo: Repo) => T | Promise<T>,
): Promise<Step<Awaited<T>>> {
  const workspace = previous ? await previous.workspace.fork() : Workspace.create();
  const repo = await workspace.repo();
  const output = await fn(repo);
  const snapshots: Snapshot[] = [];
  for (const dir of await workspace.repositories()) snapshots.push(await workspace.snapshot(dir));
  return { label, workspace, repo, output, snapshots };
}

export async function readBytes(files: FilesApi, path: string): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of files.read(path)) {
    parts.push(chunk);
    size += chunk.length;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

/**
 * A checkout writing several files at once (`GitHostEnvironment.checkoutWorkers`,
 * statewalker/webrun-vcs#1001): the same worktree as writing them one by one, the latency of the
 * storage hidden, big files and links alone, the first failure in the plan's order.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Blobs, FileMode, type FilesApi } from "@statewalker/vcs-core";
import { createGitFilesBackend, openGitLinkedWorktrees } from "@statewalker/vcs-store-files";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
} from "@statewalker/vcs-utils-node/files";
import type { Worktree } from "@statewalker/vcs-working-tree";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { writeTreeRestorePlan } from "../src/commands/tree-restore.js";
import { Git, ResetMode } from "../src/index.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "checkout-workers-"));
});
afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A plan of regular files, a link and big files, over blobs and a worktree that record overlap. */
function recorder(
  workers: number,
  options: { fail?: string[]; sizes?: Record<string, number> } = {},
) {
  const log = { now: 0, most: 0, started: [] as string[], alone: true, big: 0 };
  const isBig = (path: string) => (options.sizes?.[path] ?? 1) > 1024 * 1024 || path === "link";
  const blobs = {
    size: async (id: string) => options.sizes?.[id] ?? 1,
    load: async () => [new Uint8Array(1)],
  } as unknown as Blobs;
  const worktree = {
    checkoutWorkers: workers,
    writeContent: async (path: string) => {
      log.started.push(path);
      log.now++;
      log.most = Math.max(log.most, log.now);
      if (isBig(path)) log.big++;
      if (log.big > 0 && log.now > 1) log.alone = false;
      // later files finish first
      await wait(path.endsWith("0") ? 12 : 2);
      if (isBig(path)) log.big--;
      log.now--;
      if (options.fail?.includes(path)) throw new Error(`no ${path}`);
    },
  } as unknown as Worktree;
  const plan = (paths: string[], collided: string[] = []) => ({
    entries: paths.map((path) => ({
      path,
      objectId: path,
      mode: path === "link" ? FileMode.SYMLINK : FileMode.REGULAR_FILE,
    })),
    paths: new Set(paths),
    gitlinks: [],
    collided,
  });
  return { log, blobs, worktree, plan };
}
const names = Array.from({ length: 20 }, (_, i) => `f${i}`);

describe("writeTreeRestorePlan with checkoutWorkers", () => {
  it("overlaps at most that many writes, one by default", async () => {
    for (const workers of [1, 4]) {
      const { log, blobs, worktree, plan } = recorder(workers);
      await writeTreeRestorePlan(worktree, blobs, plan(names), "test");
      expect(log.most).toBe(workers);
      expect(log.started).toEqual(names);
      expect(log.now).toBe(0);
    }
  });

  it("writes links and files over 1 MiB alone", async () => {
    const { log, blobs, worktree, plan } = recorder(4, { sizes: { big: 2 ** 21 } });
    const paths = [...names.slice(0, 7), "big", ...names.slice(7, 12), "link", ...names.slice(12)];
    await writeTreeRestorePlan(worktree, blobs, plan(paths), "test");
    expect(log.started).toEqual(paths);
    expect(log.most).toBe(4);
    expect(log.alone).toBe(true);
  });

  it("writes one by one where the order shows", async () => {
    const cases = [
      { paths: ["a", "b", "c"], collided: ["a", "b"], options: {} },
      { paths: ["File", "b", "file"], collided: [], options: {} },
      { paths: ["a", "b", "c"], collided: [], options: { attributes: false as const } },
    ];
    for (const { paths, collided, options } of cases) {
      const { log, blobs, worktree, plan } = recorder(4);
      await writeTreeRestorePlan(worktree, blobs, plan(paths, collided), "test", options);
      expect(log.most).toBe(1);
    }
  });

  it("throws the first failure of the plan, once every write begun has ended", async () => {
    // f10 is slow: f11 fails before it
    const { log, blobs, worktree, plan } = recorder(4, { fail: ["f10", "f11"] });
    await expect(writeTreeRestorePlan(worktree, blobs, plan(names), "test")).rejects.toThrow(
      "no f10",
    );
    expect(log.now).toBe(0);
    expect(log.started.length).toBeLessThan(15);
  });
});

describe("reset --hard and checkout with checkoutWorkers", () => {
  /** Every file below `dir` but `.git`, with its content and executable bit. */
  function tree(dir: string, prefix = ""): Record<string, string> {
    const out: Record<string, string> = {};
    for (const name of readdirSync(join(dir, prefix)).sort()) {
      if (prefix === "" && name === ".git") continue;
      const path = prefix ? `${prefix}/${name}` : name;
      const s = statSync(join(dir, path));
      if (s.isDirectory()) Object.assign(out, tree(dir, path));
      else out[path] = `${s.mode & 0o111 ? "x" : "-"} ${readFileSync(join(dir, path), "latin1")}`;
    }
    return out;
  }

  it("puts back many files below files in the way, waiting for the storage once for several", async () => {
    const dir = join(root, "repo");
    mkdirSync(dir);
    const LATENCY = 4;
    const slow = { on: false, now: 0, most: 0 };
    const inner = createNodeFilesApi({ rootDir: dir });
    const wrap = (files: FilesApi): FilesApi =>
      new Proxy(files, {
        get(target, prop) {
          const value = Reflect.get(target, prop);
          if (prop === "withLstatCache") {
            return value && (() => wrap((value as () => FilesApi).call(target)));
          }
          if (prop !== "write") return typeof value === "function" ? value.bind(target) : value;
          return async (...args: Parameters<FilesApi["write"]>) => {
            slow.most = Math.max(slow.most, ++slow.now);
            if (slow.on) await wait(LATENCY);
            try {
              return await target.write(...args);
            } finally {
              slow.now--;
            }
          };
        },
      });
    const environment = createNodeGitHostEnvironment({
      env: { HOME: root, GIT_CONFIG_NOSYSTEM: "1" },
    });
    const { git } = await Git.init()
      .setFilesApi(wrap(inner))
      .setDirectory("/")
      .setWorktree(true)
      .setEnvironment({ ...environment, checkoutWorkers: 8 })
      .call();
    for (let d = 0; d < 6; d++) {
      mkdirSync(join(dir, `d${d}/deep`), { recursive: true });
      for (let f = 0; f < 15; f++) writeFileSync(join(dir, `d${d}/deep/f${f}`), `${d} ${f}\n`);
    }
    writeFileSync(join(dir, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    await git.add().addFilepattern(".").call();
    await git.commit().setMessage("files").setAuthor("A", "a@example.com").call();
    const before = tree(dir);
    expect(Object.keys(before)).toHaveLength(91);

    // a file stands where each directory goes
    for (let d = 0; d < 6; d++) {
      await inner.remove(`/d${d}`);
      expect(existsSync(join(dir, `d${d}`))).toBe(false);
      writeFileSync(join(dir, `d${d}`), "in the way");
    }
    Object.assign(slow, { on: true, most: 0 });
    await git.reset().setMode(ResetMode.HARD).call();
    expect(tree(dir)).toEqual(before);
    expect(slow.most).toBe(8);

    // the repository opened again, as a host opens an existing one
    for (let d = 0; d < 6; d++) await inner.remove(`/d${d}`);
    const files = wrap(inner);
    const hostEnvironment = { ...environment, checkoutWorkers: 8 };
    const { history } = await createGitFilesBackend({
      files,
      gitDir: ".git",
      environment: hostEnvironment,
    });
    const worktrees = await openGitLinkedWorktrees({
      files,
      gitDir: ".git",
      history,
      environment: hostEnvironment,
    });
    slow.most = 0;
    const opened = Git.fromWorkingCopy(await worktrees.openCurrent());
    await opened.reset().setMode(ResetMode.HARD).call();
    expect(tree(dir)).toEqual(before);
    expect(slow.most).toBe(8);
  });
});

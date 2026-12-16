/**
 * Compatibility with git-meta's reference CLI (https://github.com/git-meta/git-meta), in the
 * style of the native-git twins: a native repository driven by `git meta` and one driven by
 * our MetaCommands share a bare metadata remote; what one writes and pushes, the other pulls
 * and reads, for every value type and target kind, and concurrent edits converge.
 *
 * Runs only when `$GIT_META` names the reference CLI binary (`git-meta`); CI's
 * `git-meta-oracle` workflow builds it. Skipped otherwise, as the `$GIT3` twins are.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Git } from "@statewalker/vcs-commands";
import { createGitFilesBackend, openGitLinkedWorktrees } from "@statewalker/vcs-store-files";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterAll, describe, expect, it } from "vitest";

import { gitMeta, type MetaCommands } from "../src/commands/index.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const GIT_META = process.env.GIT_META;
const describeCli = GIT_META ? describe : describe.skip;

const roots: string[] = [];
afterAll(async () => {
  for (const r of roots) await removeTempDir(r);
}, CLEANUP_TIMEOUT);

function envFor(home: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    LANG: "C",
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Native Tester",
    GIT_AUTHOR_EMAIL: "native@example.com",
    GIT_COMMITTER_NAME: "Native Tester",
    GIT_COMMITTER_EMAIL: "native@example.com",
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "maintenance.auto",
    GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "gc.auto",
    GIT_CONFIG_VALUE_1: "0",
    GIT_CONFIG_KEY_2: "init.defaultBranch",
    GIT_CONFIG_VALUE_2: "main",
  };
}

interface World {
  root: string;
  env: Record<string, string>;
  bare: string;
  native: string;
  ours: MetaCommands;
  oursGit: Git;
  commit: string;
}

function run(cmd: string, args: string[], cwd: string, env: Record<string, string>): string {
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} (exit ${r.status}):\n${r.stdout}\n${r.stderr}`);
  }
  return r.stdout;
}

function cli(w: World, ...args: string[]): string {
  return run(GIT_META as string, args, w.native, w.env);
}

async function setup(): Promise<World> {
  const root = mkdtempSync(join(tmpdir(), "vcs-meta-cli-"));
  roots.push(root);
  const home = join(root, "home");
  mkdirSync(home);
  const env = envFor(home);
  const bare = join(root, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", bare], { env });
  const native = join(root, "native");
  execFileSync("git", ["init", "-q", native], { env });
  run("git", ["config", "user.name", "Native Tester"], native, env);
  run("git", ["config", "user.email", "native@example.com"], native, env);
  run("git", ["commit", "-q", "--allow-empty", "-m", "first"], native, env);
  const commit = run("git", ["rev-parse", "HEAD"], native, env).trim();

  // ours: a native-initialised repository opened through our files backend, the FilesApi
  // rooted above it and the remote so `../remote.git` reaches it
  execFileSync("git", ["init", "-q", join(root, "ours")], { env });
  const files = createNodeFilesApi({ rootDir: root });
  const { history } = await createGitFilesBackend({ files, gitDir: "ours/.git" });
  const worktrees = await openGitLinkedWorktrees({ files, gitDir: "ours/.git", history });
  const oursGit = Git.fromWorkingCopy(await worktrees.openCurrent());
  const ours = gitMeta(oursGit, { who: { name: "Our Tester", email: "ours@example.com" } });
  return { root, env, bare, native, ours, oursGit, commit };
}

/**
 * `git meta get --json <target>` as `{ key: value }`: non-path targets nest by key segment,
 * path targets by path then whole key (get.rs `print_json`).
 */
function cliGet(w: World, target: string): Record<string, unknown> {
  const json = JSON.parse(cli(w, "get", "--json", target) || "{}") as Record<string, unknown>;
  if (target.startsWith("path:")) {
    return (json[target.slice("path:".length)] ?? {}) as Record<string, unknown>;
  }
  const out: Record<string, unknown> = {};
  const walk = (prefix: string, node: unknown) => {
    if (typeof node === "string" || Array.isArray(node)) {
      out[prefix] = node;
      return;
    }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      walk(prefix ? `${prefix}:${k}` : k, v);
    }
  };
  walk("", json);
  return out;
}

async function oursGet(w: World, target: string): Promise<Record<string, unknown>> {
  return Object.fromEntries((await w.ours.get(target)).map((e) => [e.key, e.value]));
}

function targets(w: World): string[] {
  return [
    `commit:${w.commit}`,
    "change-id:2f9a7b1c-0000-4000-8000-1234567890ab",
    "branch:feature/x",
    "path:src/__generated/main.rs",
    "project",
  ];
}

describeCli("git-meta reference CLI compatibility", () => {
  it("our writes, read by the reference CLI", async () => {
    const w = await setup();
    for (const t of targets(w)) {
      await w.ours.set(t, "agent:model", `model of ${t}`);
      await w.ours.listPush(t, "review:comments", ["first", "second"]);
      await w.ours.setAdd(t, "owners", "alice");
      await w.ours.setAdd(t, "owners", "bob");
      await w.ours.setRm(t, "owners", "bob");
      // set and removed in one serialize commit: the CLI's pull indexes the keys a non-tip
      // commit's message adds as recoverable history ("promised"), so a removal in a later
      // commit than the set would bring the key back in its view (its own too)
      await w.ours.batch(async (m) => {
        await m.set(t, "gone", "soon");
        await m.rm(t, "gone");
      });
    }
    await w.ours.remoteAdd("../remote.git");
    await w.ours.push();

    cli(w, "remote", "add", w.bare);
    cli(w, "pull");
    for (const t of targets(w)) {
      expect(cliGet(w, t), t).toEqual({
        "agent:model": `model of ${t}`,
        "review:comments": ["first", "second"],
        owners: ["alice"],
      });
    }
  });

  it("pull and sync refuse a metadata remote without refs/meta/main", async () => {
    const w = await setup();
    // the CLI's remote, configured as `git meta remote add` would without its initial fetch
    // (an empty remote makes `remote add` offer `--init`, which pushes a README commit)
    run("git", ["config", "remote.meta.url", w.bare], w.native, w.env);
    run(
      "git",
      ["config", "remote.meta.fetch", "+refs/meta/main:refs/meta/remotes/main"],
      w.native,
      w.env,
    );
    run("git", ["config", "remote.meta.meta", "true"], w.native, w.env);
    cli(w, "set", "project", "owner", "alice");
    await w.ours.set("project", "owner", "bob");
    await w.ours.remoteAdd("../remote.git");
    for (const command of ["pull", "sync"] as const) {
      const r = spawnSync(GIT_META as string, [command], {
        cwd: w.native,
        env: w.env,
        encoding: "utf8",
      });
      expect(r.status, command).toBe(1);
      const line = r.stderr.split("\n").find((l) => l.startsWith("Error: "));
      expect(line, command).toMatch(/couldn't find remote ref refs\/meta\/main$/);
      await expect(w.ours[command](), command).rejects.toThrow(line?.slice("Error: ".length));
    }
  });

  it("the reference CLI's writes, read by ours", async () => {
    const w = await setup();
    cli(w, "remote", "add", w.bare, "--init");
    for (const t of targets(w)) {
      cli(w, "set", t, "agent:model", `model of ${t}`);
      cli(w, "list:push", t, "review:comments", "first");
      cli(w, "list:push", t, "review:comments", "second");
      cli(w, "set:add", t, "owners", "alice");
      cli(w, "set:add", t, "owners", "bob");
      cli(w, "set:rm", t, "owners", "bob");
      cli(w, "set", t, "gone", "soon");
      cli(w, "rm", t, "gone");
    }
    cli(w, "push");

    await w.ours.remoteAdd("../remote.git");
    await w.ours.pull();
    for (const t of targets(w)) {
      expect(await oursGet(w, t), t).toEqual({
        "agent:model": `model of ${t}`,
        "review:comments": ["first", "second"],
        owners: ["alice"],
        // `remote add --init` writes the CLI's default prune rules on the project
        ...(t === "project"
          ? { "meta:prune:max-keys": "10000", "meta:prune:min-keys": "5000" }
          : {}),
      });
    }
  });

  it("concurrent edits converge whichever side pushes first", async () => {
    for (const nativeFirst of [true, false]) {
      const w = await setup();
      await w.ours.remoteAdd("../remote.git");
      await w.ours.listPush("project", "chat", "base");
      await w.ours.push();
      cli(w, "remote", "add", w.bare);
      cli(w, "pull");

      cli(w, "list:push", "project", "chat", "from-cli");
      cli(w, "set:add", "project", "owners", "carol");
      cli(w, "set", "project", "cli-only", "1");
      await w.ours.listPush("project", "chat", "from-ours");
      await w.ours.setAdd("project", "owners", "dave");
      await w.ours.set("project", "ours-only", "2");

      if (nativeFirst) {
        cli(w, "push");
        await w.ours.push();
        cli(w, "pull");
      } else {
        await w.ours.push();
        cli(w, "push");
        await w.ours.pull();
      }
      const ours = await oursGet(w, "project");
      expect(ours).toMatchObject({
        owners: ["carol", "dave"],
        "cli-only": "1",
        "ours-only": "2",
      });
      expect([...(ours.chat as string[])].sort()).toEqual(["base", "from-cli", "from-ours"]);
      expect(cliGet(w, "project")).toEqual(ours);
    }
  });
});

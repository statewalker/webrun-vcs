/**
 * Auto maintenance for History users (statewalker/webrun-vcs#889): `needsAutoGc` is git's
 * `need_to_gc` (`gc.auto` loose objects estimated from `objects/17`, `gc.autoPackLimit` packs
 * without `.keep`), and `maybeAutoGc` runs `gc --auto` when it says so. Native git decides:
 * a copy of each repository runs `git gc --auto`, and ours must do work exactly when git's
 * does, leaving the same number of packs and loose objects.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, describe, expect, it } from "vitest";
import { createGitFilesBackend, maybeAutoGc, needsAutoGc } from "../src/index.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "A",
  GIT_AUTHOR_EMAIL: "a@example.com",
  GIT_COMMITTER_NAME: "A",
  GIT_COMMITTER_EMAIL: "a@example.com",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};
const git = (cwd: string, args: string[], input?: string) =>
  execFileSync("git", args, { cwd, env: GIT_ENV, ...(input ? { input } : {}) }).toString();

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await removeTempDir(d);
}, CLEANUP_TIMEOUT);
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "auto-gc-"));
  dirs.push(d);
  return d;
};

const packs = (dir: string) =>
  readdirSync(join(dir, ".git/objects/pack")).filter((f) => f.endsWith(".pack")).length;
const loose = (dir: string) =>
  readdirSync(join(dir, ".git/objects"))
    .filter((d) => /^[0-9a-f]{2}$/.test(d))
    .reduce((n, d) => n + readdirSync(join(dir, ".git/objects", d)).length, 0);

/** `commits` commits, each repacked into a pack of its own when `packEach`. */
function repo(commits: number, packEach: boolean, config: Record<string, string>): string {
  const dir = tmp();
  git(dir, ["init", "-q", "--initial-branch=main", "."]);
  git(dir, ["config", "gc.auto", "0"]); // no auto gc while building
  git(dir, ["config", "gc.autoDetach", "false"]); // git's gc --auto finishes before it returns
  for (let c = 0; c < commits; c++) {
    git(dir, ["commit", "-q", "--allow-empty", "-m", `c${c}`]);
    if (packEach) git(dir, ["repack", "-q", "-d"]);
  }
  for (const [k, v] of Object.entries(config)) git(dir, ["config", k, v]);
  return dir;
}

/** Runs `git gc --auto` on a copy and ours on `dir`; both outcomes. */
async function twin(dir: string) {
  const copy = tmp();
  cpSync(dir, copy, { recursive: true });
  const before = { packs: packs(copy), loose: loose(copy) };
  git(copy, ["gc", "--auto", "--quiet"]);
  const native = { packs: packs(copy), loose: loose(copy) };
  const nativeRan = native.packs !== before.packs || native.loose !== before.loose;

  const backend = await createGitFilesBackend({ files: createNodeFilesApi({ rootDir: dir }) });
  const needed = await needsAutoGc(backend);
  const result = await maybeAutoGc(backend);
  return {
    nativeRan,
    needed,
    ran: result !== undefined,
    native,
    ours: { packs: packs(dir), loose: loose(dir) },
  };
}

describe("auto gc for History users (git gc --auto)", () => {
  it("does nothing below the thresholds", async () => {
    const r = await twin(repo(3, true, { "gc.auto": "6700", "gc.autoPackLimit": "50" }));
    expect(r).toMatchObject({ nativeRan: false, needed: false, ran: false });
    expect(r.ours).toEqual(r.native);
  });

  it("repacks when there are more packs than gc.autoPackLimit", async () => {
    const r = await twin(repo(5, true, { "gc.auto": "6700", "gc.autoPackLimit": "3" }));
    expect(r).toMatchObject({ nativeRan: true, needed: true, ran: true });
    expect(r.ours).toEqual(r.native);
  });

  it("packs loose objects when objects/17 holds more than gc.auto / 256", async () => {
    const dir = repo(1, false, { "gc.auto": "1" });
    // two blobs whose ids start with 17 (git estimates the loose count from objects/17)
    const paths: string[] = [];
    for (let n = 0; paths.length < 2; n++) {
      const content = `blob ${n}\n`;
      const id = createHash("sha1").update(`blob ${content.length}\0${content}`).digest("hex");
      if (!id.startsWith("17")) continue;
      const path = join(dir, `b${paths.length}`);
      writeFileSync(path, content);
      paths.push(path);
    }
    git(dir, ["hash-object", "-w", "--stdin-paths"], `${paths.join("\n")}\n`);
    const r = await twin(dir);
    expect(r).toMatchObject({ nativeRan: true, needed: true, ran: true });
    expect(r.ours.packs).toBe(r.native.packs);
  });

  it("never runs with gc.auto=0", async () => {
    const r = await twin(repo(5, true, { "gc.auto": "0", "gc.autoPackLimit": "3" }));
    expect(r).toMatchObject({ nativeRan: false, needed: false, ran: false });
  });

  it("reads gc.auto from the caller's environment (global config), as git does", async () => {
    const dir = repo(5, true, { "gc.autoPackLimit": "3" });
    git(dir, ["config", "--unset", "gc.auto"]);
    const global = join(tmp(), "gitconfig");
    writeFileSync(global, "[gc]\n\tauto = 0\n");
    const env = { ...GIT_ENV, GIT_CONFIG_GLOBAL: global };
    const copy = tmp();
    cpSync(dir, copy, { recursive: true });
    execFileSync("git", ["gc", "--auto", "--quiet"], { cwd: copy, env });
    expect(packs(copy)).toBe(5); // native: gc.auto=0 from the global config, nothing done

    const environment = createNodeGitHostEnvironment({ env });
    const backend = await createGitFilesBackend({ files: createNodeFilesApi({ rootDir: dir }) });
    expect(await needsAutoGc({ ...backend, environment })).toBe(false);
    expect(await maybeAutoGc({ ...backend, environment })).toBeUndefined();
    expect(packs(dir)).toBe(5);
  });
});

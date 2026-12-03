/**
 * Repository setup through symbolic links whose target lies outside the FilesApi's root
 * (statewalker/webrun-vcs#800): native git would follow them, but the storage cannot reach
 * what they name, so setup refuses them with a clear error instead of reading them as missing
 * (and climbing on to another repository) or following them silently.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { discoverRepository, GitSetupError, setupGitDirectory } from "../src/index.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const env = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

describe("setup through links leaving the storage", () => {
  let here = "";
  beforeAll(() => {
    here = realpathSync(mkdtempSync(join(tmpdir(), "setup-links-")));
    execFileSync("git", ["init", "-q", "--bare", join(here, "outside", "b.git")], { env });
    mkdirSync(join(here, "root", "abs", "sub"), { recursive: true });
    mkdirSync(join(here, "root", "rel"), { recursive: true });
    symlinkSync(join(here, "outside", "b.git"), join(here, "root", "abs", ".git"));
    symlinkSync("../../outside/b.git", join(here, "root", "rel", ".git"));
    symlinkSync(join(here, "outside", "b.git"), join(here, "root", "l.git"));
  });
  afterAll(() => removeTempDir(here), CLEANUP_TIMEOUT);

  const open = (cwd: string, over: Record<string, string> = {}) => ({
    files: createNodeFilesApi({ rootDir: join(here, "root") }),
    cwd,
    environment: createNodeGitHostEnvironment({ env: { ...env, ...over }, effectiveUid: null }),
  });

  it("a discovered .git link to an absolute path outside the root is refused", async () => {
    const error = await discoverRepository(open("/abs/sub")).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitSetupError);
    expect((error as Error).message).toBe(
      `fatal: '${join(here, "root", "abs", ".git")}' leads through a symbolic link outside the repository's storage`,
    );
  });

  it("a relative .git link climbing above the root is refused", async () => {
    await expect(setupGitDirectory(open("/rel"))).rejects.toThrow(GitSetupError);
  });

  it("$GIT_DIR naming a link outside the root is refused", async () => {
    await expect(setupGitDirectory(open("/", { GIT_DIR: "l.git" }))).rejects.toThrow(
      /leads through a symbolic link outside the repository's storage/,
    );
  });

  it("the same links inside a wider root are followed", async () => {
    const files = createNodeFilesApi({ rootDir: here });
    const environment = createNodeGitHostEnvironment({ env, effectiveUid: null });
    const setup = await setupGitDirectory({ files, cwd: "/root/abs/sub", environment });
    expect(setup.gitDir).toBe("/outside/b.git");
    const viaEnv = await setupGitDirectory({
      files,
      cwd: "/root",
      environment: createNodeGitHostEnvironment({
        env: { ...env, GIT_DIR: "l.git" },
        effectiveUid: null,
      }),
    });
    expect({ gitDir: viaEnv.gitDir, gitDirName: viaEnv.gitDirName }).toEqual({
      gitDir: "/outside/b.git",
      gitDirName: "l.git",
    });
  });
});

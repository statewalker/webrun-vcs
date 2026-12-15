/**
 * statewalker/webrun-vcs#866: the working copy `Git.init()` returns over a FilesApi reads and
 * writes `<gitDir>/config`, so what commands configure through it (a clone's remote and
 * upstream, `git remote add`, `git config`) survives a reopen of the same files and reads the
 * same in native git.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInMemoryFilesApi, type FilesApi } from "@statewalker/vcs-core";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, describe, expect, it } from "vitest";

import { Git } from "../src/index.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { testEnv } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const IDENT = {
  GIT_AUTHOR_NAME: "A U Thor",
  GIT_AUTHOR_EMAIL: "author@example.com",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_NAME: "C O Mitter",
  GIT_COMMITTER_EMAIL: "committer@example.com",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};

const textOf = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

async function readText(files: FilesApi, path: string): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of files.read(path)) chunks.push(chunk);
  return textOf(Buffer.concat(chunks));
}

/** `Git.init()` over `files` at `dir`, a worktree, branch main. */
function openAt(files: FilesApi, dir: string, environment?: ReturnType<typeof env>) {
  const init = Git.init().setFilesApi(files).setDirectory(dir).setInitialBranch("main");
  if (environment) init.setEnvironment(environment);
  return init.setWorktree(true).call();
}

function env(home: string) {
  return createNodeGitHostEnvironment({ env: testEnv(home, IDENT) });
}

/** A repository at `/demo` with one commit on main. */
async function demo(files: FilesApi, environment?: ReturnType<typeof env>) {
  const a = await openAt(files, "/demo", environment);
  await files.write("/demo/a.txt", [new TextEncoder().encode("a\n")]);
  await a.git.add().addFilepattern("a.txt").call();
  await a.git
    .commit()
    .setMessage("first")
    .setAuthor("A U Thor", "author@example.com")
    .setCommitter("C O Mitter", "committer@example.com")
    .call();
  return a;
}

describe("Git.init() over a FilesApi keeps its config in <gitDir>/config (#866)", () => {
  it("a clone's remote and upstream reach .git/config and a reopened copy fetches", async () => {
    const files = createInMemoryFilesApi();
    await demo(files);
    const c = await openAt(files, "/clone");
    await c.git.clone().setURI("/demo").call();

    const config = await readText(files, "/clone/.git/config");
    expect(config).toContain('[remote "origin"]');
    expect(config).toContain("url = /demo");
    expect(config).toContain('[branch "main"]');
    expect(config).toContain("merge = refs/heads/main");

    const again = await openAt(files, "/clone");
    await expect(again.git.fetch().setRemote("origin").call()).resolves.toBeDefined();
    const remotes = (await again.git.remoteList().call()).map((r) => r.name);
    expect(remotes).toEqual(["origin"]);
  });

  it("remote add and a config value survive a reopen", async () => {
    const files = createInMemoryFilesApi();
    const r = await openAt(files, "/repo");
    await r.git.remoteAdd().setName("upstream").setUri("/elsewhere").call();
    const set = await r.git.config().set("user.name", "Someone").call();
    expect(set.exitCode).toBe(0);
    expect(await r.git.config().get("user.name").callValues()).toEqual(["Someone"]);

    const again = await openAt(files, "/repo");
    const remotes = await again.git.remoteList().call();
    expect(remotes.map((x) => x.name)).toEqual(["upstream"]);
    const config = await readText(files, "/repo/.git/config");
    expect(config).toContain('[remote "upstream"]');
    expect(config).toContain("name = Someone");
    expect(await again.git.config().get("user.name").callValues()).toEqual(["Someone"]);
  });
});

const describeGit = nativeGitAvailable() ? describe : describe.skip;

describeGit("Git.init() config read by native git (#866)", () => {
  const root = mkdtempSync(join(tmpdir(), "init-files-config-"));
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  const native = (cwd: string, args: string[]) =>
    execFileSync("git", args, { cwd, env: testEnv(root, IDENT) }).toString();

  it("native git sees the clone's remote and upstream, and fetches through them", async () => {
    const files = createNodeFilesApi({ rootDir: root });
    const environment = env(root);
    await demo(files, environment);
    const c = await openAt(files, "/clone", environment);
    await c.git.clone().setURI(join(root, "demo")).call();

    const cloneDir = join(root, "clone");
    expect(native(cloneDir, ["config", "remote.origin.url"]).trim()).toBe(join(root, "demo"));
    expect(native(cloneDir, ["config", "branch.main.remote"]).trim()).toBe("origin");
    expect(native(cloneDir, ["config", "branch.main.merge"]).trim()).toBe("refs/heads/main");
    expect(native(cloneDir, ["rev-parse", "@{upstream}"]).trim()).toBe(
      native(join(root, "demo"), ["rev-parse", "HEAD"]).trim(),
    );

    native(cloneDir, ["fetch", "origin"]);

    // what native git writes, ours reads after a reopen
    native(cloneDir, ["config", "core.abbrev", "12"]);
    const again = await openAt(files, "/clone", environment);
    const values = again.workingCopy.config as { get?: (key: string) => unknown };
    expect(String(values.get?.("core.abbrev"))).toBe("12");
    expect(readFileSync(join(cloneDir, ".git/config"), "utf8")).toContain("abbrev = 12");
  });

  it("includeIf gitdir: matches the repository's host path", async () => {
    const files = createNodeFilesApi({ rootDir: root });
    const environment = env(root);
    await openAt(files, "/inc", environment);
    const incDir = join(root, "inc");
    writeFileSync(join(root, "inc.conf"), "[user]\n\tname = Included\n");
    native(incDir, ["config", `includeIf.gitdir:${incDir}/.path`, join(root, "inc.conf")]);
    expect(native(incDir, ["config", "user.name"]).trim()).toBe("Included");

    const again = await openAt(files, "/inc", environment);
    expect(await again.git.config().get("user.name").callValues()).toEqual(["Included"]);
  });
});

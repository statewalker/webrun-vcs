/**
 * A submodule whose repository is SHA-256, cloned where the host's default hash is SHA-1
 * (statewalker/webrun-vcs#906): submodule--helper's `clone_submodule` runs `git clone
 * --separate-git-dir`, and git's clone initializes the new repository with the remote's
 * hash (`initialize_repository_version` with `transport_get_hash_algo`), so the submodule
 * comes out SHA-256 whatever `GIT_DEFAULT_HASH` says. Ours used to initialize the
 * submodule's git directory with the default hash and refuse the clone (`cannot clone a
 * sha256 repository into this sha1 repository`). Native git on PATH decides.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeGitHostEnvironment } from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openOurs } from "./merge-native-helpers.js";
import { nativeGitEnv } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

describe("submodule clone of a SHA-256 repository (statewalker/webrun-vcs#906)", () => {
  let root = "";
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "submodule-sha256-"));
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  const env = () => ({
    ...nativeGitEnv(root),
    GIT_DEFAULT_HASH: "sha1",
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_2: "protocol.file.allow",
    GIT_CONFIG_VALUE_2: "always",
  });
  const git = (cwd: string, args: string[]) => {
    const r = spawnSync("git", args, { cwd, env: env(), encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout;
  };

  it("submodule update --init clones it in its own hash, as native git", async () => {
    git(root, ["init", "-q", "-b", "main", "--object-format=sha256", "sub"]);
    git(join(root, "sub"), ["commit", "-q", "--allow-empty", "-m", "sub"]);
    git(root, ["init", "-q", "-b", "main", "--object-format=sha256", "upstream"]);
    const up = join(root, "upstream");
    git(up, ["submodule", "add", "-q", `file://${root}/sub`, "sm"]);
    git(up, ["commit", "-q", "-m", "add sm"]);
    for (const side of ["native", "ours"]) {
      git(root, ["clone", "-q", "--no-recurse-submodules", `file://${up}`, side]);
    }
    git(join(root, "native"), ["submodule", "update", "--init", "-q"]);

    const ours = await openOurs(
      root,
      createNodeGitHostEnvironment({ env: env() }),
      undefined,
      "ours",
    );
    const result = await ours.submoduleUpdate().setInit(true).setQuiet(true).call();
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    for (const side of ["native", "ours"]) {
      const sm = join(root, side, "sm");
      expect(git(sm, ["rev-parse", "--show-object-format"])).toBe("sha256\n");
      expect(git(sm, ["rev-parse", "HEAD"])).toBe(git(join(root, "sub"), ["rev-parse", "HEAD"]));
      expect(git(sm, ["fsck", "--no-progress"])).toBe("");
    }
    expect(git(join(root, "ours"), ["submodule", "status"])).toBe(
      git(join(root, "native"), ["submodule", "status"]),
    );
  });
});

/**
 * The git 3.0 oracle: a native git built with `WITH_BREAKING_CHANGES=YesPlease`, named by
 * `$GIT3` (the path of its `git` binary). Twin tests of git 3.0 behaviour (ours with
 * `GitHostEnvironment.breakingChanges`) run against it and skip without it:
 *
 * ```typescript
 * const git3 = git3Binary();
 * describe.skipIf(!git3)("init under git 3.0", () => { ... });
 * ```
 *
 * Build it from git's sources (any commit; CI builds `master`):
 *
 * ```sh
 * make -j WITH_BREAKING_CHANGES=YesPlease NO_GETTEXT=YesPlease NO_TCLTK=YesPlease \
 *   NO_PERL=YesPlease NO_PYTHON=YesPlease NO_CURL=YesPlease prefix=$HOME/git3 install
 * export GIT3=$HOME/git3/bin/git
 * ```
 *
 * Such a build creates reftable repositories on `main` with SHA-256 objects (SHA-1 until git
 * master 02a08d785a, "setup: fix hash algorithm detection", 2026-12-07).
 */
import { execFileSync } from "node:child_process";
import { nativeGitEnv } from "./native-git-http-backend.js";

let cached: string | null | undefined;

/**
 * The git 3.0 binary from `$GIT3`, or undefined when it is unset or is not a build with
 * `WITH_BREAKING_CHANGES` (its `--build-options` report `default-ref-storage-format:
 * reftable`, a 2.5x release's `default-ref-format: reftable`). A `$GIT3` that is set but unusable throws, so a misconfigured CI fails loudly
 * instead of skipping the git 3.0 twins.
 */
export function git3Binary(): string | undefined {
  if (cached !== undefined) return cached ?? undefined;
  const path = process.env.GIT3;
  if (!path) {
    cached = null;
    return undefined;
  }
  const options = execFileSync(path, ["version", "--build-options"], { encoding: "utf8" });
  // master says `default-ref-storage-format`, 2.5x releases `default-ref-format`
  if (!/^default-ref(-storage)?-format: reftable$/m.test(options)) {
    throw new Error(`$GIT3 (${path}) is not a git built with WITH_BREAKING_CHANGES:\n${options}`);
  }
  cached = path;
  return path;
}

/**
 * The environment for the git 3.0 binary: {@link nativeGitEnv} without `GIT_EXEC_PATH`
 * (the build finds its own helpers under its prefix; another version's would be wrong), and
 * with `GIT_DEFAULT_HASH=sha1`: the twins' fixtures stay SHA-1, as they were written, and
 * ours reads the same variable (`GitHostEnvironment.defaultHash`). The SHA-256 default itself
 * has its own twins (`breaking-changes-defaults-git3-native.test.ts`), which drop the variable.
 */
export function nativeGit3Env(home: string): Record<string, string> {
  const { GIT_EXEC_PATH: _, ...env } = nativeGitEnv(home);
  return { ...env, GIT_DEFAULT_HASH: "sha1" };
}

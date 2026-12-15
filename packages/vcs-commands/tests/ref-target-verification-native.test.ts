/**
 * Native twins of refs.c's `ref_transaction_update` checks of a new value
 * (statewalker/webrun-vcs#625): a ref naming an object the repository lacks
 * (`trying to write ref '<ref>' with nonexistent object <id>`) and a non-commit written to a
 * branch (`trying to write non-commit object <id> to branch '<ref>'`) are refused when the
 * update is queued, before the reference-transaction hook hears anything, in git 2.43, 2.5x
 * and master. Our ref stores write any well-formed id; commands check first
 * (`verifyRefTargets`).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSymbolicRef, type Refs } from "@statewalker/vcs-core";
import { createNodeGitHostEnvironment } from "@statewalker/vcs-utils-node/files";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type FetchCommand,
  fetchOutputText,
  fetchSucceeded,
  type Git,
  GitApiError,
  verifyRefTargets,
} from "../src/index.js";
import { git3, type NativeGit, PATH_GIT, RefTwins } from "./jgit-refs-native-support.js";
import { openOurs } from "./merge-native-helpers.js";
import { gitOut, gitRun, testEnv } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const gits = [PATH_GIT, git3()].filter((g): g is NativeGit => g !== undefined);

/** The ref a name is written through (its symbolic refs followed), as 2.43 checks it. */
const written = (refs: Refs) => async (name: string) => {
  let current = name;
  for (let i = 0; i < 5; i++) {
    const ref = await refs.get(current);
    if (!ref || !isSymbolicRef(ref)) return current;
    current = ref.target;
  }
  return current;
};
const BAD = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
/** {@link BAD} in the width of the repository's ids (`like`: 64 digits under SHA-256) */
const badLike = (like: string) => "deadbeef".repeat(like.length / 8);

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ref-target-"));
});
afterEach(() => removeTempDir(root), CLEANUP_TIMEOUT);

for (const git of gits) {
  describe(`update-ref --stdin refuses what ref_transaction_update refuses (${git.label})`, () => {
    const cases: [string, (ids: { A: string; B: string; tree: string }) => string, string][] = [
      ["a missing object", (ids) => badLike(ids.A), "refs/heads/master"],
      ["a tree to a branch", (ids) => ids.tree, "refs/heads/master"],
      ["a missing object outside refs/heads", (ids) => badLike(ids.A), "refs/tags/t"],
    ];
    for (const [label, value, name] of cases) {
      it(label, async () => {
        const twins = new RefTwins(root, git, "files");
        const objs = twins.objects();
        const tree = twins.g(twins.base, ["mktree"], "").trim();
        const ids = { A: objs.A, B: objs.B, tree };
        twins.writeGitFile("refs/heads/master", `${ids.A}\n`);
        twins.split();
        const id = value(ids);
        const native = twins.run(
          twins.theirs,
          ["update-ref", "--stdin"],
          `start\nupdate ${name} ${id}\nprepare\ncommit\n`,
        );
        const refs = await twins.oursRefs();
        const refusal = await verifyRefTargets(await twins.oursObjects(), [{ name, new: id }], {
          compatibility: git.compatibility,
          resolveWritten: written(refs),
        });
        expect(native.stdout).toBe("start: ok\n");
        expect(native.status).toBe(128);
        // (2.43 refuses while preparing: update-ref dies with `prepare: ` first)
        const prefix = refusal?.whilePreparing ? "prepare: " : "";
        expect(`fatal: ${prefix}${refusal?.message}\n`).toBe(native.stderr);
        // nothing written, and the hook heard nothing (refused before `preparing`)
        expect(await refs.get(name).then((r) => r?.name)).toBe(
          name === "refs/heads/master" ? name : undefined,
        );
        expect(twins.ourHookLog).toEqual([]);
        expect(twins.theirHookLog()).toEqual([]);
        expect(twins.listing(twins.ours)).toBe(twins.listing(twins.theirs));
      });
    }

    it("a tree written through a symbolic HEAD", async () => {
      // is_branch counts HEAD: 2.5x refuses the name asked, 2.43 the branch written
      const twins = new RefTwins(root, git, "files");
      const { A } = twins.objects();
      const tree = twins.g(twins.base, ["mktree"], "").trim();
      twins.writeGitFile("refs/heads/master", `${A}\n`);
      twins.split();
      const native = twins.run(twins.theirs, ["update-ref", "HEAD", tree]);
      const refusal = await verifyRefTargets(
        await twins.oursObjects(),
        [{ name: "HEAD", new: tree }],
        { compatibility: git.compatibility, resolveWritten: written(await twins.oursRefs()) },
      );
      expect(native.status).toBe(128);
      expect(`fatal: update_ref failed for ref 'HEAD': ${refusal?.message}\n`).toBe(native.stderr);
    });
  });
}

/** The native git's version, as our fetch's compatibility */
const compatibility: "2.43" | "2.56" = (() => {
  const m = /git version (\d+)\.(\d+)/.exec(gitOut("/", "/", ["--version"]));
  return m && (Number(m[1]) > 2 || Number(m[2]) >= 50) ? "2.56" : "2.43";
})();

describe("fetch refuses a non-commit for a branch (ref_transaction_update)", () => {
  /** `src` with a commit, an annotated tag v1 (a lightweight tag tt of its tree); two empty twins. */
  function setup(treeTag: boolean): { n: string; o: string } {
    const g = (cwd: string, ...args: string[]) => gitOut(root, cwd, args);
    const src = join(root, "src");
    g(root, "init", "-q", "-b", "master", "src");
    // (a tree with a file: git 2.43 and ours take the empty tree for present, 2.5x does not)
    writeFileSync(join(src, "f"), "f\n");
    g(src, "add", "f");
    g(src, "commit", "-q", "-m", "a");
    g(src, "tag", "-a", "-m", "t", "v1");
    // (only where fetched by name: ours does not follow a tag of a tree, statewalker/webrun-vcs#682)
    if (treeTag) g(src, "tag", "tt", g(src, "rev-parse", "HEAD^{tree}").trim());
    const n = join(root, "n");
    const o = join(root, "o");
    for (const dir of [n, o]) {
      mkdirSync(dir);
      g(dir, "init", "-q", "-b", "master");
    }
    return { n, o };
  }

  async function ourFetch(
    dir: string,
    refspecs: string[],
    configure: (f: FetchCommand) => FetchCommand = (f) => f,
  ) {
    // (rooted above both repositories, so `../src` is in reach)
    const git: Git = await openOurs(
      root,
      createNodeGitHostEnvironment({ env: testEnv(root) }),
      undefined,
      dir.slice(root.length + 1),
    );
    try {
      const result = await configure(
        git
          .fetch()
          .setRemote("../src")
          .setCompatibility(compatibility)
          .setRefSpecs(...refspecs),
      ).call();
      const status = result.exitCode ?? (fetchSucceeded(result) ? 0 : 1);
      return { status, stderr: fetchOutputText(result) };
    } catch (error) {
      if (!(error instanceof GitApiError)) throw error;
      return { status: error.exitCode, stderr: `${error.message}\n` };
    }
  }

  const refs = (dir: string) => gitOut(root, dir, ["for-each-ref"]);

  const cases: [string, string[], string[]][] = [
    ["an annotated tag and a branch", ["refs/tags/v1:refs/heads/x", "master:refs/heads/m"], []],
    ["a tree", ["refs/tags/tt:refs/heads/y"], []],
    ["a tree to a remote-tracking ref (no branch)", ["refs/tags/tt:refs/remotes/o/y"], []],
    [
      "--dry-run (nothing queued, nothing checked)",
      ["refs/tags/v1:refs/heads/x", "master:refs/heads/m"],
      ["--dry-run"],
    ],
    ["--atomic", ["refs/tags/v1:refs/heads/x2", "master:refs/heads/m2"], ["--atomic"]],
  ];
  for (const [label, refspecs, flags] of cases) {
    it(label, async () => {
      const { n, o } = setup(refspecs.some((r) => r.startsWith("refs/tags/tt")));
      const native = gitRun(root, n, ["fetch", ...flags, "../src", ...refspecs]);
      const ours = await ourFetch(o, refspecs, (f) =>
        flags.includes("--atomic")
          ? f.setAtomic(true)
          : flags.includes("--dry-run")
            ? f.setDryRun(true)
            : f,
      );
      expect(ours).toEqual({ status: native.status, stderr: native.stderr });
      expect(refs(o)).toBe(refs(n));
    });
  }
});

describe("remote rename writes unverified (REF_SKIP_OID_VERIFICATION)", () => {
  // git 2.43's rename_one_ref checked the value and died halfway (config renamed, the ref
  // deleted and not written back: lost); ours renames unverified as 2.5x does, a deliberate
  // divergence from 2.43 that keeps the ref
  it.skipIf(compatibility === "2.43")(
    "a remote-tracking ref naming a missing object is renamed",
    async () => {
      const g = (cwd: string, ...args: string[]) => gitOut(root, cwd, args);
      const twins = ["n", "o"].map((name) => join(root, name));
      for (const dir of twins) {
        mkdirSync(dir);
        g(dir, "init", "-q", "-b", "master");
        g(dir, "remote", "add", "origin", "../nowhere");
        mkdirSync(join(dir, ".git/refs/remotes/origin"), { recursive: true });
        writeFileSync(join(dir, ".git/refs/remotes/origin/x"), `${BAD}\n`);
      }
      const [n, o] = twins as [string, string];
      const native = gitRun(root, n, ["remote", "rename", "origin", "up"]);
      expect(native.status, native.stderr).toBe(0);
      const ours = await openOurs(
        root,
        createNodeGitHostEnvironment({ env: testEnv(root) }),
        undefined,
        "o",
      );
      await ours.remoteRename().setOldName("origin").setNewName("up").call();
      const refs = (dir: string) =>
        gitRun(root, dir, ["for-each-ref", "--format=%(refname) %(objectname)"]).stdout;
      expect(refs(o)).toBe(refs(n));
      expect(refs(o)).toContain(`refs/remotes/up/x ${BAD}`);
    },
  );
});

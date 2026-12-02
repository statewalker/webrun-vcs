/**
 * Tag auto-follow of trees and blobs against native git (statewalker/webrun-vcs#682): fetch.c
 * `find_non_local_tags` keeps a lightweight tag whose object is here (`has_object`, never a
 * lazy fetch) or being fetched, before the fetch and again after it for `backfill_tags`. So a
 * tag of a tree or a blob the fetch brought in is written too, and listed in FETCH_HEAD after
 * the refs the refspecs took. git 2.43 counts the empty tree as present (its cached object),
 * 2.5x does not: a tag of the empty tree is "here before the fetch" under 2.43 only.
 *
 * Each case builds a source repository and two empty (or partial) clones, runs native
 * `git fetch` in one and our `FetchCommand` in the other, and compares the refs, FETCH_HEAD,
 * the display lines and the exit status.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeGitHostEnvironment } from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { FetchCommand, Git } from "../src/index.js";
import { openOurs } from "./merge-native-helpers.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { gitOut, gitRun, putFile, testEnv } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

let root: string;
let counter = 0;
const git = (cwd: string, ...args: string[]) => gitOut(root, cwd, args);

/** The native git's version, as our compatibility */
const compatibility: "2.43" | "2.56" = (() => {
  if (!nativeGitAvailable()) return "2.56";
  const m = /git version (\d+)\.(\d+)/.exec(gitOut("/", "/", ["--version"]));
  return m && (Number(m[1]) > 2 || Number(m[2]) >= 50) ? "2.56" : "2.43";
})();

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

async function ours(name: string): Promise<Git> {
  return openOurs(root, createNodeGitHostEnvironment({ env: testEnv(root) }), undefined, name);
}

const refs = (dir: string) =>
  git(join(root, dir), "for-each-ref", "--format=%(refname) %(objectname) %(objecttype)");

const fetchHead = (dir: string) => readFileSync(join(root, dir, ".git/FETCH_HEAD"), "utf8");

const displayOf = (text: string) =>
  text.split("\n").filter((l) => l !== "" && !/^(remote: |Unpacking|Receiving|Resolving)/.test(l));

/**
 * `src`: one commit, lightweight tags of its tree (`tt`) and blob (`bb`), an annotated tag of
 * a subtree (`at`); `srce`: an empty root commit (so the empty tree is stored), a commit over
 * it, tags of its tree (`tt`) and of the empty tree (`et`)
 */
function setupSources(): void {
  const src = join(root, "src");
  mkdirSync(src);
  git(src, "init", "-q", "-b", "master");
  git(src, "config", "uploadpack.allowFilter", "true");
  putFile(src, "f", "x\n");
  putFile(src, "d/g", "y\n");
  git(src, "add", "f", "d/g");
  git(src, "commit", "-qm", "one");
  git(src, "tag", "tt", git(src, "rev-parse", "HEAD^{tree}").trim());
  git(src, "tag", "bb", git(src, "rev-parse", "HEAD:f").trim());
  // an annotated tag of a tree: followed through its peeled object
  git(src, "tag", "-a", "-m", "subtree", "at", git(src, "rev-parse", "HEAD:d").trim());

  const srce = join(root, "srce");
  mkdirSync(srce);
  git(srce, "init", "-q", "-b", "master");
  git(srce, "commit", "-q", "--allow-empty", "-m", "empty");
  putFile(srce, "f", "x\n");
  git(srce, "add", "f");
  git(srce, "commit", "-qm", "one");
  git(srce, "tag", "tt", git(srce, "rev-parse", "HEAD^{tree}").trim());
  git(srce, "tag", "et", EMPTY_TREE);

  // `srcu`: as `srce` without the empty root commit, so the empty tree is never stored
  // (upload-pack packs it from git's cached object: statewalker/webrun-vcs#719)
  const srcu = join(root, "srcu");
  mkdirSync(srcu);
  git(srcu, "init", "-q", "-b", "master");
  putFile(srcu, "f", "x\n");
  git(srcu, "add", "f");
  git(srcu, "commit", "-qm", "one");
  git(srcu, "tag", "et", EMPTY_TREE);
}

/** Two empty repositories (native, ours) */
function emptyTwins(): [string, string] {
  const names: [string, string] = [`n${counter}`, `o${counter}`];
  counter++;
  for (const name of names) git(root, "init", "-q", name);
  return names;
}

async function expectFetchTwins(
  [n, o]: [string, string],
  args: string[],
  configure: (fetch: FetchCommand) => FetchCommand,
): Promise<void> {
  const native = gitRun(root, join(root, n), ["fetch", ...args]);
  const result = await configure((await ours(o)).fetch().setCompatibility(compatibility)).call();
  expect(refs(o), `refs after fetch ${args.join(" ")}`).toBe(refs(n));
  expect(fetchHead(o), "FETCH_HEAD").toBe(fetchHead(n));
  expect(result.display ?? []).toEqual(displayOf(native.stderr));
  expect((result.errors?.length ?? 0) > 0).toBe(native.status !== 0);
}

describeGit("git fetch follows tags of trees and blobs: as native git", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "fetch-follow-tags-"));
    setupSources();
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  // the issue's transcript: the tree and blob come with the commit, their tags after it; the
  // empty tree's tag only where it counts as here (2.43)
  it("follows the tags of a fetched tree and blob (backfill_tags' find_non_local_tags)", async () => {
    const pair = emptyTwins();
    await expectFetchTwins(pair, ["../src", "master:refs/heads/m"], (f) =>
      f.setRemote("../src").setRefSpecs("master:refs/heads/m"),
    );
    expect(refs(pair[0])).toContain("refs/tags/tt ");
    expect(refs(pair[0])).toContain("refs/tags/bb ");
    expect(refs(pair[0])).toContain("refs/tags/at ");
  });

  // 2.43: `et` is a tag of an object here before the fetch (listed first, its object wanted);
  // 2.5x: only once a fetched commit brought the empty tree, else not at all
  it("follows a tag of the empty tree as each version counts it present", async () => {
    const fetched = emptyTwins();
    await expectFetchTwins(fetched, ["../srce", "master:refs/heads/m"], (f) =>
      f.setRemote("../srce").setRefSpecs("master:refs/heads/m"),
    );
    expect(refs(fetched[0])).toContain("refs/tags/et ");
    const notFetched = emptyTwins();
    await expectFetchTwins(notFetched, ["../srce", "refs/tags/tt:refs/tags/tt"], (f) =>
      f.setRemote("../srce").setRefSpecs("refs/tags/tt:refs/tags/tt"),
    );
    expect(refs(notFetched[0]).includes("refs/tags/et ")).toBe(compatibility === "2.43");
  });

  // the same where the source never stored the empty tree: our in-process upload-pack (the
  // local transport) serves 2.43's want of it from the cached object, as native's does
  it("follows a tag of the empty tree the source does not store (#719)", async () => {
    const srcu = join(root, "srcu");
    const loose = join(srcu, ".git/objects", EMPTY_TREE.slice(0, 2), EMPTY_TREE.slice(2));
    expect(existsSync(loose)).toBe(false);
    const fetched = emptyTwins();
    await expectFetchTwins(fetched, ["../srcu", "master:refs/heads/m"], (f) =>
      f.setRemote("../srcu").setRefSpecs("master:refs/heads/m"),
    );
    expect(refs(fetched[0]).includes("refs/tags/et ")).toBe(compatibility === "2.43");
    expect(existsSync(loose)).toBe(false);
  });

  // a blob:none clone has the tree, not the blob: `tt` is followed, `bb` is not and nothing is
  // fetched lazily for it (find_non_local_tags asks has_object without fetching)
  it("does not follow a tag whose object stays absent in a partial clone", async () => {
    const names: [string, string] = [`n${counter}`, `o${counter}`];
    counter++;
    for (const name of names) {
      git(
        root,
        "clone",
        "-q",
        "--no-local",
        "--no-checkout",
        "--no-tags",
        "--filter=blob:none",
        "src",
        name,
      );
      git(join(root, name), "config", "--unset", "remote.origin.tagOpt");
    }
    await expectFetchTwins(names, ["origin"], (f) => f.setRemote("origin"));
    const blob = git(join(root, "src"), "rev-parse", "bb").trim();
    for (const name of names) {
      const r = gitRun(root, join(root, name), ["cat-file", "-e", blob], {
        GIT_NO_LAZY_FETCH: "1",
      });
      expect(r.status, `${name} has no ${blob}`).not.toBe(0);
    }
    expect(refs(names[0])).toContain("refs/tags/tt ");
    expect(refs(names[0])).not.toContain("refs/tags/bb ");
  });
});

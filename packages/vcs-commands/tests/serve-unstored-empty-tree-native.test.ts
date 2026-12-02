/**
 * upload-pack serves the empty tree it does not store, as native upload-pack does
 * (statewalker/webrun-vcs#719, #763): pack-objects reads the empty tree `4b825dc…` from git's
 * cached objects (2.43's `find_cached_object` in object-file.c, master's
 * `odb/source-inmemory.c`), so a want of it (a 2.43 client asks for a remote tag of it, its
 * `find_non_local_tags` counting the empty tree as present) and a commit naming it
 * (`git commit-tree 4b825dc…` writes no tree) are packed with a zero-length tree entry.
 *
 * Raw exchanges go to native `git daemon --inetd` and to our git:// server (the JGit
 * UploadPackTest harness, `jgit-upload-pack-native-support.ts`); native clients fetch and
 * clone from both; our client fetches from native `git daemon` and from ours. In every source
 * the empty tree's loose object is removed, and checked absent after.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultTransports } from "@statewalker/vcs-transport";
import { createNodeGitHostEnvironment } from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  EMPTY_TREE,
  type NativeBuilder,
  startTwins,
  type Twins,
} from "./jgit-upload-pack-native-support.js";
import { openOurs } from "./merge-native-helpers.js";
import { daemonOpener, gitAsync, openTcpSocket } from "./native-connect-support.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { nativeCompatibility } from "./plumbing-native-support.js";
import { gitOut, gitRun, testEnv } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

const F = "0000";
const D = "0001";
const EMPTY_TREE_FILE = `.git/objects/${EMPTY_TREE.slice(0, 2)}/${EMPTY_TREE.slice(2)}`;

describeGit("upload-pack serves the unstored empty tree: as native git", () => {
  let root: string;
  let t: Twins;
  let n = 0;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "serve-empty-tree-"));
    t = await startTwins(root);
  });

  afterAll(async () => {
    await t?.close();
    await removeTempDir(root);
  }, CLEANUP_TIMEOUT);

  /** A served repository that does not store the empty tree (the builder wrote it). */
  function repo(): NativeBuilder {
    const r = t.repo(`server-${n++}`);
    rmSync(join(r.dir, EMPTY_TREE_FILE));
    return r;
  }

  const stored = (r: NativeBuilder) => existsSync(join(r.dir, EMPTY_TREE_FILE));

  /** Sends one request to both servers and expects the same answer; returns native's. */
  async function twin(r: NativeBuilder, version: 0 | 2, lines: string[]): Promise<string[]> {
    const answers = await t.exchange(r, version, lines);
    expect(answers.ours).toEqual(answers.native);
    // serving never stores it
    expect(stored(r)).toBe(false);
    return answers.native;
  }

  const fetch = (...args: string[]) => ["command=fetch\n", D, ...args.map(nl), F];
  const nl = (line: string) =>
    line === F || line === D || line.endsWith("\n") ? line : `${line}\n`;

  /** `#763`'s repository: one commit of the empty tree, no tree object written. */
  function emptyTreeCommit(): { r: NativeBuilder; commit: string } {
    const r = repo();
    const commit = r.commit({ message: "x" });
    r.update("master", commit);
    return { r, commit };
  }

  /** `#719`'s repository: a commit of one file and a lightweight tag `et` of the empty tree. */
  function emptyTreeTag(): NativeBuilder {
    const r = repo();
    const commit = r.commit({ tree: r.tree(["f", r.blob("x\n")]) });
    r.update("master", commit);
    r.update("refs/tags/et", EMPTY_TREE);
    return r;
  }

  // #763's reproduction: a 2-object pack, the commit and the empty tree
  it("packs a commit naming the unstored empty tree (v2 want + done)", async () => {
    const { r, commit } = emptyTreeCommit();
    const native = await twin(r, 2, fetch(`want ${commit}`, "done"));
    expect(native).toContain("pack: 2 objects");
    expect(native).toContain(`object ${EMPTY_TREE}`);
  });

  it("packs a commit naming the unstored empty tree (v0 want + done)", async () => {
    const { r, commit } = emptyTreeCommit();
    const native = await twin(r, 0, [`want ${commit} side-band-64k ofs-delta\n`, F, "done\n"]);
    expect(native).toContain(`object ${EMPTY_TREE}`);
  });

  for (const filter of ["tree:0", "blob:none"]) {
    it(`packs a commit naming the unstored empty tree under filter ${filter}`, async () => {
      const { r, commit } = emptyTreeCommit();
      r.config("uploadpack.allowFilter", "true");
      await twin(r, 2, fetch(`want ${commit}`, `filter ${filter}`, "done"));
    });
  }

  // #719: a direct want of the empty tree is served (pack of one empty tree), not refused as
  // "not our ref": v2 serves any object, v0 the advertised tag's
  it("serves a v2 want of the unstored empty tree", async () => {
    const r = emptyTreeTag();
    const native = await twin(r, 2, fetch(`want ${EMPTY_TREE}`, "done"));
    expect(native).toContain("pack: 1 objects");
    expect(native).toContain(`object ${EMPTY_TREE}`);
  });

  it("serves a v0 want of the unstored empty tree an advertised tag names", async () => {
    const r = emptyTreeTag();
    const native = await twin(r, 0, [`want ${EMPTY_TREE} side-band-64k ofs-delta\n`, F, "done\n"]);
    expect(native).toContain(`object ${EMPTY_TREE}`);
  });

  /** Refs, FETCH_HEAD and stderr with the remote's URL as `<url>`. */
  function fetchState(dir: string, url: string, stderr: string) {
    const fetchHead = join(dir, ".git/FETCH_HEAD");
    return {
      refs: gitOut(root, dir, ["for-each-ref", "--format=%(refname) %(objectname) %(objecttype)"]),
      fetchHead: existsSync(fetchHead)
        ? readFileSync(fetchHead, "utf8").replaceAll(url, "<url>")
        : "",
      stderr: stderr.replaceAll(url, "<url>"),
    };
  }

  // #719's transcript: a native client (2.43 asks for `et`'s object, 2.5x does not follow it)
  // fetches from native upload-pack and from ours
  for (const version of [0, 2]) {
    it(`a native client fetches with a tag of the unstored empty tree (protocol v${version})`, async () => {
      const r = emptyTreeTag();
      const results = [];
      for (const url of [r.dir, t.url(r)]) {
        const dst = join(root, `dst-${n++}`);
        gitOut(root, root, ["init", "-q", dst]);
        const run = await gitAsync(root, dst, [
          "-c",
          `protocol.version=${version}`,
          "fetch",
          url,
          "master:refs/heads/m",
        ]);
        expect(run.status, run.stderr).toBe(0);
        results.push(fetchState(dst, url, run.stderr));
      }
      expect(results[1]).toEqual(results[0]);
      if (nativeCompatibility() === "2.43") expect(results[0]?.refs).toContain("refs/tags/et ");
      expect(stored(r)).toBe(false);
    });
  }

  // #763 over v0: a native clone of our server, fsck clean, as a clone of native's
  it("a native clone of a commit naming the unstored empty tree is fsck clean", async () => {
    const { r } = emptyTreeCommit();
    const results = [];
    for (const url of [`file://${r.dir}`, t.url(r)]) {
      const dst = join(root, `clone-${n++}`);
      const run = await gitAsync(root, root, ["-c", "protocol.version=0", "clone", "-q", url, dst]);
      expect(run.status, run.stderr).toBe(0);
      const fsck = gitRun(root, dst, ["fsck", "--strict"]);
      expect(fsck.status, fsck.stderr).toBe(0);
      results.push(gitOut(root, dst, ["rev-list", "--objects", "--all"]));
    }
    expect(results[1]).toEqual(results[0]);
    expect(results[0]).toContain(EMPTY_TREE);
  });

  // our client under the native version's compatibility, from native `git daemon` and ours
  it("our client fetches with a tag of the unstored empty tree from native and ours", async () => {
    const r = emptyTreeTag();
    const results = [];
    for (const via of ["native", "ours"] as const) {
      const name = `dst-${n++}`;
      const dst = join(root, name);
      gitOut(root, root, ["init", "-q", dst]);
      const git = await openOurs(
        root,
        createNodeGitHostEnvironment({ env: testEnv(root) }),
        undefined,
        name,
      );
      const url = t.url(r);
      const transports = createDefaultTransports({
        openSocket: via === "native" ? daemonOpener(root, t.srv, [], false) : openTcpSocket,
      });
      const result = await git
        .fetch()
        .setCompatibility(nativeCompatibility())
        .setRemote(url)
        .setRefSpecs("master:refs/heads/m")
        .setTransports(transports)
        .call();
      expect(result.errors ?? []).toEqual([]);
      results.push({
        ...fetchState(dst, url, ""),
        display: (result.display ?? []).map((l) => l.replaceAll(url, "<url>")),
      });
    }
    expect(results[1]).toEqual(results[0]);
    if (nativeCompatibility() === "2.43") expect(results[0]?.refs).toContain("refs/tags/et ");
    expect(stored(r)).toBe(false);
  });
});

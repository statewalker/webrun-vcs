/**
 * JGit's `UploadPackTest`, re-ported as native twins (statewalker/webrun-vcs#713): each case's
 * server repository is built with native git (JGit's `TestRepository` inputs through git's
 * plumbing, `NativeBuilder`), the same raw request (v0, v1 or v2) goes to native
 * `git daemon --inetd` and to our git:// server (`servedRepositoryOf`), and the two answers are
 * compared after normalization (agent values, progress text, packs as the objects they hold).
 * Native git decides every expected result; JGit's expectations are not used.
 *
 * JGit's server-side knobs become git's configuration: `RequestPolicy` is
 * `uploadpack.allow{Tip,Reachable,Any}SHA1InWant` (which only v0/v1 read: v2 serves any object),
 * `RefFilter` rejecting every ref is `uploadpack.hideRefs=refs`, `assumeShallow` is the client's
 * `shallow` line, bitmaps are `git repack -adb`. Client-side `Transport.fetch` cases send the
 * request the fetch makes.
 *
 * Not portable (JGit API with no git counterpart, nothing on the wire to compare):
 * - `testRequestValidatorRequiresAdvertisedRefs`: JGit's `RequestValidator` interface default.
 * - `testNegotiationTip`, `testNegotiationTipWithLongerHistoryThanMaxHaves`,
 *   `testNegotiationTipDoesNotDoFullClone`: JGit's client `FetchConfig(useNegotiationTip,
 *   maxHaves)` with a pre-upload hook counting haves; git's `--negotiation-tip` is twinned in
 *   `fetch-negotiators-native.test.ts` (t5510's negotiation-tip cases).
 * Cases asserting JGit's statistics, hooks or getters (`getPeerUserAgent`, `getClientSID`,
 * `PackStatistics`, ref-call counts, custom `RequestValidator`s) twin the exchange they make:
 * what git sends back for that request is compared, the internal counter itself is not.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type NativeBuilder, startTwins, type Twins } from "./jgit-upload-pack-native-support.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

const F = "0000";
const D = "0001";
const COMMON = "abcdefghijklmnopqrstuvwxyz";

describeGit("JGit UploadPackTest, against native upload-pack", () => {
  let root: string;
  let t: Twins;
  let n = 0;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "jgit-upload-pack-"));
    t = await startTwins(root);
  });

  afterAll(async () => {
    await t?.close();
    await removeTempDir(root);
  }, CLEANUP_TIMEOUT);

  const repo = () => t.repo(`server-${n++}`);

  /** Sends one request to both servers and expects the same answer; returns native's. */
  async function twin(
    r: NativeBuilder,
    version: 0 | 1 | 2,
    lines: string[],
    options: { sectionOrder?: boolean } = {},
  ): Promise<string[]> {
    const answers = await t.exchange(r, version, lines);
    const native = options.sectionOrder ? masterSectionOrder(answers.native) : answers.native;
    expect(answers.ours).toEqual(native);
    return native;
  }

  /**
   * Released upload-pack (2.43 to 2.56) writes `wanted-refs` before `shallow-info`, git master
   * and ours the other way round (a deliberate divergence: CLAUDE.md's "v2 shallow-info and
   * wanted-refs order", statewalker/webrun-vcs#571): native's sections in master's order.
   */
  function masterSectionOrder(lines: string[]): string[] {
    const w = lines.indexOf("wanted-refs");
    const s = lines.indexOf("shallow-info");
    if (w < 0 || s < 0 || s < w) return lines;
    const wantedEnd = lines.indexOf("0001", w);
    const shallowEnd = lines.indexOf("0001", s);
    return [
      ...lines.slice(0, w),
      ...lines.slice(s, shallowEnd + 1),
      ...lines.slice(w, wantedEnd + 1),
      ...lines.slice(shallowEnd + 1),
    ];
  }

  /** The v2 `command=fetch` request of `args`. */
  const fetch = (...args: string[]) => ["command=fetch\n", D, ...args.map(nl), F];
  const nl = (line: string) =>
    line === F || line === D || line.endsWith("\n") ? line : `${line}\n`;

  /** JGit's `remote.blob(commonInBlob + "a")` parent and its `+ "b"` child. */
  function parentChild(r: NativeBuilder, common = COMMON) {
    const parent = r.commit({ tree: r.tree(["foo", r.blob(`${common}a`)]) });
    const child = r.commit({ tree: r.tree(["foo", r.blob(`${common}b`)]), parents: [parent] });
    r.update("branch1", child);
    return { parent, child };
  }

  /** The two-blob tree of JGit's filter cases (`1` = "foobar", `2` = "fooba"). */
  function twoBlobs(r: NativeBuilder) {
    const blob1 = r.blob("foobar");
    const blob2 = r.blob("fooba");
    const tree = r.tree(["1", blob1], ["2", blob2]);
    const commit = r.commit({ tree });
    r.update("master", commit);
    return { blob1, blob2, tree, commit };
  }

  /** JGit's foo/bar parent-child pairs on branch1 and branch2. */
  function fooBar(r: NativeBuilder) {
    const fooParent = r.commit({ message: "x" });
    const fooChild = r.commit({ message: "x", parents: [fooParent] });
    const barParent = r.commit({ message: "y" });
    const barChild = r.commit({ message: "y", parents: [barParent] });
    r.update("branch1", fooChild);
    r.update("branch2", barChild);
    return { fooParent, fooChild, barParent, barChild };
  }

  // ---- client fetches with a filter (Transport.fetch with setFilterSpec) ----

  it("JGit UploadPackTest#testFetchParentOfShallowCommit", async () => {
    const r = repo();
    const commit0 = r.commit({ message: "0" });
    const commit1 = r.commit({ message: "1", parents: [commit0] });
    const tip = r.commit({ message: "2", parents: [commit1] });
    r.update("master", tip);
    r.config("uploadpack.allowReachableSHA1InWant", "true");
    for (const version of [0, 2] as const) {
      const lines =
        version === 0
          ? [`want ${commit0} side-band-64k ofs-delta\n`, `shallow ${commit1}\n`, F, "done\n"]
          : fetch(`want ${commit0}`, `shallow ${commit1}`, "ofs-delta", "done");
      const native = await twin(r, version, lines);
      expect(native).toContain(`object ${commit0}`);
    }
  });

  it("JGit UploadPackTest#testFetchWithBlobZeroFilter", async () => {
    const r = repo();
    const { commit, tree } = twoBlobs(r);
    r.config("uploadpack.allowFilter", "true");
    const native = await twin(
      r,
      2,
      fetch(`want ${commit}`, "filter blob:limit=0", "ofs-delta", "done"),
    );
    expect(native).toContain(`object ${tree}`);
    await twin(r, 0, [
      `want ${commit} side-band-64k ofs-delta filter\n`,
      "filter blob:limit=0\n",
      F,
      "done\n",
    ]);
  });

  it("JGit UploadPackTest#testFetchExplicitBlobWithFilter", async () => {
    const r = repo();
    const { commit, blob1 } = twoBlobs(r);
    // git refuses a blob on a branch (JGit's refs/heads/a_blob): a tag names it
    r.update("refs/tags/a_blob", blob1);
    r.config("uploadpack.allowFilter", "true");
    await twin(
      r,
      2,
      fetch(`want ${commit}`, `want ${blob1}`, "filter blob:limit=0", "ofs-delta", "done"),
    );
    await twin(r, 0, [
      `want ${commit} side-band-64k ofs-delta filter\n`,
      `want ${blob1}\n`,
      "filter blob:limit=0\n",
      F,
      "done\n",
    ]);
  });

  it("JGit UploadPackTest#testFetchWithBlobLimitFilter", async () => {
    const r = repo();
    const { commit } = twoBlobs(r);
    r.config("uploadpack.allowFilter", "true");
    await twin(r, 2, fetch(`want ${commit}`, "filter blob:limit=5", "ofs-delta", "done"));
  });

  it("JGit UploadPackTest#testFetchExplicitBlobWithFilterAndBitmaps", async () => {
    const r = repo();
    const { commit, blob1 } = twoBlobs(r);
    // git refuses a blob on a branch (JGit's refs/heads/a_blob): a tag names it
    r.update("refs/tags/a_blob", blob1);
    r.config("uploadpack.allowFilter", "true");
    r.git(["repack", "-adbq"]);
    await twin(
      r,
      2,
      fetch(`want ${commit}`, `want ${blob1}`, "filter blob:limit=0", "ofs-delta", "done"),
    );
  });

  it("JGit UploadPackTest#testFetchWithBlobLimitFilterAndBitmaps", async () => {
    const r = repo();
    const { commit } = twoBlobs(r);
    r.config("uploadpack.allowFilter", "true");
    r.git(["repack", "-adbq"]);
    await twin(r, 2, fetch(`want ${commit}`, "filter blob:limit=5", "ofs-delta", "done"));
  });

  it("JGit UploadPackTest#testFetchWithTreeZeroFilter", async () => {
    const r = repo();
    const { commit } = twoBlobs(r);
    r.config("uploadpack.allowFilter", "true");
    await twin(r, 2, fetch(`want ${commit}`, "filter tree:0", "ofs-delta", "done"));
  });

  it("JGit UploadPackTest#testFetchWithNonSupportingServer", async () => {
    const r = repo();
    const commit = r.commit({ tree: r.tree(["1", r.blob("foo")]) });
    r.update("master", commit);
    r.config("uploadpack.allowFilter", "false");
    // no `filter` capability is advertised, and a filter sent anyway is refused
    const caps = await twin(r, 2, [F]);
    expect(caps.find((l) => l.startsWith("fetch="))).not.toMatch(/filter/);
    await twin(r, 2, fetch(`want ${commit}`, "filter blob:limit=0", "done"));
  });

  // ---- capabilities ----

  it("JGit UploadPackTest#testV2Capabilities", async () => {
    const r = repo();
    const native = await twin(r, 2, [F]);
    expect(native[0]).toBe("version 2");
  });

  for (const [method, key] of [
    ["testV0CapabilitiesAllowAnySha1InWant", "allowAnySHA1InWant"],
    ["testV0CapabilitiesAllowReachableSha1InWant", "allowReachableSHA1InWant"],
    ["testV0CapabilitiesAllowTipSha1InWant", "allowTipSHA1InWant"],
  ] as const) {
    it(`JGit UploadPackTest#${method}`, async () => {
      const r = repo();
      r.update("master", r.commit({ message: "x" }));
      r.config(`uploadpack.${key}`, "true");
      await twin(r, 0, [F]);
    });
  }

  it("JGit UploadPackTest#testV2CapabilitiesAllowFilter", async () => {
    const r = repo();
    r.config("uploadpack.allowFilter", "true");
    await twin(r, 2, [F]);
    r.config("uploadpack.allowFilter", "false");
    await twin(r, 2, [F]);
  });

  it("JGit UploadPackTest#testV2CapabilitiesRefInWant", async () => {
    const r = repo();
    r.config("uploadpack.allowRefInWant", "true");
    await twin(r, 2, [F]);
  });

  it("JGit UploadPackTest#testV2CapabilitiesRefInWantNotAdvertisedIfUnallowed", async () => {
    const r = repo();
    r.config("uploadpack.allowRefInWant", "false");
    await twin(r, 2, [F]);
  });

  it("JGit UploadPackTest#testV2CapabilitiesAdvertiseSidebandAll", async () => {
    const r = repo();
    r.config("uploadpack.allowSidebandAll", "true");
    r.config("uploadpack.advertiseSidebandAll", "true");
    await twin(r, 2, [F]);
    r.config("uploadpack.advertiseSidebandAll", "false");
    await twin(r, 2, [F]);
  });

  it("JGit UploadPackTest#testV2CapabilitiesRefInWantNotAdvertisedIfAdvertisingForbidden", async () => {
    const r = repo();
    r.config("uploadpack.allowRefInWant", "true");
    r.config("uploadpack.advertiseRefInWant", "false");
    await twin(r, 2, [F]);
  });

  it("JGit UploadPackTest#testV2EmptyRequest", async () => {
    await twin(repo(), 2, [F]);
  });

  // ---- ls-refs ----

  /** JGit's ls-refs repository: master, HEAD at it, an annotated tag. */
  function lsRefsRepo() {
    const r = repo();
    const tip = r.commit({ message: "message" });
    r.update("master", tip);
    r.git(["symbolic-ref", "HEAD", "refs/heads/master"]);
    r.update("refs/tags/tag", r.tag("tag", tip));
    return r;
  }

  it("JGit UploadPackTest#testV2LsRefs", async () => {
    await twin(lsRefsRepo(), 2, ["command=ls-refs\n", F]);
  });

  it("JGit UploadPackTest#testV2LsRefsSymrefs", async () => {
    await twin(lsRefsRepo(), 2, ["command=ls-refs\n", D, "symrefs", F]);
  });

  it("JGit UploadPackTest#testV2LsRefsPeel", async () => {
    await twin(lsRefsRepo(), 2, ["command=ls-refs\n", D, "peel", F]);
  });

  it("JGit UploadPackTest#testV2LsRefsMultipleCommands", async () => {
    await twin(lsRefsRepo(), 2, [
      "command=ls-refs\n",
      D,
      "symrefs",
      "peel",
      F,
      "command=ls-refs\n",
      D,
      F,
    ]);
  });

  it("JGit UploadPackTest#testV2LsRefsRefPrefix", async () => {
    const r = repo();
    const tip = r.commit({ message: "message" });
    for (const b of ["master", "other", "yetAnother"]) r.update(b, tip);
    await twin(r, 2, [
      "command=ls-refs\n",
      D,
      "ref-prefix refs/heads/maste",
      "ref-prefix refs/heads/other",
      F,
    ]);
  });

  it("JGit UploadPackTest#testV2LsRefsRefPrefixNoSlash", async () => {
    const r = repo();
    const tip = r.commit({ message: "message" });
    for (const b of ["master", "other"]) r.update(b, tip);
    await twin(r, 2, ["command=ls-refs\n", D, "ref-prefix refs/heads/maste", "ref-prefix r", F]);
  });

  it("JGit UploadPackTest#testV2LsRefsUnrecognizedArgument", async () => {
    await twin(lsRefsRepo(), 2, ["command=ls-refs\n", D, "invalid-argument\n", F]);
  });

  it("JGit UploadPackTest#testV2LsRefsServerOptions", async () => {
    await twin(lsRefsRepo(), 2, [
      "command=ls-refs\n",
      "server-option=one\n",
      "server-option=two\n",
      D,
      F,
    ]);
  });

  // ---- fetch: request policies (v2 serves any object) ----

  it("JGit UploadPackTest#testV2FetchRequestPolicyAdvertised", async () => {
    const r = repo();
    const advertized = r.commit({ message: "x" });
    const unadvertized = r.commit({ message: "y" });
    r.update("branch1", advertized);
    await twin(r, 2, fetch(`want ${advertized}`));
    await twin(r, 2, fetch(`want ${unadvertized}`));
    // v0 refuses what is not advertised
    await twin(r, 0, [`want ${unadvertized} side-band-64k\n`, F, "done\n"]);
  });

  it("JGit UploadPackTest#testV2FetchRequestPolicyReachableCommit", async () => {
    const r = repo();
    const reachable = r.commit({ message: "x" });
    const advertized = r.commit({ message: "x", parents: [reachable] });
    const unreachable = r.commit({ message: "y" });
    r.update("branch1", advertized);
    r.config("uploadpack.allowReachableSHA1InWant", "true");
    await twin(r, 2, fetch(`want ${reachable}`));
    await twin(r, 2, fetch(`want ${unreachable}`));
    await twin(r, 0, [`want ${reachable} side-band-64k\n`, F, "done\n"]);
    await twin(r, 0, [`want ${unreachable} side-band-64k\n`, F, "done\n"]);
  });

  it("JGit UploadPackTest#testV2FetchRequestPolicyTip", async () => {
    const r = repo();
    const parentOfTip = r.commit({ message: "x" });
    const tip = r.commit({ message: "y", parents: [parentOfTip] });
    r.update("secret", tip);
    r.config("uploadpack.allowTipSHA1InWant", "true");
    r.config("uploadpack.hideRefs", "refs");
    await twin(r, 2, fetch(`want ${tip}`));
    await twin(r, 2, fetch(`want ${parentOfTip}`));
    await twin(r, 0, [`want ${tip} side-band-64k\n`, F, "done\n"]);
    await twin(r, 0, [`want ${parentOfTip} side-band-64k\n`, F, "done\n"]);
  });

  it("JGit UploadPackTest#testV2FetchRequestPolicyReachableCommitTip", async () => {
    const r = repo();
    const parentOfTip = r.commit({ message: "x" });
    const tip = r.commit({ message: "y", parents: [parentOfTip] });
    const unreachable = r.commit({ message: "y" });
    r.update("secret", tip);
    r.config("uploadpack.allowTipSHA1InWant", "true");
    r.config("uploadpack.allowReachableSHA1InWant", "true");
    r.config("uploadpack.hideRefs", "refs");
    await twin(r, 2, fetch(`want ${parentOfTip}`));
    await twin(r, 2, fetch(`want ${unreachable}`));
    await twin(r, 0, [`want ${parentOfTip} side-band-64k\n`, F, "done\n"]);
    await twin(r, 0, [`want ${unreachable} side-band-64k\n`, F, "done\n"]);
  });

  it("JGit UploadPackTest#testV2FetchRequestPolicyAny", async () => {
    const r = repo();
    const unreachable = r.commit({ message: "y" });
    r.config("uploadpack.allowAnySHA1InWant", "true");
    await twin(r, 2, fetch(`want ${unreachable}`));
    await twin(r, 0, [`want ${unreachable} side-band-64k\n`, F, "done\n"]);
  });

  // ---- fetch: negotiation ----

  it("JGit UploadPackTest#testV2FetchServerDoesNotStopNegotiation", async () => {
    const r = repo();
    const { fooParent, fooChild, barChild } = fooBar(r);
    await twin(r, 2, fetch(`want ${fooChild}`, `want ${barChild}`, `have ${fooParent}`));
  });

  it("JGit UploadPackTest#testV2FetchServerStopsNegotiation", async () => {
    const r = repo();
    const { fooParent, fooChild, barParent, barChild } = fooBar(r);
    await twin(
      r,
      2,
      fetch(`want ${fooChild}`, `want ${barChild}`, `have ${fooParent}`, `have ${barParent}`),
    );
  });

  it("JGit UploadPackTest#testV2FetchClientStopsNegotiation", async () => {
    const r = repo();
    const { fooParent, fooChild, barChild } = fooBar(r);
    await twin(r, 2, fetch(`want ${fooChild}`, `want ${barChild}`, `have ${fooParent}`, "done"));
  });

  /** JGit's client with the server's parent and a child of its own. */
  function localParentChild() {
    const c = t.client("local");
    const localParent = c.commit({ tree: c.tree(["foo", c.blob(`${COMMON}a`)]) });
    const localChild = c.commit({
      tree: c.tree(["foo", c.blob(`${COMMON}b`)]),
      parents: [localParent],
    });
    return { localParent, localChild };
  }

  it("JGit UploadPackTest#testV2FetchWithoutWaitForDoneReceivesPackfile", async () => {
    const r = repo();
    const parent = r.commit({ tree: r.tree(["foo", r.blob(`${COMMON}a`)]) });
    r.update("branch1", parent);
    const { localParent, localChild } = localParentChild();
    expect(localParent).toBe(parent);
    await twin(r, 2, fetch(`have ${localParent}`, `have ${localChild}`));
  });

  it("JGit UploadPackTest#testV2FetchWithWaitForDoneOnlyDoesNegotiation", async () => {
    const r = repo();
    const parent = r.commit({ tree: r.tree(["foo", r.blob(`${COMMON}a`)]) });
    r.update("branch1", parent);
    const { localParent, localChild } = localParentChild();
    await twin(r, 2, fetch("wait-for-done", `have ${localParent}`, `have ${localChild}`));
  });

  it("JGit UploadPackTest#testV2FetchWithWaitForDoneOnlyDoesNegotiationAndNothingToAck", async () => {
    const r = repo();
    const { localParent, localChild } = localParentChild();
    await twin(r, 2, fetch("wait-for-done", `have ${localParent}`, `have ${localChild}`));
  });

  it("JGit UploadPackTest#testV2FetchServerStopsNegotiationForRefWithoutParents", async () => {
    const r = repo();
    const fooCommit = r.commit({ message: "x" });
    const barCommit = r.commit({ message: "y" });
    r.update("refs/changes/01/1/1", fooCommit);
    r.update("refs/changes/02/2/1", barCommit);
    await twin(r, 2, fetch(`want ${fooCommit}`, `have ${barCommit}`));
  });

  it("JGit UploadPackTest#testV2FetchServerDoesNotStopNegotiationWhenOneRefWithoutParentAndOtherWithParents", async () => {
    const r = repo();
    const fooCommit = r.commit({ message: "x" });
    const barParent = r.commit({ message: "y" });
    const barChild = r.commit({ message: "y", parents: [barParent] });
    const fooBarParent = r.commit({ message: "z" });
    const fooBarChild = r.commit({ message: "y", parents: [fooBarParent] });
    r.update("refs/changes/01/1/1", fooCommit);
    r.update("refs/changes/02/2/1", barChild);
    r.update("refs/changes/03/3/1", fooBarChild);
    await twin(
      r,
      2,
      fetch(`want ${fooCommit}`, `want ${barChild}`, `want ${fooBarChild}`, `have ${fooBarParent}`),
    );
  });

  // ---- fetch: pack options ----

  it("JGit UploadPackTest#testV2FetchThinPack", async () => {
    const r = repo();
    const { parent, child } = parentChild(r);
    const native = await twin(r, 2, fetch(`want ${child}`, `have ${parent}`, "thin-pack", "done"));
    expect(native.some((l) => l.startsWith("pack: "))).toBe(true);
  });

  it("JGit UploadPackTest#testV2FetchNoProgress", async () => {
    const r = repo();
    const commit = r.commit({ message: "x" });
    r.update("branch1", commit);
    const loud = await t.exchange(r, 2, fetch(`want ${commit}`, "done"));
    expect(loud.ours).toEqual(loud.native);
    expect(loud.nativeProgress).toBe(true);
    // our v2 upload-pack sends no progress yet (statewalker/webrun-vcs#764)
    const quiet = await t.exchange(r, 2, fetch(`want ${commit}`, "no-progress", "done"));
    expect(quiet.ours).toEqual(quiet.native);
    expect([quiet.nativeProgress, quiet.oursProgress]).toEqual([false, false]);
  });

  it("JGit UploadPackTest#testV2FetchIncludeTag", async () => {
    const r = repo();
    const commit = r.commit({ message: "x" });
    const tag = r.tag("tag", commit);
    r.update("branch1", commit);
    r.update("refs/tags/tag", tag);
    expect(await twin(r, 2, fetch(`want ${commit}`, "done"))).not.toContain(`object ${tag}`);
    expect(await twin(r, 2, fetch(`want ${commit}`, "include-tag", "done"))).toContain(
      `object ${tag}`,
    );
  });

  it("JGit UploadPackTest#testUploadNewBytes", async () => {
    const r = repo();
    const { child } = parentChild(r, "abcdefghijklmnopqrstuvwx");
    await twin(r, 2, fetch(`want ${child}`, "ofs-delta", "done"));
  });

  it("JGit UploadPackTest#testUploadRedundantBytes", async () => {
    const r = repo();
    const { child } = parentChild(r);
    await twin(r, 2, fetch(`want ${child}`, "ofs-delta", "done"));
  });

  it("JGit UploadPackTest#testV2FetchOfsDelta", async () => {
    const r = repo();
    const { child } = parentChild(r);
    await twin(r, 2, fetch(`want ${child}`, "done"));
    await twin(r, 2, fetch(`want ${child}`, "ofs-delta", "done"));
  });

  // ---- fetch: shallow ----

  it("JGit UploadPackTest#testV2FetchShallow", async () => {
    const r = repo();
    const commonParent = r.commit({ message: "parent" });
    const fooChild = r.commit({ message: "x", parents: [commonParent] });
    const barChild = r.commit({ message: "y", parents: [commonParent] });
    r.update("branch1", barChild);
    await twin(r, 2, fetch(`want ${barChild}`, `have ${fooChild}`, "done"));
    await twin(r, 2, fetch(`want ${barChild}`, `have ${fooChild}`, `shallow ${fooChild}`, "done"));
  });

  it("JGit UploadPackTest#testV2FetchDeepenAndDone", async () => {
    const r = repo();
    const parent = r.commit({ message: "parent" });
    const child = r.commit({ message: "x", parents: [parent] });
    r.update("branch1", child);
    await twin(r, 2, fetch(`want ${child}`, "deepen 1", "done"));
    await twin(r, 2, fetch(`want ${child}`, "done"));
  });

  it("JGit UploadPackTest#testV2FetchDeepenWithoutDone", async () => {
    const r = repo();
    const parent = r.commit({ message: "parent" });
    const child = r.commit({ message: "x", parents: [parent] });
    r.update("branch1", child);
    await twin(r, 2, fetch(`want ${child}`, "deepen 1"));
  });

  it("JGit UploadPackTest#testV2FetchShallowSince", async () => {
    const r = repo();
    const beyondBoundary = r.commit({ time: 1510000 });
    const boundary = r.commit({ parents: [beyondBoundary], time: 1520000 });
    const tooOld = r.commit({ time: 1500000 });
    const merge = r.commit({ parents: [boundary, tooOld], time: 1530000 });
    r.update("branch1", merge);
    await twin(
      r,
      2,
      fetch(
        `shallow ${boundary}`,
        "deepen-since 1510000",
        `want ${merge}`,
        `have ${boundary}`,
        "done",
      ),
    );
  });

  it("JGit UploadPackTest#testV2FetchShallowSince_excludedParentWithMultipleChildren", async () => {
    const r = repo();
    const base = r.commit({ time: 1500000 });
    const child1 = r.commit({ parents: [base], time: 1510000 });
    const child2 = r.commit({ parents: [base], time: 1520000 });
    r.update("branch1", child1);
    r.update("branch2", child2);
    await twin(r, 2, fetch("deepen-since 1510000", `want ${child1}`, `want ${child2}`, "done"));
  });

  it("JGit UploadPackTest#testV2FetchShallowSince_noCommitsSelected", async () => {
    const r = repo();
    const tooOld = r.commit({ time: 1500000 });
    r.update("branch1", tooOld);
    await twin(r, 2, fetch("deepen-since 1510000", `want ${tooOld}`, "done"));
  });

  it("JGit UploadPackTest#testV2FetchDeepenNot", async () => {
    const r = repo();
    const one = r.commit({ message: "one" });
    const two = r.commit({ message: "two", parents: [one] });
    const three = r.commit({ message: "three", parents: [two] });
    const side = r.commit({ message: "side", parents: [one] });
    const merge = r.commit({ message: "merge", parents: [three, side] });
    r.update("branch1", merge);
    r.update("side", side);
    await twin(
      r,
      2,
      fetch(`shallow ${three}`, "deepen-not side", `want ${merge}`, `have ${three}`, "done"),
    );
  });

  it("JGit UploadPackTest#testV2FetchDeepenNot_excludeDescendantOfWant", async () => {
    const r = repo();
    const one = r.commit({ message: "one" });
    const two = r.commit({ message: "two", parents: [one] });
    const three = r.commit({ message: "three", parents: [two] });
    const four = r.commit({ message: "four", parents: [three] });
    r.update("two", two);
    r.update("four", four);
    await twin(r, 2, fetch("deepen-not four", `want ${two}`, "done"));
  });

  it("JGit UploadPackTest#testV2FetchDeepenNot_supportAnnotatedTags", async () => {
    const r = repo();
    const one = r.commit({ message: "one" });
    const two = r.commit({ message: "two", parents: [one] });
    const three = r.commit({ message: "three", parents: [two] });
    const four = r.commit({ message: "four", parents: [three] });
    r.update("refs/tags/twotag", r.tag("twotag", two));
    r.update("four", four);
    await twin(r, 2, fetch("deepen-not twotag", `want ${four}`, "done"));
  });

  it("JGit UploadPackTest#testV2FetchDeepenNot_excludedParentWithMultipleChildren", async () => {
    const r = repo();
    const base = r.commit({ time: 1500000 });
    const child1 = r.commit({ parents: [base], time: 1510000 });
    const child2 = r.commit({ parents: [base], time: 1520000 });
    r.update("base", base);
    r.update("branch1", child1);
    r.update("branch2", child2);
    await twin(r, 2, fetch("deepen-not base", `want ${child1}`, `want ${child2}`, "done"));
  });

  it("JGit UploadPackTest#testV2FetchUnrecognizedArgument", async () => {
    await twin(repo(), 2, fetch("invalid-argument"));
  });

  it("JGit UploadPackTest#testV2FetchServerOptions", async () => {
    await twin(repo(), 2, ["command=fetch\n", "server-option=one\n", "server-option=two\n", D, F]);
  });

  // ---- fetch: filters ----

  it("JGit UploadPackTest#testV2FetchFilter", async () => {
    const r = repo();
    const { commit } = twoBlobs(r);
    r.config("uploadpack.allowFilter", "true");
    await twin(r, 2, fetch(`want ${commit}`, "filter blob:limit=5", "done"));
  });

  /** JGit's DeepTreePreparator: `1` ("lo") and `2/1` ("hi"). */
  function deepTree(r: NativeBuilder) {
    const blobLowDepth = r.blob("lo");
    const blobHighDepth = r.blob("hi");
    const subtree = r.tree(["1", blobHighDepth]);
    const rootTree = r.tree(["1", blobLowDepth], ["2", subtree, "tree"]);
    const commit = r.commit({ tree: rootTree });
    r.update("master", commit);
    return { blobLowDepth, blobHighDepth, subtree, rootTree, commit };
  }

  /** JGit's RepeatedSubtreePreparator: `a/x/b/foo` and `x/b/foo`. */
  function repeatedSubtree(r: NativeBuilder) {
    const foo = r.blob("foo");
    const subtree3 = r.tree(["foo", foo]);
    const subtree2 = r.tree(["b", subtree3, "tree"]);
    const subtree1 = r.tree(["x", subtree2, "tree"]);
    const rootTree = r.tree(["a", subtree1, "tree"], ["x", subtree2, "tree"]);
    const commit = r.commit({ tree: rootTree });
    r.update("master", commit);
    return { foo, subtree3, commit };
  }

  /** JGit's RepeatedSubtreeAtSameLevelPreparator. */
  function repeatedSubtreeAtSameLevel(r: NativeBuilder) {
    const foo = r.blob("foo");
    const subtree1 = r.tree(["foo", foo]);
    const subtree2 = r.tree(["b", subtree1, "tree"]);
    const subtree3 = r.tree(["x", subtree2, "tree"]);
    const baz = r.blob("baz");
    const subtree4 = r.tree(["baz", baz]);
    const subtree5 = r.tree(["c", subtree4, "tree"]);
    const subtree6 = r.tree(["u", subtree5, "tree"]);
    const subtree7 = r.tree(["v", subtree5, "tree"]);
    const rootTree = r.tree(
      ["a", subtree3, "tree"],
      ["b", subtree6, "tree"],
      ["y", subtree3, "tree"],
      ["z", subtree7, "tree"],
    );
    const commit = r.commit({ tree: rootTree });
    r.update("master", commit);
    return { foo, baz, commit };
  }

  /** JGit's uploadV2WithTreeDepthFilter (with `RequestPolicy.ANY`). */
  function treeDepth(r: NativeBuilder, depth: number, ...wants: string[]) {
    r.config("uploadpack.allowFilter", "true");
    r.config("uploadpack.allowAnySHA1InWant", "true");
    return twin(r, 2, fetch(...wants.map((w) => `want ${w}`), `filter tree:${depth}`, "done"));
  }

  it("JGit UploadPackTest#testV2FetchFilterTreeDepth0", async () => {
    const r = repo();
    await treeDepth(r, 0, deepTree(r).commit);
  });

  it("JGit UploadPackTest#testV2FetchFilterTreeDepth1_serverHasBitmap", async () => {
    const r = repo();
    const { commit } = deepTree(r);
    r.git(["repack", "-adbq"]);
    await treeDepth(r, 1, commit);
  });

  it("JGit UploadPackTest#testV2FetchFilterTreeDepth2", async () => {
    const r = repo();
    await treeDepth(r, 2, deepTree(r).commit);
  });

  it("JGit UploadPackTest#testV2FetchFilterTreeDepth_iterateOverTreeAtTwoLevels", async () => {
    const r = repo();
    await treeDepth(r, 4, repeatedSubtree(r).commit);
  });

  it("JGit UploadPackTest#testV2FetchFilterTreeDepth_repeatTreeAtSameLevelIncludeFile", async () => {
    const r = repo();
    await treeDepth(r, 5, repeatedSubtreeAtSameLevel(r).commit);
  });

  it("JGit UploadPackTest#testV2FetchFilterTreeDepth_repeatTreeAtSameLevelExcludeFile", async () => {
    const r = repo();
    await treeDepth(r, 4, repeatedSubtreeAtSameLevel(r).commit);
  });

  it("JGit UploadPackTest#testWantFilteredObject", async () => {
    const r = repo();
    const { foo, subtree3, commit } = repeatedSubtree(r);
    await treeDepth(r, 3, commit, foo);
    await treeDepth(r, 2, commit, subtree3);
  });

  // ---- fetch: arguments the server does not allow ----

  for (const [method, line] of [
    ["testV2FetchFilterWhenNotAllowed", "filter blob:limit=5"],
    ["testV2FetchWantRefIfNotAllowed", "want-ref refs/heads/one"],
    ["testV2FetchSidebandAllIfNotAllowed", "sideband-all"],
  ] as const) {
    it(`JGit UploadPackTest#${method}`, async () => {
      const r = repo();
      const commit = r.commit({ message: "0" });
      r.update("master", commit);
      await twin(r, 2, fetch(`want ${commit}`, line, "done"));
    });
  }

  // ---- fetch: want-ref ----

  /** JGit's one/two/three branches with `uploadpack.allowRefInWant`. */
  function oneTwoThree(r: NativeBuilder) {
    const one = r.commit({ message: "1" });
    const two = r.commit({ message: "2" });
    const three = r.commit({ message: "3" });
    r.update("one", one);
    r.update("two", two);
    r.update("three", three);
    r.config("uploadpack.allowRefInWant", "true");
    return { one, two, three };
  }

  it("JGit UploadPackTest#testV2FetchWantRef", async () => {
    const r = repo();
    oneTwoThree(r);
    await twin(r, 2, fetch("want-ref refs/heads/one", "want-ref refs/heads/two", "done"));
  });

  it("JGit UploadPackTest#testV2FetchBadWantRef", async () => {
    const r = repo();
    r.update("one", r.commit({ message: "1" }));
    r.config("uploadpack.allowRefInWant", "true");
    await twin(
      r,
      2,
      fetch("want-ref refs/heads/one", "want-ref refs/heads/nonExistentRef", "done"),
    );
  });

  it("JGit UploadPackTest#testV2FetchMixedWantRef", async () => {
    const r = repo();
    const { two } = oneTwoThree(r);
    await twin(r, 2, fetch("want-ref refs/heads/one", `want ${two}`, "done"));
  });

  it("JGit UploadPackTest#testV2FetchWantRefWeAlreadyHave", async () => {
    const r = repo();
    const one = r.commit({ message: "1" });
    r.update("one", one);
    r.config("uploadpack.allowRefInWant", "true");
    await twin(r, 2, [
      "command=fetch\n",
      D,
      "want-ref refs/heads/one\n",
      `have ${one}`,
      "done\n",
      F,
    ]);
  });

  it("JGit UploadPackTest#testV2FetchWantRefAndDeepen", async () => {
    const r = repo();
    const parent = r.commit({ message: "parent" });
    const child = r.commit({ message: "x", parents: [parent] });
    r.update("branch1", child);
    r.config("uploadpack.allowRefInWant", "true");
    await twin(r, 2, fetch("want-ref refs/heads/branch1", "deepen 1", "done"), {
      sectionOrder: true,
    });
  });

  it("JGit UploadPackTest#testV2FetchMissingShallow", async () => {
    const r = repo();
    const one = r.commit({ message: "1" });
    const two = r.commit({ message: "2", parents: [one] });
    const three = r.commit({ message: "3", parents: [two] });
    r.update("three", three);
    r.config("uploadpack.allowRefInWant", "true");
    await twin(
      r,
      2,
      [
        "command=fetch\n",
        D,
        "want-ref refs/heads/three\n",
        "deepen 3",
        "shallow 0123012301230123012301230123012301230123",
        `shallow ${two}\n`,
        "done\n",
        F,
      ],
      { sectionOrder: true },
    );
  });

  // ---- fetch: sideband-all, packfile-uris ----

  it("JGit UploadPackTest#testV2FetchSidebandAllNoPackfile", async () => {
    const r = repo();
    const { fooParent, fooChild, barChild } = fooBar(r);
    r.config("uploadpack.allowSidebandAll", "true");
    await twin(
      r,
      2,
      fetch("sideband-all", `want ${fooChild}`, `want ${barChild}`, `have ${fooParent}`),
    );
  });

  it("JGit UploadPackTest#testV2FetchSidebandAllPackfile", async () => {
    const r = repo();
    const commit = r.commit({ message: "x" });
    r.update("master", commit);
    r.config("uploadpack.allowSidebandAll", "true");
    await twin(r, 2, fetch(`want ${commit}`, "sideband-all", "done"));
  });

  it("JGit UploadPackTest#testV2FetchPackfileUris", async () => {
    // JGit's CachedPackUriProvider offloads a whole cached pack; git offloads only the blobs
    // `uploadpack.blobPackfileUri` names (packfile-uris-native.test.ts): without one, git does
    // not take a `packfile-uris` argument
    const r = repo();
    const commit = r.commit({ message: "x" });
    r.update("master", commit);
    r.git(["repack", "-adbq"]);
    const commit2 = r.commit({ message: "x", parents: [commit] });
    r.update("master", commit2);
    r.config("uploadpack.allowSidebandAll", "true");
    await twin(r, 2, fetch(`want ${commit2}`, "sideband-all", "packfile-uris https", "done"));
  });

  // ---- the client's agent and session id ----

  it("JGit UploadPackTest#testGetPeerAgentProtocolV0", async () => {
    const r = repo();
    const one = r.commit({ message: "1" });
    r.update("one", one);
    await twin(r, 0, [
      `want ${one} agent=JGit-test/1.2.3\n`,
      F,
      "have 11cedf1b796d44207da702f7d420684022fc0f09\n",
      "done\n",
    ]);
  });

  it("JGit UploadPackTest#testGetSessionIDValueProtocolV0", async () => {
    const r = repo();
    const one = r.commit({ message: "1" });
    r.update("one", one);
    r.config("transfer.advertiseSID", "true");
    await twin(r, 0, [
      `want ${one} agent=JGit-test/1.2.3 session-id=client-session-id\n`,
      F,
      "have 11cedf1b796d44207da702f7d420684022fc0f09\n",
      "done\n",
    ]);
  });

  it("JGit UploadPackTest#testGetPeerAgentProtocolV2", async () => {
    const r = repo();
    const one = r.commit({ message: "1" });
    r.update("one", one);
    await twin(r, 2, [
      "command=fetch\n",
      "agent=JGit-test/1.2.4\n",
      D,
      `want ${one}\n`,
      "have 11cedf1b796d44207da702f7d420684022fc0f09\n",
      "done\n",
      F,
    ]);
  });

  it("JGit UploadPackTest#testGetSessionIDValueProtocolV2", async () => {
    const r = repo();
    const one = r.commit({ message: "1" });
    r.update("one", one);
    r.config("transfer.advertiseSID", "true");
    await twin(r, 2, [
      "command=fetch\n",
      "agent=JGit-test/1.2.4\n",
      "session-id=client-session-id\n",
      D,
      `want ${one}\n`,
      "have 11cedf1b796d44207da702f7d420684022fc0f09\n",
      "done\n",
      F,
    ]);
  });

  // ---- tag chains (v0 include-tag) ----

  it("JGit UploadPackTest#testSingleBranchCloneTagChain", async () => {
    const r = repo();
    const blob0 = r.blob("Initial content of first file");
    const blob1 = r.blob("Second file content");
    const commit0 = r.commit({ tree: r.tree(["prvni.txt", blob0]) });
    const commit1 = r.commit({ tree: r.tree(["druhy.txt", blob1]), parents: [commit0] });
    r.update("master", commit1);
    const heavyTag1 = r.tag("commitTagRing", commit0);
    const heavyTag2 = r.tag("middleTagRing", heavyTag1);
    r.update("refs/tags/refTagRing", heavyTag2);
    const native = await twin(r, 0, [
      `want ${commit1} multi_ack_detailed include-tag thin-pack ofs-delta agent=tempo/pflaska\n`,
      F,
      "done\n",
    ]);
    expect(native).toContain(`object ${heavyTag1}`);
  });

  it("JGit UploadPackTest#testSingleBranchShallowCloneTagChainWithReflessTag", async () => {
    const r = repo();
    const one = r.commit({ message: "1" });
    r.update("master", one);
    const tag1 = r.tag("t1", one);
    r.update("refs/tags/t1", tag1);
    const tag2 = r.tag("t2", tag1);
    const tag3 = r.tag("t3", tag2);
    r.update("refs/tags/t3", tag3);
    await twin(r, 0, [`want ${one} include-tag\n`, "deepen 1\n", F, "done\n"]);
  });

  // ---- what JGit counts (ref reads, advertised and not-advertised wants) ----

  it("JGit UploadPackTest#testSafeToClearRefsInFetchV0", async () => {
    const r = repo();
    const one = r.commit({ message: "1" });
    r.update("one", one);
    await twin(r, 0, [`want ${one} side-band-64k ofs-delta\n`, F, "done\n"]);
  });

  it("JGit UploadPackTest#testSafeToClearRefsInFetchV2", async () => {
    const r = repo();
    oneTwoThree(r);
    await twin(r, 2, fetch("want-ref refs/heads/one", "want-ref refs/heads/two", "done"));
  });

  it("JGit UploadPackTest#testUseWantedRefsAsAdvertisedSetV2_onlyWantedRefs", async () => {
    const r = repo();
    oneTwoThree(r);
    await twin(r, 2, fetch("want-ref refs/heads/one", "want-ref refs/heads/two", "done"));
  });

  it("JGit UploadPackTest#testUseWantedRefsAsAdvertisedSetV2_withWantId", async () => {
    const r = repo();
    const { one } = oneTwoThree(r);
    await twin(r, 2, fetch("want-ref refs/heads/one", `want ${one}`, "done"));
  });

  it("JGit UploadPackTest#testNotAdvertisedWantsV1Fetch", async () => {
    const r = repo();
    const { parent, child } = parentChild(r);
    await twin(r, 1, [`want ${child}\n`, F, `have ${parent}\n`, "done\n", F]);
  });

  it("JGit UploadPackTest#testNotAdvertisedWantsV1FetchRequestPolicyReachableCommit", async () => {
    const r = repo();
    const { parent } = parentChild(r);
    r.config("uploadpack.allowReachableSHA1InWant", "true");
    await twin(r, 1, [`want ${parent}\n`, F, "done\n", F]);
  });

  it("JGit UploadPackTest#testNotAdvertisedWantsV2FetchThinPack", async () => {
    const r = repo();
    const { parent, child } = parentChild(r);
    await twin(r, 2, fetch(`want ${child}`, `have ${parent}`, "thin-pack", "done"));
  });

  it("JGit UploadPackTest#testNotAdvertisedWantsV2FetchRequestPolicyReachableCommit", async () => {
    const r = repo();
    const { parent } = parentChild(r);
    r.config("uploadpack.allowReachableSHA1InWant", "true");
    await twin(r, 2, fetch(`want ${parent}`, "thin-pack", "done"));
  });

  // ---- request policies from the configuration (v0 wants of each kind) ----

  /** A tip hidden from the advertisement, its parent, and a commit nothing reaches. */
  function policyRepo(...settings: string[]) {
    const r = repo();
    const parent = r.commit({ message: "x" });
    const tip = r.commit({ message: "y", parents: [parent] });
    const unreachable = r.commit({ message: "z" });
    r.update("master", r.commit({ message: "w" }));
    r.update("secret", tip);
    r.config("uploadpack.hideRefs", "refs/heads/secret");
    for (const key of settings) r.config(`uploadpack.${key}`, "true");
    return { r, parent, tip, unreachable };
  }

  for (const [method, settings] of [
    ["testAllowAnySha1InWantConfig", ["allowAnySHA1InWant"]],
    ["testAllowReachableSha1InWantConfig", ["allowReachableSHA1InWant"]],
    ["testAllowTipSha1InWantConfig", ["allowTipSHA1InWant"]],
    ["testAllowReachableTipSha1InWantConfig", ["allowReachableSHA1InWant", "allowTipSHA1InWant"]],
  ] as const) {
    it(`JGit UploadPackTest#${method}`, async () => {
      const { r, parent, tip, unreachable } = policyRepo(...settings);
      for (const want of [tip, parent, unreachable]) {
        await twin(r, 0, [`want ${want} side-band-64k\n`, F, "done\n"]);
      }
    });
  }

  // ---- object-info ----

  it("JGit UploadPackTest#testObjectInfo", async () => {
    const r = repo();
    const { blob1, blob2 } = twoBlobs(r);
    r.config("transfer.advertiseObjectInfo", "true");
    await twin(r, 2, ["command=object-info\n", D, "size", `oid ${blob1}`, `oid ${blob2}`, F]);
  });

  it("JGit UploadPackTest#testObjectInfo_invalidOid", async () => {
    const r = repo();
    r.config("transfer.advertiseObjectInfo", "true");
    await twin(r, 2, ["command=object-info\n", "size", "oid invalid", F]);
  });

  // ---- custom request validators: the requests they see ----

  it("JGit UploadPackTest#testV2FetchCustomValidatorSkippingAdvertisedRefs", async () => {
    const r = repo();
    const commit = r.commit({ message: "y" });
    r.update("master", commit);
    await twin(r, 2, fetch(`want ${commit}`, "done"));
  });

  it("JGit UploadPackTest#testV2FetchCustomValidatorRequiringAdvertisedRefs", async () => {
    const r = repo();
    r.update("master", r.commit({ message: "y" }));
    const unadvertised = r.commit({ message: "z" });
    await twin(r, 2, fetch(`want ${unadvertised}`, "done"));
  });
});

/**
 * The example apps print API summaries (apps/examples/05-history-operations step 01,
 * apps/examples/07-staging-checkout steps 03 and 07, statewalker/webrun-vcs#779). This file runs
 * exactly the calls they print, so a renamed or removed method breaks it rather than leaving
 * the examples to name an API that no longer exists.
 */

import { describe, expect, it } from "vitest";

import { ResetMode } from "../src/index.js";
import { createCommit, createInitializedGit, toArray } from "./test-helper.js";

describe("API names printed by the example apps", () => {
  it("log: add(commit), setMaxCount, addPath", async () => {
    const { git, workingCopy } = await createInitializedGit();
    const first = await createCommit(workingCopy, "add a", { "a.txt": "a" });
    const second = await createCommit(workingCopy, "add b", { "b.txt": "b" });

    const fromFirst = await toArray(await git.log().add(first).setMaxCount(5).call());
    expect(fromFirst.map((c) => c.message.trim())).toEqual(["add a", expect.any(String)]);
    expect(fromFirst).toHaveLength(2);

    const touchingA = await toArray(await git.log().add(second).addPath("a.txt").call());
    expect(touchingA.map((c) => c.message.trim())).toEqual(["add a"]);
  });

  it("clean: setDryRun, setCleanDirectories, setForceNestedRepositories", async () => {
    const { git } = await createInitializedGit();
    const result = await git
      .clean()
      .setDryRun(true)
      .setCleanDirectories(true)
      .setForceNestedRepositories(true)
      .call();
    expect(result.dryRun).toBe(true);
    const removing = await git.clean().setDryRun(false).call();
    expect(removing.dryRun).toBe(false);
  });

  it("reset: setRef, setMode(ResetMode.SOFT / HARD), addPath", async () => {
    const { git, workingCopy, initialCommitId } = await createInitializedGit();
    const next = await createCommit(workingCopy, "add a", { "a.txt": "a" });

    await git.reset().setRef("HEAD~1").setMode(ResetMode.SOFT).call();
    expect((await workingCopy.history.refs.resolve("HEAD"))?.objectId).toBe(initialCommitId);

    await git.reset().setRef(next).setMode(ResetMode.HARD).call();
    expect((await workingCopy.history.refs.resolve("HEAD"))?.objectId).toBe(next);

    await git.reset().setRef(initialCommitId).call();
    await git.reset().addPath("a.txt").call();
  });
});

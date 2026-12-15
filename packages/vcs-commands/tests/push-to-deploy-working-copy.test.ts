/**
 * `pushToDeployWorkingCopy`: receive-pack.c's `push_to_deploy` for one working copy, the
 * `receive.denyCurrentBranch=updateInstead` worktree update a server holding a working copy
 * (no linked worktrees: a browser window, `Git.init()` over a FilesApi) hands to
 * `ReceivePackConfig.updateWorktree` (statewalker/webrun-vcs#921). Portable: an in-memory
 * FilesApi only.
 */

import { createInMemoryFilesApi, type FilesApi } from "@statewalker/vcs-core";
import { describe, expect, it } from "vitest";
import { Git, pushToDeployWorkingCopy, ResetMode } from "../src/index.js";

const decoder = new TextDecoder();

async function read(files: FilesApi, path: string): Promise<string | undefined> {
  if ((await files.stats(path))?.kind !== "file") return undefined;
  let text = "";
  for await (const chunk of files.read(path)) text += decoder.decode(chunk, { stream: true });
  return text + decoder.decode();
}

async function write(files: FilesApi, path: string, content: string): Promise<void> {
  await files.write(path, [new TextEncoder().encode(content)]);
}

/** A working copy at `old` (a.txt = 1), its repository also holding `next` (a.txt = 2, b.txt). */
async function fixture() {
  const files = createInMemoryFilesApi();
  const init = await Git.init()
    .setFilesApi(files)
    .setGitDir(".git")
    .setInitialBranch("main")
    .setWorktree(true)
    .call();
  const git = init.git;
  await write(files, "a.txt", "1\n");
  await git.add().addFilepattern("a.txt").call();
  const old = (await git.commit().setMessage("old").call()).id;
  await write(files, "a.txt", "2\n");
  await write(files, "b.txt", "new\n");
  await git.add().addFilepattern(".").call();
  const next = (await git.commit().setMessage("next").call()).id;
  // back to `old`, as a peer's push of `next` would find it
  await git.reset().setRef(old).setMode(ResetMode.HARD).call();
  return { files, git, workingCopy: init.workingCopy, old, next };
}

describe("pushToDeployWorkingCopy", () => {
  it("brings a clean worktree and its index to the pushed commit", async () => {
    const { files, git, workingCopy, next } = await fixture();
    expect(await read(files, "b.txt")).toBeUndefined();

    expect(await pushToDeployWorkingCopy(workingCopy, next)).toBeUndefined();

    expect(await read(files, "a.txt")).toBe("2\n");
    expect(await read(files, "b.txt")).toBe("new\n");
    // the ref is receive-pack's to move; once it names `next`, nothing reads as changed
    await workingCopy.history.refs.set("refs/heads/main", next);
    const status = await git.status().call();
    expect(status.isClean()).toBe(true);
  });

  it("refuses a worktree with unstaged changes, as git does, and leaves it alone", async () => {
    const { files, workingCopy, next } = await fixture();
    await write(files, "a.txt", "edited\n");

    expect(await pushToDeployWorkingCopy(workingCopy, next)).toBe(
      "Working directory has unstaged changes",
    );
    expect(await read(files, "a.txt")).toBe("edited\n");
    expect(await read(files, "b.txt")).toBeUndefined();
  });

  it("refuses a worktree with staged changes", async () => {
    const { files, git, workingCopy, next } = await fixture();
    await write(files, "c.txt", "staged\n");
    await git.add().addFilepattern("c.txt").call();

    expect(await pushToDeployWorkingCopy(workingCopy, next)).toBe(
      "Working directory has staged changes",
    );
    expect(await read(files, "b.txt")).toBeUndefined();
  });

  it("checks out the first commit pushed into an unborn branch", async () => {
    const files = createInMemoryFilesApi();
    const target = await Git.init()
      .setFilesApi(files)
      .setGitDir(".git")
      .setInitialBranch("main")
      .setWorktree(true)
      .call();
    // the pushed commit's objects, as receive-pack stores them before the update
    const blob = await target.repository.blobs.store([new TextEncoder().encode("2\n")]);
    const tree = await target.repository.trees.store([{ mode: 0o100644, name: "a.txt", id: blob }]);
    const commit = await target.repository.commits.store({
      tree,
      parents: [],
      author: { name: "A", email: "a@example.com", timestamp: 1700000000, tzOffset: "+0000" },
      committer: { name: "A", email: "a@example.com", timestamp: 1700000000, tzOffset: "+0000" },
      message: "first\n",
    });
    expect(await pushToDeployWorkingCopy(target.workingCopy, commit)).toBeUndefined();
    expect(await read(files, "a.txt")).toBe("2\n");
  });
});

/**
 * The metadata commands over two clones and a bare metadata remote, all in one in-memory
 * FilesApi (no Node APIs): edits, push, pull, and concurrent edits converging as the
 * reference CLI's push loop (push.rs, materialize.rs) makes them converge.
 */
import { Git } from "@statewalker/vcs-commands";
import { createInMemoryFilesApi } from "@statewalker/vcs-core";
import { describe, expect, it } from "vitest";

import { gitMeta, MetaCommandError, type MetaCommands } from "../src/commands/index.js";
import { metaRefNames, resolveMetaRef } from "../src/index.js";

async function setup() {
  const files = createInMemoryFilesApi();
  await Git.init().setFilesApi(files).setDirectory("remote.git").setBare(true).call();
  const clone = async (dir: string, email: string, start: number) => {
    const { git } = await Git.init().setFilesApi(files).setDirectory(dir).setWorktree(true).call();
    let clock = start;
    const meta = gitMeta(git, { who: { name: dir, email }, now: () => (clock += 1000) });
    await meta.remoteAdd("../remote.git");
    return { git, meta };
  };
  return {
    files,
    a: await clone("a", "a@example.com", 1_700_000_000_000),
    b: await clone("b", "b@example.com", 1_700_000_500_000),
  };
}

async function getAll(meta: MetaCommands, target: string) {
  return Object.fromEntries((await meta.get(target)).map((e) => [e.key, e.value]));
}

describe("MetaCommands", () => {
  it("edits the local ref, one commit per change", async () => {
    const { a } = await setup();
    await a.meta.set("project", "owner", "alice");
    await a.meta.listPush("project", "notes", ["one", "two"]);
    await a.meta.setAdd("project", "labels", "x");
    await a.meta.setAdd("project", "labels", "y");
    await a.meta.setRm("project", "labels", "x");
    expect(await a.meta.rm("project", "missing")).toBe(false);
    expect(await getAll(a.meta, "project")).toEqual({
      owner: "alice",
      notes: ["one", "two"],
      labels: ["y"],
    });
    const history = a.git.history;
    if (!history) throw new Error("no history");
    const tip = await resolveMetaRef(history, metaRefNames().local);
    const commit = await history.commits.load(tip as string);
    expect(commit?.message).toBe("git-meta: serialize (1 changes)\n\nM\tproject\tlabels");
    expect(commit?.author.email).toBe("a@example.com");
  });

  it("resolves commit targets given as revisions", async () => {
    const { a } = await setup();
    await a.git.commit().setMessage("first").setAllowEmpty(true).call();
    const { objectId } = await a.git.revParse().setRevision("HEAD").call();
    await a.meta.set("commit:HEAD", "agent:model", "claude");
    expect(await a.meta.get(`commit:${objectId}`)).toEqual([
      { key: "agent:model", value: "claude" },
    ]);
  });

  it("pushes to and pulls from the metadata remote", async () => {
    const { a, b } = await setup();
    await a.meta.set("branch:main", "review:status", "approved");
    const pushed = await a.meta.push();
    expect(pushed).toMatchObject({ remote: "meta", upToDate: false, attempts: 1 });
    expect((await a.meta.push()).upToDate).toBe(true);
    const pulled = await b.meta.pull();
    expect(pulled.materialize.strategy).toBe("fast-forward");
    expect(await b.meta.get("branch:main")).toEqual([{ key: "review:status", value: "approved" }]);
  });

  it("converges concurrent edits from two clones", async () => {
    const { a, b } = await setup();
    await a.meta.listPush("project", "chat", "base");
    await a.meta.push();
    await b.meta.pull();

    await a.meta.listPush("project", "chat", "from-a");
    await a.meta.setAdd("project", "owners", "alice");
    await a.meta.set("project", "status", "a-says");
    await b.meta.listPush("project", "chat", "from-b");
    await b.meta.setAdd("project", "owners", "bob");
    await b.meta.set("project", "status", "b-says");
    await b.meta.set("project", "b-only", "1");

    await a.meta.push();
    const second = await b.meta.push();
    expect(second.attempts).toBe(2);
    await a.meta.pull();

    const expected = {
      chat: ["base", "from-a", "from-b"],
      owners: ["alice", "bob"],
      // a string both sides changed keeps the side that merged it (local)
      status: "b-says",
      "b-only": "1",
    };
    expect(await getAll(a.meta, "project")).toEqual(expected);
    expect(await getAll(b.meta, "project")).toEqual(expected);

    // the pushed history stays linear: every remote commit has at most one parent
    const remote = b.git.history;
    if (!remote) throw new Error("no history");
    const tip = await resolveMetaRef(remote, metaRefNames().tracking);
    const pushedCommit = await remote.commits.load(tip as string);
    expect(pushedCommit?.parents.length).toBe(1);
  });

  it("carries removals through tombstones", async () => {
    const { a, b } = await setup();
    await a.meta.set("path:src/main.rs", "owner", "alice");
    await a.meta.push();
    await b.meta.pull();
    expect(await b.meta.rm("path:src/main.rs", "owner")).toBe(true);
    await b.meta.push();
    await a.meta.pull();
    expect(await a.meta.get("path:src/main.rs")).toEqual([]);
  });

  it("refuses without a metadata remote or a local ref", async () => {
    const { a } = await setup();
    await expect(a.meta.push()).rejects.toThrow("nothing to push");
    await a.meta.remoteRemove("meta");
    await expect(a.meta.pull()).rejects.toBeInstanceOf(MetaCommandError);
    await expect(a.meta.remoteAdd("../x.git", "x")).resolves.toEqual({
      name: "x",
      url: "../x.git",
    });
    await expect(a.meta.remoteAdd("../y.git", "x")).rejects.toThrow("already exists");
  });

  it("refuses pull and sync while the metadata remote has no refs/meta/main, as the reference CLI", async () => {
    // pull.rs runs `git fetch <remote> refs/<ns>/main:<tracking>`, which dies on an empty
    // remote; the CLI reports `git command failed: git fetch failed: fatal: couldn't find ...`
    const { a, b } = await setup();
    await a.meta.set("project", "owner", "alice");
    const message =
      "git command failed: git fetch failed: fatal: couldn't find remote ref refs/meta/main";
    const pull = a.meta.pull();
    await expect(pull).rejects.toBeInstanceOf(MetaCommandError);
    await expect(pull).rejects.toThrow(message);
    const sync = a.meta.sync();
    await expect(sync).rejects.toBeInstanceOf(MetaCommandError);
    await expect(sync).rejects.toThrow(message);
    // nothing was fetched or pushed: the first exchange is a push
    const history = a.git.history;
    if (!history) throw new Error("no history");
    expect(await resolveMetaRef(history, metaRefNames().tracking)).toBeUndefined();
    expect((await a.meta.push()).upToDate).toBe(false);
    expect((await b.meta.sync()).pull.remoteHead).toBeDefined();
    expect(await getAll(b.meta, "project")).toEqual({ owner: "alice" });
  });

  it("commits a batch of edits as one serialize commit", async () => {
    const { a } = await setup();
    const history = a.git.history;
    if (!history) throw new Error("no history");
    const tip = await a.meta.batch(async (m) => {
      await m.set("project", "gone", "soon");
      await m.rm("project", "gone");
      await m.setAdd("path:src", "owners", "alice");
    });
    const commit = await history.commits.load(tip as string);
    expect(commit?.parents).toEqual([]);
    expect(commit?.message).toBe(
      "git-meta: serialize (3 changes)\n\nA\tproject\tgone\nD\tproject\tgone\nA\tpath:src\towners",
    );
    expect(await a.meta.get("project")).toEqual([]);
    await expect(
      a.meta.batch(async (m) => {
        await m.set("project", "x", "1");
        throw new Error("abandoned");
      }),
    ).rejects.toThrow("abandoned");
    expect(await resolveMetaRef(history, metaRefNames().local)).toBe(tip);
  });

  it("removes only a metadata remote's keys and its tracking refs, keeping local metadata", async () => {
    const { a, b } = await setup();
    await a.meta.set("project", "owner", "alice");
    await a.meta.push();
    await b.meta.pull();
    const config = b.git.workingCopy.config as Record<string, unknown>;
    config["remote.origin.url"] = "../elsewhere.git";
    config["remote.meta.custom"] = "kept";
    await expect(b.meta.remoteRemove("origin")).rejects.toThrow(
      "'origin' is not a metadata remote (no meta = true)",
    );
    expect(config["remote.origin.url"]).toBe("../elsewhere.git");
    expect(await b.meta.remoteRemove("meta")).toEqual([metaRefNames().tracking]);
    expect(config["remote.meta.url"]).toBeUndefined();
    expect(config["remote.meta.custom"]).toBe("kept");
    const history = b.git.history;
    if (!history) throw new Error("no history");
    expect(await resolveMetaRef(history, metaRefNames().tracking)).toBeUndefined();
    expect(await b.meta.get("project")).toEqual([{ key: "owner", value: "alice" }]);
  });

  it("records nothing for a removal of a key that is not set", async () => {
    const { a } = await setup();
    const history = a.git.history;
    if (!history) throw new Error("no history");
    expect(await a.meta.rm("project", "missing")).toBe(false);
    expect(await resolveMetaRef(history, metaRefNames().local)).toBeUndefined();
    const tip = await a.meta.batch(async (m) => {
      await m.rm("project", "missing");
      await m.set("project", "owner", "alice");
    });
    expect((await history.commits.load(tip as string))?.message).toBe(
      "git-meta: serialize (1 changes)\n\nA\tproject\towner",
    );
  });
});

/**
 * Serialize, materialize and the push rebase over an in-memory history, as git-meta's
 * serialize.rs, materialize.rs and push.rs move the metadata refs.
 */
import { createMemoryHistory, type History } from "@statewalker/vcs-core";
import { describe, expect, it } from "vitest";

import {
  type MetaIdentity,
  MetaRefConflictError,
  type MetaState,
  materializeMeta,
  metaKeyOf,
  metaRefNames,
  metaSerializeMessage,
  metaTargetBasePath,
  parseMetaTarget,
  plainMetaValue,
  pushMetaList,
  readMetaRef,
  rebaseMetaOnRemote,
  serializeMeta,
  setMetaString,
} from "../src/index.js";

const who: MetaIdentity = { name: "Ann", email: "ann@example.com" };
const names = metaRefNames();
const project = parseMetaTarget("project");
const dirty = new Set([metaTargetBasePath(project)]);

async function commitEdit(
  h: History,
  ref: string,
  edit: (state: MetaState) => void,
  now = 1771232450203,
) {
  const { commit, state } = await readMetaRef(h, ref);
  edit(state);
  return serializeMeta(h, {
    ref,
    state,
    expected: commit,
    dirtyBasePaths: commit ? dirty : undefined,
    changes: [{ op: commit ? "M" : "A", target: "project", key: "k" }],
    who,
    now,
  });
}

async function metaValueAt(h: History, ref: string, key: string) {
  const { state } = await readMetaRef(h, ref);
  const v = state.values.get(metaKeyOf(project, key));
  return v && plainMetaValue(v);
}

describe("serialize", () => {
  it("writes the reference CLI's message and identity, and nothing when unchanged", async () => {
    const h = createMemoryHistory();
    const first = await commitEdit(h, names.local, (s) => setMetaString(s, project, "k", "v"));
    expect(first).toBeDefined();
    const commit = await h.commits.load(first as string);
    expect(commit?.message).toBe("git-meta: serialize (1 changes)\n\nA\tproject\tk");
    expect(commit?.author).toEqual({
      name: "Ann",
      email: "ann@example.com",
      timestamp: 1771232450,
      tzOffset: "+0000",
    });
    expect(commit?.parents).toEqual([]);
    expect(await commitEdit(h, names.local, (s) => setMetaString(s, project, "k", "v"))).toBe(
      undefined,
    );
    const second = await commitEdit(h, names.local, (s) => setMetaString(s, project, "k", "w"));
    expect((await h.commits.load(second as string))?.parents).toEqual([first]);
  });

  it("summarises more than a thousand changes", () => {
    const changes = Array.from({ length: 1001 }, () => ({
      op: "A" as const,
      target: "project",
      key: "k",
    }));
    expect(metaSerializeMessage(changes)).toBe(
      "git-meta: serialize (1001 changes)\n\nchanges-omitted: true\ncount: 1001",
    );
  });

  it("refuses a ref that moved since it was read", async () => {
    const h = createMemoryHistory();
    const { commit, state } = await readMetaRef(h, names.local);
    await commitEdit(h, names.local, (s) => setMetaString(s, project, "k", "other"));
    setMetaString(state, project, "k", "mine");
    await expect(
      serializeMeta(h, { ref: names.local, state, expected: commit, changes: [], who, now: 1 }),
    ).rejects.toBeInstanceOf(MetaRefConflictError);
  });
});

describe("materialize", () => {
  it("fast-forwards an absent or behind local ref", async () => {
    const h = createMemoryHistory();
    const remote = await commitEdit(h, names.tracking, (s) => setMetaString(s, project, "k", "r"));
    const r1 = await materializeMeta(h, {
      localRef: names.local,
      remoteRef: names.tracking,
      who,
      now: 2,
    });
    expect(r1).toEqual({ strategy: "fast-forward", conflicts: [], commit: remote });
    const r2 = await materializeMeta(h, {
      localRef: names.local,
      remoteRef: names.tracking,
      who,
      now: 2,
    });
    expect(r2.strategy).toBe("up-to-date");
    const next = await commitEdit(h, names.tracking, (s) => setMetaString(s, project, "k", "r2"));
    const r3 = await materializeMeta(h, {
      localRef: names.local,
      remoteRef: names.tracking,
      who,
      now: 2,
    });
    expect(r3.commit).toBe(next);
  });

  it("merges three-way with a merge commit of local and remote", async () => {
    const h = createMemoryHistory();
    const base = await commitEdit(h, names.local, (s) =>
      pushMetaList(s, project, "chat", "a", { email: "e", now: 10 }),
    );
    await h.refs.set(names.tracking, base as string);
    const local = await commitEdit(h, names.local, (s) => {
      pushMetaList(s, project, "chat", "l", { email: "e", now: 20 });
      setMetaString(s, project, "k", "local");
    });
    const remote = await commitEdit(h, names.tracking, (s) => {
      pushMetaList(s, project, "chat", "r", { email: "e", now: 30 });
      setMetaString(s, project, "k", "remote");
    });
    const result = await materializeMeta(h, {
      localRef: names.local,
      remoteRef: names.tracking,
      who,
      now: 5000,
    });
    expect(result.strategy).toBe("three-way-merge");
    const merge = await h.commits.load(result.commit as string);
    expect(merge?.parents).toEqual([local, remote]);
    expect(merge?.message).toBe("materialize");
    expect(await metaValueAt(h, names.local, "chat")).toEqual(["a", "l", "r"]);
    expect(await metaValueAt(h, names.local, "k")).toBe("local");
  });

  it("merges two-way when the histories share nothing", async () => {
    const h = createMemoryHistory();
    await commitEdit(h, names.local, (s) => setMetaString(s, project, "k", "local"));
    await commitEdit(
      h,
      names.tracking,
      (s) => {
        setMetaString(s, project, "k", "remote");
        setMetaString(s, project, "r", "only");
      },
      99,
    );
    const result = await materializeMeta(h, {
      localRef: names.local,
      remoteRef: names.tracking,
      who,
      now: 5000,
    });
    expect(result.strategy).toBe("two-way-merge");
    expect(await metaValueAt(h, names.local, "k")).toBe("local");
    expect(await metaValueAt(h, names.local, "r")).toBe("only");
  });
});

describe("rebase for push", () => {
  it("puts the local tree on the remote head as one commit", async () => {
    const h = createMemoryHistory();
    const remote = await commitEdit(h, names.tracking, (s) => setMetaString(s, project, "k", "r"));
    await commitEdit(h, names.local, (s) => setMetaString(s, project, "k", "l"));
    const before = await readMetaRef(h, names.local);
    const rebased = await rebaseMetaOnRemote(h, names.local, names.tracking);
    const commit = await h.commits.load(rebased as string);
    expect(commit?.parents).toEqual([remote]);
    expect(commit?.tree).toBe(before.tree);
    expect(await rebaseMetaOnRemote(h, names.local, names.tracking)).toBe(rebased);
  });
});

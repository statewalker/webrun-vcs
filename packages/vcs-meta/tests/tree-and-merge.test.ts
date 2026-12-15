/**
 * Exchange trees written and read back, the local edits, and the merge rules of git-meta's
 * reference implementation (tree/format.rs, tree/merge.rs, db/*.rs).
 */
import { createMemoryHistory, type History } from "@statewalker/vcs-core";
import { collect } from "@statewalker/vcs-utils/streams";
import { describe, expect, it } from "vitest";

import {
  addMetaSetMember,
  collectMetaBlobs,
  getMetaValues,
  MetaEditError,
  MetaState,
  metaKeyOf,
  metaListEntryName,
  metaSetMemberId,
  metaTargetBasePath,
  parseMetaBlobs,
  parseMetaTarget,
  plainMetaValue,
  popMetaList,
  pushMetaList,
  readMetaTree,
  removeMetaKey,
  removeMetaListEntry,
  removeMetaSetMember,
  setMetaString,
  threeWayMergeMeta,
  twoWayMergeMeta,
  updateMetaTree,
  writeMetaTree,
} from "../src/index.js";

const SHA = "13a7d29cde8f8557b54fd6474f547a56822180ae";
const ctx = { email: "ann@example.com", now: 1771232450203 };
const decoder = new TextDecoder();

function history(): History {
  return createMemoryHistory();
}

function plain(state: MetaState) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of state.values)
    out[`${k.targetType}:${k.targetValue}|${k.key}`] = plainMetaValue(v);
  for (const [k, t] of state.tombstones) out[`${k.targetType}:${k.targetValue}|${k.key}|rm`] = t;
  for (const [k, v] of state.setTombstones) out[`${k.key.key}|set-rm|${k.child}`] = v;
  for (const [k, t] of state.listTombstones) out[`${k.key.key}|list-rm|${k.child}`] = t;
  return out;
}

function allTargets(): MetaState {
  const state = new MetaState();
  setMetaString(state, parseMetaTarget(`commit:${SHA}`), "agent:model", "claude-4.6");
  pushMetaList(state, parseMetaTarget("branch:feature/x"), "agent:chat", ["one", "two"], ctx);
  addMetaSetMember(state, parseMetaTarget("path:src/__gen/a.rs"), "owners", "alice");
  addMetaSetMember(state, parseMetaTarget("path:src/__gen/a.rs"), "owners", "bob");
  setMetaString(state, parseMetaTarget("change-id:1234-5678"), "review", "ok");
  setMetaString(state, parseMetaTarget("project"), "owner", "team");
  setMetaString(state, parseMetaTarget("project"), "gone", "x");
  removeMetaKey(state, parseMetaTarget("project"), "gone", ctx);
  removeMetaSetMember(state, parseMetaTarget("path:src/__gen/a.rs"), "owners", "bob");
  return state;
}

describe("exchange trees", () => {
  it("round-trips every value type and target kind", async () => {
    const h = history();
    const state = allTargets();
    const tree = await writeMetaTree(h, state);
    const read = await readMetaTree(h, tree);
    expect(plain(read)).toEqual(plain(state));
    expect(plain(read)).toMatchObject({
      [`commit:${SHA}|agent:model`]: "claude-4.6",
      "branch:feature/x|agent:chat": ["one", "two"],
      "path:src/__gen/a.rs|owners": ["alice"],
      "change-id:1234-5678|review": "ok",
      "project:|owner": "team",
      "project:|gone|rm": { timestamp: ctx.now, email: ctx.email },
    });
  });

  it("writes the layout the reference CLI reads", async () => {
    const h = history();
    const tree = await writeMetaTree(h, allTargets());
    const blobs = await collectMetaBlobs(h, tree);
    const text = Object.fromEntries([...blobs].map(([p, b]) => [p, decoder.decode(b)]));
    const branchBase = metaTargetBasePath(parseMetaTarget("branch:feature/x"));
    expect(text).toMatchObject({
      [`commit/13/${SHA}/agent/model/__value`]: "claude-4.6",
      [`${branchBase}/agent/chat/__list/${metaListEntryName(ctx.now, "one")}`]: "one",
      [`${branchBase}/agent/chat/__list/${metaListEntryName(ctx.now + 1, "two")}`]: "two",
      [`path/src/~__gen/a.rs/__target__/owners/__set/${metaSetMemberId("alice")}`]: "alice",
      [`path/src/~__gen/a.rs/__target__/owners/__tombstones/${metaSetMemberId("bob")}`]: "bob",
      "project/owner/__value": "team",
      "project/__tombstones/gone/__deleted": `{"timestamp":${ctx.now},"email":"ann@example.com"}`,
    });
  });

  it("skips paths outside the layout and lets a value win over its tombstone", () => {
    const enc = new TextEncoder();
    const state = parseMetaBlobs(
      new Map([
        ["README.md", enc.encode("hi")],
        ["project/k/__value", enc.encode("v")],
        ["project/__tombstones/k/__deleted", enc.encode('{"timestamp":1,"email":"e"}')],
        ["project/__tombstones/j/__deleted", enc.encode("not json")],
        ["project/__bad/__value", enc.encode("x")],
      ]),
    );
    expect(plain(state)).toEqual({ "project:|k": "v" });
  });

  it("rewrites only dirty targets, keeping other entries", async () => {
    const h = history();
    const readme = await h.blobs.store([new TextEncoder().encode("readme")]);
    const base = await h.trees.store([{ name: "README.md", mode: 0o100644, id: readme }]);
    const state = new MetaState();
    setMetaString(state, parseMetaTarget("project"), "owner", "team");
    const dirty = new Set([metaTargetBasePath(parseMetaTarget("project"))]);
    const tree = await updateMetaTree(h, base, state, dirty);
    const blobs = await collectMetaBlobs(h, tree);
    expect([...blobs.keys()].sort()).toEqual(["README.md", "project/owner/__value"]);
    const content = await h.blobs.load(readme);
    expect(content && decoder.decode(await collect(content))).toBe("readme");
  });
});

describe("local edits", () => {
  const t = parseMetaTarget("project");

  it("turns a string into a list whose first entry is dated 0", () => {
    const state = new MetaState();
    setMetaString(state, t, "k", "old");
    pushMetaList(state, t, "k", "new", ctx);
    const v = state.values.get(metaKeyOf(t, "k"));
    expect(v?.type === "list" && v.entries.map((e) => e.name)).toEqual([
      metaListEntryName(0, "old"),
      metaListEntryName(ctx.now, "new"),
    ]);
  });

  it("dates a push one past the last entry when the clock is behind", () => {
    const state = new MetaState();
    pushMetaList(state, t, "k", "a", ctx);
    pushMetaList(state, t, "k", "b", { ...ctx, now: ctx.now - 5 });
    const v = state.values.get(metaKeyOf(t, "k"));
    expect(v?.type === "list" && v.entries[1].name).toBe(metaListEntryName(ctx.now + 1, "b"));
  });

  it("pops the last matching entry without a tombstone, removes by index with one", () => {
    const state = new MetaState();
    pushMetaList(state, t, "k", ["a", "b", "a"], ctx);
    popMetaList(state, t, "k", "a");
    expect(plainMetaValue(state.values.get(metaKeyOf(t, "k")) as never)).toEqual(["a", "b"]);
    expect(state.listTombstones.size).toBe(0);
    removeMetaListEntry(state, t, "k", 0, ctx);
    expect(plainMetaValue(state.values.get(metaKeyOf(t, "k")) as never)).toEqual(["b"]);
    expect([...state.listTombstones.keys()].map((k) => k.child)).toEqual([
      metaListEntryName(ctx.now, "a"),
    ]);
    expect(() => popMetaList(state, t, "k", "zzz")).toThrow(MetaEditError);
  });

  it("refuses type mismatches and records nothing for removing a missing key", () => {
    const state = new MetaState();
    setMetaString(state, t, "s", "v");
    expect(() => addMetaSetMember(state, t, "s", "m")).toThrow(MetaEditError);
    addMetaSetMember(state, t, "set", "m");
    expect(() => pushMetaList(state, t, "set", "x", ctx)).toThrow(MetaEditError);
    expect(removeMetaKey(state, t, "missing", ctx)).toBe(false);
    expect(state.tombstones.size).toBe(0);
  });

  it("selects keys by prefix as `git meta get`", () => {
    const state = new MetaState();
    setMetaString(state, t, "agent:model", "m");
    setMetaString(state, t, "agent:provider", "p");
    setMetaString(state, t, "agentx", "x");
    expect(getMetaValues(state, t, "agent").map((e) => e.key)).toEqual([
      "agent:model",
      "agent:provider",
    ]);
    expect(getMetaValues(state, t).length).toBe(3);
  });
});

describe("merges", () => {
  const t = parseMetaTarget(`commit:${SHA}`);
  const key = metaKeyOf(t, "agent:model");

  it("keeps local on a concurrent add (merge.rs test)", () => {
    const local = new MetaState();
    setMetaString(local, t, "agent:model", "local");
    const remote = new MetaState();
    setMetaString(remote, t, "agent:model", "remote");
    const { state, conflicts } = threeWayMergeMeta(new MetaState(), local, remote);
    expect(plainMetaValue(state.values.get(key) as never)).toBe("local");
    expect(conflicts).toEqual([{ key, reason: "concurrent-add", resolution: "local" }]);
  });

  it("keeps a modification over a removal, either side", () => {
    const base = new MetaState();
    setMetaString(base, t, "agent:model", "base");
    const changed = new MetaState();
    setMetaString(changed, t, "agent:model", "changed");
    const a = threeWayMergeMeta(base, changed, new MetaState());
    expect(a.conflicts[0].reason).toBe("local-modified-remote-removed");
    const b = threeWayMergeMeta(base, new MetaState(), changed);
    expect(b.conflicts[0]).toMatchObject({
      reason: "remote-modified-local-removed",
      resolution: "remote",
    });
    expect(plainMetaValue(b.state.values.get(key) as never)).toBe("changed");
    const c = threeWayMergeMeta(base, base.clone(), new MetaState());
    expect(c.state.values.size).toBe(0);
  });

  it("unions lists and sets both sides changed", () => {
    const base = new MetaState();
    pushMetaList(base, t, "chat", "a", ctx);
    addMetaSetMember(base, t, "owners", "x");
    const local = base.clone();
    pushMetaList(local, t, "chat", "b", { ...ctx, now: ctx.now + 10 });
    addMetaSetMember(local, t, "owners", "y");
    const remote = base.clone();
    pushMetaList(remote, t, "chat", "c", { ...ctx, now: ctx.now + 20 });
    addMetaSetMember(remote, t, "owners", "z");
    const { state } = threeWayMergeMeta(base, local, remote);
    expect(plainMetaValue(state.values.get(metaKeyOf(t, "chat")) as never)).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(plainMetaValue(state.values.get(metaKeyOf(t, "owners")) as never)).toEqual([
      "x",
      "y",
      "z",
    ]);
  });

  it("keeps a tombstone only where no value survives", () => {
    const base = new MetaState();
    setMetaString(base, t, "agent:model", "base");
    const local = base.clone();
    removeMetaKey(local, t, "agent:model", ctx);
    const remote = base.clone();
    const { state } = threeWayMergeMeta(base, local, remote);
    expect(state.values.size).toBe(0);
    expect(state.tombstones.get(key)).toEqual({ timestamp: ctx.now, email: ctx.email });
  });

  it("keeps local whole without a common ancestor (two-way)", () => {
    const local = new MetaState();
    pushMetaList(local, t, "chat", "l", ctx);
    setMetaString(local, t, "only-local", "1");
    const remote = new MetaState();
    pushMetaList(remote, t, "chat", "r", ctx);
    setMetaString(remote, t, "only-remote", "2");
    removeMetaKey(remote, t, "only-remote", ctx);
    const { state, conflicts } = twoWayMergeMeta(local, remote);
    expect(plainMetaValue(state.values.get(metaKeyOf(t, "chat")) as never)).toEqual(["l"]);
    expect(state.values.has(metaKeyOf(t, "only-local"))).toBe(true);
    expect(state.tombstones.has(metaKeyOf(t, "only-remote"))).toBe(true);
    expect(conflicts.map((c) => c.reason)).toEqual(["no-common-ancestor-local-wins"]);
  });
});

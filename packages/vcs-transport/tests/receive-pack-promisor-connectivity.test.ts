/**
 * receive-pack's connectivity check and absent objects (statewalker/webrun-vcs#783), as
 * rev-list reads them: what the edge commits' trees name is present
 * (`mark_edges_uninteresting`), and with `isPromisorObject` an absent promisor object is not
 * followed (`--exclude-promisor-objects`). Native twins: vcs-commands
 * `tests/receive-promisor-connectivity-native.test.ts`.
 */

import { describe, expect, it } from "vitest";
import {
  type CommitGraphInfo,
  PushConnectivity,
  type RepositoryFacade,
  type TreeEntryInfo,
} from "../src/index.js";

type Obj =
  | { type: "commit"; parents: string[]; tree: string; time: number }
  | { type: "tree"; entries: TreeEntryInfo[] }
  | { type: "blob" };

function facadeOver(objects: Map<string, Obj>): RepositoryFacade {
  return {
    importPack: async () => ({}) as never,
    exportPack: () => (async function* () {})(),
    async *walkAncestors() {},
    has: async (oid) => objects.has(oid),
    getObjectType: async (oid) => objects.get(oid)?.type,
    getCommitInfo: async (oid): Promise<CommitGraphInfo | undefined> => {
      const o = objects.get(oid);
      return o?.type === "commit" ? { parents: o.parents, time: o.time, tree: o.tree } : undefined;
    },
    getTreeEntries: async (oid) => {
      const o = objects.get(oid);
      return o?.type === "tree" ? o.entries : undefined;
    },
    getTagInfo: async () => undefined,
  };
}

const id = (c: string) => c.repeat(40);
const blob = (name: string, oid: string): TreeEntryInfo => ({ mode: 0o100644, name, id: oid });
const tree = (name: string, oid: string): TreeEntryInfo => ({ mode: 0o040000, name, id: oid });

/**
 * `old` (a ref): `a` and `sub/old` (blob B absent, as in a `blob:none` clone); `next` (new,
 * parent `old`): `a` and `top`, naming `top`'s blob as given.
 */
function history(topBlob: string) {
  const objects = new Map<string, Obj>([
    [id("1"), { type: "commit", parents: [], tree: id("a"), time: 1 }],
    [id("a"), { type: "tree", entries: [blob("a", id("c")), tree("sub", id("b"))] }],
    [id("b"), { type: "tree", entries: [blob("old", id("d"))] }],
    [id("c"), { type: "blob" }],
    [id("2"), { type: "commit", parents: [id("1")], tree: id("e"), time: 2 }],
    [id("e"), { type: "tree", entries: [blob("a", id("c")), blob("top", topBlob)] }],
  ]);
  return objects;
}

async function verdict(
  objects: Map<string, Obj>,
  isPromisorObject?: (id: string) => Promise<boolean>,
) {
  const conn = new PushConnectivity(facadeOver(objects), [id("1")], {
    ...(isPromisorObject ? { isPromisorObject } : {}),
  });
  await conn.analyze([id("2")]);
  return { verdict: conn.verdict(id("2")), failure: conn.failure() };
}

describe("receive-pack connectivity and absent objects (#783)", () => {
  it("an absent blob an edge commit's tree names (at another path) is present", async () => {
    const r = await verdict(history(id("d")));
    expect(r.verdict.ok).toBe(true);
  });

  it("an absent blob nothing names is missing, promisor objects or not", async () => {
    const asked: string[] = [];
    const refusing = async (o: string) => {
      asked.push(o);
      return false;
    };
    for (const predicate of [undefined, refusing]) {
      const r = await verdict(history(id("f")), predicate);
      expect(r.verdict).toEqual({ ok: false, missing: id("f"), reachesShallow: false });
      expect(r.failure).toEqual({ kind: "blob", id: id("f") });
    }
    expect(asked).toContain(id("f"));
  });

  it("an absent promisor blob is present, and only absent objects are asked", async () => {
    const asked: string[] = [];
    const r = await verdict(history(id("f")), async (o) => {
      asked.push(o);
      return o === id("f");
    });
    expect(r.verdict.ok).toBe(true);
    expect([...new Set(asked)]).toEqual([id("f")]);
  });

  it("an absent promisor tree and an absent promisor parent are not followed", async () => {
    const objects = history(id("c"));
    objects.set(id("3"), {
      type: "commit",
      parents: [id("2"), id("9")],
      tree: id("7"),
      time: 3,
    });
    objects.set(id("7"), { type: "tree", entries: [tree("gone", id("8"))] });
    const promised = new Set([id("8"), id("9")]);
    const conn = new PushConnectivity(facadeOver(objects), [id("1")], {
      isPromisorObject: async (o) => promised.has(o),
    });
    await conn.analyze([id("3")]);
    expect(conn.verdict(id("3")).ok).toBe(true);
    // without the predicate both are missing (the parent first, as rev-list stops there)
    const plain = new PushConnectivity(facadeOver(objects), [id("1")]);
    await plain.analyze([id("3")]);
    expect(plain.verdict(id("3")).ok).toBe(false);
    expect(plain.failure()?.kind).toBe("commit");
  });

  it("an absent promisor tip is not followed", async () => {
    const conn = new PushConnectivity(facadeOver(history(id("c"))), [id("1")], {
      isPromisorObject: async (o) => o === id("5"),
    });
    await conn.analyze([id("5"), id("6")]);
    expect(conn.verdict(id("5")).ok).toBe(true);
    expect(conn.verdict(id("6")).ok).toBe(false);
  });
});

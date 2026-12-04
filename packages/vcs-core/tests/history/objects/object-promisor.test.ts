/**
 * The lazy fetch of a partial clone's object store (`withLazyFetch`): a read of an absent
 * object fetches it once, `has` never fetches, batches fetch only what is absent, and
 * `withoutLazyFetch` turns single reads off as git's `fetch_if_missing = 0`.
 */
import { describe, expect, it } from "vitest";
import { createBlobs } from "../../../src/history/blobs/blobs.impl.js";
import {
  createGitObjects,
  type GitObjects,
  objectFormatOf,
} from "../../../src/history/objects/index.js";
import {
  createObjectPromisor,
  namedObjects,
  objectsWithoutLazyFetch,
  outgoingLinks,
  PromisorFetchError,
  type PromisorFetcher,
  type PromisorPack,
  withLazyFetch,
} from "../../../src/history/objects/object-promisor.js";
import { rawStorageStaging } from "../../../src/storage/adapters/staging-blob-store.js";
import { MemoryRawStorage } from "../../../src/storage/raw/memory-raw-storage.js";

const enc = new TextEncoder();

/** A "remote" store holding blobs, a local one lacking them, and the lazy view of it. */
async function setup(options: { promisorPacks?: PromisorPack[] } = {}) {
  const remote = createGitObjects(rawStorageStaging(new MemoryRawStorage()));
  const local = createGitObjects(rawStorageStaging(new MemoryRawStorage()));
  const ids: string[] = [];
  for (const text of ["one\n", "two\n", "three\n"]) {
    const bytes = enc.encode(text);
    ids.push(await remote.put("blob", bytes.length, [bytes]));
  }
  const batches: string[][] = [];
  const promisor = createObjectPromisor({
    objects: local,
    promisorPacks: async () => options.promisorPacks ?? [],
  });
  const fetcher: PromisorFetcher = {
    hasPromisorRemote: () => true,
    async fetch(wanted) {
      batches.push([...wanted]);
      for (const id of wanted) {
        const o = await remote.get(id);
        if (o) await local.putRaw(id, remote.getRaw(id));
      }
      return [];
    },
  };
  promisor.setFetcher(fetcher);
  const objects: GitObjects = withLazyFetch(local, promisor);
  return { remote, local, objects, promisor, ids, batches };
}

describe("lazy fetch of absent objects", () => {
  it("fetches an absent object once on a read, never on has", async () => {
    const { objects, ids, batches } = await setup();
    const id = ids[0] as string;
    expect(await objects.has(id)).toBe(false);
    expect(batches).toEqual([]);
    const blob = await createBlobs(objects).load(id);
    let text = "";
    for await (const c of blob ?? []) text += new TextDecoder().decode(c);
    expect(text).toBe("one\n");
    expect(batches).toEqual([[id]]);
    // present now: no second fetch
    await objects.get(id);
    expect(batches.length).toBe(1);
  });

  it("prefetch fetches only the absent ids, in one batch", async () => {
    const { objects, ids, batches, local, remote } = await setup();
    await local.putRaw(ids[1] as string, remote.getRaw(ids[1] as string));
    const blobs = createBlobs(objects);
    await blobs.prefetch?.(ids);
    expect(batches).toEqual([[ids[0], ids[2]]]);
    await blobs.prefetch?.(ids);
    expect(batches.length).toBe(1);
  });

  it("withoutLazyFetch reads absent objects as absent", async () => {
    const { objects, ids, batches } = await setup();
    const found = await objectsWithoutLazyFetch(objects).get(ids[0] as string);
    expect(found).toBeUndefined();
    expect(batches).toEqual([]);
  });

  it("a promised object no remote sends is git's 'could not fetch'", async () => {
    const id = "1111111111111111111111111111111111111111";
    // a promisor pack's tree naming `id`
    const local = createGitObjects(rawStorageStaging(new MemoryRawStorage()));
    const entry = new Uint8Array([...enc.encode("100644 f\0"), ...new Uint8Array(20).fill(0x11)]);
    const tree = await local.put("tree", entry.length, [entry]);
    const pack: PromisorPack = { packId: "p", ids: () => [tree], has: (x) => x === tree };
    const promisor = createObjectPromisor({ objects: local, promisorPacks: async () => [pack] });
    promisor.setFetcher({ hasPromisorRemote: () => true, fetch: async (w) => w });
    const lazy = withLazyFetch(local, promisor);
    expect(await promisor.isPromisorObject(id)).toBe(true);
    await expect(lazy.get(id)).rejects.toThrow(PromisorFetchError);
    await expect(lazy.get(id)).rejects.toThrow(`could not fetch ${id} from promisor remote`);
    // an id nothing promises reads as absent
    expect(await lazy.get("2222222222222222222222222222222222222222")).toBeUndefined();
  });

  it("names what commits, trees and tags point to", () => {
    const tree = "a".repeat(40);
    const parent = "b".repeat(40);
    expect(namedObjects("commit", enc.encode(`tree ${tree}\nparent ${parent}\n\nmsg\n`))).toEqual([
      tree,
      parent,
    ]);
    expect(namedObjects("tag", enc.encode(`object ${tree}\ntype tree\n\nmsg\n`))).toEqual([tree]);
  });
  it("a read in another task still fetches while a walk reads without lazy fetch", async () => {
    const { objects, ids, batches } = await setup();
    const direct = objectsWithoutLazyFetch(objects);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // the walk: reads without lazy fetch, still running while the other task reads
    const walk = (async () => {
      const before = await direct.get(ids[0] as string);
      await gate;
      const after = await direct.get(ids[1] as string);
      return [before, after];
    })();
    const other = await objects.get(ids[1] as string);
    release();
    expect(await walk).toEqual([undefined, expect.anything()]);
    expect(other).toBeDefined();
    expect(batches).toEqual([[ids[1]]]);
    expect(direct.withoutLazyFetch).toBe(direct);
  });

  it("a fetch that succeeds without the object is PromisorFetchError, not a miss", async () => {
    const local = createGitObjects(rawStorageStaging(new MemoryRawStorage()));
    const promisor = createObjectPromisor({ objects: local, promisorPacks: async () => [] });
    let fetches = 0;
    // the server answers with another object: the fetch reports success
    promisor.setFetcher({
      hasPromisorRemote: () => true,
      fetch: async () => {
        fetches++;
        return [];
      },
    });
    const lazy = withLazyFetch(local, promisor);
    const id = "3333333333333333333333333333333333333333";
    await expect(lazy.get(id)).rejects.toThrow(PromisorFetchError);
    expect(fetches).toBe(1);
  });

  it("outgoing links: a tree's subtrees only, a commit's tree and parents", () => {
    const sub = new Uint8Array(20).fill(0xaa);
    const blob = new Uint8Array(20).fill(0xbb);
    const tree = new Uint8Array([
      ...enc.encode("100644 f\0"),
      ...blob,
      ...enc.encode("40000 d\0"),
      ...sub,
    ]);
    expect(outgoingLinks("tree", tree)).toEqual(["a".repeat(40)]);
    const commit = enc.encode(`tree ${"c".repeat(40)}\nparent ${"d".repeat(40)}\n\nm\n`);
    expect(outgoingLinks("commit", commit)).toEqual(["c".repeat(40), "d".repeat(40)]);
  });

  it("localLinkObjects walks from local links, stopping at promisor packs", async () => {
    const local = createGitObjects(rawStorageStaging(new MemoryRawStorage()));
    const put = async (type: "blob" | "tree" | "commit", bytes: Uint8Array) =>
      local.put(type, bytes.length, [bytes]);
    const raw = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));
    const blobA = await put("blob", enc.encode("a\n"));
    const promisedTree = await put(
      "tree",
      new Uint8Array([...enc.encode("100644 a\0"), ...raw(blobA)]),
    );
    const base = await put("commit", enc.encode(`tree ${promisedTree}\n\nbase\n`));
    const blobC = await put("blob", enc.encode("c\n"));
    const absent = "4".repeat(40);
    const localTree = await put(
      "tree",
      new Uint8Array([
        ...enc.encode("100644 a\0"),
        ...raw(blobA),
        ...enc.encode("100644 c\0"),
        ...raw(blobC),
        ...enc.encode("100644 x\0"),
        ...raw(absent),
      ]),
    );
    const mine = await put("commit", enc.encode(`tree ${localTree}\nparent ${base}\n\nC\n`));
    const inPack = new Set([promisedTree, base]);
    const pack: PromisorPack = { packId: "p", ids: () => inPack, has: (x) => inPack.has(x) };
    const promisor = createObjectPromisor({ objects: local, promisorPacks: async () => [pack] });
    const listed = await promisor.localLinkObjects([mine, base, absent]);
    // the boundary commit in a promisor pack is listed, its tree is not
    expect(new Set(listed)).toEqual(new Set([mine, base, localTree, blobA, blobC]));
    expect(await promisor.localLinkObjects([base, absent])).toEqual([]);
  });
});

describe("historyWithPromisorFetcher (statewalker/webrun-vcs#609)", () => {
  it("the view's objects carry the store's compat, set after the view was made", async () => {
    const { createHistoryFromComponents, historyWithPromisorFetcher } = await import(
      "../../../src/history/create-history.js"
    );
    const { objects } = await setup();
    const history = createHistoryFromComponents({ objects, refs: { type: "memory" } });
    const view = historyWithPromisorFetcher(history, {
      hasPromisorRemote: () => true,
      async fetch(ids) {
        return ids;
      },
    });
    expect(view?.objects?.compat).toBeUndefined();
    const compat = fakeCompat(objects);
    objects.compat = compat;
    // rebuilt over the view's objects (statewalker/webrun-vcs#700)
    expect(view?.objects?.compat?.storage).toBe(compat.storage);
    expect(view?.objects?.compat).not.toBe(compat);
  });

  it("a compat read through the view fetches with the view's fetcher, never the store's (statewalker/webrun-vcs#700)", async () => {
    const { createHistoryFromComponents, historyWithPromisorFetcher } = await import(
      "../../../src/history/create-history.js"
    );
    const { objects, ids, batches } = await setup();
    objects.compat = fakeCompat(objects);
    const history = createHistoryFromComponents({ objects, refs: { type: "memory" } });
    const viewBatches: string[][] = [];
    const view = historyWithPromisorFetcher(history, {
      hasPromisorRemote: () => true,
      async fetch(wanted) {
        viewBatches.push([...wanted]);
        return wanted;
      },
    });
    const id = ids[0] as string;
    await view?.objects?.compat?.readAsCompat(id).catch(() => undefined);
    expect(batches).toEqual([]);
    expect(viewBatches).toEqual([[id]]);
  });

  it("a store compat that cannot be rebound is not offered through the view (statewalker/webrun-vcs#700)", async () => {
    const { createHistoryFromComponents, historyWithPromisorFetcher } = await import(
      "../../../src/history/create-history.js"
    );
    const { objects } = await setup();
    const { withObjects: _, ...unbound } = fakeCompat(objects);
    objects.compat = unbound;
    const history = createHistoryFromComponents({ objects, refs: { type: "memory" } });
    const view = historyWithPromisorFetcher(history, {
      hasPromisorRemote: () => true,
      async fetch(ids) {
        return ids;
      },
    });
    expect(view?.objects?.compat).toBeUndefined();
  });
});

/** A compat view naming each object by its storage id, reading through `objects`. */
function fakeCompat(objects: GitObjects): NonNullable<GitObjects["compat"]> {
  return {
    storage: objectFormatOf(objects),
    compat: objectFormatOf(objects),
    toCompat: async (id) => id,
    toStorage: async (id) => id,
    compatIdsWithPrefix: async () => [],
    convertToCompat: async (_type, content) => content,
    async readAsCompat(compatId) {
      const obj = await objects.get(compatId);
      if (!obj) return undefined;
      const chunks: Uint8Array[] = [];
      for await (const c of obj.content) chunks.push(c.slice());
      return { type: obj.type, content: chunks[0] ?? new Uint8Array() };
    },
    withObjects: (other) => fakeCompat(other),
  };
}

/**
 * Command runs (statewalker/webrun-vcs#824): each run is a git process of its own, so a fetch
 * passed a run reports its lines to that run only, and the once-per-process state lives in
 * the run, whatever other runs do meanwhile.
 */
describe("promisor runs (statewalker/webrun-vcs#824)", () => {
  /** A promisor whose fetcher reports a line naming the run's tag, then waits for `gate`. */
  async function runSetup() {
    const local = createGitObjects(rawStorageStaging(new MemoryRawStorage()));
    const promisor = createObjectPromisor({ objects: local, promisorPacks: async () => [] });
    const gates: Array<() => void> = [];
    const fetcher: PromisorFetcher = {
      hasPromisorRemote: () => true,
      async fetch(ids, context) {
        if (context?.run.once("warned")) context.report("warning: once");
        context?.report(`line ${ids[0]}`);
        await new Promise<void>((resolve) => gates.push(resolve));
        return ids;
      },
    };
    promisor.setFetcher(fetcher);
    const id = (c: string) => c.repeat(40);
    /** Lets the `n` fetches waiting go on, once they all wait */
    const release = async (n: number) => {
      while (gates.length < n) await new Promise((r) => setTimeout(r, 1));
      for (const open of gates.splice(0)) open();
    };
    return { promisor, release, id };
  }

  it("overlapping runs each warn once and keep their own lines", async () => {
    const { promisor, release, id } = await runSetup();
    const a = promisor.startRun();
    const pendingA = promisor.prefetch([id("a")], a.run);
    const b = promisor.startRun();
    const pendingB = promisor.prefetch([id("b")], b.run);
    await release(2);
    await Promise.all([pendingA, pendingB]);
    // a second fetch of run A warns no more
    const againA = promisor.prefetch([id("c")], a.run);
    await release(1);
    await againA;
    a.end();
    b.end();
    expect(a.run.lines).toEqual(["warning: once", `line ${id("a")}`, `line ${id("c")}`]);
    expect(b.run.lines).toEqual(["warning: once", `line ${id("b")}`]);
    // the store's log keeps every line, oldest first
    expect(promisor.warnings).toEqual([
      "warning: once",
      `line ${id("a")}`,
      "warning: once",
      `line ${id("b")}`,
      `line ${id("c")}`,
    ]);
  });

  it("a fetch without a run joins the one run in progress", async () => {
    const { promisor, release, id } = await runSetup();
    const a = promisor.startRun();
    const pending = promisor.fetchObjects([id("a")]);
    await release(1);
    await pending;
    expect(a.run.lines).toEqual(["warning: once", `line ${id("a")}`]);
    // after the run ended, reads (a stream consumed after its call) still belong to it
    a.end();
    const after = promisor.fetchObjects([id("b")]);
    await release(1);
    await after;
    expect(a.run.lines).toEqual(["warning: once", `line ${id("a")}`, `line ${id("b")}`]);
  });

  it("a fetch without a run while two runs overlap reaches neither", async () => {
    const { promisor, release, id } = await runSetup();
    const a = promisor.startRun();
    const b = promisor.startRun();
    const pending = promisor.fetchObjects([id("x")]);
    await release(1);
    await pending;
    a.end();
    b.end();
    expect(a.run.lines).toEqual([]);
    expect(b.run.lines).toEqual([]);
    expect(promisor.warnings).toEqual(["warning: once", `line ${id("x")}`]);
  });

  it("PromisorFetchError carries the lines of its own call", async () => {
    const local = createGitObjects(rawStorageStaging(new MemoryRawStorage()));
    const promised = "d".repeat(40);
    const pack: PromisorPack = {
      packId: "p",
      ids: () => [promised],
      has: (id) => id === promised,
    };
    const promisor = createObjectPromisor({ objects: local, promisorPacks: async () => [pack] });
    promisor.setFetcher({
      hasPromisorRemote: () => true,
      async fetch(ids, context) {
        context?.report(`fatal: no ${ids[0]}`);
        return ids;
      },
    });
    const a = promisor.startRun();
    const b = promisor.startRun();
    const first = promisor.fetchObjects([promised], a.run).catch((e) => e);
    const second = promisor.fetchObjects([promised], b.run).catch((e) => e);
    const [ea, eb] = await Promise.all([first, second]);
    expect(ea).toBeInstanceOf(PromisorFetchError);
    expect(ea.warnings).toEqual([`fatal: no ${promised}`]);
    expect(eb.warnings).toEqual([`fatal: no ${promised}`]);
  });
});

describe("a read whose fetch leaves the object absent (statewalker/webrun-vcs#845)", () => {
  it("throws PromisorFetchError carrying that fetch's lines", async () => {
    const local = createGitObjects(rawStorageStaging(new MemoryRawStorage()));
    const promisor = createObjectPromisor({ objects: local, promisorPacks: async () => [] });
    promisor.setFetcher({
      hasPromisorRemote: () => true,
      async fetch(_ids, context) {
        // "succeeds" without bringing anything
        context?.report("warning: the server sent nothing");
        return [];
      },
    });
    const objects = withLazyFetch(local, promisor);
    const error = await objects.get("e".repeat(40)).catch((e) => e);
    expect(error).toBeInstanceOf(PromisorFetchError);
    expect(error.warnings).toEqual(["warning: the server sent nothing"]);
  });
});

describe("interleaved reads in one run (statewalker/webrun-vcs#847)", () => {
  it("each PromisorFetchError carries only its own fetch's lines", async () => {
    const local = createGitObjects(rawStorageStaging(new MemoryRawStorage()));
    const promisor = createObjectPromisor({ objects: local, promisorPacks: async () => [] });
    const gates: Array<() => void> = [];
    promisor.setFetcher({
      hasPromisorRemote: () => true,
      async fetch(ids, context) {
        // reports before and after a pause, so the two fetches' lines interleave in the run
        context?.report(`start ${ids[0]?.slice(0, 1)}`);
        await new Promise<void>((resolve) => gates.push(resolve));
        context?.report(`end ${ids[0]?.slice(0, 1)}`);
        return [];
      },
    });
    const { run, end } = promisor.startRun();
    const objects = withLazyFetch(local, promisor);
    const a = objects.get("a".repeat(40)).catch((e) => e);
    const b = objects.get("b".repeat(40)).catch((e) => e);
    while (gates.length < 2) await new Promise((r) => setTimeout(r, 1));
    for (const open of gates.splice(0)) open();
    const [ea, eb] = await Promise.all([a, b]);
    end();
    expect(run.lines).toEqual(["start a", "start b", "end a", "end b"]);
    expect(ea).toBeInstanceOf(PromisorFetchError);
    expect(ea.warnings).toEqual(["start a", "end a"]);
    expect(eb.warnings).toEqual(["start b", "end b"]);
  });
});

describe("promisorPackObjects (statewalker/webrun-vcs#819)", () => {
  it("lists the promisor packs' ids without reading any object", async () => {
    const local = createGitObjects(rawStorageStaging(new MemoryRawStorage()));
    const bytes = enc.encode("x\n");
    const blob = await local.put("blob", bytes.length, [bytes]);
    const pack: PromisorPack = { packId: "p", ids: () => [blob], has: (x) => x === blob };
    let reads = 0;
    const counting = new Proxy(local, {
      get(target, prop, receiver) {
        if (prop === "get") {
          return (id: string) => {
            reads++;
            return target.get(id);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const promisor = createObjectPromisor({ objects: counting, promisorPacks: async () => [pack] });
    expect([...(await promisor.promisorPackObjects())]).toEqual([blob]);
    expect(reads).toBe(0);
    expect(await promisor.isPromisorObject(blob)).toBe(true);
    expect(reads).toBe(1);
  });
});

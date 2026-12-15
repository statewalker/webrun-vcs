import { createMemoryRefs } from "@statewalker/vcs-core";
import { describe, expect, it } from "vitest";

import { observeRefWrites, type RepositoryEvent, RepositoryListeners } from "../../src/index.js";

const ID_A = "a".repeat(40);
const ID_B = "b".repeat(40);

describe("RepositoryListeners", () => {
  it("tells each listener in order, by kind, until removed", () => {
    const listeners = new RepositoryListeners();
    const all: string[] = [];
    const refs: string[] = [];
    const stopAll = listeners.addListener((e: RepositoryEvent) => all.push(e.type));
    listeners.addRefsChangedListener((e) => refs.push(e.type));
    listeners.addListener(() => {
      throw new Error("a failing listener");
    });
    listeners.dispatch({ type: "index-changed", paths: [] });
    listeners.dispatch({ type: "refs-changed", updates: [] });
    stopAll();
    listeners.dispatch({ type: "config-changed" });
    expect(all).toEqual(["index-changed", "refs-changed"]);
    expect(refs).toEqual(["refs-changed"]);
  });
});

describe("observeRefWrites", () => {
  it("tells once per write that changed refs, nested writes once", async () => {
    const refs = createMemoryRefs();
    let told = 0;
    const stop = observeRefWrites(refs, () => told++);
    await refs.set("refs/heads/main", ID_A);
    expect(told).toBe(1);
    await refs.setSymbolic("HEAD", "refs/heads/main");
    expect(told).toBe(2);
    const cas = await refs.compareAndSwap("refs/heads/main", ID_B, ID_A);
    expect(cas.success).toBe(false);
    expect(told).toBe(2);
    expect(await refs.remove("refs/heads/none")).toBe(false);
    expect(told).toBe(2);
    await refs.batch([{ name: "refs/heads/main", new: ID_B }]);
    expect(told).toBe(3);
    stop();
    await refs.set("refs/heads/main", ID_A);
    expect(told).toBe(3);
    // a second observer on the same store
    let other = 0;
    observeRefWrites(refs, () => other++);
    await refs.remove("refs/heads/main");
    expect(other).toBe(1);
  });

  it("tells a change of concurrent writes once, even when the last one fails", async () => {
    const refs = createMemoryRefs();
    let told = 0;
    observeRefWrites(refs, () => told++);
    const [, cas] = await Promise.all([
      refs.set("refs/heads/a", ID_A),
      refs.compareAndSwap("refs/heads/b", ID_B, ID_A),
    ]);
    expect(cas.success).toBe(false);
    expect(told).toBe(1);
  });
});

describe("RepositoryListeners: connected only while listened to (statewalker/webrun-vcs#895)", () => {
  it("connects on the first listener and disconnects after the last", () => {
    const listeners = new RepositoryListeners();
    const log: string[] = [];
    const close = listeners.setConnector(() => {
      log.push("connect");
      return () => log.push("disconnect");
    });
    expect(log).toEqual([]);
    const stopA = listeners.addListener(() => {});
    const stopB = listeners.addIndexChangedListener(() => {});
    expect(log).toEqual(["connect"]);
    stopA();
    stopA();
    expect(log).toEqual(["connect"]);
    stopB();
    expect(log).toEqual(["connect", "disconnect"]);
    const stopC = listeners.addListener(() => {});
    expect(log).toEqual(["connect", "disconnect", "connect"]);
    close();
    expect(log).toEqual(["connect", "disconnect", "connect", "disconnect"]);
    stopC();
    listeners.addListener(() => {});
    expect(log).toHaveLength(4);
  });
});

describe("observeRefWrites with values (statewalker/webrun-vcs#895)", () => {
  it("tells the refs a write changed, with their old and new values", async () => {
    const refs = createMemoryRefs();
    const told: unknown[] = [];
    const stop = observeRefWrites(refs, (changes) => told.push(changes), { values: true });
    await refs.set("refs/heads/main", ID_A);
    await refs.setSymbolic("HEAD", "refs/heads/main");
    // through the symbolic ref: both HEAD and its branch
    await refs.batch([{ name: "HEAD", new: ID_B }]);
    // the same value again: written, nothing changed
    await refs.set("refs/heads/main", ID_B);
    // HEAD's branch removed by name: HEAD no longer resolves
    await refs.batch([
      { name: "refs/heads/topic", new: ID_A },
      { name: "refs/heads/main", new: null },
    ]);
    await refs.setSymbolic("HEAD", "refs/heads/topic");
    const main = "refs/heads/main";
    const topic = "refs/heads/topic";
    expect(told).toEqual([
      [{ name: main, newId: ID_A }],
      [{ name: "HEAD", newId: ID_A, newTarget: main }],
      [
        { name: "HEAD", oldId: ID_A, newId: ID_B, oldTarget: main, newTarget: main },
        { name: main, oldId: ID_A, newId: ID_B },
      ],
      [],
      [
        { name: "HEAD", oldId: ID_B, oldTarget: main, newTarget: main },
        { name: main, oldId: ID_B },
        { name: topic, newId: ID_A },
      ],
      [{ name: "HEAD", newId: ID_A, oldTarget: main, newTarget: topic }],
    ]);
    stop();
  });

  it("reads nothing for listeners that did not ask for values", async () => {
    const refs = createMemoryRefs();
    let reads = 0;
    const get = refs.get.bind(refs);
    const resolve = refs.resolve.bind(refs);
    refs.get = (name) => {
      reads++;
      return get(name);
    };
    refs.resolve = (name) => {
      reads++;
      return resolve(name);
    };
    const told: unknown[] = [];
    observeRefWrites(refs, (changes) => told.push(changes));
    await refs.set("refs/heads/main", ID_A);
    expect(told).toEqual([[]]);
    expect(reads).toBe(0);
  });
});

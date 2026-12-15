import { SHA256_OBJECT_FORMAT } from "@statewalker/vcs-utils/hash";
import { memKvStore } from "@statewalker/webrun-storage";
import { describe, expect, it } from "vitest";
import {
  gitTransactionOrder,
  isUpdatableRefName,
  planRefBatch,
} from "../../../src/history/refs/index.js";
import { kvStoreRefs } from "../../../src/storage/adapters/index.js";

const oid = (n: number) => n.toString(16).padStart(40, "a");

describe("isUpdatableRefName", () => {
  it("accepts HEAD and valid names under refs/ only", () => {
    expect(isUpdatableRefName("HEAD")).toBe(true);
    expect(isUpdatableRefName("refs/heads/main")).toBe(true);
    for (const name of ["main", "ORIG_HEAD", "refs/heads/a..b", "heads/main", "refs/"]) {
      expect(isUpdatableRefName(name), name).toBe(false);
    }
  });
});

describe("planRefBatch", () => {
  /** A view over refs/s0 -> refs/s1 -> … -> refs/s{n} (direct). */
  const chainView = (symrefs: number) => ({
    read: (name: string) => {
      const i = Number(name.slice("refs/s".length));
      if (!name.startsWith("refs/s") || i > symrefs) return undefined;
      return i < symrefs
        ? { name, target: `refs/s${i + 1}`, storage: "loose" as never }
        : { name, objectId: oid(1), storage: "loose" as never, peeled: false };
    },
    hasChildren: () => false,
  });

  it("follows 4 symbolic refs (5 refs read, git's read limit) and refuses 5", async () => {
    const four = await planRefBatch([{ name: "refs/s0", new: oid(2) }], chainView(4));
    expect(four.ok && four.updates[0]?.name).toBe("refs/s4");
    const five = await planRefBatch([{ name: "refs/s0", new: oid(2) }], chainView(5));
    expect(five).toEqual({ ok: false, rejected: [{ name: "refs/s0", reason: "invalid-command" }] });
  });

  it("reports the requested name and the symbolic refs a command went through", async () => {
    const plan = await planRefBatch([{ name: "HEAD", new: oid(2) }], {
      read: (name) =>
        name === "HEAD"
          ? { name, target: "refs/heads/main", storage: "loose" as never }
          : name === "refs/heads/main"
            ? { name, objectId: oid(1), storage: "loose" as never, peeled: false }
            : undefined,
      hasChildren: () => false,
    });
    expect(plan).toEqual({
      ok: true,
      updates: [
        {
          name: "refs/heads/main",
          requested: "HEAD",
          current: { name: "refs/heads/main", objectId: oid(1), storage: "loose", peeled: false },
          oldValue: oid(1),
          newValue: oid(2),
          reflogAlso: ["HEAD"],
          chain: ["HEAD"],
        },
      ],
    });
  });

  // statewalker/webrun-vcs#801: HEAD read one level, as files_transaction_prepare
  describe("HEAD's log-only update (split_head_update)", () => {
    const view = (refs: Record<string, string>) => ({
      read: (name: string) => {
        const value = refs[name];
        if (value === undefined) return undefined;
        return value.startsWith("ref: ")
          ? { name, target: value.slice(5), storage: "loose" as never }
          : { name, objectId: value, storage: "loose" as never, peeled: false };
      },
      hasChildren: () => false,
    });
    const symm = {
      HEAD: "ref: refs/heads/symm",
      "refs/heads/symm": "ref: refs/heads/master",
      "refs/heads/master": oid(1),
    };

    it("records nothing on HEAD for an update of the ref HEAD names through another symbolic ref", async () => {
      const plan = await planRefBatch([{ name: "refs/heads/master", new: oid(2) }], view(symm));
      expect(plan.ok && plan.updates[0]).toMatchObject({ reflogAlso: [], chain: [] });
      expect(plan.ok && plan.updates[0]?.headSplit).toBeUndefined();
    });

    it("splits HEAD at the symbolic ref HEAD names, before its referent", async () => {
      const plan = await planRefBatch([{ name: "refs/heads/symm", new: oid(2) }], view(symm));
      const u = plan.ok ? plan.updates[0] : undefined;
      expect(u).toMatchObject({
        name: "refs/heads/master",
        reflogAlso: ["refs/heads/symm", "HEAD"],
        chain: ["refs/heads/symm"],
        headSplit: 0,
        headLogOld: null,
      });
      expect(
        gitTransactionOrder([
          { levels: ["refs/heads/symm", "refs/heads/master"], headSplit: 0 },
        ]).map((e) => e.name),
      ).toEqual(["refs/heads/symm", "HEAD", "refs/heads/master"]);
    });

    it("reaches HEAD as a level of a symbolic ref naming HEAD, with no split", async () => {
      const plan = await planRefBatch(
        [{ name: "refs/heads/x", new: oid(2) }],
        view({
          HEAD: "ref: refs/heads/master",
          "refs/heads/x": "ref: HEAD",
          "refs/heads/master": oid(1),
        }),
      );
      const u = plan.ok ? plan.updates[0] : undefined;
      expect(u).toMatchObject({
        reflogAlso: ["refs/heads/x", "HEAD"],
        chain: ["refs/heads/x", "HEAD"],
      });
      expect(u?.headSplit).toBeUndefined();
    });

    it("splits HEAD at the ref for an update of HEAD's branch", async () => {
      const plan = await planRefBatch(
        [{ name: "refs/heads/master", new: oid(2) }],
        view({ HEAD: "ref: refs/heads/master", "refs/heads/master": oid(1) }),
      );
      const u = plan.ok ? plan.updates[0] : undefined;
      expect(u).toMatchObject({ reflogAlso: ["HEAD"], headSplit: 0 });
      expect(u?.headLogOld).toBeUndefined();
    });
  });
});

describe("planRefBatch: object ids of the repository's format (#923)", () => {
  // git's update-ref --stdin: `fatal: update <ref>: invalid <old-oid>: <value>` (2.43:
  // `<oldvalue>`) for an old value that is no id of the repository's hash, before any lock
  const sha1 = oid(1);
  const sha256 = "b".repeat(64);
  const view = {
    read: (name: string) =>
      name === "refs/heads/main"
        ? { name, objectId: sha256, storage: "loose" as never, peeled: false }
        : undefined,
    hasChildren: () => false,
    objectFormat: SHA256_OBJECT_FORMAT,
  };

  it("refuses a SHA-1-wide old value in a SHA-256 repository as invalid, not mismatch", async () => {
    for (const command of [
      { name: "refs/heads/main", old: sha1, new: sha256 }, // update
      { name: "refs/heads/main", old: sha1, new: null }, // delete
      { name: "refs/heads/main", old: sha1, new: sha256.replace(/b$/, "c") },
    ]) {
      expect(await planRefBatch([command], view)).toEqual({
        ok: false,
        rejected: [{ name: "refs/heads/main", reason: "invalid-object-id" }],
      });
    }
  });

  it("refuses an old value that is no lowercase hex id of the format", async () => {
    for (const old of ["", "main", sha256.toUpperCase(), `${sha256}0`, "0".repeat(40)]) {
      const plan = await planRefBatch([{ name: "refs/heads/main", old, new: sha256 }], view);
      expect(plan, old).toEqual({
        ok: false,
        rejected: [{ name: "refs/heads/main", reason: "invalid-object-id" }],
      });
    }
  });

  it("still takes null, undefined and the format's null id as old", async () => {
    const created = await planRefBatch([{ name: "refs/heads/new", old: null, new: sha256 }], view);
    expect(created.ok).toBe(true);
    const unchecked = await planRefBatch([{ name: "refs/heads/main", new: sha256 }], view);
    expect(unchecked.ok).toBe(true);
    const matching = await planRefBatch(
      [{ name: "refs/heads/main", old: sha256, new: null }],
      view,
    );
    expect(matching.ok).toBe(true);
    // the null id of the right width is an id: compared, so a mismatch against main's value
    const zero = await planRefBatch(
      [{ name: "refs/heads/main", old: "0".repeat(64), new: sha256 }],
      view,
    );
    expect(zero).toEqual({
      ok: false,
      rejected: [{ name: "refs/heads/main", reason: "mismatch" }],
    });
  });

  it("refuses a SHA-256-wide old value in a SHA-1 repository (the default format)", async () => {
    const sha1View = { read: () => undefined, hasChildren: () => false };
    const plan = await planRefBatch([{ name: "refs/heads/x", old: sha256, new: sha1 }], sha1View);
    expect(plan).toEqual({
      ok: false,
      rejected: [{ name: "refs/heads/x", reason: "invalid-object-id" }],
    });
  });
});

describe("planRefBatch: reflogs and noDeref", () => {
  const headView = {
    read: (name: string) =>
      name === "HEAD"
        ? { name, target: "refs/heads/main", storage: "loose" as never }
        : name === "refs/heads/main"
          ? { name, objectId: oid(1), storage: "loose" as never, peeled: false }
          : undefined,
    hasChildren: () => false,
  };

  it("logs HEAD too when its branch is updated by name, as git does", async () => {
    const plan = await planRefBatch([{ name: "refs/heads/main", new: oid(2) }], headView);
    expect(plan.ok && plan.updates[0]?.reflogAlso).toEqual(["HEAD"]);
  });

  it("with noDeref, writes the symbolic ref itself but compares old with its target's value", async () => {
    const plan = await planRefBatch(
      [{ name: "HEAD", old: oid(1), new: oid(2), noDeref: true }],
      headView,
    );
    expect(plan.ok && plan.updates[0]).toMatchObject({
      name: "HEAD",
      current: { target: "refs/heads/main" },
      oldValue: oid(1),
      reflogAlso: [],
    });
    const mustNotExist = await planRefBatch(
      [{ name: "HEAD", old: null, new: oid(2), noDeref: true }],
      headView,
    );
    expect(mustNotExist).toEqual({ ok: false, rejected: [{ name: "HEAD", reason: "mismatch" }] });
  });
});

describe("interim single-ref batch (kvStoreRefs)", () => {
  it("applies one command with the batch rules, and refuses several as not-atomic", async () => {
    const refs = kvStoreRefs(memKvStore());
    expect(await refs.batch([{ name: "refs/heads/a", old: null, new: oid(1) }])).toEqual({
      ok: true,
      rejected: [],
    });
    expect(await refs.batch([{ name: "refs/heads/a", old: oid(9), new: oid(2) }])).toEqual({
      ok: false,
      rejected: [{ name: "refs/heads/a", reason: "mismatch" }],
    });
    expect((await refs.batch([{ name: "bad name", new: oid(2) }])).rejected).toEqual([
      { name: "bad name", reason: "invalid-name" },
    ]);
    const several = await refs.batch([
      { name: "refs/heads/b", new: oid(3) },
      { name: "refs/heads/c", new: oid(4) },
    ]);
    expect(several.rejected.map((r) => r.reason)).toEqual(["unsupported", "unsupported"]);
    expect(await refs.has("refs/heads/b")).toBe(false);
    expect(await refs.batch([{ name: "refs/heads/a", old: oid(1), new: null }])).toEqual({
      ok: true,
      rejected: [],
    });
    expect(await refs.has("refs/heads/a")).toBe(false);
    // Deleting a missing ref is a no-op, as in git.
    expect(await refs.batch([{ name: "refs/heads/a", new: null }])).toEqual({
      ok: true,
      rejected: [],
    });
  });
});

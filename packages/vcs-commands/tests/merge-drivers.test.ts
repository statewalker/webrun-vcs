/**
 * ll_merge's driver selection around a host's merge drivers: the command a registered
 * driver is given, `merge.<driver>.recursive` over the driver's own `recursive`, and a
 * driver that fails to run (git's `LL_MERGE_ERROR`).
 */
import { describe, expect, it } from "vitest";

import { expandMergeDriverCommand } from "../src/commands/merge-driver-command.js";
import {
  createMergeDriver,
  lowLevelMerge,
  type MergeDriverCommandRunner,
  type MergeDriverInput,
} from "../src/commands/merge-drivers.js";

const bytes = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder().decode(b);
const input = {
  path: "a.txt",
  base: bytes("base\n"),
  ours: bytes("ours\n"),
  theirs: bytes("theirs\n"),
  baseLabel: "base",
  oursLabel: "HEAD",
  theirsLabel: "side",
};

describe("lowLevelMerge with host merge drivers", () => {
  it("gives a driver its configured command (merge.<driver>.driver)", async () => {
    const seen: MergeDriverInput[] = [];
    const drivers = {
      custom: createMergeDriver(async (i) => {
        seen.push(i);
        return { content: i.theirs, conflict: false };
      }),
    };
    const merged = await lowLevelMerge(input, {
      attributes: { merge: "custom" },
      drivers,
      driverCommand: (name) => (name === "custom" ? "./merge %O %A %B" : undefined),
    });
    expect(merged.status).toBe("ok");
    expect(text(merged.content)).toBe("theirs\n");
    expect(seen[0]?.command).toBe("./merge %O %A %B");
  });

  it("merge.<driver>.recursive wins over the driver's own recursive driver", async () => {
    const drivers = {
      custom: createMergeDriver(async (i) => ({ content: i.ours, conflict: false }), {
        recursive: "binary",
      }),
    };
    // the driver's own: binary keeps the base in an inner merge
    const own = await lowLevelMerge(input, {
      attributes: { merge: "custom" },
      drivers,
      virtualAncestor: true,
    });
    expect(text(own.content)).toBe("base\n");
    // the configuration's: union keeps both sides
    const configured = await lowLevelMerge(input, {
      attributes: { merge: "custom" },
      drivers,
      virtualAncestor: true,
      recursiveDriver: () => "union",
    });
    expect(text(configured.content)).toBe("ours\ntheirs\n");
  });

  it("a driver that fails to run (error, or a throw) is git's LL_MERGE_ERROR", async () => {
    const failing = createMergeDriver(async (i) => ({
      content: i.ours,
      conflict: true,
      error: true,
    }));
    const throwing = createMergeDriver(async () => {
      throw new Error("killed");
    });
    for (const driver of [failing, throwing]) {
      const merged = await lowLevelMerge(input, {
        attributes: { merge: "custom" },
        drivers: { custom: driver },
      });
      expect(merged.status).toBe("error");
    }
  });
});

describe("lowLevelMerge with a configured driver command (ll_ext_merge, webrun-vcs#814)", () => {
  const configured = {
    attributes: { merge: "custom" },
    driverCommand: (name: string) => (name === "custom" ? "cat %B >%A" : undefined),
    configuredDriver: (name: string) => name === "custom",
  };

  it("without a runner the path is a conflict keeping ours, never a text merge", async () => {
    const merged = await lowLevelMerge(input, configured);
    expect(merged.status).toBe("conflict");
    expect(text(merged.content)).toBe("ours\n");
  });

  it("hands the command and the three versions to the runner, its answer the result", async () => {
    const seen: Array<{ driver: string; command: string; input: MergeDriverInput }> = [];
    const runner: MergeDriverCommandRunner = {
      async run(driver, command, i) {
        seen.push({ driver, command, input: i });
        return { content: i.theirs, conflict: false };
      },
    };
    const merged = await lowLevelMerge(input, { ...configured, commandRunner: runner });
    expect(merged).toEqual({ status: "ok", content: input.theirs });
    expect(seen.map((s) => [s.driver, s.command, s.input.markerSize, s.input.path])).toEqual([
      ["custom", "cat %B >%A", 7, "a.txt"],
    ]);
  });

  it("a runner's conflict and error are ll_merge's", async () => {
    for (const [answer, status] of [
      [{ conflict: true }, "conflict"],
      [{ conflict: true, error: true }, "error"],
    ] as const) {
      const runner: MergeDriverCommandRunner = {
        run: async (_d, _c, i) => ({ content: i.ours, ...answer }),
      };
      const merged = await lowLevelMerge(input, { ...configured, commandRunner: runner });
      expect(merged.status).toBe(status);
    }
  });

  it("a registered driver wins over the configured command", async () => {
    const runner: MergeDriverCommandRunner = {
      run: async () => {
        throw new Error("not run");
      },
    };
    const merged = await lowLevelMerge(input, {
      ...configured,
      commandRunner: runner,
      drivers: {
        custom: createMergeDriver(async () => ({ content: bytes("host\n"), conflict: false })),
      },
    });
    expect(text(merged.content)).toBe("host\n");
  });
});

describe("expandMergeDriverCommand (ll_ext_merge's placeholders)", () => {
  const values = {
    base: ".merge_file_a",
    ours: ".merge_file_b",
    theirs: ".merge_file_c",
    markerSize: 9,
    path: "it's here!.txt",
    baseLabel: "base",
    oursLabel: "HEAD",
    theirsLabel: "side",
  };

  it("quotes %P and the labels as sq_quote_buf, keeps unknown placeholders", () => {
    expect(expandMergeDriverCommand("d %O %A %B %L %P %S %X %Y %Q %% %", values, true)).toBe(
      "d .merge_file_a .merge_file_b .merge_file_c 9 'it'\\''s here'\\!'.txt' 'base' 'HEAD' 'side' %Q % %",
    );
  });

  it("git 2.43 leaves %S, %X and %Y as written", () => {
    expect(expandMergeDriverCommand("%S %X %Y", values, false)).toBe("%S %X %Y");
  });
});

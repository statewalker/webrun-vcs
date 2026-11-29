/**
 * Paths taken as written (`git check-ignore :/sub/../x`, statewalker/webrun-vcs#534): how
 * `rawPathSteps` resolves their components and how `matchingPatternAsWritten` walks them as
 * git's `prep_exclude` does. The native twins are vcs-commands' check-ignore-native.test.ts.
 */
import { describe, expect, it } from "vitest";

import { createIgnoreManager, PrepExcludeError, rawPathSteps } from "../../src/index.js";

describe("rawPathSteps", () => {
  it("resolves . and .. from the top, inside or above the worktree", () => {
    expect(rawPathSteps("sub/../x", "/w/top").map((s) => [s.raw, s.inside, s.above])).toEqual([
      ["sub", "sub", false],
      ["sub/..", "", false],
      ["sub/../x", "x", false],
    ]);
    expect(rawPathSteps("../top/x", "/w/top").map((s) => [s.inside, s.above])).toEqual([
      [undefined, true],
      ["", false],
      ["x", false],
    ]);
    // a sibling of the top, and anything below it, lands outside
    expect(rawPathSteps("../other/../top", "/w/top").map((s) => [s.inside, s.above])).toEqual([
      [undefined, true],
      [undefined, false],
      [undefined, true],
      ["", false],
    ]);
  });

  it("never comes back inside without the top's host path", () => {
    expect(rawPathSteps("../top/x").map((s) => [s.inside, s.above])).toEqual([
      [undefined, true],
      [undefined, false],
      [undefined, false],
    ]);
  });
});

describe("matchingPatternAsWritten", () => {
  const manager = (top = "x\n.*\n") => {
    const m = createIgnoreManager();
    m.setIgnoreFile?.("", top);
    m.setIgnoreFile?.("sub", "y\n");
    return m;
  };
  const opens = (raw: string) => ({ "": "", sub: "sub", "sub/..": "" })[raw];

  it("names each source by the directory as written", () => {
    const match = manager("x\n").matchingPatternAsWritten?.("sub/../x", false, opens);
    expect(match?.source).toEqual({ kind: "directory", directory: "sub/.." });
    expect(match?.line).toBe(1);
  });

  it("judges a raw leading directory by its own name (`..` matches `.*`)", () => {
    const match = manager().matchingPatternAsWritten?.("sub/../q", false, opens);
    expect(match).toMatchObject({ source: { kind: "directory", directory: "" }, line: 2 });
  });

  it("reads nothing for a directory that opens none", () => {
    expect(manager().matchingPatternAsWritten?.("../sub/y", false, () => undefined)).toBe(
      undefined,
    );
  });

  it("dies on an empty component it reaches", () => {
    expect(() => manager().matchingPatternAsWritten?.("sub//y", false, opens)).toThrow(
      PrepExcludeError,
    );
  });
});

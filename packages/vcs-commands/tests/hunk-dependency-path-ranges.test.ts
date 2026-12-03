/**
 * The per-path range tracking ported from GitButler's `but-hunk-dependency` (989c470): the
 * cases of its `src/ranges/tests/path.rs`, with the same expected ranges.
 */

import { describe, expect, it } from "vitest";

import { addCommitHunks, type HunkRange, intersects } from "../src/index.js";

const A = "a".repeat(40);
const B = "b".repeat(40);
const range = (commit: string, start: number, lines: number, lineShift: number): HunkRange => ({
  changeKind: "modification",
  commit,
  start,
  lines,
  lineShift,
});

describe("hunk dependency path ranges (GitButler's path.rs)", () => {
  it("stack_simple: an added line inside the hunk intersects", () => {
    const ranges = addCommitHunks([], A, "modification", [
      { oldStart: 1, oldLines: 6, newStart: 1, newLines: 7 },
    ]);
    expect(ranges.filter((r) => intersects(r, 4, 1))).toHaveLength(1);
  });

  it("adding_line_splits_range", () => {
    let ranges = addCommitHunks([], A, "modification", [
      { oldStart: 2, oldLines: 2, newStart: 2, newLines: 2 },
    ]);
    expect(ranges).toEqual([range(A, 2, 2, 0)]);
    ranges = addCommitHunks(ranges, B, "modification", [
      { oldStart: 2, oldLines: 0, newStart: 3, newLines: 1 },
    ]);
    expect(ranges).toEqual([range(A, 2, 1, 0), range(B, 3, 1, 1), range(A, 4, 1, 0)]);
  });

  it("adding_line_before_shifts_range", () => {
    let ranges = addCommitHunks([], A, "modification", [
      { oldStart: 2, oldLines: 2, newStart: 2, newLines: 2 },
    ]);
    ranges = addCommitHunks(ranges, B, "modification", [
      { oldStart: 1, oldLines: 0, newStart: 2, newLines: 1 },
    ]);
    expect(ranges).toEqual([range(B, 2, 1, 1), range(A, 3, 2, 0)]);
  });

  it("removing_line_updates_range", () => {
    let ranges = addCommitHunks([], A, "modification", [
      { oldStart: 2, oldLines: 2, newStart: 2, newLines: 3 },
    ]);
    expect(ranges).toEqual([range(A, 2, 3, 1)]);
    ranges = addCommitHunks(ranges, B, "modification", [
      { oldStart: 3, oldLines: 1, newStart: 2, newLines: 0 },
    ]);
    expect(ranges).toEqual([range(A, 2, 1, 0), range(B, 2, 0, 0), range(A, 3, 1, 0)]);
  });
});

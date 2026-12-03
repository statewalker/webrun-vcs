/**
 * GitButler's per-path line ranges (`crates/but-hunk-dependency` at 989c470, `src/ranges/
 * hunk.rs` and `src/ranges/paths.rs`): an ordered list of line ranges, each owned by the
 * commit that last wrote it, merged commit by commit from the base to the tip. The list is a
 * blame of the file at the tip, plus the points where commits deleted lines (ranges of zero
 * lines).
 */

import type { ObjectId } from "@statewalker/vcs-core";

/** How the commit that owns a range changed the file (GitButler's `TreeStatusKind`). */
export type RangeChangeKind = "addition" | "deletion" | "modification";

/** A hunk without context, in unified diff coordinates (GitButler's `InputDiffHunk`). */
export interface InputHunk {
  /** 1-based first old line; for an empty old side, the line after which it sits */
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
}

/** One range of lines owned by a commit (GitButler's `HunkRange`). */
export interface HunkRange {
  changeKind: RangeChangeKind;
  commit: ObjectId;
  /**
   * The first line (1-based). With `lines` 0 the range is the point right after line
   * `start` (0: the top of the file), as unified diffs write an empty side.
   */
  start: number;
  lines: number;
  /** How many lines up or down the range moved while tracked through the commits */
  lineShift: number;
}

const netLines = (h: InputHunk) => h.newLines - h.oldLines;

/** get_top_bottom: the edges of a range, 0 being the top of the file. */
function topBottom(start: number, lines: number): [number, number] {
  const top = lines === 0 ? start : start - 1;
  return [top, top + lines];
}

/** set_top_bottom */
function setTopBottom(range: HunkRange, top: number, bottom: number): void {
  range.lines = bottom - top;
  range.start = range.lines === 0 ? top : top + 1;
}

interface ReceiveResult {
  above?: HunkRange;
  incomingLineShiftChange: number;
  below?: HunkRange;
}

/** HunkRange::receive: what is left of `self` above and below an incoming hunk's old side. */
function receive(self: HunkRange, incomingStart: number, incomingLines: number): ReceiveResult {
  const [incomingTop, incomingBottom] = topBottom(incomingStart, incomingLines);
  const [selfTop, selfBottom] = topBottom(self.start, self.lines);
  const selfLines = self.lines;
  const selfLineShift = self.lineShift;
  let above: HunkRange | undefined;
  if (incomingTop <= selfTop) above = undefined;
  else if (incomingTop < selfBottom) {
    above = { ...self };
    setTopBottom(above, selfTop, incomingTop);
  } else above = { ...self };
  let below: HunkRange | undefined;
  if (incomingBottom >= selfBottom) below = undefined;
  else if (incomingBottom > selfTop) {
    below = { ...self };
    setTopBottom(below, incomingBottom, selfBottom);
  } else below = { ...self };

  if (!above && !below) return { incomingLineShiftChange: selfLineShift };
  const linesToDeduct = selfLines - ((above?.lines ?? 0) + (below?.lines ?? 0));
  if (linesToDeduct < 0) throw new Error("when calculating trimmed lines");
  if (above && below) {
    const totalLines = above.lines + below.lines;
    const totalNetLineShift = selfLineShift - linesToDeduct;
    // Rust's integer division truncates toward zero
    above.lineShift =
      totalLines === 0
        ? Math.trunc(totalNetLineShift / 2)
        : Math.trunc((totalNetLineShift * above.lines) / totalLines);
    below.lineShift = totalNetLineShift - above.lineShift;
  } else if (above) above.lineShift -= linesToDeduct;
  else if (below) below.lineShift -= linesToDeduct;
  return {
    ...(above ? { above } : {}),
    incomingLineShiftChange: linesToDeduct,
    ...(below ? { below } : {}),
  };
}

/**
 * PathRanges::add: one commit's hunks (in order, old coordinates against the ranges so far)
 * merged into the ranges of a path; ranges the hunks overwrite are trimmed or dropped, the
 * hunks' new sides become ranges of `commit`, and the ranges below them shift.
 */
export function addCommitHunks(
  ranges: HunkRange[],
  commit: ObjectId,
  changeKind: RangeChangeKind,
  hunks: InputHunk[],
): HunkRange[] {
  const out: HunkRange[] = [];
  const existing = ranges.slice();
  let next = 0;
  let putBack: HunkRange | undefined;
  const take = (): HunkRange | undefined => {
    if (putBack) {
      const r = putBack;
      putBack = undefined;
      return r;
    }
    return existing[next++];
  };
  let lineShift = 0;
  for (const hunk of hunks) {
    let incomingLineShift = netLines(hunk);
    for (let range = take(); range; range = take()) {
      const { above, incomingLineShiftChange, below } = receive(
        range,
        hunk.oldStart,
        hunk.oldLines,
      );
      if (above) {
        above.start += lineShift;
        if (above.start < 0) throw new Error("when calculating above.start");
        out.push(above);
      }
      incomingLineShift += incomingLineShiftChange;
      if (below) {
        putBack = below;
        break;
      }
    }
    out.push({
      changeKind,
      commit,
      start: hunk.newStart,
      lines: hunk.newLines,
      lineShift: incomingLineShift,
    });
    lineShift += netLines(hunk);
  }
  for (let range = take(); range; range = take()) {
    const start = range.start + lineShift;
    if (start < 0) throw new Error("when calculating existing_hunk_range.start");
    out.push({ ...range, start });
  }
  return out;
}

/** HunkRange::intersects (a deleted file intersects everything). */
export function intersects(self: HunkRange, start: number, lines: number): boolean {
  if (self.changeKind === "deletion") return true;
  // Special case when adding lines at the top of the file.
  if (start === 0 && lines === 0) return false;
  // Special case when only adding lines.
  if (lines === 0) return self.start <= start && self.start + self.lines > start;
  const lastLine = self.start + self.lines - 1;
  const incomingLastLine = start + lines - 1;
  if (self.lines === 0) {
    // A point inside a range: a change that only deleted lines.
    if (self.lineShift < 0) {
      const removedLast = self.start + -self.lineShift - 1;
      return self.start <= incomingLastLine && removedLast >= start;
    }
    return self.start >= start && self.start < start + lines;
  }
  return self.start <= incomingLastLine && lastLine >= start;
}

/** HunkRange::intersects_or_adjacent: `intersects`, or one ends on the line before the other. */
export function intersectsOrAdjacent(self: HunkRange, start: number, lines: number): boolean {
  if (lines === 0) {
    if (self.changeKind === "deletion") return true;
    if (self.lines === 0) return self.start <= start + 1 && self.start + 1 >= start;
    const lastLine = self.start + self.lines - 1;
    return self.start <= start + 1 && lastLine + 1 >= start;
  }
  if (self.changeKind === "deletion") return true;
  const incomingLastLine = start + lines - 1;
  if (self.lines === 0) {
    if (self.lineShift < 0) {
      const removedLast = self.start + -self.lineShift - 1;
      return self.start <= incomingLastLine + 1 && removedLast + 1 >= start;
    }
    return self.start <= incomingLastLine + 1 && self.start + 1 >= start;
  }
  const lastLine = self.start + self.lines - 1;
  return self.start <= incomingLastLine + 1 && lastLine + 1 >= start;
}

/**
 * hunk_suggests_boundary_insertion: a hunk that moves or reorders lines (a line on both
 * sides, and a last new line other than the last old one), which can leave a merge's
 * insertion point right at the boundary of an adjacent range.
 */
export function hunkSuggestsBoundaryInsertion(oldLines: string[], newLines: string[]): boolean {
  if (oldLines.length === 0 || newLines.length === 0) return false;
  const added = new Set(newLines);
  if (!oldLines.some((line) => added.has(line))) return false;
  return oldLines[oldLines.length - 1] !== newLines[newLines.length - 1];
}

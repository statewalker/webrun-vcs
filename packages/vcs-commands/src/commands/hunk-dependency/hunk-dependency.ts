/**
 * The hunk dependency map: for each uncommitted hunk (the diff of a target tree against a
 * branch tip), the commits of `base..tip` whose changed lines it overlaps. It follows
 * GitButler's `but-hunk-dependency` (989c470): the first-parent diffs of the range, without
 * context, are merged base to tip into per-path line ranges owned by commits
 * ({@link addCommitHunks}), and a hunk depends on the ranges its old side meets.
 *
 * Hunks and range tracking use xdiff's hunks without context (`xdiffHunks`, Myers, as
 * `git blame` gets them), and tree diffs come from {@link DiffCommand} with renames on;
 * a rename carries the old path's ranges to the new path.
 */

import type { Blobs, ObjectId } from "@statewalker/vcs-core";
import { FileMode } from "@statewalker/vcs-core";
import { xdiffHunks } from "@statewalker/vcs-utils";
import type { WorkingCopy } from "@statewalker/vcs-working-tree";
import type { CommandCommits, CommandTrees } from "../../git-command.js";
import { isBinaryContent } from "../../rename/git-similarity.js";
import { ChangeType } from "../../results/diff-entry.js";
import { DiffCommand } from "../diff-command.js";
import { flatTree } from "../merge-support.js";
import { readBlob } from "../ort-merge.js";
import {
  addCommitHunks,
  type HunkRange,
  hunkSuggestsBoundaryInsertion,
  type InputHunk,
  intersects,
  intersectsOrAdjacent,
  type RangeChangeKind,
} from "./path-ranges.js";

/** One uncommitted hunk and the commits it depends on. */
export interface HunkDependency {
  /** The file's path in the target */
  path: string;
  /** The file's path at the tip (another one for a rename) */
  oldPath: string;
  /**
   * The hunk in unified diff coordinates without context: old lines at the tip, new lines
   * in the target (an empty side's start is the line after which it sits)
   */
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** `text`, or `binary` (one hunk for the whole file, never given dependencies) */
  kind: "text" | "binary";
  /** The target deletes the file (the hunk removes every line) */
  deletesFile: boolean;
  /** The target adds the file */
  addsFile: boolean;
  /** The commits of the range the hunk depends on, oldest first; empty: a free hunk */
  commits: ObjectId[];
}

/** The hunks of one changed file. */
export interface HunkDependencyFile {
  path: string;
  oldPath: string;
  oldId?: ObjectId;
  newId?: ObjectId;
  oldMode?: number;
  newMode?: number;
  hunks: HunkDependency[];
}

/** What {@link computeHunkDependencies} returns. */
export interface HunkDependencyMap {
  base: ObjectId;
  tip: ObjectId;
  /** The tree the hunks lead to */
  targetTree: ObjectId;
  /** The commits of the range on the tip's first-parent line, oldest first */
  commits: ObjectId[];
  /** Those of them that are merges (their first-parent diff is what they own) */
  merges: ObjectId[];
  /** The changed files, in the tree diff's order */
  files: HunkDependencyFile[];
  /** Every hunk, file by file */
  hunks: HunkDependency[];
}

/** The stores the map reads. */
export interface HunkDependencyContext {
  workingCopy: WorkingCopy;
  trees: CommandTrees;
  blobs: Blobs;
  commits: CommandCommits;
}

/** A changed path between two trees. */
interface TreeChange {
  changeType: ChangeType;
  path: string;
  oldPath: string;
  oldId?: ObjectId;
  newId?: ObjectId;
  oldMode?: number;
  newMode?: number;
}

const isFileMode = (mode: number | undefined) =>
  mode === FileMode.REGULAR_FILE || mode === FileMode.EXECUTABLE_FILE || mode === FileMode.SYMLINK;

/** The lines of a file as xdiff splits them (each with its newline, the last maybe without). */
export function splitLines(bytes: Uint8Array): Uint8Array[] {
  const lines: Uint8Array[] = [];
  let from = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 10) {
      lines.push(bytes.subarray(from, i + 1));
      from = i + 1;
    }
  }
  if (from < bytes.length) lines.push(bytes.subarray(from));
  return lines;
}

/** A line's text without its newline, one character per byte. */
const lineText = (line: Uint8Array) => {
  const end = line[line.length - 1] === 10 ? line.length - 1 : line.length;
  let s = "";
  for (let i = 0; i < end; i++) s += String.fromCharCode(line[i] as number);
  return s;
};

/** The hunks of a diff without context, in unified diff coordinates. */
export function hunksOf(oldBytes: Uint8Array, newBytes: Uint8Array): InputHunk[] {
  return xdiffHunks(oldBytes, newBytes).map((c) => ({
    oldStart: c.chg1 > 0 ? c.i1 + 1 : c.i1,
    oldLines: c.chg1,
    newStart: c.chg2 > 0 ? c.i2 + 1 : c.i2,
    newLines: c.chg2,
  }));
}

/** The changes between two trees (an absent old tree: every file added). */
async function treeChanges(
  context: HunkDependencyContext,
  oldTree: ObjectId | undefined,
  newTree: ObjectId,
): Promise<TreeChange[]> {
  if (oldTree === undefined) {
    const out: TreeChange[] = [];
    for (const [path, entry] of await flatTree(context.trees, newTree)) {
      out.push({
        changeType: ChangeType.ADD,
        path,
        oldPath: path,
        newId: entry.objectId,
        newMode: entry.mode,
      });
    }
    return out;
  }
  if (oldTree === newTree) return [];
  const entries = await new DiffCommand(context.workingCopy)
    .setOldTree(oldTree)
    .setNewTree(newTree)
    .setRenames(true)
    .call();
  return entries.map((e) => {
    const path = (e.newPath ?? e.oldPath) as string;
    return {
      changeType: e.changeType,
      path: e.changeType === ChangeType.DELETE ? (e.oldPath as string) : path,
      oldPath: (e.oldPath ?? e.newPath) as string,
      ...(e.oldId !== undefined && e.changeType !== ChangeType.ADD ? { oldId: e.oldId } : {}),
      ...(e.newId !== undefined && e.changeType !== ChangeType.DELETE ? { newId: e.newId } : {}),
      ...(e.oldMode !== undefined && e.changeType !== ChangeType.ADD ? { oldMode: e.oldMode } : {}),
      ...(e.newMode !== undefined && e.changeType !== ChangeType.DELETE
        ? { newMode: e.newMode }
        : {}),
    };
  });
}

/** A commit's tree, or undefined. */
async function treeOf(context: HunkDependencyContext, id: ObjectId): Promise<ObjectId> {
  const commit = await context.commits.load(id);
  if (!commit) throw new Error(`unable to parse commit ${id}`);
  return commit.tree;
}

/**
 * The commits of `base..tip` on the tip's first-parent line, oldest first: the walk stops at
 * `base` or at a commit `base` reaches.
 */
export async function firstParentRange(
  context: HunkDependencyContext,
  base: ObjectId,
  tip: ObjectId,
): Promise<{ id: ObjectId; parents: ObjectId[]; tree: ObjectId }[]> {
  const out: { id: ObjectId; parents: ObjectId[]; tree: ObjectId }[] = [];
  let id: ObjectId | undefined = tip;
  while (id !== undefined && id !== base) {
    if (await context.commits.isAncestor(id, base)) break;
    const commit = await context.commits.load(id);
    if (!commit) throw new Error(`unable to parse commit ${id}`);
    out.push({ id, parents: commit.parents, tree: commit.tree });
    id = commit.parents[0];
  }
  return out.reverse();
}

/**
 * The ranges a hunk's old side meets, after GitButler's `WorkspaceRanges::intersection`:
 * - lines the hunk removes depend on the ranges holding them (what `git blame` names for
 *   them), and on a range of a commit that deleted the file;
 * - lines it adds between two lines (`oldLines` 0) follow GitButler's rule: a range the point
 *   lies inside (`HunkRange::intersects`), any range of a commit that added or deleted the
 *   file ("for additions and deletions, we consider the hunk to always intersect");
 * - an adjacent range counts where GitButler counts it (`intersects_or_adjacent`): "the
 *   worktree hunk is a pure insertion (old_lines == 0) AND the commit range is a deletion
 *   point (hr.lines == 0)", or "the hunk content signals a reorder/move (not a plain
 *   substitution) via `hunk_suggests_boundary_insertion`".
 */
export function dependentRanges(
  ranges: HunkRange[],
  hunk: InputHunk,
  removed: string[],
  added: string[],
): HunkRange[] {
  const start = hunk.oldStart;
  const lines = hunk.oldLines;
  const moves = lines > 0 && hunkSuggestsBoundaryInsertion(removed, added);
  return ranges.filter((hr) => {
    if (hr.changeKind === "deletion") return true;
    if (lines === 0) {
      if (hr.changeKind === "addition") return true;
      if (intersects(hr, start, lines)) return true;
      return hr.lines === 0 && intersectsOrAdjacent(hr, start, lines);
    }
    if (hr.lines > 0 && hr.start <= start + lines - 1 && hr.start + hr.lines - 1 >= start) {
      return true;
    }
    return moves && intersectsOrAdjacent(hr, start, lines);
  });
}

const changeKindOf = (type: ChangeType): RangeChangeKind =>
  type === ChangeType.ADD ? "addition" : type === ChangeType.DELETE ? "deletion" : "modification";

/** The content of one side of a change, or empty. */
async function sideBytes(context: HunkDependencyContext, id: ObjectId | undefined) {
  return id === undefined ? new Uint8Array(0) : readBlob(context.blobs, id);
}

/**
 * The hunk dependency map of `targetTree` against `tip`, over the commits of `base..tip`
 * on the tip's first-parent line.
 *
 * @example
 * ```typescript
 * const map = await computeHunkDependencies(context, base, tip, worktreeTree);
 * for (const h of map.hunks) console.log(h.path, h.oldStart, h.commits);
 * ```
 */
export async function computeHunkDependencies(
  context: HunkDependencyContext,
  base: ObjectId,
  tip: ObjectId,
  targetTree: ObjectId,
): Promise<HunkDependencyMap> {
  const range = await firstParentRange(context, base, tip);
  const order = new Map(range.map((c, i) => [c.id, i]));
  const paths = new Map<string, HunkRange[]>();
  for (const commit of range) {
    const parent = commit.parents[0];
    const parentTree = parent !== undefined ? await treeOf(context, parent) : undefined;
    for (const change of await treeChanges(context, parentTree, commit.tree)) {
      if (
        (change.oldMode !== undefined && !isFileMode(change.oldMode)) ||
        (change.newMode !== undefined && !isFileMode(change.newMode))
      ) {
        continue;
      }
      const oldBytes = await sideBytes(context, change.oldId);
      const newBytes = await sideBytes(context, change.newId);
      // binary changes are skipped, as GitButler skips changes without hunks
      if (isBinaryContent(oldBytes) || isBinaryContent(newBytes)) continue;
      let ranges = paths.get(change.oldPath) ?? [];
      if (change.oldPath !== change.path) paths.delete(change.oldPath);
      if (change.changeType === ChangeType.ADD) ranges = paths.get(change.path) ?? [];
      const hunks = hunksOf(oldBytes, newBytes);
      if (hunks.length === 0) {
        paths.set(change.path, ranges);
        continue;
      }
      paths.set(
        change.path,
        addCommitHunks(ranges, commit.id, changeKindOf(change.changeType), hunks),
      );
    }
  }

  const tipTree = await treeOf(context, tip);
  const files: HunkDependencyFile[] = [];
  for (const change of await treeChanges(context, tipTree, targetTree)) {
    if (
      (change.oldMode !== undefined && !isFileMode(change.oldMode)) ||
      (change.newMode !== undefined && !isFileMode(change.newMode))
    ) {
      continue;
    }
    const oldBytes = await sideBytes(context, change.oldId);
    const newBytes = await sideBytes(context, change.newId);
    const deletesFile = change.changeType === ChangeType.DELETE;
    const addsFile = change.changeType === ChangeType.ADD;
    const file: HunkDependencyFile = {
      path: change.path,
      oldPath: change.oldPath,
      ...(change.oldId !== undefined ? { oldId: change.oldId } : {}),
      ...(change.newId !== undefined ? { newId: change.newId } : {}),
      ...(change.oldMode !== undefined ? { oldMode: change.oldMode } : {}),
      ...(change.newMode !== undefined ? { newMode: change.newMode } : {}),
      hunks: [],
    };
    if (isBinaryContent(oldBytes) || isBinaryContent(newBytes)) {
      if (change.oldId === change.newId) continue;
      file.hunks.push({
        path: change.path,
        oldPath: change.oldPath,
        oldStart: 0,
        oldLines: 0,
        newStart: 0,
        newLines: 0,
        kind: "binary",
        deletesFile,
        addsFile,
        commits: [],
      });
      files.push(file);
      continue;
    }
    const oldLines = splitLines(oldBytes);
    const newLines = splitLines(newBytes);
    const ranges = paths.get(change.oldPath) ?? [];
    for (const hunk of hunksOf(oldBytes, newBytes)) {
      const oldFrom = hunk.oldLines > 0 ? hunk.oldStart - 1 : hunk.oldStart;
      const newFrom = hunk.newLines > 0 ? hunk.newStart - 1 : hunk.newStart;
      const removed = oldLines.slice(oldFrom, oldFrom + hunk.oldLines).map(lineText);
      const added = newLines.slice(newFrom, newFrom + hunk.newLines).map(lineText);
      const owners = new Set(dependentRanges(ranges, hunk, removed, added).map((r) => r.commit));
      const commits = [...owners].sort(
        (a, b) => (order.get(a) as number) - (order.get(b) as number),
      );
      file.hunks.push({
        path: change.path,
        oldPath: change.oldPath,
        ...hunk,
        kind: "text",
        deletesFile,
        addsFile,
        commits,
      });
    }
    if (file.hunks.length > 0) files.push(file);
  }
  return {
    base,
    tip,
    targetTree,
    commits: range.map((c) => c.id),
    merges: range.filter((c) => c.parents.length > 1).map((c) => c.id),
    files,
    hunks: files.flatMap((f) => f.hunks),
  };
}

/**
 * A file's content at the tip with the given hunks of it applied (each hunk's new lines in
 * place of its old ones), byte for byte.
 */
export function applyHunks(
  oldBytes: Uint8Array,
  newBytes: Uint8Array,
  hunks: HunkDependency[],
  selected: (hunk: HunkDependency) => boolean,
): Uint8Array {
  const oldLines = splitLines(oldBytes);
  const newLines = splitLines(newBytes);
  const parts: Uint8Array[] = [];
  let at = 0;
  for (const hunk of hunks) {
    if (!selected(hunk)) continue;
    const oldFrom = hunk.oldLines > 0 ? hunk.oldStart - 1 : hunk.oldStart;
    const newFrom = hunk.newLines > 0 ? hunk.newStart - 1 : hunk.newStart;
    parts.push(...oldLines.slice(at, oldFrom));
    parts.push(...newLines.slice(newFrom, newFrom + hunk.newLines));
    at = oldFrom + hunk.oldLines;
  }
  parts.push(...oldLines.slice(at));
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

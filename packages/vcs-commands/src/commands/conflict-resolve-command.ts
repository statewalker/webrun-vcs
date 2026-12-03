/**
 * Resolving a GitButler conflicted commit (see `conflicted-commit.ts`) without a checkout: no
 * git counterpart (statewalker/webrun-vcs#853). The commit's conflicted paths come from its
 * `.conflict-files`; each is taken from our side (`.conflict-side-0`, git's stage 2), their
 * side (`.conflict-side-1`, stage 3), the base (`.conflict-base-0`, stage 1) or a given blob,
 * as a checkout's `git checkout --ours|--theirs <path>` (or `git show :1:<path>`, or a file
 * written by hand) followed by `git add` would.
 *
 * @example
 * ```typescript
 * const { paths } = await git.conflictResolve().setCommit("topic~1").callList();
 * // ["a.txt", "b.txt"]
 * const result = await git
 *   .conflictResolve()
 *   .setCommit("topic~1")
 *   .resolve("a.txt", "theirs")
 *   .resolve("b.txt", { blob: blobId })
 *   .call();
 * // result.resolved: true, result.commit: the resolved commit, result.updates: refs moved
 * ```
 *
 * The new commit has the conflicted commit's parents, author, other headers and message
 * (without its `gitbutler-conflicted` header, `[conflict] ` prefix and `GitButler-Conflict`
 * trailer once every path is resolved; a signature is dropped), the current committer and
 * the auto-resolved tree with the chosen entries. GitButler's format keeps whole side trees,
 * not stages, and a stage may come from another path of its side (a rename, a rename/delete,
 * a directory/file conflict's `<path>~<label>`), so a side is taken from the index stages of
 * the commit's merge made again (merge-ort over its base, ours and theirs with replay's
 * options; statewalker/webrun-vcs#860), never looked up in the side tree. A side with no stage
 * at the path (a modify/delete or rename/delete conflict) resolves it by removing the path, as
 * `git rm` does. When the merge made again no longer gives the stages the commit records (the
 * configuration changed since the replay), taking a side is refused (`ConflictResolveError`)
 * and the path is resolved with a blob. Resolving only
 * some paths writes a commit that is still conflicted: the same sides and base, the chosen
 * entries in its auto-resolution, only the remaining paths in `.conflict-files` and the
 * header's count.
 *
 * The commit's descendants on local branches (and a detached HEAD) are then replayed onto it
 * as `ReplayCommand.setConflicts("keep")` replays them (a descendant may stay, become or
 * stop being conflicted), and the branches at the commit or at a descendant move in one ref
 * transaction (a detached HEAD in a second one, as replay's), reflog
 * `conflict resolve <commit>`. Like `git replay`, the index and the worktree are not touched,
 * even when the checked-out branch moves.
 */

import { formatPersonIdent, type ObjectId } from "@statewalker/vcs-core";
import { compareGitPaths } from "@statewalker/vcs-utils/encoding";

import { GitCommand } from "../git-command.js";
import {
  addConflictMarkersB,
  CONFLICT_TREE_ENTRIES,
  type ConflictEntries,
  conflictedHeaderOf,
  conflictedPaths,
  conflictTreeEntries,
  HEADERS_CONFLICTED_FIELD,
  messageIsConflictedB,
  parseConflictEntries,
  stripConflictMarkersB,
  writeConflictedTree,
} from "./conflicted-commit.js";
import { committerIdentOf } from "./git-ident.js";
import { flatTree, storeFlatTreeOver } from "./merge-support.js";
import type { OrtConflict } from "./ort-merge.js";
import { mergeStoredTrees, storedBase } from "./ort-recursive.js";
import { PlumbingError } from "./plumbing-command.js";
import {
  commitRefUpdates,
  type RefUpdate,
  ReplayCommand,
  type ReplayConflictedCommit,
  replayMergeOptions,
} from "./replay-command.js";

/** How a conflicted path is resolved. */
export type ConflictResolution =
  | "ours"
  | "theirs"
  | "base"
  | {
      /** The blob to take */
      blob: ObjectId;
      /** Its mode (default: our side's, else their side's, else 100644) */
      mode?: number;
    };

/** What `callList()` gives: the commit's conflicted paths. */
export interface ConflictList {
  /** The conflicted commit */
  commit: ObjectId;
  /** Every conflicted path once, in git's path order */
  paths: string[];
  /** Its `.conflict-files` */
  entries: ConflictEntries;
}

/** What `call()` gives. */
export interface ConflictResolveResult {
  /** The conflicted commit resolved */
  original: ObjectId;
  /** The commit written for it */
  commit: ObjectId;
  /** Whether every path is resolved (the commit is no longer conflicted) */
  resolved: boolean;
  /** The paths still conflicted, in git's path order */
  remaining: string[];
  /** The ref updates made, in one transaction */
  updates: RefUpdate[];
  /** The descendants the replay wrote conflicted */
  conflictedDescendants: ReplayConflictedCommit[];
}

/** A refusal (not a conflicted commit, a path it does not list, ...). */
export class ConflictResolveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictResolveError";
  }
}

/** A conflicted commit as read: its raw parts and synthetic trees. */
interface ConflictedCommit {
  id: ObjectId;
  header: string;
  message: string;
  autoResolution: ObjectId;
  base: ObjectId;
  ours: ObjectId;
  theirs: ObjectId;
  entries: ConflictEntries;
}

/** Resolves a conflicted commit: see the module documentation. */
export class ConflictResolveCommand extends GitCommand<ConflictResolveResult> {
  private commitName?: string;
  private readonly resolutions = new Map<string, ConflictResolution>();

  /** The conflicted commit (any revision naming a commit). */
  setCommit(revision: string): this {
    this.checkCallable();
    this.commitName = revision;
    return this;
  }

  /** Resolves `path` (one of the commit's conflicted paths) with `resolution`. */
  resolve(path: string, resolution: ConflictResolution): this {
    this.checkCallable();
    this.resolutions.set(path, resolution);
    return this;
  }

  /** The commit's conflicted paths, nothing written. */
  async callList(): Promise<ConflictList> {
    this.checkCallable();
    const conflicted = await this.readConflicted();
    return {
      commit: conflicted.id,
      paths: conflictedPaths(conflicted.entries),
      entries: conflicted.entries,
    };
  }

  async call(): Promise<ConflictResolveResult> {
    this.checkCallable();
    this.setCallable(false);
    const c = await this.readConflicted();
    const listed = new Set(conflictedPaths(c.entries));
    if (this.resolutions.size === 0) throw new ConflictResolveError("no path to resolve");
    for (const path of this.resolutions.keys()) {
      if (!listed.has(path)) {
        throw new ConflictResolveError(`'${path}' is not conflicted in ${c.id}`);
      }
    }

    // the auto-resolution with the chosen entries
    const trees = this.trees;
    const sides = {
      ours: await flatTree(trees, c.ours),
      theirs: await flatTree(trees, c.theirs),
      base: await flatTree(trees, c.base),
    };
    const auto = await flatTree(trees, c.autoResolution);
    // the stage entries, as merge-ort leaves them in the index: the merge replay made, made again
    const stages = needsStages(this.resolutions) ? await this.stagesOf(c) : undefined;
    const target = new Map(auto);
    for (const [path, resolution] of this.resolutions) {
      if (typeof resolution === "string") {
        // \`git checkout --ours|--theirs\` (or the base stage) and \`git add\`; a side with no
        // stage at the path is the side's deletion (\`git rm\`)
        const entry = stages?.get(path)?.[resolution];
        if ((entry !== undefined) !== stageListOf(c.entries, resolution).includes(path)) {
          // the merge made again disagrees with what replay recorded (its configuration or drivers changed)
          throw new ConflictResolveError(
            `cannot take ${resolution} for '${path}': the merge no longer gives the stages ${c.id} records; resolve it with a blob`,
          );
        }
        if (entry) target.set(path, { objectId: entry.objectId, mode: entry.mode });
        else target.delete(path);
      } else {
        if (!(await this.blobs.has(resolution.blob))) {
          throw new ConflictResolveError(`blob ${resolution.blob} not found`);
        }
        const mode =
          resolution.mode ?? sides.ours.get(path)?.mode ?? sides.theirs.get(path)?.mode ?? 0o100644;
        target.set(path, { objectId: resolution.blob, mode });
      }
    }
    const resolvedTree = await storeFlatTreeOver(trees, c.autoResolution, auto, target);
    const keep = (paths: string[]) => paths.filter((p) => !this.resolutions.has(p));
    const entries: ConflictEntries = {
      ancestorEntries: keep(c.entries.ancestorEntries),
      ourEntries: keep(c.entries.ourEntries),
      theirEntries: keep(c.entries.theirEntries),
    };
    const remaining = conflictedPaths(entries);
    const resolved = remaining.length === 0;
    const tree = resolved
      ? resolvedTree
      : await writeConflictedTree(trees, this.blobs, {
          autoResolution: resolvedTree,
          base: c.base,
          ours: c.ours,
          theirs: c.theirs,
          entries,
        });
    const commit = await this.writeCommit(c, tree, resolved ? undefined : remaining.length);

    // the descendants, replayed onto the new commit
    const replay = new ReplayCommand(this._workingCopy)
      .setConflicts("keep")
      .setOnto(commit)
      .setContained(true)
      .addRevision("--branches")
      .addRevision(`^${c.id}`)
      .configureWalk((walk) => walk.addAncestryPath(c.id));
    const head = await this.refsStore.get("HEAD").catch(() => undefined);
    const detached = !(head !== undefined && "target" in head);
    if (detached) replay.addRevision("HEAD");
    let plan: Awaited<ReturnType<ReplayCommand["plan"]>>;
    try {
      plan = await replay.plan();
    } catch (e) {
      if (e instanceof PlumbingError) throw new ConflictResolveError(e.message);
      throw e;
    }
    const updates: RefUpdate[] = [];
    // the branches (and a detached HEAD) at the conflicted commit itself
    const names: string[] = [];
    for await (const ref of this.refsStore.list("refs/heads/")) names.push(ref.name);
    names.sort(compareGitPaths);
    for (const name of names) {
      const id = (await this.refsStore.resolve(name).catch(() => undefined))?.objectId;
      if (id === c.id) updates.push({ name, old: c.id, new: commit });
    }
    updates.push(...(plan?.updates ?? []));
    if (detached) {
      const id = (await this.refsStore.resolve("HEAD").catch(() => undefined))?.objectId;
      if (id === c.id) updates.push({ name: "HEAD", old: c.id, new: commit });
    }
    try {
      await commitRefUpdates(
        this.refsStore,
        updates,
        this.reflogLine(`conflict resolve ${c.id}`),
        this.objectFormat.nullId,
      );
    } catch (e) {
      if (e instanceof PlumbingError) throw new ConflictResolveError(e.message);
      throw e;
    }
    return {
      original: c.id,
      commit,
      resolved,
      remaining,
      updates,
      conflictedDescendants: replay.getConflictedCommits(),
    };
  }

  /**
   * The index stages of the merge a conflicted commit records (merge-ort over its base, ours and
   * theirs trees with replay's options), by path: a renamed or directory/file path's stages come
   * from other paths of the side trees, so they are never looked up there.
   */
  private async stagesOf(c: ConflictedCommit): Promise<Map<string, OrtConflict>> {
    const trees = this.trees;
    // replay's labels name the paths merge-ort moves an entry to (\`<path>~<label>\`): ours is
    // the parent's abbreviation (its length may have grown since), theirs the original pick's,
    // which the commit does not keep; both are made again as names no path holds and matched to
    // the recorded paths after
    const parent = /^parent ([0-9a-f]+)$/m.exec(c.header)?.[1];
    const merge = await mergeStoredTrees(
      { trees, blobs: this.blobs },
      storedBase(c.base, "base", () => flatTree(trees, c.base)),
      c.ours,
      c.theirs,
      {
        ...replayMergeOptions(this.workingCopy, this.worktreeOrNone(), this.mergeDriverCommands),
        oursLabel: OURS_LABEL,
        theirsLabel: THEIRS_LABEL,
        baseLabel: "base",
      },
    );
    const out = new Map<string, OrtConflict>();
    const moved: { conflict: OrtConflict; path: string; ours: boolean }[] = [];
    for (const conflict of merge.conflicts.values()) {
      const at = movedAt(conflict.stagePath);
      if (at) moved.push({ conflict, ...at });
      else out.set(conflict.stagePath, conflict);
    }
    // a moved path: the recorded \`<path>~<label>[_<n>]\` of that side no other stage claims (a
    // git label holds no \`~\` or \`/\`; ours names the parent, theirs does not)
    const recorded = conflictedPaths(c.entries).filter((p) => !out.has(p));
    for (const { conflict, path, ours } of moved) {
      const prefix = `${path}~`;
      const candidates = recorded.filter((p) => {
        if (!p.startsWith(prefix)) return false;
        const rest = p.slice(prefix.length);
        if (rest.includes("/") || rest.includes("~")) return false;
        const label = rest.replace(/_\d+$/, "");
        const namesParent =
          parent !== undefined && /^[0-9a-f]{4,}$/.test(label) && parent.startsWith(label);
        return namesParent === ours;
      });
      if (candidates.length === 1) out.set(candidates[0] as string, conflict);
    }
    return out;
  }

  /** The worktree, none in a bare repository (its attributes are read from it). */
  private worktreeOrNone() {
    try {
      return this.worktreeAccess;
    } catch {
      return undefined;
    }
  }

  /** The commit named and its conflict, or a refusal. */
  private async readConflicted(): Promise<ConflictedCommit> {
    if (this.commitName === undefined) throw new ConflictResolveError("no commit given");
    const resolver = this.revisionResolver();
    const named = await resolver.resolve(this.commitName).catch(() => undefined);
    const id = named && (await resolver.commitReference(named).catch(() => undefined));
    if (!id) throw new ConflictResolveError(`not a commit: ${this.commitName}`);
    const raw = latin1(await this.readObject(id));
    const split = raw.indexOf("\n\n");
    const header = split >= 0 ? raw.slice(0, split) : raw;
    const message = split >= 0 ? raw.slice(split + 2) : "";
    const tree = await this.commits.getTree(id);
    const meta = tree ? await conflictTreeEntries(this.trees, tree) : new Map<string, ObjectId>();
    const synthetic = [...meta.keys()].some(
      (n) => n === CONFLICT_TREE_ENTRIES.autoResolution || n.startsWith(".conflict-"),
    );
    if (
      (conflictedHeaderOf(header) === undefined && !messageIsConflictedB(message)) ||
      !synthetic
    ) {
      throw new ConflictResolveError(`${id} is not a conflicted commit`);
    }
    const get = (name: string) => {
      const value = meta.get(name);
      if (!value) throw new ConflictResolveError(`malformed conflicted commit ${id}: no ${name}`);
      return value;
    };
    const filesBlob = get(CONFLICT_TREE_ENTRIES.conflictFiles);
    const content = await this.blobs.load(filesBlob);
    if (!content) throw new ConflictResolveError(`unable to read ${filesBlob}`);
    const chunks: Uint8Array[] = [];
    for await (const chunk of content) chunks.push(chunk);
    const entries = parseConflictEntries(new TextDecoder().decode(concat(chunks)));
    return {
      id,
      header,
      message,
      autoResolution: get(CONFLICT_TREE_ENTRIES.autoResolution),
      base: get(CONFLICT_TREE_ENTRIES.base),
      ours: get(CONFLICT_TREE_ENTRIES.ours),
      theirs: get(CONFLICT_TREE_ENTRIES.theirs),
      entries,
    };
  }

  /**
   * The resolved commit: the conflicted one's header lines with the new tree and committer,
   * the signatures dropped, the conflict header rewritten (`conflicted`: the count still
   * conflicted) or removed with the message's marks.
   */
  private async writeCommit(
    c: ConflictedCommit,
    tree: ObjectId,
    conflicted: number | undefined,
  ): Promise<ObjectId> {
    const dropped = new Set(["gpgsig", "gpgsig-sha256", HEADERS_CONFLICTED_FIELD]);
    let out = "";
    let skipping = false;
    for (const line of c.header.split("\n")) {
      if (line.startsWith(" ")) {
        if (!skipping) out += `${line}\n`;
        continue;
      }
      const key = line.slice(0, line.indexOf(" ") >= 0 ? line.indexOf(" ") : line.length);
      skipping = dropped.has(key);
      if (skipping) continue;
      if (key === "tree") out += `tree ${tree}\n`;
      else if (key === "committer") {
        const now = this.clock();
        const ident = formatPersonIdent(committerIdentOf(this._workingCopy, { now }));
        out += `committer ${latin1(new TextEncoder().encode(ident))}\n`;
      } else out += `${line}\n`;
    }
    let message = c.message;
    if (conflicted !== undefined) {
      out += `${HEADERS_CONFLICTED_FIELD} ${conflicted}\n`;
      message = addConflictMarkersB(message);
    } else {
      message = stripConflictMarkersB(message);
      if (message !== "" && !message.endsWith("\n")) message += "\n";
    }
    const bytes = latin1Bytes(`${out}\n${message}`);
    const objects = this._workingCopy.history?.objects;
    if (!objects) throw new Error("WorkingCopy.history.objects is required");
    return objects.put("commit", bytes.length, [bytes]);
  }

  private async readObject(id: ObjectId): Promise<Uint8Array> {
    const object = await this._workingCopy.history?.objects?.get(id);
    if (!object) throw new ConflictResolveError(`unable to read ${id}`);
    if (object.bytes) return object.bytes;
    const chunks: Uint8Array[] = [];
    for await (const c of object.content) chunks.push(c);
    return concat(chunks);
  }
}

/** The labels of a merge made again: names no path holds, matched to the recorded ones after. */
const OURS_LABEL = "\u0001ours";
const THEIRS_LABEL = "\u0001theirs";

/** The path a stage path of a merge made again was moved from, and whether ours moved it. */
function movedAt(stagePath: string): { path: string; ours: boolean } | undefined {
  for (const [label, ours] of [
    [OURS_LABEL, true],
    [THEIRS_LABEL, false],
  ] as const) {
    const at = stagePath.indexOf(`~${label}`);
    if (at >= 0) return { path: stagePath.slice(0, at), ours };
  }
  return undefined;
}

/** Whether a resolution takes a stage (rather than a given blob). */
function needsStages(resolutions: Map<string, ConflictResolution>): boolean {
  for (const r of resolutions.values()) if (typeof r === "string") return true;
  return false;
}

/** The `.conflict-files` list of a side's stage. */
function stageListOf(entries: ConflictEntries, side: "ours" | "theirs" | "base"): string[] {
  if (side === "ours") return entries.ourEntries;
  if (side === "theirs") return entries.theirEntries;
  return entries.ancestorEntries;
}

function concat(chunks: Uint8Array[]): Uint8Array {
  let size = 0;
  for (const c of chunks) size += c.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

function latin1(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return out;
}

function latin1Bytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

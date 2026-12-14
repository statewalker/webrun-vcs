/**
 * Auto maintenance for code that writes through `History` alone (no `GitCommand`): git's
 * `gc --auto` decision (`need_to_gc` in builtin/gc.c) and the gc it then runs. `git maintenance
 * run --auto` with the default strategy runs only this gc task, so the same thresholds apply.
 *
 * - `gc.autoPackLimit` (default 50): more packs than this (those with a `.keep` aside) need a
 *   full repack;
 * - `gc.auto` (default 6700): the loose objects, estimated as 256 times those in `objects/17`,
 *   above it need an incremental repack and a prune.
 *
 * 0 or less turns a check off; `gc.auto` at 0 turns both off.
 */
import type { FilesApi, GitObjects } from "@statewalker/vcs-core";
import { joinPath, objectFormatOf } from "@statewalker/vcs-core";
import type { ObjectFormat } from "@statewalker/vcs-utils/hash";
import type { GitHostEnvironment } from "@statewalker/vcs-working-tree";
import { type GcOptions, type GcResult, gc, readAutoGcLimits } from "../gc.js";
import { looseFileNamePattern } from "../object-names.js";

/** The thresholds `need_to_gc` weighs (see `readAutoGcLimits`). */
export interface AutoGcLimits {
  gcAuto: number;
  autoPackLimit: number;
}

/**
 * Which of git's auto gc conditions holds in the objects directory `objectsDir`: `"packs"` (too
 * many packs), `"loose"` (too many loose objects), or undefined (no auto gc needed).
 */
export async function autoGcWork(
  files: FilesApi,
  objectsDir: string,
  limits: AutoGcLimits,
  objectFormat?: ObjectFormat,
): Promise<"packs" | "loose" | undefined> {
  if (limits.gcAuto <= 0) return undefined;
  const names = async (dir: string): Promise<string[]> => {
    const out: string[] = [];
    try {
      for await (const info of files.list(joinPath(objectsDir, dir))) out.push(info.name);
    } catch {
      // a directory that cannot be listed counts as empty
    }
    return out;
  };
  if (limits.autoPackLimit > 0) {
    const inPackDir = new Set(await names("pack"));
    // too_many_packs counts the packs git loads (a `.idx` with its `.pack`), not kept ones
    let packs = 0;
    for (const name of inPackDir) {
      if (!name.endsWith(".pack")) continue;
      const base = name.slice(0, -5);
      if (inPackDir.has(`${base}.idx`) && !inPackDir.has(`${base}.keep`)) packs++;
    }
    if (packs > limits.autoPackLimit) return "packs";
  }
  // too_many_loose_objects: one fan-out directory against the limit / 256, rounded up; names
  // of the repository's format only (for_each_loose_file_in_objdir)
  const loose = objectFormat ? looseFileNamePattern(objectFormat) : /^[0-9a-f]{38}$|^[0-9a-f]{62}$/;
  const inSeventeen = (await names("17")).filter((n) => loose.test(n)).length;
  return inSeventeen > Math.ceil(limits.gcAuto / 256) ? "loose" : undefined;
}

/** Where `needsAutoGc` looks: a files backend (`createGitFilesBackend`'s result fits). */
export interface AutoGcTarget {
  files: FilesApi;
  /** Path of the `.git` directory within `files` (default ".git"). */
  gitDir?: string;
  /** The object kernel, for its object format (default SHA-1). */
  objects?: GitObjects;
  /** The host, whose global and system config git reads too (as `gc` takes it). */
  environment?: GitHostEnvironment;
}

/**
 * git's `need_to_gc`: whether `git gc --auto` (and `git maintenance run --auto`) would do work,
 * from the configuration's `gc.auto` and `gc.autoPackLimit` and the objects directory.
 */
export async function needsAutoGc(target: AutoGcTarget): Promise<boolean> {
  const gitDir = target.gitDir ?? ".git";
  const limits = await readAutoGcLimits(target.files, gitDir, target.environment);
  const format = target.objects ? objectFormatOf(target.objects) : undefined;
  return (
    (await autoGcWork(target.files, joinPath(gitDir, "objects"), limits, format)) !== undefined
  );
}

/**
 * `git gc --auto` for History users: runs `gc({ ...options, auto: true })` when `needsAutoGc`
 * says so, and returns its result; undefined when there was nothing to do. Call it after
 * writes (a commit, a bulk check-in), as git's commands run `gc --auto` after theirs.
 *
 * @example
 * ```typescript
 * const backend = await createGitFilesBackend({ files });
 * // ... commits written through backend.history ...
 * await maybeAutoGc(backend); // packs and prunes once gc.auto or gc.autoPackLimit is passed
 * ```
 */
export async function maybeAutoGc(options: Omit<GcOptions, "auto">): Promise<GcResult | undefined> {
  const objects = options.objects ?? options.history.objects;
  if (
    !(await needsAutoGc({
      files: options.files,
      ...(options.gitDir ? { gitDir: options.gitDir } : {}),
      ...(objects ? { objects } : {}),
      ...(options.environment ? { environment: options.environment } : {}),
    }))
  )
    return undefined;
  return gc({ ...options, auto: true });
}

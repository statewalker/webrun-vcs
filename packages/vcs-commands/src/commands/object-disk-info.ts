/**
 * What an object takes on disk, as git's `odb_read_object_info_extended` reports it through
 * `disk_sizep`: a packed object's entry (from its offset to the next entry's, or to the pack's
 * trailer for the last), else its loose file's size. Packs are asked first (the repository's
 * own in the pack set's lookup order, then its alternates'), then the loose files (its own,
 * then its alternates'), as git's `oid_object_info_extended` looks objects up.
 *
 * `git repo structure` (its disk sizes), `git rev-list --disk-usage`, and the
 * `%(objectsize:disk)`/`%(deltabase)` atoms of `cat-file` and the ref filter share it.
 */

import {
  joinPath,
  type ObjectId,
  objectFormatOf,
  type Pack,
  packNameOf,
} from "@statewalker/vcs-core";
import type { WorkingCopy } from "@statewalker/vcs-working-tree";
import { commonGitFileOf } from "./git-hooks.js";

interface OffsetPack extends Pack {
  indexOf?(id: ObjectId): number;
  offsetAt?(i: number): number;
}

/** The on-disk measures of a repository's objects. */
export interface ObjectDiskInfo {
  /** The bytes `id` takes on disk; undefined when neither a pack nor a loose file holds it. */
  diskSize(id: ObjectId): Promise<number | undefined>;
  /**
   * `delta_base_oid`: the base of `id`'s pack entry when it is stored as a delta (an
   * OFS_DELTA's base named through the idx, a REF_DELTA's as written), read from the entry's
   * header (the delta is never applied); the format's null id for a whole entry or a loose
   * object; undefined when neither a pack nor a loose file holds it.
   */
  deltaBase(id: ObjectId): Promise<ObjectId | undefined>;
}

/**
 * The on-disk measures of the objects of `workingCopy`'s object directory and its alternates.
 *
 * @example
 * ```typescript
 * const info = await objectDiskInfoOf(workingCopy);
 * const bytes = (await info.diskSize(id)) ?? 0;
 * ```
 */
export async function objectDiskInfoOf(workingCopy: WorkingCopy): Promise<ObjectDiskInfo> {
  const objectsFile = await commonGitFileOf(workingCopy, "objects");
  const packSet = workingCopy.history.packs;
  const packs: OffsetPack[] = [];
  /** The objects directory of each pack and of each loose source, own first */
  const packDirs = new Map<OffsetPack, string>();
  const looseDirs: string[] = [];
  /**
   * Reads the pack lists (again): a lazy fetch of a partial clone installs a new pack while a
   * command runs, as git's `reprepare_packed_git` after a miss.
   */
  const loadPacks = async (rescan = false): Promise<void> => {
    const add = (pack: OffsetPack, dir: string) => {
      if (packDirs.has(pack)) return;
      packs.push(pack);
      packDirs.set(pack, dir);
    };
    if (!objectsFile) return;
    if (rescan) await packSet?.refresh().catch(() => false);
    for (const pack of ((await packSet?.packs().catch(() => [])) ?? []) as readonly OffsetPack[]) {
      add(pack, objectsFile.path);
    }
    const alternates =
      (await workingCopy.history.objects?.alternates?.list().catch(() => [])) ?? [];
    for (const alternate of alternates) {
      if (rescan) await alternate.packs.refresh().catch(() => false);
      for (const pack of ((await alternate.packs.packs().catch(() => [])) ?? []) as OffsetPack[]) {
        add(pack, alternate.objectsDir);
      }
      if (!looseDirs.includes(alternate.objectsDir)) looseDirs.push(alternate.objectsDir);
    }
  };
  if (objectsFile) looseDirs.push(objectsFile.path);
  await loadPacks();
  const format = objectFormatOf(workingCopy.history.objects);
  const trailer = format.rawLength;
  const sorted = new Map<OffsetPack, Float64Array>();
  const packSizes = new Map<OffsetPack, number>();
  const offsetsOf = (pack: OffsetPack): Float64Array => {
    let offsets = sorted.get(pack);
    if (!offsets) {
      offsets = new Float64Array(pack.count);
      for (let i = 0; i < pack.count; i++) offsets[i] = pack.offsetAt?.(i) ?? 0;
      offsets.sort();
      sorted.set(pack, offsets);
    }
    return offsets;
  };
  const packSizeOf = async (pack: OffsetPack): Promise<number> => {
    let size = packSizes.get(pack);
    if (size === undefined) {
      size = 0;
      const dir = packDirs.get(pack);
      if (objectsFile && dir !== undefined) {
        const path = joinPath(dir, "pack", `${packNameOf(pack)}.pack`);
        size = (await objectsFile.files.stats(path))?.size ?? 0;
      }
      packSizes.set(pack, size);
    }
    return size;
  };
  /** The pack holding `id` (the first in lookup order) and the entry's offset. */
  const packedIn = (id: ObjectId): { pack: OffsetPack; offset: number } | undefined => {
    for (const pack of packs) {
      if (!pack.has(id) || !pack.indexOf || !pack.offsetAt) continue;
      const index = pack.indexOf(id);
      if (index < 0) continue;
      return { pack, offset: pack.offsetAt(index) };
    }
    return undefined;
  };
  const looseSize = async (id: ObjectId): Promise<number | undefined> => {
    for (const dir of looseDirs) {
      const path = joinPath(dir, id.slice(0, 2), id.slice(2));
      const stats = await objectsFile?.files.stats(path).catch(() => undefined);
      if (stats?.kind === "file") return stats.size;
    }
    return undefined;
  };
  type Located = { packed: { pack: OffsetPack; offset: number } } | { loose: number } | undefined;
  /** Where `id` is stored: packs first, then loose files, the pack lists reread on a miss. */
  const locate = async (id: ObjectId): Promise<Located> => {
    for (let pass = 0; pass < 2; pass++) {
      const packed = packedIn(id);
      if (packed) return { packed };
      const loose = await looseSize(id);
      if (loose !== undefined) return { loose };
      if (pass === 0) await loadPacks(true);
    }
    return undefined;
  };
  return {
    async diskSize(id) {
      const where = await locate(id);
      if (!where) return undefined;
      if ("loose" in where) return where.loose;
      const { pack, offset } = where.packed;
      const offsets = offsetsOf(pack);
      let lo = 0;
      let hi = offsets.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if ((offsets[mid] as number) <= offset) lo = mid + 1;
        else hi = mid;
      }
      // the last entry ends at the trailer (the pack's checksum, one raw id long)
      const next =
        lo < offsets.length ? (offsets[lo] as number) : (await packSizeOf(pack)) - trailer;
      return next - offset;
    },
    async deltaBase(id) {
      const where = await locate(id);
      if (!where) return undefined;
      if ("packed" in where) {
        const entry = await where.packed.pack.entry(id);
        if (entry && (entry.kind === 6 || entry.kind === 7)) return entry.baseId;
      }
      return format.nullId;
    },
  };
}

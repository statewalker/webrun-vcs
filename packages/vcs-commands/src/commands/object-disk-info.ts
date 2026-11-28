/**
 * What an object takes on disk, as git's `odb_read_object_info_extended` reports it through
 * `disk_sizep`: a packed object's entry (from its offset to the next entry's, or to the pack's
 * trailer for the last), else its loose file's size. Packs are asked first (the repository's
 * own in the pack set's lookup order, then its alternates'), then the loose files (its own,
 * then its alternates'), as git's `oid_object_info_extended` looks objects up.
 *
 * `git repo structure` (its disk sizes) and `git rev-list --disk-usage` share it.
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
  const packs = [...((await packSet?.packs().catch(() => [])) ?? [])] as OffsetPack[];
  /** The objects directory of each pack and of each loose source, own first */
  const packDirs = new Map<OffsetPack, string>();
  const looseDirs: string[] = [];
  if (objectsFile) {
    for (const pack of packs) packDirs.set(pack, objectsFile.path);
    looseDirs.push(objectsFile.path);
    const alternates =
      (await workingCopy.history.objects?.alternates?.list().catch(() => [])) ?? [];
    for (const alternate of alternates) {
      const own = ((await alternate.packs.packs().catch(() => [])) ?? []) as OffsetPack[];
      for (const pack of own) {
        if (packDirs.has(pack)) continue;
        packs.push(pack);
        packDirs.set(pack, alternate.objectsDir);
      }
      looseDirs.push(alternate.objectsDir);
    }
  }
  const trailer = objectFormatOf(workingCopy.history.objects).rawLength;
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
  const packedEntry = (id: ObjectId): { pack: OffsetPack; offset: number } | undefined => {
    for (const pack of packs) {
      if (!pack.has(id) || !pack.indexOf || !pack.offsetAt) continue;
      const index = pack.indexOf(id);
      if (index < 0) continue;
      return { pack, offset: pack.offsetAt(index) };
    }
    return undefined;
  };
  return {
    async diskSize(id) {
      const packed = packedEntry(id);
      if (packed) {
        const { pack, offset } = packed;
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
      }
      for (const dir of looseDirs) {
        const path = joinPath(dir, id.slice(0, 2), id.slice(2));
        const stats = await objectsFile?.files.stats(path).catch(() => undefined);
        if (stats?.kind === "file") return stats.size;
      }
      return undefined;
    },
  };
}

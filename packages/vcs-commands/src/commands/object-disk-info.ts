/**
 * What an object takes on disk, as git's `odb_read_object_info_extended` reports it through
 * `disk_sizep`: a packed object's entry (from its offset to the next entry's, or to the pack's
 * trailer for the last), else its loose file's size. Packs are asked first, in the pack set's
 * lookup order, then the loose file, as git looks objects up.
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
 * The on-disk measures of the objects of `workingCopy`'s own object directory (not its
 * alternates').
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
  const packs = ((await packSet?.packs().catch(() => [])) ?? []) as OffsetPack[];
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
      if (objectsFile) {
        const path = joinPath(objectsFile.path, "pack", `${packNameOf(pack)}.pack`);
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
  const looseSize = async (id: ObjectId): Promise<number | undefined> => {
    if (!objectsFile) return undefined;
    const path = joinPath(objectsFile.path, id.slice(0, 2), id.slice(2));
    const stats = await objectsFile.files.stats(path).catch(() => undefined);
    return stats?.kind === "file" ? stats.size : undefined;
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
      return looseSize(id);
    },
    async deltaBase(id) {
      const packed = packedEntry(id);
      if (packed) {
        const entry = await packed.pack.entry(id);
        if (entry) return entry.kind === 6 || entry.kind === 7 ? entry.baseId : format.nullId;
      }
      return (await looseSize(id)) === undefined ? undefined : format.nullId;
    },
  };
}

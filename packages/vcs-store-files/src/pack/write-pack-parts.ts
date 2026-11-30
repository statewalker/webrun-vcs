/**
 * pack-objects' `--max-pack-size` / `pack.packSizeLimit` where a command writes packs as git's
 * pack-objects child would (repack, `multi-pack-index repack`, maintenance's loose-objects task):
 * the limit as pack-objects takes it, and the packs of one run installed in turn.
 */

import {
  type FilesApi,
  joinPath,
  MIN_PACK_SIZE_LIMIT,
  type PackObjectRef,
  type PackObjectSource,
  type WritePackOptions,
  writePack,
  writePackSplit,
} from "@statewalker/vcs-core";

/**
 * The pack size limit of a pack-objects run: `--max-pack-size` when given, else
 * `pack.packSizeLimit` (0 or unset: none), raised to 1 MiB with git's warning
 * (`warning: minimum pack size limit is 1 MiB`, pushed to `warnings`).
 *
 * @example
 * ```typescript
 * const limit = packSizeLimitOf(settings.packSizeLimit, warnings);
 * ```
 */
export function packSizeLimitOf(limit: number | undefined, warnings: string[]): number {
  let out = limit || 0;
  if (out > 0 && out < MIN_PACK_SIZE_LIMIT) {
    warnings.push("warning: minimum pack size limit is 1 MiB");
    out = MIN_PACK_SIZE_LIMIT;
  }
  return out;
}

/** How `installPackParts` writes and installs one pack-objects run. */
export interface PackPartsOptions<T extends { packId: string }> {
  objects: PackObjectSource;
  list: readonly PackObjectRef[];
  /** `writePack`'s options */
  packOptions: WritePackOptions;
  /** the size limit (`packSizeLimitOf`; 0: one pack) */
  limit: number;
  /** installs one pack's stream, giving its name */
  install(source: AsyncIterable<Uint8Array>): Promise<T>;
  /** the pack directory: split parts stream through temporary files there */
  files: FilesApi;
  packDir: string;
  /** the base name of the packs' files (`<prefix>-<id>.pack`; default `pack`) */
  namePrefix?: string;
  /** the ids of the packs there before the run (a pack written again keeps its own time) */
  existing: ReadonlySet<string>;
}

/**
 * The packs of one pack-objects run, installed in turn: one `writePack` stream without a limit,
 * else `writePackSplit`'s parts, each streamed through a temporary file of the pack directory,
 * every pack after the first dated a second older than the one before (write_pack_file: "packs
 * are runtime accessed in their mtime order"; a pack already there keeps its own time).
 *
 * @example
 * ```typescript
 * const written = await installPackParts({ objects, list, packOptions, limit, files, packDir,
 *   existing: new Set(), install: (s) => packs.install(s) });
 * ```
 */
export async function installPackParts<T extends { packId: string }>(
  options: PackPartsOptions<T>,
): Promise<T[]> {
  const { objects, list, packOptions, limit, install, files, packDir, existing } = options;
  if (!limit) return [await install(writePack(objects, list, packOptions))];
  const prefix = options.namePrefix ?? "pack";
  const out: T[] = [];
  let lastMtime: number | undefined;
  for await (const part of writePackSplit(objects, list, {
    ...packOptions,
    maxPackSize: limit,
    // each part streams into a temporary pack file until its count is known
    spool: { files, dir: packDir },
  })) {
    const written = await install(streamOf(part.chunks));
    const pack = joinPath(packDir, `${prefix}-${written.packId}.pack`);
    const existed = existing.has(written.packId);
    if (lastMtime === undefined) {
      const modified = existed ? undefined : (await files.stats(pack))?.lastModified;
      lastMtime = Math.floor((modified ?? Date.now()) / 1000);
    } else {
      lastMtime--;
      if (!existed) await files.touch?.(pack, lastMtime * 1000);
    }
    out.push(written);
  }
  return out;
}

async function* streamOf(
  chunks: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  yield* chunks;
}

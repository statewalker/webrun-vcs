/**
 * What git's repack does once a new pack is in place (repack.c `generated_pack_install`): a pack
 * written under the name of one already there (the same objects in the same order) keeps only
 * the optional files the new run wrote, so a stale `.mtimes` no longer makes it a cruft pack, a
 * stale `.promisor` a promisor pack, a stale `.bitmap` describes no pack it was not written for.
 */

import { type FilesApi, joinPath } from "@statewalker/vcs-core";

/** The optional files of a pack the run wrote (`.rev` is written under `pack.writeReverseIndex`). */
export interface GeneratedPackFiles {
  /** a `.rev` was written (or kept) beside the pack */
  rev?: boolean;
  /** a `.mtimes` was written (a cruft pack) */
  mtimes?: boolean;
  /** a `.bitmap` was or will be written by the caller */
  bitmap?: boolean;
  /** a `.promisor` was or will be written by the caller */
  promisor?: boolean;
}

/**
 * Removes the optional files of pack `name` (its base name, `pack-<id>`) in `packDir` that the
 * run did not write: git's `generated_pack_install` unlinks each extension the new pack lacks.
 *
 * @example
 * ```typescript
 * const written = await packs.install(stream, { writeReverseIndex });
 * await removeUnwrittenPackFiles(files, packDir, `pack-${written.packId}`, {
 *   rev: writeReverseIndex !== false,
 * });
 * ```
 */
export async function removeUnwrittenPackFiles(
  files: FilesApi,
  packDir: string,
  name: string,
  written: GeneratedPackFiles,
): Promise<void> {
  const exts: (keyof GeneratedPackFiles)[] = ["rev", "mtimes", "bitmap", "promisor"];
  for (const ext of exts) {
    if (written[ext]) continue;
    const path = joinPath(packDir, `${name}.${ext}`);
    if ((await files.stats(path))?.kind === "file") await files.remove(path);
  }
}

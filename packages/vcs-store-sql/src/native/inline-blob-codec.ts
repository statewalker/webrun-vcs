/**
 * The stored form of an inline blob (a `vcs_blob` row of at most 256 KB): the one place
 * that format is written and read (webrun-vcs#890).
 *
 * ```typescript
 * const { storageType, content } = await encodeInlineBlob(bytes); // "inline-z" or "inline"
 * const bytes = await decodeInlineBlob(storageType, content);
 * ```
 *
 * - `inline`: the blob's bytes as they are (every row written before schema version 11);
 * - `inline-z`: the bytes deflated as zlib (RFC 1950, with its checksum), written only when
 *   that saves at least 10%, so a row never holds more than the blob.
 *
 * A database holds `inline-z` rows only from schema version {@link INLINE_Z_SCHEMA_VERSION}
 * on: a build older than that reads every non-chunked row as raw bytes, and refuses a newer
 * database rather than misread it.
 */

import { compressBlock, decompressBlock } from "@statewalker/vcs-utils";

/** The schema version from which `inline-z` rows may be written. */
export const INLINE_Z_SCHEMA_VERSION = 11;

/** A row of raw bytes. */
export const INLINE = "inline";
/** A row of zlib-deflated bytes. */
export const INLINE_Z = "inline-z";

/** Compressed is kept when it is at most this share of the raw size. */
const KEEP_RATIO = 0.9;

/** The stored form of `data`: deflated when that saves at least 10%, else as it is. */
export async function encodeInlineBlob(
  data: Uint8Array,
): Promise<{ storageType: typeof INLINE | typeof INLINE_Z; content: Uint8Array }> {
  const z = await compressBlock(data, { raw: false });
  if (z.length <= data.length * KEEP_RATIO) return { storageType: INLINE_Z, content: z };
  return { storageType: INLINE, content: data };
}

/** The blob's bytes from a row of `storageType` (null: a row from before storage types). */
export async function decodeInlineBlob(
  storageType: string | null,
  content: Uint8Array,
): Promise<Uint8Array> {
  return storageType === INLINE_Z ? decompressBlock(content, { raw: false }) : content;
}

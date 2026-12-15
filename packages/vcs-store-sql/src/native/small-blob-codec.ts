/**
 * How the native SQL blob store keeps blob bytes in rows: the one place that format is
 * written (webrun-vcs#890, as decided on #903).
 *
 * ```typescript
 * const small = await encodeSmallBlob(bytes); // a blob of at most 256 KB
 * if (small.storageType === "chunked") insertOneChunkRow(small.chunk);
 * else insertInlineRow(small.content);
 * ```
 *
 * - A chunk row holds its bytes deflated by `compressChunk` (vcs-utils' `compressBlock`
 *   defaults), as every chunk row ever written does; `decompressChunk` reads it.
 * - A small blob that deflate shrinks by at least 10% is stored as one such chunk row
 *   (`storage_type = 'chunked'`, the blob row's `content` NULL), the shape every published
 *   reader already inflates; any other small blob stays inline, its bytes as they are. No
 *   schema change: a database holds nothing an older build cannot read.
 */

import { compressBlock, decompressBlock } from "@statewalker/vcs-utils";

/** Compressed is kept when it is at most this share of the raw size. */
const KEEP_RATIO = 0.9;

/** The bytes of a chunk row. */
export function compressChunk(data: Uint8Array): Promise<Uint8Array> {
  return compressBlock(data);
}

/** The data of a chunk row's bytes. */
export function decompressChunk(stored: Uint8Array): Promise<Uint8Array> {
  return decompressBlock(stored);
}

/** How a small blob is stored: one compressed chunk row, or inline as it is. */
export type SmallBlobRow =
  | { storageType: "chunked"; chunk: Uint8Array }
  | { storageType: "inline"; content: Uint8Array };

/** The row of a small blob: one compressed chunk when that saves at least 10%. */
export async function encodeSmallBlob(data: Uint8Array): Promise<SmallBlobRow> {
  const chunk = await compressChunk(data);
  if (chunk.length <= data.length * KEEP_RATIO) return { storageType: "chunked", chunk };
  return { storageType: "inline", content: data };
}

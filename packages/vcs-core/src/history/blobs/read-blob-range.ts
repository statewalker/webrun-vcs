/**
 * Range reads of a blob: the bytes `git cat-file blob <id> | dd iflag=skip_bytes,count_bytes
 * skip=<start> count=<length>` gives. A deflate stream cannot be entered in the middle, so a
 * blob that streams (a loose object, a large whole packed entry) is inflated up to the range's
 * end, its bytes before `start` passed over without being copied, and the stream released as soon
 * as the range is read. A blob the store holds in memory (a resolved delta, a small packed
 * entry) is cut out of that buffer.
 */
import type { ObjectId } from "../../common/id/index.js";
import type { BlobContent, BlobRange, Blobs } from "./blobs.js";

/** `range`'s start and length, checked (both default to the whole blob). */
export function checkBlobRange(range: BlobRange = {}): { start: number; length: number } {
  const start = range.start ?? 0;
  const length = range.length ?? Number.POSITIVE_INFINITY;
  if (!(start >= 0) || !Number.isFinite(start) || !Number.isInteger(start))
    throw new RangeError(`blob range start must be a non-negative integer, got ${range.start}`);
  if (!(length >= 0) || (Number.isFinite(length) && !Number.isInteger(length)))
    throw new RangeError(`blob range length must be a non-negative integer, got ${range.length}`);
  return { start, length };
}

/**
 * The bytes `[start, start + length)` of `content`, released (`return()`) once the range is read.
 */
export async function* sliceContent(
  content: BlobContent,
  start: number,
  length: number,
): AsyncGenerator<Uint8Array> {
  if (length <= 0) {
    await content[Symbol.asyncIterator]().return?.();
    return;
  }
  const end = start + length;
  let pos = 0;
  const it = content[Symbol.asyncIterator]();
  try {
    while (pos < end) {
      const r = await it.next();
      if (r.done) return;
      const chunk = r.value;
      const from = Math.max(start - pos, 0);
      const to = Math.min(end - pos, chunk.length);
      pos += chunk.length;
      if (from < to) yield chunk.subarray(from, to);
    }
  } finally {
    await it.return?.();
  }
}

/**
 * `blobs.read(id, range)` where the store has it, else the range cut from `blobs.load(id)`.
 * Undefined when the blob is absent.
 *
 * @example
 * ```typescript
 * const part = await readBlobRange(history.blobs, id, { start: 4096, length: 512 });
 * for await (const chunk of part ?? []) consume(chunk);
 * ```
 */
export async function readBlobRange(
  blobs: Blobs,
  id: ObjectId,
  range?: BlobRange,
): Promise<BlobContent | undefined> {
  if (blobs.read) return blobs.read(id, range);
  const { start, length } = checkBlobRange(range);
  const content = await blobs.load(id);
  return content && sliceContent(content, start, length);
}

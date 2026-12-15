/**
 * Blobs - New interface for blob (file content) storage
 *
 * This is the new interface with bare naming convention (Blobs instead of BlobStore)
 * and consistent method names (remove instead of delete).
 */

import type { ObjectFormat } from "@statewalker/vcs-utils/hash";
import type { ObjectId } from "../../common/index.js";
import type { ObjectStorage } from "../objects/index.js";
import type { PromisorRun } from "../objects/object-promisor.js";

/**
 * Blob content as a streaming type
 *
 * Blobs are stored as streaming content for efficiency with large files.
 */
export type BlobContent = AsyncIterable<Uint8Array>;

/**
 * Blob object store for file content
 *
 * Blobs represent file content in the repository. Unlike Trees, Commits,
 * and Tags, blobs are stored without Git object headers for efficiency.
 *
 * The store() method accepts streaming content and returns the SHA-1 hash.
 * The load() method returns a streaming AsyncIterable for memory efficiency.
 */
export interface Blobs extends ObjectStorage<BlobContent> {
  /**
   * The repository's object format: the hash a worktree names files with (`git hash-object`).
   * Absent: SHA-1.
   */
  readonly objectFormat?: ObjectFormat;

  /**
   * Store blob content
   *
   * Accepts both sync and async iterables for flexibility.
   * The content is hashed incrementally during storage.
   *
   * With `size`, the content is read once and never held in memory (it must be
   * exactly `size` bytes, or the store rejects with `SizeMismatchError` and keeps
   * nothing). Without it, the content is read twice: content up to the kernel's
   * spool threshold (1 MiB by default) is kept in memory, longer content is
   * spooled to the store's temporary storage first (`GitObjects.putUnsized`).
   *
   * @param content Blob content as byte stream
   * @param size The content's length in bytes, when known
   * @returns SHA-1 hash of the blob content (with "blob <size>\0" prefix)
   */
  store(content: BlobContent | Iterable<Uint8Array>, size?: number): Promise<ObjectId>;

  /**
   * Load blob content
   *
   * Returns a streaming AsyncIterable to avoid loading large files
   * entirely into memory.
   *
   * @param id Blob object ID
   * @returns Streaming content if found, undefined otherwise
   */
  load(id: ObjectId): Promise<BlobContent | undefined>;

  /**
   * Check if a blob exists
   *
   * @param id Blob object ID
   * @returns True if blob exists
   */
  has(id: ObjectId): Promise<boolean>;

  /**
   * Get blob size without loading content
   *
   * Useful for progress reporting and pre-allocation.
   *
   * @param id Blob object ID
   * @returns Size in bytes, or -1 if blob not found
   */
  size(id: ObjectId): Promise<number>;

  /**
   * The blob's size and content from one read of the object (where `size` then `load` read
   * its header, and for a packed delta resolve it, once each). Undefined if it is absent or
   * not a blob. Optional: `probeBlob` falls back to `size` and `load` without it.
   *
   * @example
   * ```typescript
   * const blob = await blobs.open?.(id);
   * if (blob) console.log(blob.size, blob.bytes ?? (await collect(blob.content)));
   * ```
   */
  open?(id: ObjectId): Promise<BlobRead | undefined>;
  /**
   * The bytes `[start, start + length)` of the blob: what `git cat-file blob <id> | dd
   * iflag=skip_bytes,count_bytes skip=<start> count=<length>` gives (a range past the end is cut
   * at the end; `start` defaults to 0, `length` to the rest). Undefined if absent or not a blob;
   * a negative bound throws `RangeError`. A blob held in memory (a resolved delta) is kept for
   * the next range read; a streamed one is inflated only up to the range's end. Optional:
   * `readBlobRange` falls back to `load` without it.
   *
   * @example
   * ```typescript
   * const tail = await blobs.read?.(id, { start: size - 512 });
   * ```
   */
  read?(id: ObjectId, range?: BlobRange): Promise<BlobContent | undefined>;
  /**
   * Fetches, in one batch, those of `ids` a partial clone lacks from its promisor remote
   * (git's `promisor_remote_get_direct` before a checkout writes files, a diff prints
   * patches, a merge merges contents); nothing where every blob is here. Optional: stores
   * without promisor remotes leave it out. `run`: the command run the fetch belongs to
   * (statewalker/webrun-vcs#824); without one, the promisor's current run.
   */
  prefetch?(ids: Iterable<ObjectId>, run?: PromisorRun): Promise<void>;
  /**
   * Whether an absent blob may still be read, fetched from a promisor remote (a partial
   * clone with promisor remotes and a fetcher): a checkout's plan then takes absent blobs,
   * which its writes fetch. Optional: absent means no.
   */
  mayFetch?(): boolean;
}

/** A byte range of a blob (see `Blobs.read`). */
export interface BlobRange {
  /** First byte, from 0. Default 0. */
  start?: number;
  /** Bytes to read at most. Default: to the end. */
  length?: number;
}

/** A blob read once (see `Blobs.open`). */
export interface BlobRead {
  /** Size in bytes */
  size: number;
  /**
   * The whole content when the store holds it in memory (a small object read in one piece).
   * `content` then needs no release. Read-only: a `Blobs` that keeps recent contents (as the
   * shared blob cache of a `git log -p` does) hands the same buffer to every reader, and diffs
   * remember the lines of buffers they split by buffer (`unifiedDiffHunks`), so a caller that wants
   * to change the bytes copies them first.
   */
  bytes?: Uint8Array;
  /**
   * The content, single-use: consume it, or call its iterator's `return()` to release the
   * read (not needed when `bytes` is given).
   */
  content: BlobContent;
}

/**
 * Extended queries for native Blobs implementations
 *
 * These methods are optional and only available in implementations
 * that support advanced queries (e.g., SQL with indexes).
 */
export interface BlobsExtended extends Blobs {
  /**
   * Find blobs by size range
   *
   * @param minSize Minimum size in bytes (inclusive)
   * @param maxSize Maximum size in bytes (exclusive)
   * @returns AsyncIterable of matching blob IDs
   */
  findBySize?(minSize: number, maxSize: number): AsyncIterable<ObjectId>;
}

/** The id of the empty blob (`git hash-object /dev/null`) in SHA-1 (`ObjectFormat.emptyBlobId` in another format). */
export const EMPTY_BLOB_ID = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

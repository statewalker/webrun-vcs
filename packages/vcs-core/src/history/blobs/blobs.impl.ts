/**
 * Git blob store implementation
 *
 * Thin wrapper over GitObjects for blob operations.
 * Blobs are the simplest object type - just raw binary content.
 */

import type { ObjectFormat } from "@statewalker/vcs-utils/hash";
import type { ObjectId } from "../../common/id/index.js";
import {
  CorruptObjectError,
  type GitObject,
  type GitObjects,
  InvalidObjectIdError,
} from "../objects/git-objects.js";
import { PromisorFetchError, type PromisorRun } from "../objects/object-promisor.js";
import {
  hasObjectOfType,
  objectHeader,
  removeObject,
  storeObject,
} from "../objects/typed-object-access.js";
import type { BlobContent, BlobRange, BlobRead, Blobs } from "./blobs.js";
import { checkBlobRange, sliceContent } from "./read-blob-range.js";

/** Bytes of in-memory blobs (resolved deltas) `read` keeps for the next range read. */
const RANGE_CACHE_BYTES = 32 * 1024 * 1024;

/**
 * Git blob store implementation
 *
 * Delegates all operations to GitObjects with "blob" type.
 */
class GitBlobStore implements Blobs {
  constructor(private readonly objects: GitObjects) {
    if (objects.objectFormat) this.objectFormat = objects.objectFormat;
  }

  readonly objectFormat?: ObjectFormat;

  /**
   * Store a blob: in one pass with `size`, else through `putUnsized` (small
   * content in memory, longer content spooled).
   */
  store(
    content: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
    size?: number,
  ): Promise<ObjectId> {
    if (size !== undefined) return this.objects.put("blob", size, content);
    return storeObject(this.objects, "blob", content);
  }

  /**
   * Load blob content (Blobs interface)
   * Returns undefined if blob doesn't exist.
   */
  async load(id: ObjectId): Promise<AsyncIterable<Uint8Array> | undefined> {
    const blob = await this.readObject(id);
    if (!blob) return undefined;
    if (blob.bytes) return single(blob.bytes);
    return blob.content;
  }

  /**
   * The blob from one read of the object: its size, and its content (in memory when the
   * store holds it so). Undefined if absent or not a blob; an object that is stored but
   * whose header cannot be read throws `CorruptObjectError`, as `has` reports it.
   */
  open(id: ObjectId): Promise<BlobRead | undefined> {
    return this.readObject(id);
  }

  /** `open`, which `load` and `size` read through (a view overriding `open` keeps them) */
  private async readObject(id: ObjectId): Promise<BlobRead | undefined> {
    let obj: GitObject | undefined;
    try {
      obj = await (this.objects.getNow ? this.objects.getNow(id) : this.objects.get(id));
    } catch (e) {
      if (e instanceof InvalidObjectIdError) return undefined;
      if (e instanceof CorruptObjectError || e instanceof PromisorFetchError) throw e;
      const reason = e instanceof Error ? `: ${e.message}` : "";
      throw new CorruptObjectError(`object ${id} is stored but cannot be read${reason}`, {
        cause: e,
      });
    }
    if (!obj) return undefined;
    if (obj.type !== "blob") {
      if (!obj.bytes) await obj.content[Symbol.asyncIterator]().return?.();
      return undefined;
    }
    return obj.bytes
      ? { size: obj.size, bytes: obj.bytes, content: obj.content }
      : { size: obj.size, content: obj.content };
  }

  /**
   * In-memory blobs `read` read (see `RANGE_CACHE_BYTES`): one object holding the map and its
   * byte count, so views made with `Object.create` (git-command's promisor runs) share both.
   */
  private readonly rangeCache = new RangeCache(RANGE_CACHE_BYTES);

  /**
   * A range of the blob (see `Blobs.read`): cut from the blob in memory (kept for the next range
   * read), or from its stream, inflated only up to the range's end.
   */
  async read(id: ObjectId, range?: BlobRange): Promise<BlobContent | undefined> {
    const { start, length } = checkBlobRange(range);
    let bytes = this.rangeCache.get(id);
    if (!bytes) {
      const blob = await this.readObject(id);
      if (!blob) return undefined;
      if (!blob.bytes) return sliceContent(blob.content, start, length);
      bytes = blob.bytes;
      this.rangeCache.set(id, bytes);
    }
    return single(
      bytes.subarray(Math.min(start, bytes.length), Math.min(start + length, bytes.length)),
    );
  }

  /**
   * Fetches the blobs a partial clone lacks in one batch (git's prefetch before a checkout or
   * a diff); nothing in a complete repository.
   */
  async prefetch(ids: Iterable<ObjectId>, run?: PromisorRun): Promise<void> {
    await this.objects.promisor?.prefetch(ids, run);
  }

  /** Whether absent blobs come from a promisor remote (see `Blobs.mayFetch`). */
  mayFetch(): boolean {
    return this.objects.promisor?.hasPromisorRemote() ?? false;
  }

  /**
   * Remove blob (new interface)
   */
  async remove(id: ObjectId): Promise<boolean> {
    this.rangeCache.delete(id);
    return removeObject(this.objects, id);
  }

  /**
   * Check if blob exists
   */
  async has(id: ObjectId): Promise<boolean> {
    return hasObjectOfType(this.objects, id, "blob");
  }

  /**
   * List all blob object IDs
   *
   * Iterates over all objects in storage and yields only those
   * that are blobs. Used for GC and storage analysis.
   */
  async *keys(): AsyncGenerator<ObjectId> {
    for await (const id of this.objects.list()) {
      try {
        const header = await objectHeader(this.objects, id);
        if (header?.type === "blob") {
          yield id;
        }
      } catch {
        // Skip objects that can't be read (corrupted, etc.)
      }
    }
  }

  /**
   * Get blob size in bytes
   */
  async size(id: ObjectId): Promise<number> {
    // from a packed copy's headers when the store has them (no delta chain applied)
    const h = this.objects.header ? await this.objects.header(id) : undefined;
    if (h) return h.type === "blob" ? h.size : -1;
    const blob = await this.readObject(id);
    if (!blob) return -1;
    if (!blob.bytes) await blob.content[Symbol.asyncIterator]().return?.();
    return blob.size;
  }
}

/** Buffers by id, least recently used first, evicted past `maxBytes` in all. */
class RangeCache {
  private readonly entries = new Map<ObjectId, Uint8Array>();
  private bytes = 0;
  constructor(private readonly maxBytes: number) {}

  get(id: ObjectId): Uint8Array | undefined {
    const b = this.entries.get(id);
    if (b) {
      // most recently used last
      this.entries.delete(id);
      this.entries.set(id, b);
    }
    return b;
  }

  /** Keeps `bytes` (replacing what `id` held: two reads at once count it once). */
  set(id: ObjectId, bytes: Uint8Array): void {
    if (bytes.length > this.maxBytes / 4) return;
    this.delete(id);
    this.entries.set(id, bytes);
    this.bytes += bytes.length;
    for (const [old, b] of this.entries) {
      if (this.bytes <= this.maxBytes) break;
      this.entries.delete(old);
      this.bytes -= b.length;
    }
  }

  delete(id: ObjectId): void {
    const b = this.entries.get(id);
    if (!b) return;
    this.entries.delete(id);
    this.bytes -= b.length;
  }
}

/** One chunk as a stream */
async function* single(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  yield bytes;
}

export function createBlobs(objects: GitObjects): Blobs {
  return new GitBlobStore(objects);
}

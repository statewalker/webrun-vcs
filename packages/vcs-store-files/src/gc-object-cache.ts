/**
 * One gc run's cache of small loose objects (statewalker/webrun-vcs#900). A gc reads each loose
 * object several times: the reachability walk, the delta search's header and load, the cruft
 * pack's type checks and the pack writes. On a FilesApi where each call is slow (OPFS) those
 * reads are most of gc's time. The cache keeps the inflated bytes of the loose objects it is
 * given, up to a byte budget (least recently used first out), so each is read once per run.
 *
 * ```typescript
 * const objects = withLooseObjectCache(history.objects, looseIds);
 * await objects.header(id); // reads and keeps the object
 * await objects.get(id); // served from memory
 * ```
 *
 * Objects are immutable by id, so a cached one is never stale. Only `get`, `getNow`, `header`
 * and `objectType` go through it; every other member is the store's own.
 */
import type { GitObject, GitObjects, ObjectId, ObjectTypeString } from "@statewalker/vcs-core";

/** The default byte budget of {@link withLooseObjectCache}. */
export const GC_OBJECT_CACHE_BYTES = 32 * 1024 * 1024;
/** An object larger than this is never cached (it streams, as without the cache). */
export const GC_OBJECT_CACHE_MAX_OBJECT = 1024 * 1024;

interface Cached {
  type: ObjectTypeString;
  bytes: Uint8Array;
}

/**
 * `objects`, with `get`, `getNow`, `header` and `objectType` of the ids in `loose` served from memory
 * once read. A header asked of a loose object reads it whole (one read either way) and keeps it.
 */
export function withLooseObjectCache(
  objects: GitObjects,
  loose: ReadonlySet<ObjectId>,
  options: { budgetBytes?: number; maxObjectBytes?: number } = {},
): GitObjects {
  const budget = options.budgetBytes ?? GC_OBJECT_CACHE_BYTES;
  const maxObject = Math.min(options.maxObjectBytes ?? GC_OBJECT_CACHE_MAX_OBJECT, budget);
  const cache = new Map<ObjectId, Cached>();
  let used = 0;

  const hit = (id: ObjectId): Cached | undefined => {
    const c = cache.get(id);
    if (c) {
      // most recently used last
      cache.delete(id);
      cache.set(id, c);
    }
    return c;
  };
  const keep = (id: ObjectId, c: Cached) => {
    used += c.bytes.length;
    cache.set(id, c);
    for (const [oldest, o] of cache) {
      if (used <= budget) break;
      cache.delete(oldest);
      used -= o.bytes.length;
    }
  };
  const served = (c: Cached): GitObject => {
    const bytes = c.bytes.slice();
    return {
      type: c.type,
      size: bytes.length,
      bytes,
      content: (async function* () {
        yield c.bytes.slice();
      })(),
    };
  };
  /** Reads a loose object; keeps it when small. Undefined when the store has none. */
  const read = async (id: ObjectId): Promise<GitObject | undefined> => {
    const o = await objects.get(id);
    if (!o || o.size > maxObject) return o;
    let bytes = o.bytes;
    if (bytes) await o.content[Symbol.asyncIterator]().return?.();
    else {
      bytes = new Uint8Array(o.size);
      let at = 0;
      for await (const chunk of o.content) {
        bytes.set(chunk, at);
        at += chunk.length;
      }
    }
    const c = { type: o.type, bytes };
    keep(id, c);
    return served(c);
  };

  const get: GitObjects["get"] = async (id, opts) => {
    if (opts?.verify) return objects.get(id, opts);
    const c = hit(id);
    if (c) return served(c);
    return loose.has(id) ? read(id) : objects.get(id, opts);
  };
  const header = async (id: ObjectId) => {
    const c = hit(id);
    if (c) return { type: c.type, size: c.bytes.length };
    if (loose.has(id)) {
      const o = await read(id);
      if (!o) return undefined;
      if (!o.bytes) await o.content[Symbol.asyncIterator]().return?.();
      return { type: o.type, size: o.size };
    }
    return objects.header?.(id);
  };
  const objectType = async (id: ObjectId) => {
    if (cache.has(id) || loose.has(id)) return (await header(id))?.type;
    return objects.objectType?.(id);
  };

  const getNow: NonNullable<GitObjects["getNow"]> = (id, opts) => {
    if (opts?.verify) return objects.get(id, opts);
    const c = hit(id);
    if (c) return served(c);
    if (loose.has(id)) return read(id);
    return objects.getNow ? objects.getNow(id, opts) : objects.get(id, opts);
  };

  // the store's own members through the prototype (a store may be frozen: no Proxy over it)
  const cached = Object.create(objects) as GitObjects;
  Object.defineProperties(cached, {
    get: { value: get },
    getNow: { value: getNow },
    header: { value: header },
    objectType: { value: objectType },
  });
  return cached;
}

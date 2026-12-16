/**
 * The object-kernel calls `importPack` needs, over typed stores that keep parsed objects (the
 * SQL native stores). Such stores re-encode what they store, so an object whose bytes they would
 * change is refused with `ObjectIdMismatchError` before anything is stored: `reencode` gives the
 * bytes the stores would keep, and their id must be the incoming one.
 */
import { createSha1 } from "@statewalker/vcs-utils/hash/hasher";
import { bytesToHex } from "@statewalker/vcs-utils/hash/utils";
import type { ObjectId } from "../common/id/index.js";
import { CorruptObjectError, ObjectIdMismatchError } from "../history/objects/git-objects.js";
import type { ObjectTypeString } from "../history/objects/object-types.js";
import type { UnpackTarget } from "../pack/index.js";

async function* once(data: Uint8Array): AsyncGenerator<Uint8Array> {
  yield data;
}

/** `content` as it comes, failing at its end when it was not `size` bytes long. */
async function* checkedLength(
  id: ObjectId,
  content: AsyncIterable<Uint8Array>,
  size: number,
): AsyncGenerator<Uint8Array> {
  let n = 0;
  for await (const chunk of content) {
    n += chunk.length;
    if (n > size) throw new CorruptObjectError(`${id}: more than ${size} bytes`);
    yield chunk;
  }
  if (n !== size) throw new CorruptObjectError(`${id}: ${n} bytes, ${size} declared`);
}

export interface TypedStoreAccess {
  has(id: ObjectId): Promise<boolean>;
  /** The object; with `size` (a blob's) its content is streamed, else collected to measure it. */
  exportObject(
    id: ObjectId,
  ): Promise<{ type: ObjectTypeString; content: AsyncIterable<Uint8Array>; size?: number }>;
  importObject(
    type: ObjectTypeString,
    content: Iterable<Uint8Array>,
    size: number,
  ): Promise<ObjectId>;
  /** The content `importObject` would keep for `data` (parsed and encoded again). */
  reencode(type: ObjectTypeString, data: Uint8Array): Promise<Uint8Array>;
}

const TYPES = new Set(["blob", "tree", "commit", "tag"]);
const enc = new TextEncoder();

async function collect(chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>) {
  const parts: Uint8Array[] = [];
  let n = 0;
  for await (const c of chunks) {
    parts.push(c);
    n += c.length;
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/**
 * @example
 * ```typescript
 * const objects = typedStoreObjects({ has, exportObject, importObject, reencode });
 * await importPack(objects, packStream);
 * ```
 */
export function typedStoreObjects(access: TypedStoreAccess): UnpackTarget {
  /**
   * The object as a stream when its size is known up front (a blob), else collected: a large
   * blob is never held whole (statewalker/webrun-vcs#962), and a content of another length
   * than the size fails at its end.
   */
  const open = async (id: ObjectId) => {
    if (!(await access.has(id))) return undefined;
    const { type, content, size } = await access.exportObject(id);
    if (size === undefined || size < 0) {
      const data = await collect(content);
      return { type, size: data.length, content: once(data) };
    }
    return { type, size, content: checkedLength(id, content, size) };
  };
  const store = async (type: ObjectTypeString, data: Uint8Array) =>
    access.importObject(type, [data], data.length);
  return {
    has: (id) => access.has(id),
    get: open,
    getRaw(id) {
      return (async function* () {
        const obj = await open(id);
        if (!obj) return;
        yield enc.encode(`${obj.type} ${obj.size}\0`);
        yield* obj.content;
      })();
    },
    async put(type, size, content) {
      const data = await collect(content);
      if (data.length !== size)
        throw new CorruptObjectError(`object is ${data.length} bytes, ${size} declared`);
      return store(type, data);
    },
    async putRaw(id, raw) {
      const bytes = await collect(raw);
      const nul = bytes.indexOf(0);
      const head = nul > 0 ? String.fromCharCode(...bytes.subarray(0, nul)) : "";
      const m = /^([a-z]+) (\d+)$/.exec(head);
      if (!m || !TYPES.has(m[1] as string) || Number(m[2]) !== bytes.length - nul - 1)
        throw new CorruptObjectError(`bad object header "${head}"`);
      const type = m[1] as ObjectTypeString;
      const data = bytes.subarray(nul + 1);
      const kept = await access.reencode(type, data);
      const keptId = bytesToHex(
        createSha1()
          .update(enc.encode(`${type} ${kept.length}\0`))
          .update(kept)
          .digest(),
      );
      if (keptId !== id)
        throw new ObjectIdMismatchError(
          `object ${id} cannot be stored byte for byte by these stores (they would keep ${keptId})`,
        );
      const stored = await store(type, data);
      if (stored !== id)
        throw new ObjectIdMismatchError(
          `object ${id} cannot be stored byte for byte by these stores (stored as ${stored})`,
        );
    },
  };
}

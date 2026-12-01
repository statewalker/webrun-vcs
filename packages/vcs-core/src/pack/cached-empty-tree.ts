/**
 * git's cached empty tree in pack paths: pack-objects reads the empty tree (`4b825dc…`, or
 * SHA-256's) from its cached objects when the repository does not store it (2.43's
 * `find_cached_object` in object-file.c, master's `odb/source-inmemory.c`), so upload-pack
 * serves a want of it and packs a commit naming it (`git commit-tree 4b825dc…` writes no tree).
 */

import type { ObjectId } from "../common/id/index.js";
import type { GitObject, GitObjects } from "../history/objects/git-objects.js";
import { objectFormatOf } from "../history/objects/git-objects.js";

function emptyTreeObject(): GitObject {
  return {
    type: "tree",
    size: 0,
    bytes: new Uint8Array(0),
    content: (async function* () {})(),
  };
}

type CachedSource = Pick<GitObjects, "get"> & Partial<Pick<GitObjects, "getNow" | "objectFormat">>;

/**
 * `objects` with the format's empty tree readable as git's cached object when the store does
 * not hold it: `get` and `getNow` answer a zero-length tree for it (`header` and `objectType`
 * answer nothing for an absent object, which sends their callers to `get`); everything else,
 * `has` included, is the store's (fsck and gc never see it).
 * For pack writing only (`listObjects` + `writePack` of an export).
 *
 * @example
 * ```typescript
 * const source = withCachedEmptyTree(objects);
 * const listed = [];
 * for await (const o of listObjects(source, { wants: [commitOfEmptyTree] })) listed.push(o);
 * const pack = writePack(source, listed); // the commit and the empty tree
 * ```
 */
export function withCachedEmptyTree<T extends CachedSource>(objects: T): T {
  const emptyTreeId: ObjectId = objectFormatOf(objects).emptyTreeId;
  const getNow = objects.getNow?.bind(objects);
  const overrides: Partial<CachedSource> = {
    async get(id, options) {
      const o = await objects.get(id, options);
      return o ?? (id === emptyTreeId ? emptyTreeObject() : undefined);
    },
    ...(getNow
      ? {
          getNow(id, options) {
            if (id !== emptyTreeId) return getNow(id, options);
            const o = getNow(id, options);
            if (o instanceof Promise) return o.then((x) => x ?? emptyTreeObject());
            return o ?? emptyTreeObject();
          },
        }
      : {}),
  };
  // over a blank target: the store may be frozen, whose own properties a proxy must report as is
  return new Proxy({} as T, {
    get(_, prop) {
      if (Object.hasOwn(overrides, prop)) return overrides[prop as keyof CachedSource];
      const value = Reflect.get(objects, prop);
      return typeof value === "function" ? value.bind(objects) : value;
    },
    has: (_, prop) => Reflect.has(objects, prop),
  });
}

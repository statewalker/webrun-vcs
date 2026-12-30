/**
 * SerializationApi implementation
 *
 * Wraps existing pack and compression utilities to provide the SerializationApi interface.
 * Uses the History interface for accessing typed object stores.
 */

import { collect, deflate, startProgress } from "@statewalker/vcs-utils";
import type { ObjectId } from "../common/id/index.js";
import type { Blobs } from "../history/blobs/blobs.js";
import {
  collectCommitBytes,
  commitToEntries,
  decodeCommitEntries,
  encodeCommitEntries,
  entriesToCommit,
  parseCommitFromBytes,
} from "../history/commits/commit-format.js";
import type { Commits } from "../history/commits/commits.js";
import type { History } from "../history/history.js";
import { type GitObjects, ObjectIdMismatchError } from "../history/objects/git-objects.js";
import type { ObjectTypeString } from "../history/objects/object-types.js";
import {
  collectTagBytes,
  decodeTagEntries,
  encodeTagEntries,
  entriesToTag,
  parseTagFromBytes,
  tagToEntries,
} from "../history/tags/tag-format.js";
import type { Tags } from "../history/tags/tags.js";
import {
  collectTreeBytes,
  decodeTreeEntries,
  encodeTreeEntries,
  parseTreeFromBytes,
} from "../history/trees/tree-format.js";
import type { Trees } from "../history/trees/trees.js";
import {
  type ImportTarget,
  importPack,
  type ListedObject,
  listObjects,
  type PackSet,
  type WritePackOptions,
  withCachedEmptyTree,
  writePack,
} from "../pack/index.js";
import type {
  ExportOptions,
  PackImportOptions,
  PackImportResult,
  PackOptions,
  SerializationApi,
} from "./serialization-api.js";
import { typedStoreObjects } from "./typed-store-objects.js";

/**
 * Configuration for DefaultSerializationApi
 */
export interface SerializationApiConfig {
  /**
   * History stores for object access
   *
   * Only requires the object stores (blobs, trees, commits, tags).
   * Accepts a full History instance or just the required stores.
   */
  history: Pick<History, "blobs" | "trees" | "commits" | "tags"> &
    Partial<Pick<History, "objects" | "packs">>;

  /**
   * The object kernel received packs are written through. Defaults to `history.objects`; a
   * history without one (stores of parsed objects) is written through its typed stores, which
   * refuse objects they cannot store under their own id.
   */
  objects?: GitObjects;

  /** Where large received packs are kept. Defaults to `history.packs`; without it packs are unpacked. */
  packs?: PackSet;

  /** Packs with at least this many objects are kept when there are `packs` (git's transfer.unpackLimit, 100). */
  unpackLimit?: number;
}

/**
 * Default implementation of SerializationApi
 *
 * Uses existing pack utilities and compression functions.
 */
export class DefaultSerializationApi implements SerializationApi {
  /** Blob storage interface (new interface) */
  private readonly _blobs: Blobs;
  /** Tree storage interface (new interface) */
  private readonly _trees: Trees;
  /** Commit storage interface (new interface) */
  private readonly _commits: Commits;
  /** Tag storage interface (new interface) */
  private readonly _tags: Tags;
  /** The object kernel received packs are written through */
  private readonly objects: ImportTarget;
  /** Where large received packs are kept, if anywhere */
  private readonly packs?: PackSet;
  private readonly unpackLimit?: number;

  constructor(config: SerializationApiConfig) {
    this._blobs = config.history.blobs;
    this._trees = config.history.trees;
    this._commits = config.history.commits;
    this._tags = config.history.tags;
    this.objects =
      config.objects ??
      config.history.objects ??
      typedStoreObjects({
        has: async (id) =>
          (await this._commits.has(id)) ||
          (await this._trees.has(id)) ||
          (await this._tags.has(id)) ||
          (await this._blobs.has(id)),
        exportObject: (id) => this.exportObject(id),
        importObject: (type, content, size) => this.importObject(type, content, size),
        reencode: (type, data) =>
          (type === "commit" && this._commits.storeRaw) || (type === "tag" && this._tags.storeRaw)
            ? Promise.resolve(data)
            : reencode(type, data),
      });
    this.packs = config.packs ?? config.history.packs;
    this.unpackLimit = config.unpackLimit;
  }

  /**
   * Serialize an object to Git loose format: the kernel's raw object, deflated as it streams
   */
  async *serializeLooseObject(id: ObjectId): AsyncIterable<Uint8Array> {
    if (!(await this.objects.has(id))) throw new Error(`Object not found: ${id}`);
    yield* deflate(this.objects.getRaw(id), { raw: false });
  }

  /**
   * Create a pack file from objects, through `writePack`
   */
  async *createPack(
    objects: AsyncIterable<ObjectId>,
    options?: PackOptions,
  ): AsyncIterable<Uint8Array> {
    const ids: ObjectId[] = [];
    for await (const id of objects) ids.push(id);
    yield* writePack(this.objects, ids, this.writeOptions(options));
  }

  /**
   * The pack of what `wants` reach and `haves` do not: `listObjects`, then `writePack`
   */
  async *exportPack(
    wants: Iterable<ObjectId>,
    haves: Iterable<ObjectId>,
    options: ExportOptions = {},
  ): AsyncIterable<Uint8Array> {
    const listed: ListedObject[] = [];
    const boundary: ListedObject[] = [];
    const haveList = [...haves];
    const shallow = options.shallow ? [...options.shallow] : undefined;
    const excludeObjects = options.excludeObjects ? [...options.excludeObjects] : [];
    const bitmap =
      options.useBitmaps !== false &&
      excludeObjects.length === 0 &&
      (shallow === undefined || shallow.length === 0) &&
      !(options.thinPack && haveList.length > 0)
        ? await this.packs?.bitmap?.()
        : undefined;
    // git's pack-objects reads the empty tree from its cached objects when it is not stored
    const objects = withCachedEmptyTree(this.objects);
    const walked = bitmap ? objects : await preloadingOnLongWalk(objects, this.packs);
    // pack-objects' "Enumerating objects": no total, the objects counted as they are listed
    const enumerating = startProgress(options.progress, "Enumerating objects");
    for await (const o of listObjects(walked, {
      ...(bitmap ? { bitmap } : {}),
      wants,
      haves: haveList,
      ...(shallow && shallow.length > 0 ? { shallow } : {}),
      includeTags: options.includeTags,
      ...(options.filter ? { filter: options.filter } : {}),
      ...(options.maxTreeDepth !== undefined ? { maxTreeDepth: options.maxTreeDepth } : {}),
      ...(excludeObjects.length > 0 ? { excludeObjects } : {}),
      onBoundary: options.thinPack && !bitmap ? (b) => boundary.push(b) : undefined,
    })) {
      if (options.leaveOut?.(o.id)) continue;
      listed.push(o);
      enumerating.update(listed.length);
    }
    enumerating.stop();
    yield* writePack(objects, listed, {
      ...this.writeOptions(options),
      storedOrder: true,
      ...(options.progress ? { progress: options.progress } : {}),
      ...(options.onEntry ? { onEntry: options.onEntry } : {}),
      ...(options.thinPack && !bitmap ? { thin: true, haves: boundary } : {}),
    });
  }

  private writeOptions(options: PackOptions = {}): WritePackOptions {
    const reuse = options.reuse ?? true;
    return {
      packs: reuse ? this.packs : undefined,
      deltaSearch:
        options.useDelta === false
          ? false
          : options.maxChainDepth !== undefined
            ? { depth: options.maxChainDepth }
            : true,
      ofsDelta: options.ofsDelta ?? true,
      ...(options.memory ? { memory: options.memory } : {}),
    };
  }

  /**
   * Import objects from a pack stream, byte for byte, through `importPack`.
   */
  async importPack(
    pack: AsyncIterable<Uint8Array>,
    options: PackImportOptions = {},
  ): Promise<PackImportResult> {
    const r = await importPack(this.objects, pack, {
      packs: this.packs,
      unpackLimit: options.keepPack ? 1 : (options.unpackLimit ?? this.unpackLimit),
      quarantine: options.quarantine,
      ...(options.maxObjectSize !== undefined ? { maxObjectSize: options.maxObjectSize } : {}),
      ...(options.memory ? { memory: options.memory } : {}),
      ...(options.onObject ? { onObject: options.onObject } : {}),
      ...(options.onContent ? { onContent: options.onContent } : {}),
      ...(options.progress ? { progress: options.progress } : {}),
    });
    return {
      objectsImported: r.count,
      blobsWithDelta: 0,
      treesImported: r.types.tree,
      commitsImported: r.types.commit,
      tagsImported: r.types.tag,
      packId: r.kept?.packId,
      ...(r.quarantine ? { quarantine: r.quarantine } : {}),
      ...(r.quarantined !== undefined ? { quarantined: r.quarantined } : {}),
    };
  }

  /** Writes `pack-<id>.promisor` next to a kept pack (see `SerializationApi.markPromisorPack`). */
  async markPromisorPack(packId: string, content: string): Promise<boolean> {
    if (!this.packs?.writePromisor) return false;
    await this.packs.writePromisor(packId, content);
    return true;
  }

  /**
   * Export single object
   */
  async exportObject(
    id: ObjectId,
  ): Promise<{ type: ObjectTypeString; content: AsyncIterable<Uint8Array>; size?: number }> {
    // Check structured types first — their load() methods validate the type
    // header, so they work correctly even when all objects share the same
    // storage (e.g. file-backed .git/objects).  Blobs are checked last
    // because blobs.has() cannot discriminate types in shared storage.
    const commit = await this._commits.load(id);
    if (commit) {
      return { type: "commit", content: this.serializeCommit(id) };
    }

    const tree = await this._trees.load(id);
    if (tree) {
      return { type: "tree", content: this.serializeTree(id) };
    }

    const tag = await this._tags.load(id);
    if (tag) {
      return { type: "tag", content: this.serializeTag(id) };
    }

    if (await this._blobs.has(id)) {
      const content = await this._blobs.load(id);
      if (!content) throw new Error(`Blob not found: ${id}`);
      // the size from the store, so the blob streams (typedStoreObjects never collects it)
      return { type: "blob", content, size: await this._blobs.size(id) };
    }

    throw new Error(`Object not found: ${id}`);
  }

  /**
   * Import single object
   */
  async importObject(
    type: ObjectTypeString,
    content: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
    size?: number,
  ): Promise<ObjectId> {
    switch (type) {
      case "blob":
        return this._blobs.store(content, size);
      case "tree":
        return this.storeTreeFromStream(content);
      case "commit":
        return this.storeCommitFromStream(content);
      case "tag":
        return this.storeTagFromStream(content);
      default:
        throw new Error(`Unknown object type: ${type}`);
    }
  }

  // ============ Private helpers ============

  private async *serializeTree(id: ObjectId): AsyncIterable<Uint8Array> {
    // the stored bytes: `load` reads modes canonical (100664 as 100644), which would
    // re-encode another tree
    const raw = await this._trees.raw?.(id);
    if (raw) {
      yield raw;
      return;
    }
    const tree = await this._trees.load(id);
    if (!tree) throw new Error(`Tree not found: ${id}`);
    yield* encodeTreeEntries(tree);
  }

  private async *serializeCommit(id: ObjectId): AsyncIterable<Uint8Array> {
    // the stored bytes: `Commit` carries no extra header (`mergetag`) nor bytes that are not UTF-8
    const raw = await this._commits.raw?.(id);
    if (raw) {
      yield raw;
      return;
    }
    const commit = await this._commits.load(id);
    if (!commit) throw new Error(`Commit not found: ${id}`);
    yield* encodeCommitEntries(commitToEntries(commit));
  }

  private async *serializeTag(id: ObjectId): AsyncIterable<Uint8Array> {
    const raw = await this._tags.raw?.(id);
    if (raw) {
      yield raw;
      return;
    }
    const tag = await this._tags.load(id);
    if (!tag) throw new Error(`Tag not found: ${id}`);
    yield* encodeTagEntries(tagToEntries(tag));
  }

  private async storeTreeFromStream(
    content: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
  ): Promise<ObjectId> {
    const entries = decodeTreeEntries(content);
    return await this._trees.store(entries);
  }

  /**
   * Stores the commit byte for byte: through `storeRaw` when the store keeps bytes, else parsed,
   * refused (`ObjectIdMismatchError`, nothing stored) when the parsed commit would encode to
   * other bytes, so its id would not be the object's.
   */
  private async storeCommitFromStream(
    content: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
  ): Promise<ObjectId> {
    const data = await collect(content);
    if (this._commits.storeRaw) return this._commits.storeRaw(data);
    const commit = await entriesToCommit(decodeCommitEntries([data]));
    assertRebuilt("commit", data, await collectCommitBytes(commit));
    return this._commits.store(commit);
  }

  /** As `storeCommitFromStream`, for a tag. */
  private async storeTagFromStream(
    content: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
  ): Promise<ObjectId> {
    const data = await collect(content);
    if (this._tags.storeRaw) return this._tags.storeRaw(data);
    const tag = await entriesToTag(decodeTagEntries([data]));
    assertRebuilt("tag", data, await collectTagBytes(tag));
    return this._tags.store(tag);
  }
}

/** Refuses an object whose parsed form encodes to other bytes (another id) than it came with. */
function assertRebuilt(type: ObjectTypeString, data: Uint8Array, kept: Uint8Array): void {
  let same = kept.length === data.length;
  for (let i = 0; same && i < data.length; i++) same = kept[i] === data[i];
  if (!same)
    throw new ObjectIdMismatchError(
      `${type} object cannot be stored byte for byte by these stores (its parsed form encodes to other bytes)`,
    );
}

/** The content typed stores keep for `data`: parsed, then encoded again (blobs as they are). */
async function reencode(type: ObjectTypeString, data: Uint8Array): Promise<Uint8Array> {
  switch (type) {
    case "blob":
      return data;
    case "tree":
      return collectTreeBytes(await parseTreeFromBytes(data));
    case "commit":
      return collectCommitBytes(await parseCommitFromBytes(data));
    case "tag":
      return collectTagBytes(await parseTagFromBytes(data));
  }
}

/** The part of the packed objects a walk reads before the packs are preloaded for the rest. */
const PRELOAD_AFTER = 1 / 32;
/** Walks of fewer reads than this never preload. */
const PRELOAD_MIN_READS = 256;

/**
 * `objects`, whose packs are read once in pack order (`PackSet.preload`) when a walk turns out to
 * be long: the commits and trees it visits next then come from memory, where one by one they lie
 * all over the packs. A walk of a few objects (a fetch by a client nearly up to date) never pays
 * for that read.
 */
async function preloadingOnLongWalk<T extends Pick<GitObjects, "get"> & Partial<GitObjects>>(
  objects: T,
  packs: PackSet | undefined,
): Promise<T> {
  const preload = packs?.preload?.bind(packs);
  if (!packs || !preload) return objects;
  let packed = 0;
  for (const p of await packs.packs()) packed += p.count;
  let left = Math.max(PRELOAD_MIN_READS, Math.ceil(packed * PRELOAD_AFTER));
  if (packed <= left) return objects;
  const getNow = objects.getNow?.bind(objects);
  const overrides: Partial<Pick<GitObjects, "get" | "getNow">> = {
    async get(id, options) {
      if (--left === 0) await preload();
      return objects.get(id, options);
    },
    ...(getNow
      ? {
          getNow: (id, options) =>
            --left === 0 ? preload().then(() => getNow(id, options)) : getNow(id, options),
        }
      : {}),
  };
  return new Proxy({} as T, {
    get(_, prop) {
      if (Object.hasOwn(overrides, prop)) return overrides[prop as "get"];
      const value = Reflect.get(objects, prop);
      return typeof value === "function" ? value.bind(objects) : value;
    },
    has: (_, prop) => Reflect.has(objects, prop),
  });
}

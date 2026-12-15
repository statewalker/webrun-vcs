import type { History, ObjectId, TreeEntry } from "@statewalker/vcs-core";
import { collect } from "@statewalker/vcs-utils/streams";

import {
  metaListDirPath,
  metaListEntryTombstonePath,
  metaSetDirPath,
  metaSetMemberTombstonePath,
  metaStringPath,
  metaTombstonePath,
  validateMetaKeySegment,
} from "./keys.js";
import {
  compareStrings,
  isMetaListEntryName,
  type MetaKey,
  MetaState,
  type MetaTombstone,
  type MetaValue,
  metaTargetOf,
} from "./model.js";
import {
  decodePathTargetSegments,
  isMetaTargetType,
  LIST_VALUE_DIR,
  type MetaTargetType,
  metaTargetBasePath,
  PATH_TARGET_SEPARATOR,
  SET_VALUE_DIR,
  STRING_VALUE_BLOB,
  TOMBSTONE_BLOB,
  TOMBSTONE_ROOT,
  valueShardPrefix,
} from "./targets.js";

/** The object stores the exchange trees are read from and written to. */
export type MetaObjects = Pick<History, "blobs" | "trees">;

const MODE_TREE = 0o040000;
const MODE_FILE = 0o100644;
const MODE_EXEC = 0o100755;

const decoder = new TextDecoder();
const encoder = new TextEncoder();

/** Every blob of a tree by its full path, in path order (format.rs `collect_blobs`). */
export async function collectMetaBlobs(
  objects: MetaObjects,
  treeId: ObjectId,
  prefix = "",
  into: Map<string, Uint8Array> = new Map(),
): Promise<Map<string, Uint8Array>> {
  const entries = await objects.trees.load(treeId);
  if (!entries) throw new Error(`missing tree ${treeId}`);
  for await (const entry of entries) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.mode === MODE_FILE || entry.mode === MODE_EXEC) {
      const content = await objects.blobs.load(entry.id);
      if (!content) throw new Error(`missing blob ${entry.id}`);
      into.set(path, await collect(content));
    } else if (entry.mode === MODE_TREE) {
      await collectMetaBlobs(objects, entry.id, path, into);
    }
  }
  return into;
}

function decodeKeySegments(segments: readonly string[]): string | undefined {
  if (segments.length === 0) return undefined;
  try {
    for (const s of segments) validateMetaKeySegment(s);
  } catch {
    return undefined;
  }
  return segments.join(":");
}

function parseTombstoneBlob(content: Uint8Array): MetaTombstone | undefined {
  try {
    const parsed = JSON.parse(decoder.decode(content)) as unknown;
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const { timestamp, email } = parsed as { timestamp?: unknown; email?: unknown };
    if (typeof timestamp !== "number" || !Number.isInteger(timestamp)) return undefined;
    if (typeof email !== "string") return undefined;
    return { timestamp, email };
  } catch {
    return undefined;
  }
}

/** The tombstone blob the reference CLI writes (`serde_json`, fields in this order). */
export function encodeMetaTombstone(tombstone: MetaTombstone): Uint8Array {
  return encoder.encode(JSON.stringify({ timestamp: tombstone.timestamp, email: tombstone.email }));
}

/**
 * Splits a blob path into target and key segments (format.rs `parse_path_parts`); undefined
 * for a path outside the layout (a `README.md` at the root, an unknown target type).
 */
export function parseMetaPathParts(
  parts: readonly string[],
): { targetType: MetaTargetType; targetValue: string; keyParts: string[] } | undefined {
  if (parts.length === 0) return undefined;
  const type = parts[0];
  if (!isMetaTargetType(type)) return undefined;
  if (type === "project") return { targetType: type, targetValue: "", keyParts: parts.slice(1) };
  if (type === "path") {
    const sep = parts.indexOf(PATH_TARGET_SEPARATOR);
    if (sep < 2 || sep + 1 >= parts.length) return undefined;
    return {
      targetType: type,
      targetValue: decodePathTargetSegments(parts.slice(1, sep)),
      keyParts: parts.slice(sep + 1),
    };
  }
  if (parts.length < 4) return undefined;
  if (type !== "commit") {
    const fanout = parts[1];
    let limit = parts.length;
    for (let i = 3; i < parts.length; i++) {
      const p = parts[i];
      if (
        p === STRING_VALUE_BLOB ||
        p === LIST_VALUE_DIR ||
        p === SET_VALUE_DIR ||
        p === TOMBSTONE_ROOT
      ) {
        limit = i;
        break;
      }
    }
    for (let end = 3; end <= limit; end++) {
      const value = parts.slice(2, end).join("/");
      if (valueShardPrefix(value) === fanout) {
        return { targetType: type, targetValue: value, keyParts: parts.slice(end) };
      }
    }
  }
  return { targetType: type, targetValue: parts[2], keyParts: parts.slice(3) };
}

/**
 * Reads blob paths into the state they describe (format.rs `parse_tree`): paths outside the
 * layout and blobs it cannot read are skipped; a value wins over a tombstone of itself in one
 * snapshot.
 */
export function parseMetaBlobs(blobs: Map<string, Uint8Array>): MetaState {
  const state = new MetaState();
  const paths = [...blobs.keys()].sort(compareStrings);
  for (const path of paths) {
    const content = blobs.get(path) as Uint8Array;
    const parsed = parseMetaPathParts(path.split("/"));
    if (!parsed) continue;
    const { targetType, targetValue, keyParts: kp } = parsed;
    if (kp.length === 0) continue;
    const n = kp.length;
    const keyOf = (segments: readonly string[]): MetaKey | undefined => {
      const key = decodeKeySegments(segments);
      return key === undefined ? undefined : { targetType, targetValue, key };
    };

    // .../__tombstones/<key...>/__deleted
    if (kp[0] === TOMBSTONE_ROOT && n >= 3 && kp[n - 1] === TOMBSTONE_BLOB) {
      const key = keyOf(kp.slice(1, n - 1));
      const tombstone = parseTombstoneBlob(content);
      if (!key || !tombstone) continue;
      const existing = state.tombstones.get(key);
      if (!existing || existing.timestamp < tombstone.timestamp) {
        state.tombstones.set(key, tombstone);
      }
      continue;
    }
    // .../<key...>/__tombstones/<member-id>
    if (n >= 3 && kp[n - 2] === TOMBSTONE_ROOT) {
      const key = keyOf(kp.slice(0, n - 2));
      if (!key) continue;
      state.setTombstones.set({ key, child: kp[n - 1] }, decoder.decode(content));
      continue;
    }
    // .../<key...>/__set/<member-id>
    if (n >= 2 && kp[n - 2] === SET_VALUE_DIR) {
      const key = keyOf(kp.slice(0, n - 2));
      if (!key) continue;
      let value = state.values.get(key);
      if (!value) {
        value = { type: "set", members: new Map() };
        state.values.set(key, value);
      }
      if (value.type === "set") value.members.set(kp[n - 1], decoder.decode(content));
      continue;
    }
    // .../<key...>/__list/__tombstones/<entry>
    if (n >= 4 && kp[n - 3] === LIST_VALUE_DIR && kp[n - 2] === TOMBSTONE_ROOT) {
      const key = keyOf(kp.slice(0, n - 3));
      const tombstone = parseTombstoneBlob(content);
      if (!key || !tombstone) continue;
      const child = { key, child: kp[n - 1] };
      const existing = state.listTombstones.get(child);
      if (!existing || existing.timestamp < tombstone.timestamp) {
        state.listTombstones.set(child, tombstone);
      }
      continue;
    }
    // .../<key...>/__list/<timestamp-hash>
    if (n >= 3 && kp[n - 2] === LIST_VALUE_DIR && isMetaListEntryName(kp[n - 1])) {
      const key = keyOf(kp.slice(0, n - 2));
      if (!key) continue;
      let value = state.values.get(key);
      if (!value) {
        value = { type: "list", entries: [] };
        state.values.set(key, value);
      }
      if (value.type === "list") {
        value.entries.push({ name: kp[n - 1], value: decoder.decode(content) });
      }
      continue;
    }
    // .../<key...>/__value
    if (n >= 2 && kp[n - 1] === STRING_VALUE_BLOB) {
      const key = keyOf(kp.slice(0, n - 1));
      if (!key) continue;
      state.values.set(key, { type: "string", value: decoder.decode(content) });
    }
  }

  for (const [, value] of state.values) {
    if (value.type === "list") value.entries.sort((a, b) => compareStrings(a.name, b.name));
  }
  for (const [key] of state.tombstones) {
    if (state.values.has(key)) state.tombstones.delete(key);
  }
  for (const [child] of state.setTombstones) {
    const value = state.values.get(child.key);
    if (value?.type === "set" && value.members.has(child.child)) {
      state.setTombstones.delete(child);
    }
  }
  for (const [child] of state.listTombstones) {
    const value = state.values.get(child.key);
    if (value?.type === "list" && value.entries.some((e) => e.name === child.child)) {
      state.listTombstones.delete(child);
    }
  }
  return state;
}

/**
 * Reads an exchange tree into its state.
 *
 * @example
 * ```typescript
 * const state = await readMetaTree(history, await history.commits.getTree(tip));
 * ```
 */
export async function readMetaTree(objects: MetaObjects, treeId: ObjectId): Promise<MetaState> {
  return parseMetaBlobs(await collectMetaBlobs(objects, treeId));
}

/** The blob paths and contents a state serializes to (format.rs `build_merged_tree`). */
export function metaStateFiles(
  state: MetaState,
  include: (basePath: string) => boolean = () => true,
): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  for (const [key, value] of state.values) {
    const target = metaTargetOf(key);
    if (!include(metaTargetBasePath(target))) continue;
    writeValue(files, key, value);
  }
  for (const [key, tombstone] of state.tombstones) {
    const target = metaTargetOf(key);
    if (!include(metaTargetBasePath(target))) continue;
    files.set(metaTombstonePath(target, key.key), encodeMetaTombstone(tombstone));
  }
  for (const [{ key, child }, value] of state.setTombstones) {
    const target = metaTargetOf(key);
    if (!include(metaTargetBasePath(target))) continue;
    files.set(metaSetMemberTombstonePath(target, key.key, child), encoder.encode(value));
  }
  for (const [{ key, child }, tombstone] of state.listTombstones) {
    const target = metaTargetOf(key);
    if (!include(metaTargetBasePath(target))) continue;
    files.set(metaListEntryTombstonePath(target, key.key, child), encodeMetaTombstone(tombstone));
  }
  return files;
}

function writeValue(files: Map<string, Uint8Array>, key: MetaKey, value: MetaValue): void {
  const target = metaTargetOf(key);
  switch (value.type) {
    case "string":
      files.set(metaStringPath(target, key.key), encoder.encode(value.value));
      return;
    case "list": {
      const dir = metaListDirPath(target, key.key);
      for (const e of value.entries) files.set(`${dir}/${e.name}`, encoder.encode(e.value));
      return;
    }
    case "set": {
      const dir = metaSetDirPath(target, key.key);
      for (const [id, v] of value.members) files.set(`${dir}/${id}`, encoder.encode(v));
      return;
    }
  }
}

interface Dir {
  files: Map<string, Uint8Array>;
  dirs: Map<string, Dir>;
}

function newDir(): Dir {
  return { files: new Map(), dirs: new Map() };
}

function dirOfFiles(files: Map<string, Uint8Array>): Dir {
  const root = newDir();
  for (const [path, content] of files) {
    const parts = path.split("/");
    let dir = root;
    for (const part of parts.slice(0, -1)) {
      let child = dir.dirs.get(part);
      if (!child) {
        child = newDir();
        dir.dirs.set(part, child);
      }
      dir = child;
    }
    dir.files.set(parts[parts.length - 1], content);
  }
  return root;
}

async function storeDir(
  objects: MetaObjects,
  dir: Dir,
  existing?: ObjectId,
): Promise<ObjectId | undefined> {
  const entries = new Map<string, TreeEntry>();
  if (existing) {
    const loaded = await objects.trees.load(existing);
    if (loaded) for await (const e of loaded) entries.set(e.name, e);
  }
  for (const [name, content] of dir.files) {
    entries.set(name, { name, mode: MODE_FILE, id: await objects.blobs.store([content]) });
  }
  for (const [name, child] of dir.dirs) {
    const prior = entries.get(name);
    const id = await storeDir(objects, child, prior?.mode === MODE_TREE ? prior.id : undefined);
    if (id) entries.set(name, { name, mode: MODE_TREE, id });
  }
  if (entries.size === 0) return undefined;
  return objects.trees.store([...entries.values()]);
}

/**
 * Writes a state as a whole new exchange tree (format.rs `build_merged_tree`).
 *
 * @example
 * ```typescript
 * const treeId = await writeMetaTree(history, state);
 * ```
 */
export async function writeMetaTree(objects: MetaObjects, state: MetaState): Promise<ObjectId> {
  const id = await storeDir(objects, dirOfFiles(metaStateFiles(state)));
  return id ?? objects.trees.store([]);
}

async function removeSubtrees(
  objects: MetaObjects,
  treeId: ObjectId,
  paths: readonly string[],
): Promise<ObjectId | undefined> {
  const direct = new Set<string>();
  const grouped = new Map<string, string[]>();
  for (const path of paths) {
    const slash = path.indexOf("/");
    if (slash < 0) direct.add(path);
    else {
      const first = path.slice(0, slash);
      const list = grouped.get(first) ?? [];
      list.push(path.slice(slash + 1));
      grouped.set(first, list);
    }
  }
  const loaded = await objects.trees.load(treeId);
  const entries: TreeEntry[] = [];
  if (loaded) {
    for await (const e of loaded) {
      if (direct.has(e.name)) continue;
      const sub = grouped.get(e.name);
      if (sub && e.mode === MODE_TREE) {
        const id = await removeSubtrees(objects, e.id, sub);
        if (id) entries.push({ ...e, id });
        continue;
      }
      entries.push(e);
    }
  }
  if (entries.length === 0) return undefined;
  return objects.trees.store(entries);
}

/**
 * Rewrites only the given targets' subtrees of an existing exchange tree, keeping everything
 * else as it is (serialize.rs `build_tree_incremental`: entries outside the layout, such as the
 * initial README, survive).
 */
export async function updateMetaTree(
  objects: MetaObjects,
  baseTree: ObjectId | undefined,
  state: MetaState,
  dirtyBasePaths: ReadonlySet<string>,
): Promise<ObjectId> {
  if (!baseTree) return writeMetaTree(objects, state);
  const cleaned = await removeSubtrees(objects, baseTree, [...dirtyBasePaths]);
  const dir = dirOfFiles(metaStateFiles(state, (base) => dirtyBasePaths.has(base)));
  const id = await storeDir(objects, dir, cleaned);
  return id ?? objects.trees.store([]);
}

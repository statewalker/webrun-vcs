import { sha1Of } from "@statewalker/vcs-utils/hash/hasher";
import { bytesToHex } from "@statewalker/vcs-utils/hash/utils";

import { type MetaTarget, type MetaTargetType, sha1HexOf } from "./targets.js";

/** One list entry as stored: its tree name (`<timestamp-ms>-<5 hex>`) and its text. */
export interface MetaListEntry {
  name: string;
  value: string;
}

/**
 * A key's value as the exchange tree holds it (git-meta's `TreeValue`): a string, a list of
 * entries sorted by name, or a set of members keyed by member id.
 */
export type MetaValue =
  | { type: "string"; value: string }
  | { type: "list"; entries: MetaListEntry[] }
  | { type: "set"; members: Map<string, string> };

/** A whole-key or list-entry tombstone blob: `{"timestamp":<ms>,"email":"..."}`. */
export interface MetaTombstone {
  timestamp: number;
  email: string;
}

/** The identity of a metadata key: target and key (git-meta's tree `Key`). */
export interface MetaKey {
  targetType: MetaTargetType;
  /** `""` for `project`. */
  targetValue: string;
  key: string;
}

export function metaKeyOf(target: MetaTarget, key: string): MetaKey {
  return { targetType: target.type, targetValue: target.value, key };
}

export function metaTargetOf(key: MetaKey): MetaTarget {
  return { type: key.targetType, value: key.targetType === "project" ? "" : key.targetValue };
}

/** A string that sorts as git-meta's `BTreeMap<Key, _>`: target type, value, key. */
export function metaKeyId(key: MetaKey): string {
  return `${key.targetType}\u0000${key.targetValue}\u0000${key.key}`;
}

const encoder = new TextEncoder();

/**
 * A set member's id: the git blob id (SHA-1 of `blob <len>\0<value>`) of the member's text,
 * whatever the repository's own hash (types.rs `set_member_id`).
 */
export function metaSetMemberId(value: string): string {
  const body = encoder.encode(value);
  return bytesToHex(sha1Of(encoder.encode(`blob ${body.length}\u0000`), body));
}

/** A list entry's tree name: `<timestamp-ms>-<first 5 hex of SHA-1(value)>`. */
export function metaListEntryName(timestamp: number, value: string): string {
  return `${timestamp}-${sha1HexOf(value).slice(0, 5)}`;
}

/** The timestamp of a list entry name, or undefined. */
export function metaListEntryTimestamp(name: string): number | undefined {
  const dash = name.indexOf("-");
  if (dash <= 0) return undefined;
  const ts = name.slice(0, dash);
  return /^\d+$/.test(ts) ? Number(ts) : undefined;
}

/** Whether a tree name is a list entry name (git_utils.rs `is_list_entry_name`). */
export function isMetaListEntryName(name: string): boolean {
  return /^\d+-[0-9a-fA-F]{5}$/.test(name);
}

export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function metaValuesEqual(a: MetaValue, b: MetaValue): boolean {
  if (a.type === "string" && b.type === "string") return a.value === b.value;
  if (a.type === "list" && b.type === "list") {
    return (
      a.entries.length === b.entries.length &&
      a.entries.every((e, i) => e.name === b.entries[i].name && e.value === b.entries[i].value)
    );
  }
  if (a.type === "set" && b.type === "set") {
    if (a.members.size !== b.members.size) return false;
    for (const [id, value] of a.members) if (b.members.get(id) !== value) return false;
    return true;
  }
  return false;
}

export function tombstonesEqual(a: MetaTombstone, b: MetaTombstone): boolean {
  return a.timestamp === b.timestamp && a.email === b.email;
}

/** A keyed map whose iteration order is the order of its ids (git-meta's `BTreeMap`). */
export class SortedMap<K, V> {
  private readonly map = new Map<string, [K, V]>();

  constructor(private readonly idOf: (key: K) => string) {}

  get size(): number {
    return this.map.size;
  }

  get(key: K): V | undefined {
    return this.map.get(this.idOf(key))?.[1];
  }

  has(key: K): boolean {
    return this.map.has(this.idOf(key));
  }

  set(key: K, value: V): this {
    this.map.set(this.idOf(key), [key, value]);
    return this;
  }

  delete(key: K): boolean {
    return this.map.delete(this.idOf(key));
  }

  /** Entries in id order. */
  *entries(): IterableIterator<[K, V]> {
    const ids = [...this.map.keys()].sort(compareStrings);
    for (const id of ids) {
      const entry = this.map.get(id);
      if (entry) yield [entry[0], entry[1]];
    }
  }

  *keys(): IterableIterator<K> {
    for (const [k] of this.entries()) yield k;
  }

  [Symbol.iterator](): IterableIterator<[K, V]> {
    return this.entries();
  }

  clone(): SortedMap<K, V> {
    const copy = new SortedMap<K, V>(this.idOf);
    for (const [id, entry] of this.map) copy.map.set(id, entry);
    return copy;
  }
}

/** A member or entry of one key: the key and the member id or list entry name. */
export interface MetaChildKey {
  key: MetaKey;
  child: string;
}

export function metaChildKeyId(k: MetaChildKey): string {
  return `${metaKeyId(k.key)}\u0000${k.child}`;
}

/**
 * The state an exchange tree holds (git-meta's `ParsedTree`): values, whole-key tombstones,
 * set member tombstones (their content is the member's text) and list entry tombstones.
 *
 * @example
 * ```typescript
 * const state = new MetaState();
 * state.values.set(metaKeyOf({ type: "project", value: "" }, "owner"), {
 *   type: "string",
 *   value: "alice",
 * });
 * ```
 */
export class MetaState {
  values = new SortedMap<MetaKey, MetaValue>(metaKeyId);
  tombstones = new SortedMap<MetaKey, MetaTombstone>(metaKeyId);
  setTombstones = new SortedMap<MetaChildKey, string>(metaChildKeyId);
  listTombstones = new SortedMap<MetaChildKey, MetaTombstone>(metaChildKeyId);

  clone(): MetaState {
    const copy = new MetaState();
    for (const [k, v] of this.values) copy.values.set(k, cloneMetaValue(v));
    copy.tombstones = this.tombstones.clone();
    copy.setTombstones = this.setTombstones.clone();
    copy.listTombstones = this.listTombstones.clone();
    return copy;
  }
}

export function cloneMetaValue(value: MetaValue): MetaValue {
  switch (value.type) {
    case "string":
      return { ...value };
    case "list":
      return { type: "list", entries: value.entries.map((e) => ({ ...e })) };
    case "set":
      return { type: "set", members: new Map(value.members) };
  }
}

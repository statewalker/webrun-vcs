import { validateMetaKey } from "./keys.js";
import {
  type MetaKey,
  type MetaState,
  type MetaValue,
  metaKeyOf,
  metaListEntryName,
  metaListEntryTimestamp,
  metaSetMemberId,
} from "./model.js";
import type { MetaTarget } from "./targets.js";

/** Who and when: the email recorded in tombstones and the time in milliseconds. */
export interface MetaEditContext {
  email: string;
  /** Milliseconds since the epoch. */
  now: number;
}

/** An edit refused as the reference CLI refuses it (a type mismatch, a missing value). */
export class MetaEditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MetaEditError";
  }
}

function keyFor(target: MetaTarget, key: string): MetaKey {
  validateMetaKey(key);
  return metaKeyOf(target, key);
}

function dropSetTombstones(state: MetaState, key: MetaKey): void {
  for (const [child] of state.setTombstones) {
    if (sameKey(child.key, key)) state.setTombstones.delete(child);
  }
}

function dropListTombstones(state: MetaState, key: MetaKey): void {
  for (const [child] of state.listTombstones) {
    if (sameKey(child.key, key)) state.listTombstones.delete(child);
  }
}

function sameKey(a: MetaKey, b: MetaKey): boolean {
  return a.targetType === b.targetType && a.targetValue === b.targetValue && a.key === b.key;
}

/**
 * `git meta set <target> <key> <value>`: a string value, replacing a list or set; the key's
 * whole-key and member tombstones go (db/metadata.rs `set`).
 *
 * @example
 * ```typescript
 * setMetaString(state, parseMetaTarget("project"), "owner", "alice");
 * ```
 */
export function setMetaString(state: MetaState, target: MetaTarget, key: string, value: string) {
  const k = keyFor(target, key);
  state.values.set(k, { type: "string", value });
  state.tombstones.delete(k);
  dropSetTombstones(state, k);
}

/**
 * `git meta rm <target> <key>`: removes the key and records a whole-key tombstone, dropping
 * the key's list entry tombstones. Answers false, recording nothing, for a key not set.
 */
export function removeMetaKey(
  state: MetaState,
  target: MetaTarget,
  key: string,
  ctx: MetaEditContext,
): boolean {
  const k = keyFor(target, key);
  if (!state.values.has(k)) return false;
  state.values.delete(k);
  state.tombstones.set(k, { timestamp: ctx.now, email: ctx.email });
  dropListTombstones(state, k);
  return true;
}

/**
 * `git meta list:push <target> <key> <value>`: appends an entry named by the time (one past
 * the last entry's time when not later); a string becomes a list whose first entry is the old
 * value at time 0 (db/lists.rs `append_list_entries`).
 */
export function pushMetaList(
  state: MetaState,
  target: MetaTarget,
  key: string,
  values: string | readonly string[],
  ctx: MetaEditContext,
): void {
  const k = keyFor(target, key);
  let current = state.values.get(k);
  let last = Number.NEGATIVE_INFINITY;
  if (current?.type === "string") {
    current = {
      type: "list",
      entries: [{ name: metaListEntryName(0, current.value), value: current.value }],
    };
    last = 0;
  } else if (current?.type === "set") {
    throw new MetaEditError(`type mismatch for key '${key}': expected list`);
  } else if (current?.type === "list") {
    for (const e of current.entries) {
      const ts = metaListEntryTimestamp(e.name);
      if (ts !== undefined && ts > last) last = ts;
    }
  } else {
    current = { type: "list", entries: [] };
  }
  const list = current as Extract<MetaValue, { type: "list" }>;
  for (const value of typeof values === "string" ? [values] : values) {
    const ts = ctx.now <= last ? last + 1 : ctx.now;
    last = ts;
    list.entries.push({ name: metaListEntryName(ts, value), value });
  }
  list.entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  state.values.set(k, list);
  state.tombstones.delete(k);
}

function listOf(state: MetaState, k: MetaKey) {
  const current = state.values.get(k);
  if (!current) throw new MetaEditError(`key not found: ${k.key}`);
  if (current.type !== "list") {
    throw new MetaEditError(`type mismatch for key '${k.key}': expected list`);
  }
  return current;
}

/**
 * `git meta list:pop <target> <key> <value>`: removes the last entry holding `value`. As in
 * the reference CLI no entry tombstone is written, so the entry comes back from a remote that
 * still has it.
 */
export function popMetaList(
  state: MetaState,
  target: MetaTarget,
  key: string,
  value: string,
): void {
  const k = keyFor(target, key);
  const list = listOf(state, k);
  let at = -1;
  for (let i = list.entries.length - 1; i >= 0; i--) {
    if (list.entries[i].value === value) {
      at = i;
      break;
    }
  }
  if (at < 0) throw new MetaEditError(`'${value}' not found in list`);
  list.entries.splice(at, 1);
  state.tombstones.delete(k);
}

/**
 * Removes the list entry at `index` and records its tombstone (db/lists.rs `list_remove`), so
 * the removal travels.
 */
export function removeMetaListEntry(
  state: MetaState,
  target: MetaTarget,
  key: string,
  index: number,
  ctx: MetaEditContext,
): void {
  const k = keyFor(target, key);
  const list = listOf(state, k);
  if (index < 0 || index >= list.entries.length) {
    throw new MetaEditError(`index ${index} out of range for list of size ${list.entries.length}`);
  }
  const [removed] = list.entries.splice(index, 1);
  state.listTombstones.set(
    { key: k, child: removed.name },
    { timestamp: ctx.now, email: ctx.email },
  );
}

/** `git meta set:add <target> <key> <value>`: idempotent; refuses a string or list key. */
export function addMetaSetMember(
  state: MetaState,
  target: MetaTarget,
  key: string,
  member: string,
): void {
  const k = keyFor(target, key);
  const current = state.values.get(k);
  if (current && current.type !== "set") {
    throw new MetaEditError(`type mismatch for key '${key}': expected set`);
  }
  const set = current ?? { type: "set" as const, members: new Map<string, string>() };
  const id = metaSetMemberId(member);
  set.members.set(id, member);
  state.values.set(k, set);
  state.setTombstones.delete({ key: k, child: id });
  state.tombstones.delete(k);
}

/** `git meta set:rm <target> <key> <value>`: removes a member and records its tombstone. */
export function removeMetaSetMember(
  state: MetaState,
  target: MetaTarget,
  key: string,
  member: string,
): void {
  const k = keyFor(target, key);
  const current = state.values.get(k);
  if (!current) throw new MetaEditError(`key not found: ${key}`);
  if (current.type !== "set") {
    throw new MetaEditError(`type mismatch for key '${key}': expected set`);
  }
  const id = metaSetMemberId(member);
  if (!current.members.delete(id)) throw new MetaEditError(`'${member}' not found in set`);
  if (current.members.size === 0) state.values.delete(k);
  state.setTombstones.set({ key: k, child: id }, member);
  state.tombstones.delete(k);
}

/**
 * The values of a target, as `git meta get <target> [<key>]` selects them: every key, the
 * key itself, or the keys under it (`agent` gives `agent:model` and `agent:provider`).
 */
export function getMetaValues(
  state: MetaState,
  target: MetaTarget,
  key?: string,
): Array<{ key: string; value: MetaValue }> {
  const out: Array<{ key: string; value: MetaValue }> = [];
  for (const [k, value] of state.values) {
    if (k.targetType !== target.type) continue;
    if (target.type !== "project" && k.targetValue !== target.value) continue;
    if (key !== undefined && k.key !== key && !k.key.startsWith(`${key}:`)) continue;
    out.push({ key: k.key, value });
  }
  return out;
}

/** A value as plain data: a string, a list of strings, or a set's members sorted. */
export function plainMetaValue(value: MetaValue): string | string[] {
  switch (value.type) {
    case "string":
      return value.value;
    case "list":
      return value.entries.map((e) => e.value);
    case "set":
      return [...value.members.values()].sort();
  }
}

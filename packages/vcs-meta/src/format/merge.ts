import {
  cloneMetaValue,
  type MetaChildKey,
  type MetaKey,
  MetaState,
  type MetaTombstone,
  type MetaValue,
  metaKeyId,
  metaValuesEqual,
  SortedMap,
  tombstonesEqual,
} from "./model.js";

/** Why a key needed a decision (merge.rs `ConflictReason`). */
export type MetaConflictReason =
  | "both-changed"
  | "concurrent-add"
  | "local-modified-remote-removed"
  | "remote-modified-local-removed"
  | "no-common-ancestor-local-wins";

/** Which side a decision kept (merge.rs `ConflictResolution`). */
export type MetaConflictResolution = "local" | "remote" | "union";

export interface MetaConflictDecision {
  key: MetaKey;
  reason: MetaConflictReason;
  resolution: MetaConflictResolution;
}

export interface MetaMergeResult {
  state: MetaState;
  conflicts: MetaConflictDecision[];
}

/**
 * Resolves a key both sides changed (merge.rs `resolve_conflict`): lists are the union of
 * their entries, sets the union of their members (local's text for one id), anything else is
 * local's. The reference CLI's README calls this "ours"; the spec's materialization text says
 * "remote wins": the CLI keeps local.
 */
function resolveConflict(local: MetaValue, remote: MetaValue): [MetaValue, MetaConflictResolution] {
  if (local.type === "list" && remote.type === "list") {
    const combined = new Map<string, string>();
    for (const e of local.entries) combined.set(e.name, e.value);
    for (const e of remote.entries) if (!combined.has(e.name)) combined.set(e.name, e.value);
    const entries = [...combined]
      .map(([name, value]) => ({ name, value }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return [{ type: "list", entries }, "union"];
  }
  if (local.type === "set" && remote.type === "set") {
    const members = new Map(remote.members);
    for (const [id, v] of local.members) members.set(id, v);
    return [{ type: "set", members }, "union"];
  }
  return [cloneMetaValue(local), "local"];
}

function allKeys(...maps: Array<{ keys(): Iterable<MetaKey> }>): MetaKey[] {
  const keys = new SortedMap<MetaKey, MetaKey>(metaKeyId);
  for (const map of maps) for (const k of map.keys()) keys.set(k, k);
  return [...keys.keys()];
}

/** merge.rs `three_way_merge` over the values. */
export function threeWayMergeValues(
  base: SortedMap<MetaKey, MetaValue>,
  local: SortedMap<MetaKey, MetaValue>,
  remote: SortedMap<MetaKey, MetaValue>,
): { values: SortedMap<MetaKey, MetaValue>; conflicts: MetaConflictDecision[] } {
  const values = new SortedMap<MetaKey, MetaValue>(metaKeyId);
  const conflicts: MetaConflictDecision[] = [];
  for (const key of allKeys(base, local, remote)) {
    const b = base.get(key);
    const l = local.get(key);
    const r = remote.get(key);
    if (b && l && r) {
      const lc = !metaValuesEqual(l, b);
      const rc = !metaValuesEqual(r, b);
      if (!lc && !rc) values.set(key, cloneMetaValue(b));
      else if (lc && !rc) values.set(key, cloneMetaValue(l));
      else if (!lc && rc) values.set(key, cloneMetaValue(r));
      else {
        const [v, resolution] = resolveConflict(l, r);
        values.set(key, v);
        conflicts.push({ key, reason: "both-changed", resolution });
      }
    } else if (b && l && !r) {
      if (!metaValuesEqual(l, b)) {
        values.set(key, cloneMetaValue(l));
        conflicts.push({ key, reason: "local-modified-remote-removed", resolution: "local" });
      }
    } else if (b && !l && r) {
      if (!metaValuesEqual(r, b)) {
        values.set(key, cloneMetaValue(r));
        conflicts.push({ key, reason: "remote-modified-local-removed", resolution: "remote" });
      }
    } else if (!b && l && !r) {
      values.set(key, cloneMetaValue(l));
    } else if (!b && !l && r) {
      values.set(key, cloneMetaValue(r));
    } else if (!b && l && r) {
      const [v, resolution] = resolveConflict(l, r);
      values.set(key, v);
      conflicts.push({ key, reason: "concurrent-add", resolution });
    }
  }
  return { values, conflicts };
}

/** merge.rs `merge_tombstones`: three-way, local's on both changed, none where a value is. */
export function mergeKeyTombstones(
  base: SortedMap<MetaKey, MetaTombstone>,
  local: SortedMap<MetaKey, MetaTombstone>,
  remote: SortedMap<MetaKey, MetaTombstone>,
  values: SortedMap<MetaKey, MetaValue>,
): SortedMap<MetaKey, MetaTombstone> {
  const merged = new SortedMap<MetaKey, MetaTombstone>(metaKeyId);
  for (const key of allKeys(base, local, remote)) {
    const b = base.get(key);
    const l = local.get(key);
    const r = remote.get(key);
    let selected: MetaTombstone | undefined;
    if (b && l && r) {
      const lc = !tombstonesEqual(l, b);
      const rc = !tombstonesEqual(r, b);
      selected = !lc && !rc ? b : lc && !rc ? l : !lc && rc ? r : l;
    } else if (b && l && !r) selected = tombstonesEqual(l, b) ? undefined : l;
    else if (b && !l && r) selected = tombstonesEqual(r, b) ? undefined : r;
    else if (!b && l) selected = l;
    else if (!b && r) selected = r;
    if (selected && !values.has(key)) merged.set(key, selected);
  }
  return merged;
}

/** merge.rs `merge_set_member_tombstones`: union, local's text first; none for a member. */
export function mergeSetTombstones(
  local: SortedMap<MetaChildKey, string>,
  remote: SortedMap<MetaChildKey, string>,
  values: SortedMap<MetaKey, MetaValue>,
): SortedMap<MetaChildKey, string> {
  const merged = remote.clone();
  for (const [k, v] of local) merged.set(k, v);
  for (const [k] of merged) {
    const value = values.get(k.key);
    if (value?.type === "set" && value.members.has(k.child)) merged.delete(k);
  }
  return merged;
}

/** merge.rs `merge_list_tombstones`: union, the later timestamp; none for a kept entry. */
export function mergeListTombstones(
  local: SortedMap<MetaChildKey, MetaTombstone>,
  remote: SortedMap<MetaChildKey, MetaTombstone>,
  values: SortedMap<MetaKey, MetaValue>,
): SortedMap<MetaChildKey, MetaTombstone> {
  const merged = remote.clone();
  for (const [k, t] of local) {
    const existing = merged.get(k);
    if (!existing || t.timestamp > existing.timestamp) merged.set(k, t);
  }
  for (const [k] of merged) {
    const value = values.get(k.key);
    if (value?.type === "list" && value.entries.some((e) => e.name === k.child)) merged.delete(k);
  }
  return merged;
}

/**
 * Merges two exchange states that share a base (materialize.rs `run_three_way_merge`).
 *
 * @example
 * ```typescript
 * const { state, conflicts } = threeWayMergeMeta(base, local, remote);
 * ```
 */
export function threeWayMergeMeta(
  base: MetaState,
  local: MetaState,
  remote: MetaState,
): MetaMergeResult {
  const { values, conflicts } = threeWayMergeValues(base.values, local.values, remote.values);
  const state = new MetaState();
  state.values = values;
  state.tombstones = mergeKeyTombstones(
    base.tombstones,
    local.tombstones,
    remote.tombstones,
    values,
  );
  state.setTombstones = mergeSetTombstones(local.setTombstones, remote.setTombstones, values);
  state.listTombstones = mergeListTombstones(local.listTombstones, remote.listTombstones, values);
  return { state, conflicts };
}

type Side =
  | { kind: "absent" }
  | { kind: "value"; v: MetaValue }
  | { kind: "tomb"; t: MetaTombstone };

function sideOf(state: MetaState, key: MetaKey): Side {
  const v = state.values.get(key);
  if (v) return { kind: "value", v };
  const t = state.tombstones.get(key);
  if (t) return { kind: "tomb", t };
  return { kind: "absent" };
}

function sidesEqual(a: Side, b: Side): boolean {
  if (a.kind === "value" && b.kind === "value") return metaValuesEqual(a.v, b.v);
  if (a.kind === "tomb" && b.kind === "tomb") return tombstonesEqual(a.t, b.t);
  return a.kind === b.kind;
}

/**
 * Merges two exchange states without a common ancestor (merge.rs
 * `two_way_merge_no_common_ancestor`): keys of one side are kept, and where both sides hold a
 * key (as a value or a tombstone) local's state wins whole, lists and sets included. The spec
 * says "remote wins" here; the reference CLI keeps local.
 */
export function twoWayMergeMeta(local: MetaState, remote: MetaState): MetaMergeResult {
  const state = new MetaState();
  const conflicts: MetaConflictDecision[] = [];
  for (const key of allKeys(local.values, local.tombstones, remote.values, remote.tombstones)) {
    const l = sideOf(local, key);
    const r = sideOf(remote, key);
    if (l.kind !== "absent" && r.kind !== "absent" && !sidesEqual(l, r)) {
      conflicts.push({ key, reason: "no-common-ancestor-local-wins", resolution: "local" });
    }
    const selected = l.kind !== "absent" ? l : r;
    if (selected.kind === "value") state.values.set(key, cloneMetaValue(selected.v));
    else if (selected.kind === "tomb") state.tombstones.set(key, selected.t);
  }
  state.setTombstones = mergeSetTombstones(local.setTombstones, remote.setTombstones, state.values);
  state.listTombstones = mergeListTombstones(
    local.listTombstones,
    remote.listTombstones,
    state.values,
  );
  return { state, conflicts };
}

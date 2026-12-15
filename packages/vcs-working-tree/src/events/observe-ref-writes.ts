import type { ObjectId, RefCommand, Refs } from "@statewalker/vcs-core";

/**
 * One ref whose value a write changed: the object it resolves to and, for a symbolic ref,
 * the ref it names, before and after (absent: the ref did not exist, or did not resolve).
 */
export interface RefValueChange {
  readonly name: string;
  readonly oldId?: ObjectId;
  readonly newId?: ObjectId;
  /** The ref a symbolic ref named before the write */
  readonly oldTarget?: string;
  /** The ref a symbolic ref names after the write */
  readonly newTarget?: string;
}

/**
 * What a ref write listener is told: with `values` asked, the refs whose value changed, in
 * name order (empty when the write changed nothing that could be read back, as a ref
 * written to the value it had); otherwise always empty.
 */
export type RefWriteListener = (changes: readonly RefValueChange[]) => void;

export interface ObserveRefWritesOptions {
  /**
   * Read the value of every ref a write names before and after it (a symbolic ref's chain
   * end too, and `HEAD` whatever the write names), and tell the ones that changed: a
   * symbolic ref other than `HEAD` that names a changed ref is told only when written
   * through. Costs reads of those refs around each write
   * while this listener is registered; without it no ref is read.
   */
  readonly values?: boolean;
}

/** The write methods of a ref store, and whether a call's result means something changed. */
const WRITES: Record<string, (result: unknown) => boolean> = {
  set: () => true,
  setSymbolic: () => true,
  remove: (removed) => removed === true,
  removeAll: () => true,
  batch: (result) => (result as { ok?: boolean } | undefined)?.ok === true,
  compareAndSwap: (result) => (result as { success?: boolean } | undefined)?.success === true,
};

/** The ref names a write method's arguments name. */
function namesOf(method: string, args: unknown[]): string[] {
  switch (method) {
    case "removeAll":
      return Array.isArray(args[0]) ? (args[0] as string[]) : [];
    case "batch":
      return Array.isArray(args[0]) ? (args[0] as RefCommand[]).map((c) => c.name) : [];
    default:
      return typeof args[0] === "string" ? [args[0]] : [];
  }
}

interface RefValue {
  id?: ObjectId;
  target?: string;
}

const OBSERVERS = Symbol("refWriteObservers");

interface ObserverState {
  listeners: Set<{ told: RefWriteListener; values: boolean }>;
  depth: number;
  changed: boolean;
  /** With `values` listeners: every ref named since the writes in flight began, its value then */
  before: Map<string, RefValue>;
}

interface Observed {
  [OBSERVERS]?: ObserverState;
}

/** The value of `name` and, when it is symbolic, of the ref its chain ends at. */
async function readValues(refs: Refs, names: Iterable<string>, into: Map<string, RefValue>) {
  for (const name of names) {
    if (into.has(name)) continue;
    let value: RefValue = {};
    try {
      const raw = await refs.get(name);
      const resolved = await refs.resolve(name);
      value = {
        id: resolved?.objectId,
        target: raw && "target" in raw ? raw.target : undefined,
      };
      into.set(name, value);
      // a write through a symbolic ref changes the ref at the end of its chain
      if (resolved && resolved.name !== name && !into.has(resolved.name)) {
        into.set(resolved.name, { id: resolved.objectId });
      }
      if (value.target && !resolved && !into.has(value.target)) {
        // a symbolic ref to an unborn branch: the write may create it
        into.set(value.target, {});
      }
    } catch {
      into.set(name, value);
    }
  }
}

/**
 * Calls `listener` once after each write of `refs` that changed something (`set`,
 * `setSymbolic`, `remove`, `removeAll`, an accepted `batch`, a successful
 * `compareAndSwap`): a write made of other writes of the same store (a `set` running a
 * `batch`) is told once, when the outer one returns (writes running concurrently on one store are told
 * once, when the last returns, if any of them changed refs). Every holder of the store is
 * observed, whatever reaches it. With `values`, the listener gets the refs that changed and
 * their values (see {@link ObserveRefWritesOptions}). Returns what removes the listener.
 *
 * ```ts
 * observeRefWrites(refs, (changes) => console.log(changes), { values: true });
 * await refs.set("refs/heads/main", id); // [{ name: "refs/heads/main", oldId, newId: id }]
 * ```
 */
export function observeRefWrites(
  refs: Refs,
  listener: RefWriteListener | (() => void),
  options: ObserveRefWritesOptions = {},
): () => void {
  const target = refs as unknown as Observed & Record<string, unknown>;
  let observers = target[OBSERVERS];
  if (!observers) {
    const state: ObserverState = {
      listeners: new Set(),
      depth: 0,
      changed: false,
      before: new Map(),
    };
    observers = state;
    Object.defineProperty(target, OBSERVERS, { value: state });
    const wantsValues = () => {
      for (const l of state.listeners) if (l.values) return true;
      return false;
    };
    for (const [name, changed] of Object.entries(WRITES)) {
      const original = target[name];
      if (typeof original !== "function") continue;
      const wrapped = async function (this: unknown, ...args: unknown[]) {
        state.depth++;
        let result: unknown;
        try {
          // the earliest value of each ref named while writes are in flight is kept
          if (wantsValues()) {
            // HEAD too: a write of its branch by name moves it (or leaves it unborn)
            await readValues(refs, ["HEAD", ...namesOf(name, args)], state.before);
          }
          result = await (original as (...a: unknown[]) => Promise<unknown>).apply(this, args);
          if (changed(result)) state.changed = true;
        } finally {
          state.depth--;
          // told once every write in flight has returned, if any of them changed refs (an
          // inner write that committed counts even when the outer one then fails)
          if (state.depth === 0) await finish(refs, state);
        }
        return result;
      };
      Object.defineProperty(target, name, { value: wrapped, writable: true, configurable: true });
    }
  }
  const entry = {
    told: listener as RefWriteListener,
    values: options.values === true,
  };
  observers.listeners.add(entry);
  return () => {
    observers?.listeners.delete(entry);
  };
}

async function finish(refs: Refs, state: ObserverState): Promise<void> {
  const before = state.before;
  state.before = new Map();
  if (!state.changed) return;
  state.changed = false;
  const changes: RefValueChange[] = [];
  if (before.size > 0) {
    // read once the writes returned: a write starting meanwhile collects into a map of its own
    const after = new Map<string, RefValue>();
    await readValues(refs, before.keys(), after);
    for (const [name, old] of [...before].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const now = after.get(name) ?? {};
      if (old.id === now.id && old.target === now.target) continue;
      changes.push({
        name,
        ...(old.id !== undefined ? { oldId: old.id } : {}),
        ...(now.id !== undefined ? { newId: now.id } : {}),
        ...(old.target !== undefined ? { oldTarget: old.target } : {}),
        ...(now.target !== undefined ? { newTarget: now.target } : {}),
      });
    }
  }
  for (const listener of [...state.listeners]) {
    try {
      listener.told(listener.values ? changes : []);
    } catch {
      // a listener's failure never fails the write
    }
  }
}

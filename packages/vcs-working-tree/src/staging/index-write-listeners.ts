import { compareGitPaths } from "@statewalker/vcs-utils/encoding";

import type { StagingEntry } from "./types.js";

/** What a write of the index changed (see `Staging.addWriteListener`). */
export interface IndexWrite {
  /**
   * The paths whose entries differ from the index as last read or written (or as held when
   * listening started), sorted as git sorts paths: an entry added or removed at any stage,
   * or a change of its object id, mode, stage or flags (intent-to-add, skip-worktree,
   * assume-valid). Stat data alone (a refresh) changes no path.
   */
  readonly paths: readonly string[];
}

export type IndexWriteListener = (write: IndexWrite) => void;

/** Entries of a snapshot, by `path\0stage`: what decides whether a path changed. */
type EntryKeys = Map<string, string>;

const signature = (e: StagingEntry) =>
  `${e.mode}:${e.objectId}:${e.intentToAdd ? 1 : 0}${e.skipWorktree ? 1 : 0}${e.assumeValid ? 1 : 0}`;

function keysOf(entries: Iterable<StagingEntry>): EntryKeys {
  const out: EntryKeys = new Map();
  for (const e of entries) out.set(`${e.path}\0${e.stage}`, signature(e));
  return out;
}

function pathOf(key: string): string {
  return key.slice(0, key.lastIndexOf("\0"));
}

/** The paths whose entries differ between two lists of index entries (see {@link IndexWrite}). */
export function changedIndexPaths(
  before: Iterable<StagingEntry>,
  after: Iterable<StagingEntry>,
): string[] {
  return changedPaths(keysOf(before), keysOf(after));
}

function changedPaths(before: EntryKeys, after: EntryKeys): string[] {
  const paths = new Set<string>();
  for (const [key, sig] of after) if (before.get(key) !== sig) paths.add(pathOf(key));
  for (const key of before.keys()) if (!after.has(key)) paths.add(pathOf(key));
  return [...paths].sort(compareGitPaths);
}

/**
 * The write listeners of a staging store, and the snapshot of its entries they are told the
 * changes against. The snapshot is kept only while a listener is registered: a store nobody
 * listens to copies nothing.
 *
 * @example
 * ```typescript
 * private readonly writeListeners = new IndexWriteListeners();
 * addWriteListener(listener) { return this.writeListeners.add(listener, () => this._entries); }
 * async read() { ...; this.writeListeners.remember(this._entries); }
 * async write() { ...; this.writeListeners.tell(this._entries); }
 * ```
 */
export class IndexWriteListeners {
  private readonly listeners = new Set<IndexWriteListener>();
  private snapshot: EntryKeys | Promise<EntryKeys> | undefined;

  /** Whether anyone listens. */
  get listening(): boolean {
    return this.listeners.size > 0;
  }

  /**
   * Adds `listener`; the first one takes the snapshot from `current` (the entries as the
   * store holds them now). Returns what removes it; the last removal drops the snapshot.
   */
  add(
    listener: IndexWriteListener,
    current: () => Iterable<StagingEntry> | Promise<Iterable<StagingEntry>>,
  ): () => void {
    if (this.listeners.size === 0) {
      const entries = current();
      this.snapshot =
        entries instanceof Promise
          ? // a failing listing leaves an empty snapshot (every path reported once)
            entries.then(keysOf, () => new Map())
          : keysOf(entries);
    }
    const entry: IndexWriteListener = (write) => listener(write);
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
      if (this.listeners.size === 0) this.snapshot = undefined;
    };
  }

  /** The entries are now as stored (a read): the next write is compared with them. */
  remember(entries: Iterable<StagingEntry>): void {
    if (this.listening) this.snapshot = keysOf(entries);
  }

  /** Tells every listener that `entries` were written, with the paths that changed. */
  async tell(entries: Iterable<StagingEntry>): Promise<void> {
    if (!this.listening) return;
    const after = keysOf(entries);
    const before = (await this.snapshot) ?? new Map();
    this.snapshot = after;
    const write: IndexWrite = { paths: changedPaths(before, after) };
    for (const listener of [...this.listeners]) {
      try {
        listener(write);
      } catch {
        // a listener's failure never fails the write
      }
    }
  }
}

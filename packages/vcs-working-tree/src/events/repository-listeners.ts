/**
 * Listeners of a working copy's writes, as JGit's `ListenerList`: one event after each
 * write of the refs (`RefsChangedEvent`), of the index file (`IndexChangedEvent`), of the
 * configuration (`ConfigChangedEvent`) and of the worktree's files
 * (`WorkingTreeModifiedEvent`), in the order the writes happen.
 *
 * ```ts
 * const stop = workingCopy.listeners?.addRefsChangedListener(() => refresh());
 * await git.branchCreate().setName("topic").call(); // refresh() runs once
 * stop?.();
 * ```
 *
 * Listeners run synchronously after the write has completed; one that throws does not keep
 * the others from hearing the event, and never fails the write.
 *
 * Nothing is observed while no listener is registered: the registry connects to the stores
 * (`connectRepositoryListeners`) when its first listener is added and disconnects when the
 * last is removed, so a working copy nobody listens to reads no ref around its writes and
 * keeps no snapshot of its index.
 */

import type { TreeChange } from "@statewalker/vcs-core";
import type { RefValueChange } from "./observe-ref-writes.js";

/**
 * One ref a write changed (see `RefValueChange`): its old and new values, and the paths
 * between the trees they peel to.
 */
export interface RefChange extends RefValueChange {
  /**
   * The paths that differ between the trees the old and the new value peel to (through
   * annotated tags and commits; a value that peels to no tree, or none, counts as the empty
   * tree), as vcs-core's `diffTrees` gives them: nothing is read until it is iterated.
   */
  diff(): AsyncGenerator<TreeChange>;
}

/**
 * The refs changed: one committed ref transaction (or a ref store write), with each ref whose
 * value changed in name order (a write through a symbolic ref names both: `HEAD` and its
 * branch).
 */
export interface RefsChangedEvent {
  readonly type: "refs-changed";
  readonly updates: readonly RefChange[];
}

/**
 * The index was written, with the paths whose entries changed (see `IndexWrite`: stat data
 * alone changes no path, so a refresh may tell none).
 */
export interface IndexChangedEvent {
  readonly type: "index-changed";
  readonly paths: readonly string[];
}

/** The configuration was written (a save, or `git config`) */
export interface ConfigChangedEvent {
  readonly type: "config-changed";
}

/**
 * Files of the worktree were written or removed: told when the worktree operation ends (a
 * worktree batch, or a single write outside one), or before the index or refs event that
 * follows them. Paths are worktree-relative.
 */
export interface WorkingTreeModifiedEvent {
  readonly type: "working-tree-modified";
  /** Files written (created or changed) */
  readonly modified: readonly string[];
  /** Files (or directories) removed */
  readonly deleted: readonly string[];
}

export type RepositoryEvent =
  | RefsChangedEvent
  | IndexChangedEvent
  | ConfigChangedEvent
  | WorkingTreeModifiedEvent;

export type RepositoryListener<E extends RepositoryEvent = RepositoryEvent> = (event: E) => void;

/** Removes the listener it was returned for. */
export type RemoveListener = () => void;

/** A working copy's listener registry (see the module's documentation). */
export class RepositoryListeners {
  private readonly listeners = new Set<RepositoryListener>();
  /** Connects to the stores; set by `connectRepositoryListeners` */
  private connector?: () => () => void;
  /** Disconnects from the stores while connected */
  private disconnect?: () => void;

  /** Hears every event. */
  addListener(listener: RepositoryListener): RemoveListener {
    // a function added twice is told twice, removed one by one
    const entry: RepositoryListener = (event) => listener(event);
    this.listeners.add(entry);
    if (this.listeners.size === 1 && this.connector && !this.disconnect) {
      this.disconnect = this.connector();
    }
    return () => {
      if (!this.listeners.delete(entry)) return;
      if (this.listeners.size === 0) this.disconnectStores();
    };
  }

  /**
   * Sets what connects this registry to its stores (returning what disconnects it): run now
   * when listeners are registered, else when the first is added. Returns what removes the
   * connector and disconnects.
   */
  setConnector(connector: () => () => void): () => void {
    this.disconnectStores();
    this.connector = connector;
    if (this.listeners.size > 0) this.disconnect = connector();
    return () => {
      if (this.connector !== connector) return;
      this.connector = undefined;
      this.disconnectStores();
    };
  }

  private disconnectStores(): void {
    const disconnect = this.disconnect;
    this.disconnect = undefined;
    disconnect?.();
  }

  addRefsChangedListener(listener: RepositoryListener<RefsChangedEvent>): RemoveListener {
    return this.addListener((e) => e.type === "refs-changed" && listener(e));
  }

  addIndexChangedListener(listener: RepositoryListener<IndexChangedEvent>): RemoveListener {
    return this.addListener((e) => e.type === "index-changed" && listener(e));
  }

  addConfigChangedListener(listener: RepositoryListener<ConfigChangedEvent>): RemoveListener {
    return this.addListener((e) => e.type === "config-changed" && listener(e));
  }

  addWorkingTreeModifiedListener(
    listener: RepositoryListener<WorkingTreeModifiedEvent>,
  ): RemoveListener {
    return this.addListener((e) => e.type === "working-tree-modified" && listener(e));
  }

  /** Whether anyone listens (writers may skip collecting what nobody hears). */
  get size(): number {
    return this.listeners.size;
  }

  /** Tells every listener, in the order they were added. */
  dispatch(event: RepositoryEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // a listener's failure is its own: the write already happened
      }
    }
  }
}

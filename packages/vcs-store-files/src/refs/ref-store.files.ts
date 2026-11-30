/**
 * File-based Refs implementation
 *
 * Stores refs as files in the .git/refs directory structure.
 * Supports both loose refs and packed-refs.
 */

import type {
  BatchOptions,
  BatchResult,
  FilesApi,
  ObjectId,
  PackRefsOptions,
  Ref,
  RefCommand,
  RefLogOptions,
  ReflogDeleteOptions,
  ReflogReader,
  RefRemoveAllOptions,
  RefRemoveOptions,
  Refs,
  RefTransactionHook,
  RefUpdateResult,
  ShallowWriteOptions,
  SymbolicRef,
  SymbolicRefLogOptions,
} from "@statewalker/vcs-core";
import { isRefObjectId, isUpdatableRefName, isValidRefName } from "@statewalker/vcs-core";
import { type AtomicFiles, atomicFilesOver } from "@statewalker/vcs-utils/files";
import type { ObjectFormat } from "@statewalker/vcs-utils/hash";

import {
  createFilesRefOps,
  type FilesRefBatchOptions,
  type FilesRefOps,
  isRootRefName,
  RefUpdateRejectedError,
} from "./files-ref-batch.js";
import { readAllRefs, readRef, resolveRef } from "./ref-reader.js";
import { createRefsStructure } from "./ref-writer.js";
import { createReflogReader, hasReflog } from "./reflog-reader.js";

export interface FileRefStoreOptions extends FilesRefBatchOptions {
  /**
   * Lock-file primitives rooted at `gitDir`. Defaults to `atomicFilesOver(files, gitDir)`,
   * which excludes other processes when the FilesApi has `createExclusive`. Without it, it
   * is atomic only among users of the same FilesApi instance: share one FilesApi per
   * repository, and do not let another process (native git included) write it at the same time.
   */
  atomicFiles?: AtomicFiles;
}

/**
 * File-based Refs implementation
 *
 * Uses the standard Git refs directory structure:
 * - .git/refs/heads/* for branches
 * - .git/refs/tags/* for tags
 * - .git/refs/remotes/* for remote tracking branches
 * - .git/packed-refs for packed refs
 */
/** git's shallow file, relative to the git directory */
const SHALLOW_FILE = "shallow";
const GRAFTS_FILE = "info/grafts";

export class FileRefStore implements Refs {
  private readonly ops: FilesRefOps;
  private readonly atomic: AtomicFiles;
  /** The ids a direct value may be (default SHA-1) */
  private readonly objectFormat?: ObjectFormat;

  private transactionHook?: RefTransactionHook;

  /** How refs are read: packed-refs lines measured by the repository's id width */
  private get readOptions(): { hexLength?: number } {
    return this.objectFormat ? { hexLength: this.objectFormat.hexLength } : {};
  }

  constructor(
    private readonly files: FilesApi,
    private readonly gitDir: string,
    options: FileRefStoreOptions = {},
  ) {
    this.atomic = options.atomicFiles ?? atomicFilesOver(files, gitDir);
    this.objectFormat = options.objectFormat;
    this.ops = createFilesRefOps(this.atomic, {
      ...options,
      transactionHook: () => this.transactionHook,
    });
  }

  /**
   * Tells `hook` about each batch (`set`, `batch`, `compareAndSwap`) and each removal of a
   * ref under `refs/` (`remove`) as git runs the reference-transaction hook: `preparing`,
   * `prepared`, `committed`, `aborted` (the last two once the locks are released), with
   * the packed store's nested transaction of a deletion; also each write (`set`) and removal
   * of a root ref git updates in a transaction (`isRootRefName`: ORIG_HEAD, CHERRY_PICK_HEAD,
   * AUTO_MERGE marked for git 2.5x only), and each symbolic ref written (`setSymbolic`: git
   * 2.5x's `<zero> ref:<target> <ref>`, marked for 2.5x only). The other names outside
   * `refs/` (MERGE_HEAD, FETCH_HEAD) are written without it. Undefined removes it.
   */
  setTransactionHook(hook: RefTransactionHook | undefined): void {
    this.transactionHook = hook;
  }

  /** The hook {@link setTransactionHook} installed, if any. */
  getTransactionHook(): RefTransactionHook | undefined {
    return this.transactionHook;
  }

  /**
   * The shallow commits: git's `shallow` file (one id per line), empty when there is none.
   */
  async getShallow(): Promise<ObjectId[]> {
    const decoder = new TextDecoder();
    let text = "";
    for await (const chunk of this.atomic.read(SHALLOW_FILE)) {
      text += decoder.decode(chunk, { stream: true });
    }
    text += decoder.decode();
    // a clone's file may name a commit twice (git's register_shallow keeps one graft)
    const ids = text
      .split("\n")
      .map((line) => line.toLowerCase())
      .filter((line) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(line));
    return [...new Set(ids)].sort();
  }

  /** The `info/grafts` file's text; undefined when there is none. */
  async readGrafts(): Promise<string | undefined> {
    if (!(await this.atomic.exists(GRAFTS_FILE))) return undefined;
    const decoder = new TextDecoder();
    let text = "";
    for await (const chunk of this.atomic.read(GRAFTS_FILE)) {
      text += decoder.decode(chunk, { stream: true });
    }
    return text + decoder.decode();
  }

  /** Removes `info/grafts` (`git replace --convert-graft-file`); whether there was one. */
  async removeGrafts(): Promise<boolean> {
    if (!(await this.atomic.exists(GRAFTS_FILE))) return false;
    await this.atomic.remove(GRAFTS_FILE);
    return true;
  }

  /**
   * Replace the `shallow` file under `shallow.lock`, as git does; an empty list removes it.
   * Throws when another writer holds the lock, and, with `expected`, when the file no longer
   * holds what the caller read (git's check_shallow_file_for_update), checked under the lock.
   * The ids are merged and sorted, unless `verbatim` (a clone's list as the server sent it).
   */
  async setShallow(
    commits: Iterable<ObjectId>,
    expected?: Iterable<ObjectId>,
    options?: ShallowWriteOptions,
  ): Promise<void> {
    const ids = options?.verbatim ? [...commits] : [...new Set(commits)].sort();
    const lock = `${SHALLOW_FILE}.lock`;
    const content = new TextEncoder().encode(ids.map((id) => `${id}\n`).join(""));
    if (!(await this.atomic.createExclusive(lock, content))) {
      throw new Error(`Unable to lock ${SHALLOW_FILE}: ${lock} exists`);
    }
    try {
      if (expected) {
        const current = await this.getShallow();
        const want = [...new Set(expected)].sort();
        if (current.length !== want.length || current.some((id, i) => id !== want[i])) {
          throw new Error(`shallow file has changed since we read it (${SHALLOW_FILE})`);
        }
      }
      if (ids.length === 0) {
        await this.atomic.remove(SHALLOW_FILE);
        await this.atomic.remove(lock);
      } else {
        await this.atomic.replace(lock, SHALLOW_FILE);
      }
    } catch (error) {
      await this.atomic.remove(lock).catch(() => false);
      throw error;
    }
  }

  /**
   * Apply all commands atomically, or none, with git's lock-file protocol:
   * `<ref>.lock` files, and for several refs a two-phase packed-refs commit.
   * Writes reflog lines in git's format (`options.ident`, `options.message`).
   */
  batch(commands: RefCommand[], options?: BatchOptions): Promise<BatchResult> {
    return this.ops.batch(commands, options);
  }

  /**
   * Read a ref by exact name
   */
  async get(refName: string): Promise<Ref | SymbolicRef | undefined> {
    return readRef(this.files, this.gitDir, refName, this.readOptions);
  }

  /**
   * Resolve a ref to its final object ID (follows symbolic refs)
   */
  async resolve(refName: string): Promise<Ref | undefined> {
    return resolveRef(this.files, this.gitDir, refName, this.readOptions);
  }

  /**
   * Check if a ref exists
   */
  async has(refName: string): Promise<boolean> {
    const ref = await this.get(refName);
    return ref !== undefined;
  }

  /**
   * List all refs matching a prefix
   */
  async *list(prefix?: string): AsyncIterable<Ref | SymbolicRef> {
    const allRefs = await readAllRefs(this.files, this.gitDir, prefix ?? "", this.readOptions);
    for (const ref of allRefs) {
      yield ref;
    }
  }

  /**
   * Set a ref to point to an object ID, replacing a symbolic ref of that name (git
   * `update-ref --no-deref`). A one-command batch without an old-value check: under
   * `<ref>.lock`, with D/F checks and reflog lines. Names outside `refs/` other than HEAD
   * (`ORIG_HEAD`) are written under their lock without a reflog, the root refs git writes in
   * a transaction (`isRootRefName`) telling the transaction hook. Throws
   * `RefUpdateRejectedError` (`code` "ELOCKED" when the lock stays held past
   * `refLockTimeoutMs`) with the ref unchanged.
   */
  async set(refName: string, objectId: ObjectId, log?: RefLogOptions): Promise<void> {
    // a direct value is an object id: a name written here (HEAD holding "main\n") leaves a
    // repository no git can open; the batch refuses it too, this covers ORIG_HEAD and kin
    if (!isRefObjectId(objectId, this.objectFormat)) {
      throw new RefUpdateRejectedError([{ name: refName, reason: "invalid-object-id" }]);
    }
    // a name git's ref transaction refuses (check_refname_format, one level allowed:
    // `refs/heads/a..b`, `refs/../x`) is never written: it would leave a file no git reads
    // as a ref, or one outside the refs
    if (!isValidRefName(refName, { allowOneLevel: true })) {
      throw new RefUpdateRejectedError([{ name: refName, reason: "invalid-name" }]);
    }
    if (isRootRefName(refName)) return this.ops.writeRootRef(refName, objectId);
    if (!isUpdatableRefName(refName)) return this.ops.writeLoose(refName, `${objectId}\n`);
    const r = await this.ops.batch([{ name: refName, new: objectId, noDeref: true }], log);
    if (!r.ok) throw new RefUpdateRejectedError(r.rejected);
  }

  /**
   * Set a symbolic ref: `ref: <target>` written into `<ref>.lock` and renamed over the
   * ref. Throws `RefUpdateRejectedError` with the ref unchanged when the lock stays held
   * or on a D/F conflict. With a `log` message, the ref's reflog records the change as git's
   * create_symref does (see `Refs.setSymbolic`). The transaction hook is told of it as git
   * 2.5x's `refs_update_symref` (a refusal throws `RefTransactionAbortedError`).
   */
  async setSymbolic(refName: string, target: string, log?: SymbolicRefLogOptions): Promise<void> {
    await this.ops.writeSymbolic(refName, target, log);
  }

  /**
   * Remove a ref (loose and packed) and its reflog, as a batch delete does: under
   * `<ref>.lock`, then in one pass under `packed-refs.lock`, packed-refs is rewritten and
   * the loose file removed before the lock is released. Throws `RefUpdateRejectedError`
   * or `PackedRefsLockedError` with nothing changed when a lock stays held.
   */
  async remove(refName: string, options?: RefRemoveOptions): Promise<boolean> {
    return this.ops.removeRef(refName, options);
  }

  /**
   * Delete `refNames` whatever their values, as git's `delete_refs` (branch -d, tag -d,
   * remote prune): one transaction for all of them as git 2.5x, or with `legacy` as git
   * 2.43's files backend (packed-refs rewritten first, then each ref on its own). Throws
   * when a ref could not be deleted (see `FilesRefOps.removeRefs`).
   */
  removeAll(refNames: string[], options?: RefRemoveAllOptions): Promise<void> {
    return this.ops.removeRefs(refNames, options);
  }

  /**
   * Compare-and-swap update (for concurrent safety)
   */
  async compareAndSwap(
    refName: string,
    expectedOld: ObjectId | undefined,
    newValue: ObjectId,
  ): Promise<RefUpdateResult> {
    // A one-command batch: locked, checked under the lock, committed by rename.
    const r = await this.ops.batch([{ name: refName, old: expectedOld ?? null, new: newValue }]);
    if (r.ok) return { success: true, previousValue: expectedOld };
    return {
      success: false,
      previousValue: (await this.resolve(refName))?.objectId,
      errorMessage: r.rejected.map((x) => `${x.name}: ${x.reason}`).join(", "),
    };
  }

  /**
   * Initialize storage structure
   */
  async initialize(): Promise<void> {
    await createRefsStructure(this.files, this.gitDir);
  }

  /**
   * Pack every loose ref into packed-refs (`git pack-refs --all`), under packed-refs.lock
   */
  async optimize(): Promise<void> {
    await this.ops.packRefs([], { all: true, prune: true });
  }

  /**
   * Get reflog reader for a ref
   */
  async getReflog(refName: string): Promise<ReflogReader | undefined> {
    const exists = await hasReflog(this.files, this.gitDir, refName);
    if (!exists) {
      return undefined;
    }
    return createReflogReader(this.files, this.gitDir, refName);
  }

  /**
   * Delete reflog entry `refName@{index}`, as `git reflog delete` (and so `git stash
   * drop`): under `<ref>.lock` and `logs/<ref>.lock`, the log is rewritten into its lock
   * and renamed, then (`updateRef`) the ref is committed from its lock. Throws
   * `ReflogEntryNotFoundError`, or `RefUpdateRejectedError` (`code` "ELOCKED") when a
   * lock stays held past `refLockTimeoutMs`, with nothing changed.
   */
  deleteReflogEntry(
    refName: string,
    index: number,
    options?: ReflogDeleteOptions,
  ): Promise<number> {
    return this.ops.deleteReflogEntry(refName, index, options);
  }

  /**
   * Pack loose refs into packed-refs, as `git pack-refs`: packed-refs is written under
   * packed-refs.lock (waiting up to `packedLockTimeoutMs`, then throwing
   * `PackedRefsLockedError`), and only then is each packed loose ref removed, under its
   * own lock and only if it still holds the packed value. The reference-transaction hook
   * ({@link setTransactionHook}) hears git's transactions: the packed store's, then one per
   * pruned ref.
   */
  async packRefs(refNames: string[], options?: PackRefsOptions): Promise<number> {
    return this.ops.packRefs(refNames, {
      all: options?.all === true,
      prune: options?.deleteLoose ?? true,
      ...(options?.prefixes ? { prefixes: options.prefixes } : {}),
      ...(options?.auto ? { auto: true } : {}),
      ...(options?.auto && options.checkOnly ? { checkOnly: true } : {}),
      ...(options?.onError ? { onError: options.onError } : {}),
    });
  }
}

/**
 * Create a file-based ref store
 */
export function createFileRefStore(
  files: FilesApi,
  gitDir: string,
  options?: FileRefStoreOptions,
): FileRefStore {
  return new FileRefStore(files, gitDir, options);
}

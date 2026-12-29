/**
 * Factory functions for creating History instances
 *
 * Recommended patterns (from history-backend-factory.ts):
 * - createHistory(type, config): Create from registered backend type
 * - createGitFilesHistory(config): Git-files backed storage
 * - createMemoryHistoryWithOperations(): In-memory with operations
 *
 * Additional patterns in this module:
 * - createHistoryFromStores(): Compose from explicit store instances
 * - createMemoryHistory(): Basic in-memory (without operations)
 */

import type { ObjectFormat } from "@statewalker/vcs-utils/hash";
import {
  type GitFilesStorageBackendConfig,
  PackSetDeltaApi,
} from "../backend/git-files-storage-backend.js";
import type {
  GitFilesBackendConfig,
  MemoryBackendConfig,
} from "../backend/history-backend-factory.js";
import { MemoryDeltaApi } from "../backend/memory-storage-backend.js";
import type { BackendCapabilities } from "../backend/storage-backend.js";
import type { MemoryProfile } from "../pack/memory-profile.js";
import type { PackSet } from "../pack/pack-set.js";
import { DefaultSerializationApi } from "../serialization/serialization-api.impl.js";
import { rawStorageStaging } from "../storage/adapters/staging-blob-store.js";
import { MemoryRawStorage } from "../storage/raw/memory-raw-storage.js";
import { createBlobs } from "./blobs/blobs.impl.js";
import type { Blobs } from "./blobs/blobs.js";
import type { CommitGraphProvider } from "./commit-graph/commit-graph-provider.js";
import { createCommits } from "./commits/commits.impl.js";
import type { Commits } from "./commits/commits.js";
import { HistoryImpl, HistoryWithOperationsImpl } from "./history.impl.js";
import type { History, HistoryWithOperations } from "./history.js";
import { createGitObjects } from "./objects/git-objects.impl.js";
import type { CompatObjects, GitObjects } from "./objects/git-objects.js";
import {
  type PromisorFetcher,
  promisorWithFetcher,
  withLazyFetch,
} from "./objects/object-promisor.js";
import { createMemoryRefs } from "./refs/refs.impl.js";
import type { Refs } from "./refs/refs.js";
import { createTags } from "./tags/tags.impl.js";
import type { Tags } from "./tags/tags.js";
import { createTrees } from "./trees/trees.impl.js";
import type { Trees } from "./trees/trees.js";

/**
 * Configuration for creating History with explicit stores
 */
export interface HistoryStoresConfig {
  /** Blob (file content) storage */
  blobs: Blobs;
  /** Tree (directory structure) storage */
  trees: Trees;
  /** Commit (version snapshot) storage */
  commits: Commits;
  /** Tag (annotated tag) storage */
  tags: Tags;
  /** Reference (branch/tag pointer) storage */
  refs: Refs;
  /** The object kernel the stores sit on (received packs are written through it) */
  objects?: GitObjects;
  /** The installed packs, for backends that keep packs */
  packs?: PackSet;
  /** The commit-graph the commit store reads, for backends over git's files */
  commitGraph?: CommitGraphProvider;
}

/**
 * Configuration for creating History from low-level components
 */
export interface HistoryComponentsConfig {
  /**
   * Git object store for structured types
   *
   * Trees, commits, and tags are stored as Git objects with
   * headers for transport compatibility.
   */
  objects: GitObjects;

  /**
   * Refs: a `Refs` implementation (such as a store backend's ref store), or
   * `{ type: "memory" }` for in-memory refs.
   */
  refs: { type: "memory" } | Refs;

  /** The installed packs `objects` reads, for backends that keep packs (the files backend). */
  packs?: PackSet;

  /** The repository's commit-graph, which the commit store reads (the files backend). */
  commitGraph?: CommitGraphProvider;
}

/**
 * Create History from explicit store instances
 *
 * Use this when you have already-constructed store instances and want
 * to compose them into a History facade.
 *
 * @param config Store instances to compose
 * @returns History instance
 *
 * @example
 * ```typescript
 * const history = createHistoryFromStores({
 *   blobs: myBlobsImpl,
 *   trees: myTreesImpl,
 *   commits: myCommitsImpl,
 *   tags: myTagsImpl,
 *   refs: myRefsImpl,
 * });
 * ```
 */
export function createHistoryFromStores(config: HistoryStoresConfig): History {
  return new HistoryImpl(config.blobs, config.trees, config.commits, config.tags, config.refs, {
    objects: config.objects,
    packs: config.packs,
    commitGraph: config.commitGraph,
  });
}

/**
 * Create History from component configurations
 *
 * Builds store instances from lower-level components.
 * Use this when you have raw storage and want to construct stores.
 *
 * @param config Component configuration
 * @returns History instance
 *
 * @example
 * ```typescript
 * const history = createHistoryFromComponents({
 *   objects: createGitObjects(rawStorageStaging(new MemoryRawStorage())),
 *   refs: { type: "memory" },
 * });
 * ```
 */
export function createHistoryFromComponents(config: HistoryComponentsConfig): History {
  const blobs = createBlobs(config.objects);
  const trees = createTrees(config.objects);
  const commits = createCommits(config.objects, { commitGraph: config.commitGraph });
  const tags = createTags(config.objects);

  const given = config.refs as Partial<Refs> & { type?: unknown };
  let refs: Refs;
  if (typeof given.batch === "function") {
    refs = config.refs as Refs;
  } else if (given.type === "memory") {
    refs = createMemoryRefs(
      config.objects.objectFormat ? { objectFormat: config.objects.objectFormat } : {},
    );
  } else {
    throw new Error(
      `createHistoryFromComponents: refs must be a Refs implementation or { type: "memory" }, got ${JSON.stringify(given.type ?? given)}`,
    );
  }
  return createHistoryFromStores({
    blobs,
    trees,
    commits,
    tags,
    refs,
    objects: config.objects,
    packs: config.packs,
    commitGraph: config.commitGraph,
  });
}

/**
 * Create in-memory History for testing
 *
 * Creates a completely in-memory History instance that can be used for
 * unit tests, integration tests, or any scenario where persistence
 * is not needed.
 *
 * @returns History instance with in-memory storage
 *
 * @example
 * ```typescript
 * const history = createMemoryHistory();
 * await history.initialize();
 *
 * const id = await history.blobs.store([new TextEncoder().encode("test")]);
 * const content = await history.blobs.load(id);
 *
 * await history.close();
 * ```
 */
export function createMemoryHistory(
  options: { objectFormat?: ObjectFormat; memory?: MemoryProfile } = {},
): History {
  const objectStorage = new MemoryRawStorage();
  const objects = createGitObjects(rawStorageStaging(objectStorage), {
    ...(options.objectFormat ? { objectFormat: options.objectFormat } : {}),
    ...(options.memory ? { memory: options.memory } : {}),
  });
  return createHistoryFromComponents({
    objects,
    refs: { type: "memory" },
  });
}

/**
 * Create in-memory History with full operations support
 *
 * Returns HistoryWithOperations backed by in-memory storage,
 * suitable for testing and ephemeral operations that need
 * delta compression or serialization APIs.
 *
 * @param config Optional configuration
 * @returns HistoryWithOperations instance with in-memory storage
 *
 * @example
 * ```typescript
 * const history = createMemoryHistoryWithOperations();
 * await history.initialize();
 *
 * // Use history for normal operations
 * const id = await history.blobs.store([new TextEncoder().encode("test")]);
 *
 * // Use delta API for storage optimization
 * history.delta.startBatch();
 * await history.delta.blobs.deltifyBlob(targetId, baseId, delta);
 * await history.delta.endBatch();
 *
 * // Use serialization for pack files
 * const pack = history.serialization.createPack(objectIds);
 *
 * await history.close();
 * ```
 */
export function createMemoryHistoryWithOperations(
  _config: MemoryBackendConfig = {},
): HistoryWithOperations {
  // Create memory object storage for trees, commits, tags
  const objectStorage = new MemoryRawStorage();
  const objects = createGitObjects(rawStorageStaging(objectStorage));

  // Create typed stores using new interfaces
  const blobs = createBlobs(objects);
  const trees = createTrees(objects);
  const commits = createCommits(objects);
  const tags = createTags(objects);
  const refs = createMemoryRefs();

  // Create base History for serialization API
  const history = new HistoryImpl(blobs, trees, commits, tags, refs, { objects });

  // Create delta API (memory backend doesn't track blob deltas, but supports tree deltas)
  const delta = new MemoryDeltaApi(blobs, undefined, trees);

  // Create serialization API using the History interface
  const serialization = new DefaultSerializationApi({ history });

  // Memory backend capabilities
  const capabilities: BackendCapabilities = {
    nativeBlobDeltas: false,
    nativeTreeDeltas: true,
    nativeCommitDeltas: false,
    randomAccess: true,
    atomicBatch: false,
    nativeGitFormat: false,
  };

  // Create HistoryWithOperations directly (no adapters needed)
  return new HistoryWithOperationsImpl(
    blobs,
    trees,
    commits,
    tags,
    refs,
    delta,
    serialization,
    capabilities,
    async () => {
      // No initialization needed for memory storage
    },
    async () => {
      // No cleanup needed for memory storage
    },
    { objects },
  );
}

/**
 * Create Git-files backed History with full operations support
 *
 * Factory function that creates HistoryWithOperations directly from
 * GitFilesStorageBackend configuration. This is the recommended way
 * to create production Git-compatible storage.
 *
 * Note: This requires the stores (blobs, trees, commits, tags, refs) and the installed packs
 * to be provided. For file-system-based stores, use @statewalker/vcs-store-files,
 * whose createGitFilesBackend() sets up all components. The delta API is a read-only view of
 * the packs (`PackSetDeltaApi`): git writes deltas only when it writes a pack (`repack()`).
 *
 * @param config GitFilesStorageBackend configuration with all stores
 * @returns HistoryWithOperations instance
 *
 * @example
 * ```typescript
 * // With pre-created stores (typical for Node.js environments)
 * const history = createGitFilesHistory({
 *   blobs: myBlobStore,
 *   trees: myTreeStore,
 *   commits: myCommitStore,
 *   tags: myTagStore,
 *   refs: myRefStore,
 *   packs: myPackSet,
 * });
 * await history.initialize();
 *
 * // Use history for normal operations
 * const commit = await history.commits.load(commitId);
 *
 * // Inspect how packed objects are stored
 * const chain = await history.delta.getDeltaChain(blobId);
 * ```
 */
export function createGitFilesHistory(config: GitFilesStorageBackendConfig): HistoryWithOperations {
  const { blobs, trees, commits, tags, refs, objects, packs, commitGraph } = config;

  // The delta view of the installed packs (deltas are written by repack)
  const delta = new PackSetDeltaApi(packs);

  // Create base History for serialization API
  const history = new HistoryImpl(blobs, trees, commits, tags, refs, {
    objects,
    packs,
    commitGraph,
  });
  const serialization = new DefaultSerializationApi({ history });

  // Git-files backend capabilities
  const capabilities: BackendCapabilities = {
    nativeBlobDeltas: true,
    nativeTreeDeltas: true,
    nativeCommitDeltas: true,
    randomAccess: true,
    atomicBatch: true,
    nativeGitFormat: true,
  };

  return new HistoryWithOperationsImpl(
    blobs,
    trees,
    commits,
    tags,
    refs,
    delta,
    serialization,
    capabilities,
    async () => {
      // the pack set is opened when it is created
    },
    async () => {
      // nothing to release: pack reads close when their streams end
    },
    { objects, packs, commitGraph },
  );
}

/**
 * Configuration for simplified Git-files history creation
 *
 * Used with registerGitFilesHistoryFactory() to enable
 * createHistory("git-files", config) pattern.
 */
export interface GitFilesHistoryConfig extends GitFilesBackendConfig {
  // Inherits path, create, readOnly from GitFilesBackendConfig
}

/**
 * `history` read through a lazy fetch of its own: its store's objects fetch absent ids with
 * `fetcher` (git's `fetch_if_missing` with another process's environment: a served
 * upload-pack under `GIT_NO_LAZY_FETCH`, or one allowed to fetch), while the store, its
 * promisor and every other reader keep theirs. Undefined when the store has no promisor.
 *
 * @example
 * ```typescript
 * const view = historyWithPromisorFetcher(history, refusingFetcher);
 * const repository = createRepositoryFacade({ history: view ?? historyWithoutLazyFetch(history) });
 * ```
 */
export function historyWithPromisorFetcher(
  history: History,
  fetcher: PromisorFetcher,
): History | undefined {
  const stored = history.objects;
  const promisor = stored?.promisor;
  if (!stored || !promisor) return undefined;
  const direct = stored.withoutLazyFetch ?? stored;
  const objects = withLazyFetch(direct, promisorWithFetcher(promisor, fetcher, direct));
  // the store's compatibility view (`extensions.compatObjectFormat`) is set on its own lazy
  // objects, after the stores are built: the view reads it from there on each access, rebuilt
  // over the view's objects so a compat read fetches through this view's fetcher, never the
  // store's (statewalker/webrun-vcs#700); a compat that cannot be rebound is not offered
  let rebound: { from: CompatObjects; to: CompatObjects | undefined } | undefined;
  Object.defineProperty(objects, "compat", {
    configurable: true,
    enumerable: true,
    get: (): CompatObjects | undefined => {
      const from = stored.compat;
      if (!from) return undefined;
      if (rebound?.from !== from) rebound = { from, to: from.withObjects?.(objects) };
      return rebound.to;
    },
  });
  return createHistoryFromComponents({
    objects,
    refs: history.refs,
    ...(history.packs ? { packs: history.packs } : {}),
    ...(history.commitGraph ? { commitGraph: history.commitGraph } : {}),
  });
}

const withoutLazyFetchViews = new WeakMap<History, History>();

/**
 * `history` as walks that must not fetch from a promisor remote read it (git's
 * `fetch_if_missing = 0`: fetch, clone, fsck, gc, a served or received pack): its object
 * store's `withoutLazyFetch` view under typed stores of its own, the same refs, packs and
 * commit-graph. `history` itself when its store has no lazy fetch. The view is the context
 * passed down to those walks; reads through `history` meanwhile still fetch.
 *
 * @example
 * ```typescript
 * const repository = createRepositoryFacade({ history: historyWithoutLazyFetch(history) });
 * ```
 */
export function historyWithoutLazyFetch(history: History): History {
  const objects = history.objects?.withoutLazyFetch;
  if (!objects || objects === history.objects) return history;
  let view = withoutLazyFetchViews.get(history);
  if (!view) {
    view = createHistoryFromComponents({
      objects,
      refs: history.refs,
      ...(history.packs ? { packs: history.packs } : {}),
      ...(history.commitGraph ? { commitGraph: history.commitGraph } : {}),
    });
    withoutLazyFetchViews.set(history, view);
  }
  return view;
}

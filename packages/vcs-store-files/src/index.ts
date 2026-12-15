/**
 * File-backed storage backend for StateWalker VCS
 *
 * Provides file-dependent implementations of storage interfaces:
 * - Storage: filesStagingStore (object kernel), FileRawStorage (gc, repack)
 * - Objects: withPacks (packs first, then loose objects)
 * - Factories: createGitFilesBackend(), createGitFilesHistoryFromFiles()
 * - Maintenance: repack(), gc(), FileGcStrategy
 */

// Alternate object directories (objects/info/alternates)
export * from "./alternates/index.js";
// git gc --auto's decision and run, for History users
export * from "./auto-gc/index.js";
// A batch of new objects written as one pack
export * from "./bulk-check-in/index.js";
// The commit-graph: settings, provider, writeCommitGraph
export * from "./commit-graph.js";
// extensions.compatObjectFormat: the loose object map, converted objects and ids
export * from "./compat/index.js";
// Factory functions
export * from "./create-git-files-backend.js";
export * from "./create-git-files-history-with-ops.js";
// GC
export * from "./gc.js";
export * from "./gc-strategy.js";
// git multi-pack-index write / verify / expire / repack
export * from "./multi-pack-index.js";
// Opening the repository git's setup arrives at ($GIT_DIR, $GIT_INDEX_FILE, ...)
export * from "./open-repository-from-environment.js";
// Pack file management (file-dependent)
export * from "./pack/index.js";
// Quarantine for received packs (receive-pack)
export * from "./promisor-objects.js";
// `git prune` without the rest of gc
export * from "./prune.js";
// Repack
export * from "./pseudo-merge-config.js";
export * from "./quarantine/index.js";
// Reachability roots (refs, reflogs, index) for repack and gc
export * from "./reachable-objects.js";
// `git reflog expire --all`, as gc runs it
export * from "./reflog-expire.js";
// Refs (file-dependent)
export * from "./refs/index.js";
export * from "./repack.js";
export * from "./repack-geometric.js";
export * from "./repack-midx-incremental.js";
// core.repositoryformatversion and extensions.*, checked as git does
export * from "./repository-format.js";
// `git rerere gc`, as gc runs it
export * from "./rerere-gc.js";
// A `.git` or `.git/objects` linked elsewhere, resolved through the FilesApi
export * from "./resolve-linked-git-dir.js";
// Repository safety: ownership (safe.directory), safe.bareRepository, discovery
export * from "./safety/index.js";
// `git update-server-info`, as repack runs it
export * from "./server-info.js";
// Storage implementations (file-dependent)
export * from "./storage/index.js";
// Workspace implementations (file-dependent)
export * from "./workspace/index.js";

/**
 * Repack a file-backed repository, as `git repack -a -d` (or `-A -d`, or `-d`).
 *
 * One streaming pipeline: `listObjects` lists what is reachable, `writePack` streams the pack
 * (reusing stored entries and searching deltas) and `PackSet.install` indexes it while it is
 * stored. No pack is held in memory. Then the packs and loose objects the new pack replaces are
 * deleted, after it is installed, so a concurrent reader always finds every object.
 *
 * Only packs that existed before the reachability walk started are ever deleted: a pack
 * installed during the walk (a push, a fetch) may hold objects the walk did not see.
 */

import type {
  DeltaIslandRules,
  DeltaSearchOptions,
  FilesApi,
  GitObjects,
  History,
  ListedObject,
  ListObjectsSource,
  MemoryProfile,
  ObjectId,
  Pack,
  PackBitmapWriteOptions,
  PackMemoryStats,
  PackSet,
  PseudoMergeRef,
  Refs,
  ResolvedObjectFilter,
} from "@statewalker/vcs-core";
import {
  BitmapClosureError,
  clearMultiPackIndexNaming,
  computeDeltaIslands,
  createGitObjects,
  joinPath,
  loadMultiPackIndex,
  memoryProfileOf,
  objectFormatOf,
  objectsWithoutLazyFetch,
  type PackFile,
  packNameOf,
  parseObjectFilter,
  parseTagTarget,
  resolveObjectFilter,
  writePackBitmap,
} from "@statewalker/vcs-core";
import { type ProgressMonitor, startProgress } from "@statewalker/vcs-utils";
import { parseGitBool } from "@statewalker/vcs-utils/encoding";
import type { ObjectFormat } from "@statewalker/vcs-utils/hash";
import type { GitHostEnvironment } from "@statewalker/vcs-working-tree";
import { assertAlternatesReadable } from "./alternates/index.js";
import { CompatObjectConversionError, LooseObjectMap } from "./compat/index.js";
import { objectLinks, recentPackedObjects, writeCruftPacks } from "./cruft-pack.js";
import { lstatCachedFiles } from "./lstat-cached-files.js";
import { type MultiPackIndexWriteOptions, multiPackIndexWrite } from "./multi-pack-index.js";
import { keepPackNames, objectIdPattern } from "./object-names.js";
import { removeUnwrittenPackFiles } from "./pack/generated-pack-install.js";
import {
  type PackWriteSettings,
  packDeltaSearch,
  readPackWriteSettings,
} from "./pack/pack-write-settings.js";
import { installPackParts, packSizeLimitOf } from "./pack/write-pack-parts.js";
import { type PromisorExclusions, promisorExclusions } from "./promisor-objects.js";
import {
  type PseudoMergeConfigEntry,
  PseudoMergeConfigError,
  pseudoMergeGroupsOf,
} from "./pseudo-merge-config.js";
import { listReachableObjects } from "./reachable-objects.js";
import { assertObjectsAtGitDir } from "./relocated-objects.js";
import { geometricRepack } from "./repack-geometric.js";
import { writeIncrementalMidx } from "./repack-midx-incremental.js";
import { assertObjectsDeletable, readRepositoryFormat } from "./repository-format.js";
import { updateServerInfo } from "./server-info.js";
import { filesStagingStore } from "./storage/loose/files-staging-store.js";
import type { FileRawStorage } from "./storage/raw/file-raw-storage.js";
import {
  configFilesApiOf,
  createWorkingCopyConfig,
} from "./workspace/working-copy/working-copy-config.files.js";

/** git's gc.pruneExpire (2.weeks.ago): the grace period of unreachable objects. */
export const DEFAULT_PRUNE_EXPIRE_MS = 14 * 24 * 60 * 60 * 1000;

/** A loose object file name, fan-out directory included. */

/** The repository a repack works on: the fields of `createGitFilesBackend`'s result. */
export interface RepackTarget {
  /** The repository's refs (`history.refs`): every ref is a root. */
  history: Pick<History, "refs" | "commitGraph">;
  /** The object kernel (packs first, then loose objects). */
  objects: GitObjects;
  /** The installed packs: the new pack is installed here, replaced ones are removed. */
  packs: PackSet;
  /**
   * Limits for small hosts (`MemoryProfile`, the backend's own when the target is a backend):
   * the delta window and delta cache (capping `pack.windowMemory`/`pack.deltaCacheSize`) and
   * `bigFileThreshold` of the packs written; options given explicitly win.
   */
  memory?: MemoryProfile;
  /**
   * Filled with the delta search's peaks (`PackMemoryStats`) of the pack written (the main
   * pack; a split or cruft pack's search reports into it too, the last one winning).
   */
  memoryStats?: PackMemoryStats;
  /** The loose objects. */
  looseStorage: FileRawStorage;
  /** The FilesApi the repository lives in (reflogs, index, `.keep` files). */
  files: FilesApi;
  /** Path of the `.git` directory within `files` (default ".git"). */
  gitDir?: string;
}

/**
 * Options for the repack operation.
 */
export interface RepackOptions extends RepackTarget {
  /**
   * pack-objects' and prune-packed's progress (a repack whose stderr is a terminal):
   * "Enumerating objects", then the pack writer's "Counting objects", "Compressing objects",
   * "Writing objects" (see `WritePackOptions.progress`), and with `deleteRedundant` "Removing
   * duplicate objects" over the 256 loose object directories. A monitor that throws stops the
   * repack: a pack being written is removed, nothing is replaced.
   */
  progress?: ProgressMonitor;
  /**
   * Pack everything reachable into one pack and delete the packs it replaces (`git repack -a
   * -d`, the default). `false` packs only the reachable objects that are loose and deletes
   * those loose copies (`git repack -d`); existing packs are left alone.
   */
  all?: boolean;
  /**
   * `git repack --filter=<spec>` (with `all` or not): the new pack leaves out what the filter omits,
   * and those objects of the replaced packs go into a pack of their own beside it (git's
   * `write_filtered_pack`: pack-objects `--stdin-packs` of the replaced packs, the new ones
   * excluded). A `sparse:oid` filter must come resolved (`resolveObjectFilter`).
   */
  filter?: string | ResolvedObjectFilter;
  /** Search deltas (git's window search); an object sets window and depth. Default true. */
  deltaSearch?: boolean | DeltaSearchOptions;
  /** Copy stored deltas (git: no `-f`). Default true. */
  reuseDeltas?: boolean;
  /** Copy stored whole objects (git: no `-F`). Default true. */
  reuseObjects?: boolean;
  /** Blobs larger than this are written whole (git's core.bigFileThreshold). Default 50 MiB. */
  bigFileThreshold?: number;
  /** Report what would be done without writing or deleting anything. */
  dryRun?: boolean;
  /**
   * `git repack -l` (`pack-objects --local`): leave out the objects an alternate holds, loose
   * or packed (`objects.alternates`). Without it the reachable objects borrowed from
   * alternates are copied into the new pack, as `git repack -a -d` copies them. `gc()` sets
   * it, as `git gc` runs `repack -d -l`.
   */
  local?: boolean;
  /**
   * `git repack -A` (with `all`): before a replaced pack is removed, its unreachable objects are
   * written loose, unless the pack was last modified more than `unpackUnreachableExpireMs` ago
   * (git's `--unpack-unreachable=<expire>`). A pack whose mtime is unknown is loosened. The loose
   * copies get the current time (FilesApi cannot set mtimes), so they live up to the expiry
   * longer than with git, then go through gc's loose prune. An object already loose is rewritten
   * if its loose file is older than an hour (the freshen window), so an old loose copy does not
   * expire once its young pack is gone; `unpackedObjects` counts these too. Default false: unreachable objects of
   * replaced packs are dropped, as `git repack -a -d` drops them. `gc()` sets it.
   */
  unpackUnreachable?: boolean;
  /** The expiry of `unpackUnreachable` (git's gc.pruneExpire). Default two weeks. */
  unpackUnreachableExpireMs?: number;
  /**
   * `git repack --cruft` (with `all`, in place of `unpackUnreachable`): the unreachable
   * objects of the replaced packs and the unreachable loose objects go into a cruft pack
   * (`.pack`, `.idx`, `.mtimes`, and `.rev` under `pack.writeReverseIndex`), each with the
   * newest time of its copies, before the replaced packs are removed (see
   * `writeCruftPacks`). `gc()` sets it from `gc.cruftPacks` (default true).
   */
  cruft?: boolean;
  /**
   * `--cruft-expiration` (seconds since the epoch): cruft objects not newer than this are
   * dropped unless a newer one reaches them. Undefined: none expires.
   */
  cruftExpiration?: number;
  /** `--max-cruft-size` (bytes, at least 1 MiB as git's): cruft packs are split to stay under it. */
  maxCruftSize?: number;
  /**
   * `--max-pack-size=<bytes>` (else `pack.packSizeLimit`; 0 or unset: no limit): the packs
   * pack-objects writes are split there (`writePackSplit`), at least 1 MiB (git's warning
   * otherwise). A split pack gets no bitmap (git's warning when one was asked for), and later
   * packs are dated a second apart, older each, as write_pack_file dates them. Also the cruft
   * packs' limit when `maxCruftSize` is not given.
   */
  maxPackSize?: number;
  /**
   * Reads the grafts file in place of `info/grafts` (git's `GIT_GRAFT_FILE`;
   * `graftFileReader(environment)` makes one): what its grafts reach is packed.
   */
  readGraftFile?: () => Promise<string | undefined>;
  /**
   * Write a reachability bitmap of the new pack (`git repack -b`, `repack.writeBitmaps`): true
   * writes one (warning when it cannot: "disabling bitmap writing, ..."), false never does.
   * Default: the config's `repack.writeBitmaps` (or `pack.writeBitmaps`), else git's default:
   * written, silently skipped when it cannot be, when `all` packs everything of a bare
   * repository. With true, `all` is required (git dies: incremental repacks have no bitmap)
   * and the objects of `.keep` packs are packed too (git's `--pack-kept-objects` default), so
   * the new pack is complete.
   */
  writeBitmaps?: boolean;
  /**
   * With `all`, pack the objects of `.keep` packs too (`git repack --pack-kept-objects`).
   * Default: `repack.packKeptObjects`, else true exactly when a bitmap is asked for
   * (`writeBitmaps` true or `repack.writeBitmaps`), as git's repack decides; false keeps them
   * out, and then a bitmap cannot be written ("disabling bitmap writing, ...").
   */
  packKeptObjects?: boolean;
  /** `pack.writeBitmapHashCache`, `pack.writeBitmapLookupTable` and the rest, read from the config when not given. */
  bitmapSettings?: Partial<BitmapSettings>;
  /** Where the system and global config are read for the bitmap settings. */
  environment?: GitHostEnvironment;
  /** Bitmap entry order: 2.5x's (default) or 2.43's. */
  compatibility?: "2.43" | "2.56";
  /**
   * `git repack --write-midx` (`-m`): once the new packs are installed, a multi-pack-index over
   * the packs that stay (`.keep` packs, the new ones, and with `all: false` every existing pack)
   * is written before anything is removed, the new pack preferred (`multiPackIndexWrite` with
   * `--stdin-packs`). A bitmap asked for (`writeBitmaps`) then goes to the midx, not the pack.
   *
   * `"incremental"` (`--write-midx=incremental`, git 2.55+) rebuilds the incremental chain
   * instead (`writeIncrementalMidx`): without `geometric` a new layer of the new packs goes on top
   * of the chain, and with `all` and `deleteRedundant` the packs the chain names stay
   * (`existing_packs_retain_midx_packs`); with `geometric` only the tip layer's packs take part
   * in the progression (and only when the layer has `midxNewLayerThreshold` packs), and layers
   * are compacted by `midxSplitFactor`. Packs removed then clear only a plain midx naming them,
   * never the chain.
   */
  writeMidx?: boolean | "incremental";
  /** `repack.midxSplitFactor` (default 2; git dies below 2, see `RepackCommand`) */
  midxSplitFactor?: number;
  /** `repack.midxNewLayerThreshold` (default 8; git dies below 1) */
  midxNewLayerThreshold?: number;
  /**
   * git master (after 2.56) for `writeMidx: "incremental"`: the new layer also takes the packs
   * `midx_included_packs` names that the chain below it lacks (kept packs, packs that stay,
   * cruft packs the midx must contain), so its bitmap closes over them; 2.55 and 2.56 leave them
   * out (see `WriteIncrementalMidxOptions.includedPacks`).
   */
  incrementalMidxClosure?: boolean;
  /**
   * git master (after 2.56) for a non-geometric `writeMidx`: the cruft packs that stay go into
   * the midx whatever `repack.midxMustContainCruft` says when kept packs exist or the repack is
   * an incremental one (no `all`); 2.56 leaves them out under `midxMustContainCruft: false`.
   */
  masterMidxCruft?: boolean;
  /**
   * The `pack.*` settings (`readPackWriteSettings`): read from the config (with
   * `environment`'s system, global and command-line config) when not given. `deltaSearch`
   * given as an object overrides their window and depth.
   */
  packSettings?: PackWriteSettings;
  /**
   * `git repack --keep-pack=<name>` (gc's `--keep-largest-pack`, `gc.bigPackThreshold`): packs
   * (`<name>.pack`, `<name>` or, for `pack-<id>`, the id) treated as kept in core: never replaced, their
   * objects left out of the new pack (whatever `packKeptObjects` says) and of a cruft pack.
   */
  keepPacks?: readonly string[];
  /**
   * Write `info/refs` and `objects/info/packs` at the end (`updateServerInfo`), as git's
   * repack does unless `-n`. Default true; not in a dry run.
   */
  updateServerInfo?: boolean;
  /** @internal writes the midx bitmap (see `MultiPackIndexWriteOptions.writeBitmap`) */
  writeMidxBitmap?: MultiPackIndexWriteOptions["writeBitmap"];
  /**
   * `-d`: remove what the new pack makes redundant (the replaced packs with `all`, the loose
   * objects now packed). Default true; false writes the new pack and removes nothing (`git
   * repack -a`, or `git repack` alone), and then `unpackUnreachable` and `keepUnreachable` do
   * nothing, as in git.
   */
  deleteRedundant?: boolean;
  /**
   * `git repack -k` (with `all` and `deleteRedundant`): the unreachable objects of the replaced
   * packs go into the new pack (`pack-objects --keep-unreachable`), and so do every loose
   * object (`--pack-loose-unreachable`; under 2.43 compatibility only when a non-kept pack
   * existed), so nothing is dropped. Not with `unpackUnreachable` or `cruft`.
   */
  keepUnreachable?: boolean;
  /**
   * `git repack --geometric=<factor>` (not with `all`): the smallest packs are rolled up with
   * the loose objects into one new pack so that the packs left form a geometric progression of
   * object counts (see `geometricRepack`).
   */
  geometric?: number;
  /**
   * `repack.midxMustContainCruft` (git 2.5x, default true, else read from the config; ignored
   * under 2.43 compatibility): false makes a `geometric` repack run pack-objects'
   * `--stdin-packs=follow` and leave the cruft packs out of its midx where it can (see
   * `geometricRepack`).
   */
  midxMustContainCruft?: boolean;
  /**
   * `git repack -i` (`--delta-islands`): `pack.island` and `pack.islandCore` (read from the
   * config) restrict the deltas (see `computeDeltaIslands`).
   */
  deltaIslands?: boolean;
  /**
   * The `delta` attribute (git's `no_try_delta`): true for a path whose attribute is unset
   * (`-delta`): its objects are never searched for a delta. Asked once per path listed.
   */
  noDelta?: (path: string) => boolean | Promise<boolean>;
  /**
   * git's warnings of a repack that writes no pack (`warning: disabling bitmap writing, ...`
   * before `Nothing new to pack.`): `geometric` hands them here when it returns null, else
   * they are in the result's `warnings`.
   */
  onWarning?: (line: string) => void;
}

/** The bitmap settings of a repository's config. */
export interface BitmapSettings {
  /** `repack.writeBitmaps` / `pack.writeBitmaps`, undefined when unset */
  writeBitmaps?: boolean;
  /** `core.bare` */
  bare: boolean;
  /** `pack.writeBitmapHashCache` (default true) */
  hashCache: boolean;
  /** `pack.writeBitmapLookupTable` (default false) */
  lookupTable: boolean;
  /** `pack.preferBitmapTips`: ref prefixes whose tips get a bitmap when in a window */
  preferredTips: string[];
  /** `repack.packKeptObjects`, undefined when unset */
  packKeptObjects?: boolean;
  /** The `bitmapPseudoMerge.*` entries in reading order (read only when a bitmap is written) */
  pseudoMergeConfig?: PseudoMergeConfigEntry[];
  /** `repack.midxMustContainCruft` (2.5x), undefined when unset (git's default: true) */
  midxMustContainCruft?: boolean;
}

/** git's warning when a bitmap cannot cover every object. */
export const NO_CLOSURE_BITMAP_WARNING =
  "warning: disabling bitmap writing, as some objects are not being packed";
/** git's error for `repack -b` without `-a`. */
export const INCREMENTAL_BITMAP_ERROR =
  "Incremental repacks are incompatible with bitmap indexes.  Use\n--no-write-bitmap-index or disable the pack.writeBitmaps configuration.";

/** git's error when the bitmap of the new pack cannot be built (pack-objects dies). */
export const BITMAP_WRITE_FAILED = "failed to write bitmap index";

/**
 * The new pack's bitmap could not be built: an object a commit reaches is not in it (git's
 * pack-objects warns `Failed to write bitmap index. Packfile doesn't have full closure ...`
 * and dies with `fatal: failed to write bitmap index`). The repack fails before anything is
 * replaced: the new pack is removed again (git leaves it as a `.tmp-*` file nothing reads),
 * no old pack or loose object is deleted. `warnings` holds git's warning lines.
 */
export class BitmapWriteError extends Error {
  override name = "BitmapWriteError";
  constructor(readonly warnings: string[]) {
    super(BITMAP_WRITE_FAILED);
  }
}

/**
 * `git repack --write-midx` whose multi-pack-index write failed (a bitmap it could not close):
 * the child's lines; git's repack then returns its status (exit 255) before removing anything.
 */
export class RepackMidxError extends Error {
  override name = "RepackMidxError";
  constructor(readonly lines: readonly string[]) {
    super(lines.join("\n"));
  }
}

/** `git repack -b` without `-a` (git dies with this message). */
export class IncrementalBitmapError extends Error {
  override name = "IncrementalBitmapError";
  constructor() {
    super(INCREMENTAL_BITMAP_ERROR);
  }
}

/**
 * Reads the bitmap settings of a repository (`repack.writeBitmaps`, `pack.writeBitmaps`,
 * `core.bare`, `pack.writeBitmapHashCache`, `pack.writeBitmapLookupTable`,
 * `pack.preferBitmapTips`).
 *
 * @example
 * ```typescript
 * const { writeBitmaps, bare } = await readBitmapSettings(files, "repo.git");
 * ```
 */
export async function readBitmapSettings(
  files: FilesApi,
  gitDir = ".git",
  options: { environment?: GitHostEnvironment } = {},
): Promise<BitmapSettings> {
  const config = await createWorkingCopyConfig(configFilesApiOf(files), gitDir, undefined, {
    ...(options.environment ? { environment: options.environment } : {}),
  });
  const bool = (key: string): boolean | undefined => {
    const v = config.get(key);
    return v === undefined ? undefined : (parseGitBool(v) ?? undefined);
  };
  // git reads both in order; the last one set wins
  let writeBitmaps: boolean | undefined;
  for (const entry of config
    .getAllWithOrigin("repack.writeBitmaps")
    .concat(config.getAllWithOrigin("pack.writeBitmaps"))
    .sort((a, b) => originOrder(a) - originOrder(b))) {
    writeBitmaps = parseGitBool(entry.value) ?? writeBitmaps;
  }
  const packKeptObjects = bool("repack.packKeptObjects");
  const midxMustContainCruft = bool("repack.midxMustContainCruft");
  return {
    ...(writeBitmaps !== undefined ? { writeBitmaps } : {}),
    ...(midxMustContainCruft !== undefined ? { midxMustContainCruft } : {}),
    ...(packKeptObjects !== undefined ? { packKeptObjects } : {}),
    bare: bool("core.bare") ?? false,
    hashCache: bool("pack.writeBitmapHashCache") ?? true,
    lookupTable: bool("pack.writeBitmapLookupTable") ?? false,
    preferredTips: config
      .getAll("pack.preferBitmapTips")
      .filter((v): v is string => typeof v === "string"),
    pseudoMergeConfig: config
      .listWithOrigin()
      .filter((e) => e.key.toLowerCase().startsWith("bitmappseudomerge.")),
  };
}

/**
 * The writer's pseudo-merge input (git 2.46+): the configured groups and every ref under
 * `refs/` in name order with its fully peeled id. Undefined without groups, or under 2.43
 * compatibility (no pseudo-merges there). Throws `PseudoMergeConfigError` as git dies on a
 * bad group.
 */
export async function pseudoMergeInput(
  settings: Pick<BitmapSettings, "pseudoMergeConfig">,
  refs: Refs,
  objects: ListObjectsSource,
  compatibility: "2.43" | "2.56" = "2.56",
  now = Date.now() / 1000,
): Promise<PackBitmapWriteOptions["pseudoMerges"]> {
  if (compatibility === "2.43" || !settings.pseudoMergeConfig?.length) return undefined;
  const { groups } = pseudoMergeGroupsOf(settings.pseudoMergeConfig, now);
  if (groups.length === 0) return undefined;
  const list: PseudoMergeRef[] = [];
  for await (const ref of refs.list()) {
    if (!ref.name.startsWith("refs/")) continue;
    const resolved = await refs.resolve(ref.name).catch(() => undefined);
    let id = resolved?.peeledObjectId ?? resolved?.objectId;
    // peel tags fully (peel_iterated_oid)
    for (let depth = 0; id && depth < 64; depth++) {
      const o = await objects.get(id).catch(() => undefined);
      if (!o) break;
      if (o.type !== "tag") {
        if (!o.bytes) await o.content[Symbol.asyncIterator]().return?.();
        break;
      }
      let data = o.bytes;
      if (!data) {
        const chunks: Uint8Array[] = [];
        for await (const c of o.content) chunks.push(c);
        data = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
        let at = 0;
        for (const c of chunks) {
          data.set(c, at);
          at += c.length;
        }
      }
      id = parseTagTarget(id, data);
    }
    if (id) list.push({ name: ref.name, id });
  }
  list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { groups, refs: list };
}

/** A config value's place in git's reading order. */
function originOrder(o: { scope?: string; line?: number }): number {
  const scopes = ["system", "global", "local", "worktree", "command"];
  const s = Math.max(0, scopes.indexOf(o.scope ?? "local"));
  return s * 1e9 + (o.line ?? 0);
}

/**
 * Result of the repack operation.
 */
export interface RepackResult {
  /** Name of the created pack (`pack-<id>`, without path or extension); "" in a dry run */
  packName: string;
  /** Number of objects packed */
  objectCount: number;
  /** Number of loose object files removed */
  looseObjectsRemoved: number;
  /** The checksum of the multi-pack-index written (`writeMidx`) */
  midx?: string;
  /** Packs removed (`pack-<id>`): replaced by the new one */
  packsRemoved: string[];
  /** Packs kept because they have a `.keep` file (`pack-<id>`) */
  keptPacks: string[];
  /** Unreachable objects of the removed packs written loose or renewed (`unpackUnreachable`) */
  unpackedObjects: number;
  /** Whether a reachability bitmap of the new pack was written (`pack-<id>.bitmap`) */
  bitmapWritten?: boolean;
  /** git's warnings (`warning: disabling bitmap writing, ...`) */
  warnings?: string[];
  /**
   * A partial clone's `-a`: the promisor pack written besides (every object of the old
   * promisor packs, with an empty `.promisor` file), when it is not the only pack written
   */
  promisorPack?: { packName: string; objectCount: number };
  /** `filter`: the pack of the objects the filter left out (`pack-<id>`), when any was */
  filteredPack?: string;
  /** `maxPackSize`: every pack of the main run (`pack-<id>`), when it was split */
  packNames?: string[];
  /** `maxPackSize`: every filtered pack, when split */
  filteredPacks?: string[];
  /** `maxPackSize`: every promisor pack, when split */
  promisorPacks?: string[];
  /**
   * pack-objects wrote no pack (`packName` is "" unless `filteredPack` was written): git prints
   * `Nothing new to pack.`, then still removes the replaced packs (`-a -d`), writes the cruft
   * or filtered pack and prunes the packed loose objects (`-d`)
   */
  nothingNew?: boolean;
  /** `cruft`: the cruft packs written (`pack-<id>`), when any was */
  cruftPacks?: string[];
  /** `cruft`: the objects written to them */
  cruftObjects?: number;
  /**
   * git's error lines from reading the alternates, which git repack prints to stderr and goes
   * on (`repack()` only; gc reports them in its own result); absent when there are none
   */
  errors?: string[];
}

/**
 * The packs a repack may replace: those installed before its reachability walk started.
 * @internal
 */
export interface PackSnapshot {
  /** The packs, listed after a refresh, before the walk */
  packs: readonly Pack[];
  /** When the walk started (`Date.now()`); a pack modified later is never removed */
  walkStartedAt: number;
}

/**
 * Takes the snapshot of the packs a repack may replace. Call it before listing what is
 * reachable: a pack installed after it is never removed.
 * @internal
 */
export async function snapshotPacks(packs: PackSet): Promise<PackSnapshot> {
  const walkStartedAt = Date.now();
  await packs.refresh();
  return { packs: await packs.packs(), walkStartedAt };
}

/**
 * Repack the repository.
 *
 * With `all` (the default), as `git repack -a -d`:
 *  1. lists every object reachable from the refs, HEAD, the reflogs and the index;
 *  2. leaves out objects held by `.keep` packs (git's `--honor-pack-keep`);
 *  3. streams them into one pack (`writePack` into `PackSet.install`), reusing stored entries;
 *  4. once it is installed and the pack set refreshed, removes the other packs (not the
 *     `.keep` ones), then the loose objects now packed (`git prune-packed`).
 *
 * Unreachable objects of the removed packs are dropped, as `git repack -a -d` drops them, or,
 * with `unpackUnreachable` (`git repack -A -d`), written loose unless their pack is older than
 * `unpackUnreachableExpireMs`. Unreachable loose objects stay, for `gc()` to prune after its
 * grace period.
 *
 * Only packs present before the walk are replaced: the snapshot is taken first, and a pack whose
 * file was modified after the walk started is kept too. A ref that cannot be read aborts the
 * repack before anything is written or deleted (see `collectReachabilityRoots`).
 *
 * Without `all`, as `git repack -d`: the reachable objects that are only loose go into a new
 * pack and their loose copies are removed; existing packs are untouched.
 *
 * Objects borrowed from alternates (`objects/info/alternates`) are packed too unless `local`
 * (`git repack -l`); a loose copy of an object some pack holds, an alternate's included, is
 * removed (`git prune-packed`). Alternates themselves are never written or deleted.
 *
 * A repository with `extensions.preciousObjects` is refused (`UnsupportedRepositoryFormatError`),
 * unless `dryRun`. In a partial clone the promisor objects stay out of the walk
 * (`--exclude-promisor-objects`) and `all` writes every object of the promisor packs into a
 * promisor pack of its own, with an empty `.promisor` file (git's `repack_promisor_objects`),
 * besides the pack of the rest.
 *
 * @returns the result, or null if there is nothing to pack (then nothing is changed)
 *
 * @example
 * ```typescript
 * const backend = await createGitFilesBackend({ files });
 * const result = await repack(backend); // git repack -a -d
 * await repack({ ...backend, all: false }); // git repack -d: loose objects only
 * await repack({ ...backend, unpackUnreachable: true }); // git repack -A -d
 * ```
 */
export async function repack(input: RepackOptions): Promise<RepackResult | null> {
  // one lstat-cache view for the run (see gc): its reads and unlinks check the objects
  // directory's components once
  const memory = memoryProfileOf(input.objects, input.memory);
  const options: RepackOptions = {
    ...input,
    files: lstatCachedFiles(input.files),
    ...(memory ? { memory } : {}),
  };
  assertObjectsAtGitDir(options.gitDir ?? ".git", "repack", options.objects, options.packs);
  // 2.43 has no --write-midx=incremental (refused before anything is written)
  if (options.writeMidx === "incremental" && options.compatibility === "2.43")
    throw new Error("repack --write-midx=incremental needs git 2.55 or later");
  // repack deletes what the new pack replaces: not in a precious-objects repo (git: "cannot
  // delete packs in a precious-objects repo")
  // git's errors reading the alternates are printed and repack goes on (see gc)
  let alternatesErrors: readonly string[] = options.objects.alternates?.errors ?? [];
  if (!options.dryRun) {
    assertObjectsDeletable(await readRepositoryFormat(options.files, options.gitDir), "repack", {
      partialClone: "allow",
    });
    alternatesErrors = await assertAlternatesReadable(options, "repack");
  }
  if (options.geometric !== undefined) {
    const result = await geometricRepack({
      ...options,
      objects: objectsWithoutLazyFetch(options.objects),
    });
    if (!options.dryRun && (options.updateServerInfo ?? true))
      await updateServerInfo({ ...options, gitDir: options.gitDir ?? ".git" });
    return result && alternatesErrors.length > 0
      ? { ...result, errors: [...alternatesErrors] }
      : result;
  }
  // pack-objects runs with fetch_if_missing = 0: every read goes through the store's view
  // without lazy fetch
  // the refs git's ref iterator skips without ref paranoia (`does not point to a valid object!`)
  const refErrors: string[] = [];
  const run = async (options: RepackOptions) => {
    // a partial clone: its promisor objects stay out of the walk (--exclude-promisor-objects)
    const exclusions = await promisorExclusions(options.objects, options.files, options.gitDir);
    // The snapshot first: a pack installed during the walk is never removed
    const snapshot = await snapshotPacks(options.packs);
    const filter = await repackFilterOf(options);
    const listed = await listReachableObjects({
      files: options.files,
      gitDir: options.gitDir,
      refs: options.history.refs,
      objects: options.objects,
      commitGraph: options.history.commitGraph,
      ...(options.readGraftFile ? { readGraftFile: options.readGraftFile } : {}),
      ...(exclusions ? { excludeObjects: exclusions.excluded, extraRoots: exclusions.roots } : {}),
      ...(filter ? { filter } : {}),
      refParanoia: options.environment?.refParanoia !== false,
      onRefError: (line) => refErrors.push(line),
    });
    return repackListed(options, listed, snapshot, undefined, exclusions);
  };
  const result = await run({ ...options, objects: objectsWithoutLazyFetch(options.objects) });
  if (!options.dryRun && (options.updateServerInfo ?? true))
    await updateServerInfo({ ...options, gitDir: options.gitDir ?? ".git" });
  const errors = [...alternatesErrors, ...refErrors];
  return result && errors.length > 0 ? { ...result, errors } : result;
}

/**
 * The order repack-promisor.c hands the promisor objects to pack-objects
 * (`odb_for_each_object(..., ODB_FOR_EACH_OBJECT_PROMISOR_ONLY)`): pack by pack, the newest
 * first (git's pack list), each in index order (by id), every object once; pack-objects then
 * writes them as given, so the new promisor pack is never an old one rewritten under its name.
 */
async function promisorObjectOrder(
  files: FilesApi,
  packDir: string,
  packs: readonly Pack[],
  inPromisorPacks: ReadonlySet<ObjectId>,
): Promise<ObjectId[]> {
  const dated: { pack: Pack; mtime: number }[] = [];
  for (const pack of packs) {
    if (!(await files.exists(joinPath(packDir, `${packNameOf(pack)}.promisor`)))) continue;
    const mtime = (await files.stats(joinPath(packDir, `${packNameOf(pack)}.pack`)))?.lastModified;
    dated.push({ pack, mtime: mtime ?? 0 });
  }
  dated.sort((a, b) => b.mtime - a.mtime);
  const seen = new Set<ObjectId>();
  const out: ObjectId[] = [];
  for (const { pack } of dated) {
    for (const id of pack.ids()) {
      if (!inPromisorPacks.has(id) || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  // promisor packs installed after the snapshot
  for (const id of [...inPromisorPacks].sort()) if (!seen.has(id)) out.push(id);
  return out;
}

/** The filter of a repack, parsed and resolved (a `sparse:oid` one must come resolved). */
async function repackFilterOf(options: RepackOptions): Promise<ResolvedObjectFilter | undefined> {
  if (options.filter === undefined) return undefined;
  if (typeof options.filter !== "string") return options.filter;
  return resolveObjectFilter(parseObjectFilter(options.filter), async (name) => {
    throw new Error(`unable to access sparse blob in '${name}'`);
  });
}

/**
 * Repack with the reachable objects already listed (gc lists them once for repack and prune),
 * replacing only packs of `snapshot`, taken before the listing. With `unpackUnreachable`, the
 * ids of the removed packs' unreachable objects left loose (written, renewed, or already loose
 * and fresh) are added to `loosened`: gc's loose prune skips them.
 * @internal
 */
export async function repackListed(
  options: RepackOptions,
  reachable: readonly ListedObject[],
  snapshot: PackSnapshot,
  loosened?: Set<ObjectId>,
  /** A partial clone's promisor objects (left out of `reachable` already) */
  exclusions?: PromisorExclusions,
): Promise<RepackResult | null> {
  const { files, packs, looseStorage, objects, all = true, dryRun = false } = options;
  const deleteRedundant = options.deleteRedundant ?? true;
  const gitDir = options.gitDir ?? ".git";
  const packDir = joinPath(gitDir, "objects", "pack");

  const before = snapshot.packs;
  const kept: Pack[] = [];
  const replaced: Pack[] = [];
  // --keep-pack: kept in core, whatever --pack-kept-objects says
  // by base name, as git's --keep-pack compares pack_basename (`custom-<id>.pack` too)
  const inCore = keepPackNames(options.keepPacks);
  const keptInCore: Pack[] = [];
  for (const p of before) {
    if (inCore.has(packNameOf(p))) keptInCore.push(p);
    else if (await files.exists(joinPath(packDir, `${packNameOf(p)}.keep`))) kept.push(p);
    else replaced.push(p);
  }

  const alternates = (await objects.alternates?.list()) ?? [];
  const warnings: string[] = [];
  // the bitmap: "loud" (-b, repack.writeBitmaps) warns when it cannot be written, "quiet"
  // (git's default for -a in a bare repository) does not
  const bitmaps = await bitmapPlan(options, all, alternates.length > 0, warnings);
  // git's pack_kept_objects: the option, repack.packKeptObjects, else whether a bitmap is
  // asked for (write_bitmaps > 0, git's default for -b) without --write-midx
  const packKeptObjects =
    options.packKeptObjects ??
    bitmaps.settings?.packKeptObjects ??
    (bitmaps.explicit === true && !options.writeMidx);
  // --write-midx: a bitmap asked for is the midx's (pack-objects writes none), only when
  // write_bitmaps > 0 (-b or repack.writeBitmaps)
  const midxBitmap = !!options.writeMidx && bitmaps.mode === "loud";
  if (options.writeMidx) bitmaps.mode = "off";

  // -a: everything reachable but what .keep packs hold (all of it with --pack-kept-objects);
  // -d alone: what no pack holds (an alternate's included: pack-objects --unpacked); -l:
  // nothing an alternate holds
  const skip = all ? (packKeptObjects ? keptInCore : [...kept, ...keptInCore]) : before;
  const borrowed = async (id: ObjectId) => {
    for (const alt of alternates) {
      if (options.local ? await alt.objects.has(id) : !all && (await alt.packs.has(id)))
        return true;
    }
    return false;
  };
  // repack_promisor_objects (-a) runs whether or not the repository has a promisor remote
  // (`repo_has_promisor_remote` decides only --exclude-promisor-objects): every object of the
  // promisor packs goes into a new promisor pack, which the main pack leaves out
  // (`--keep-pack`) only with -d, without --cruft and when non-kept packs exist
  const inPromisorPacks = all
    ? (exclusions?.inPacks ?? (await objects.promisor?.promisorPackObjects()))
    : undefined;
  const leftToPromisorPack =
    inPromisorPacks && deleteRedundant && !options.cruft && replaced.length > 0
      ? inPromisorPacks
      : undefined;
  const ids: ListedObject[] = [];
  for (const o of reachable) {
    if (skip.some((p) => p.has(o.id))) continue;
    if (leftToPromisorPack?.has(o.id)) continue;
    if (alternates.length > 0 && (await borrowed(o.id))) continue;
    ids.push(o);
  }
  // -k: what the replaced packs hold unreachable (--keep-unreachable, when non-kept packs
  // exist), and every loose object (--pack-loose-unreachable), each once; never what a .keep
  // pack (want_object_in_pack honours them) or, with -l, an alternate holds
  const unreachable: ListedObject[] = [];
  if (options.keepUnreachable && all && deleteRedundant && !options.cruft) {
    const seen = new Set(reachable.map((o) => o.id));
    const keptOnDisk = [...kept, ...keptInCore];
    const add = async (id: ObjectId) => {
      if (seen.has(id)) return;
      seen.add(id);
      // a partial clone's promisor objects went into the promisor pack (git's --keep-pack of it)
      if (exclusions?.excluded.has(id) || leftToPromisorPack?.has(id)) return;
      if (keptOnDisk.some((p) => p.has(id))) return;
      if (options.local) for (const alt of alternates) if (await alt.objects.has(id)) return;
      const o = await objects.get(id);
      if (!o) return;
      if (!o.bytes) await o.content[Symbol.asyncIterator]().return?.();
      unreachable.push({ id, type: o.type });
    };
    for (const p of replaced) for (const id of p.ids()) await add(id);
    if (replaced.length > 0 || options.compatibility !== "2.43")
      for await (const key of looseStorage.keys())
        if (objectIdPattern(objectFormatOf(objects)).test(key)) await add(key);
  }
  // the delta attribute: objects at an unset `delta` path are not searched
  if (options.noDelta) {
    const byPath = new Map<string, boolean>();
    const noDelta = options.noDelta;
    for (const o of ids) {
      if (!o.path) continue;
      let off = byPath.get(o.path);
      if (off === undefined) {
        off = await noDelta(o.path);
        byPath.set(o.path, off);
      }
      if (off) (o as ListedObject & { noDelta?: boolean }).noDelta = true;
    }
  }
  // repack_promisor_objects (-a): every object of the promisor packs into a new promisor pack
  const promised: ListedObject[] = [];
  if (inPromisorPacks) {
    for (const id of await promisorObjectOrder(files, packDir, before, inPromisorPacks)) {
      if (skip.some((p) => p.has(id))) continue;
      const o = await objects.get(id);
      if (!o) continue;
      if (!o.bytes) await o.content[Symbol.asyncIterator]().return?.();
      promised.push({ id, type: o.type });
    }
  }
  // pack-objects' "Enumerating objects": every object the traversal meets (nr_seen), the
  // loose and replaced packs' unreachable ones of -k included
  const enumerating = startProgress(options.progress, "Enumerating objects");
  const seen = reachable.length + unreachable.length;
  if (seen > 0) enumerating.update(seen);
  enumerating.stop();
  // nothing new: --filter's write_filtered_pack still runs over the existing packs (git's
  // `names` then holds only the filtered pack, so no "Nothing new to pack.")
  const nothingNew = ids.length === 0 && promised.length === 0 && unreachable.length === 0;
  // with nothing new pack-objects writes no pack, but git's repack still goes on: -a -d removes
  // every replaced pack (loosening per --unpack-unreachable), --cruft writes its cruft pack,
  // -d prunes the packed loose objects (statewalker/webrun-vcs#389), --write-midx writes its
  // midx
  const goesOn =
    !dryRun && (options.filter || deleteRedundant || (all && options.cruft) || options.writeMidx);
  if (nothingNew && !goesOn) return null;
  // no pack, no bitmap (and none of its warnings)
  if (nothingNew) bitmaps.mode = "off";
  if ((exclusions || options.filter) && bitmaps.mode !== "off") {
    // the promisor objects are not packed with the rest: no closure for a bitmap
    if (bitmaps.mode === "loud") warnings.push(NO_CLOSURE_BITMAP_WARNING);
    bitmaps.mode = "off";
  }
  // a bitmap describes a pack holding everything its commits reach (pack-objects'
  // no_closure_warning)
  if (bitmaps.mode !== "off" && ids.length < new Set(reachable.map((o) => o.id)).size) {
    if (bitmaps.mode === "loud") warnings.push(NO_CLOSURE_BITMAP_WARNING);
    bitmaps.mode = "off";
  }

  const keptPacks = [...kept, ...keptInCore].map((p) => packNameOf(p));
  if (dryRun) {
    return {
      packName: "",
      objectCount: ids.length,
      looseObjectsRemoved: 0,
      packsRemoved: all ? replaced.map((p) => packNameOf(p)) : [],
      keptPacks,
      unpackedObjects: 0,
    };
  }

  // pack-objects' own settings: pack.window, pack.depth, pack.compression, ...
  const settings =
    options.packSettings ??
    (await readPackWriteSettings(files, gitDir, {
      ...(options.environment ? { environment: options.environment } : {}),
    }));
  // marks propagate through every commit the walk showed, those of kept packs included
  const islands = options.deltaIslands
    ? await deltaIslandsOf(
        options,
        [...ids, ...unreachable],
        reachable.filter((o) => o.type === "commit").map((o) => o.id),
        warnings,
      )
    : undefined;
  const packOptions = {
    packs,
    reuseObjects: options.reuseObjects ?? true,
    reuseDeltas: options.reuseDeltas ?? true,
    deltaSearch: packDeltaSearch(settings, options.deltaSearch, options.memory),
    bigFileThreshold: options.bigFileThreshold ?? options.memory?.bigFileThreshold,
    ...(options.memoryStats ? { memoryStats: options.memoryStats } : {}),
    ...(settings.compression !== undefined ? { compression: settings.compression } : {}),
    ...(islands ? { islands } : {}),
  };
  // pack.writeReverseIndex: a `.rev` beside each pack written (git 2.41+ default)
  const installOptions = { writeReverseIndex: settings.writeReverseIndex };
  // generated_pack_install: a pack written under the name of one already there (a cruft or
  // promisor pack of the same objects) loses the optional files this run did not write; the
  // `.promisor` and `.bitmap` are written after this (installPack keeps or adds a `.rev`)
  const dropUnwritten = (packId: string, bitmap = false) =>
    removeUnwrittenPackFiles(files, packDir, `pack-${packId}`, {
      rev: settings.writeReverseIndex !== false,
      bitmap,
    });
  const installOne = async (source: Parameters<typeof packs.install>[0]) => {
    const written = await packs.install(source, installOptions);
    await dropUnwritten(written.packId);
    return written;
  };
  // --max-pack-size, else pack.packSizeLimit (pack-objects reads it when the option is 0)
  const packSizeLimit = packSizeLimitOf(
    options.maxPackSize || settings.packSizeLimit || 0,
    warnings,
  );
  const existingPacks = new Set(before.map((p) => p.packId));
  /** One pack-objects run: its packs (several when split), each installed in turn. */
  const installAll = async (
    list: ListedObject[],
    extra: { progress?: ProgressMonitor } = {},
    /** leave the stale files of a pack named as one already there for the caller to drop */
    keepStale = false,
  ): Promise<Awaited<ReturnType<typeof installOne>>[]> =>
    installPackParts({
      objects,
      list,
      packOptions: { ...packOptions, ...extra },
      limit: packSizeLimit,
      install: keepStale
        ? (source: Parameters<typeof packs.install>[0]) => packs.install(source, installOptions)
        : installOne,
      files,
      packDir,
      existing: existingPacks,
    });
  // the promisor pack first, with its (empty) `.promisor` file, as repack-promisor.c writes it
  let promisorPack: string | undefined;
  const promisorPacks: string[] = [];
  if (promised.length > 0) {
    for (const written of await installAll(promised)) {
      promisorPacks.push(written.packId);
      if (packs.writePromisor) await packs.writePromisor(written.packId, "");
      else await files.write(joinPath(packDir, `pack-${written.packId}.promisor`), []);
    }
    promisorPack = promisorPacks[0];
  }
  if (ids.length === 0 && unreachable.length === 0) {
    await packs.refresh();
    return finishRepack(promisorPack, promised.length, false);
  }
  // One stream: objects are read one at a time, the pack goes straight into its temporary file
  // the main packs' stale files go only once the bitmap step is done: git's pack-objects dies
  // on a bitmap it cannot write before repack installs anything, so a pack already there
  // keeps its files then
  const parts = await installAll(
    unreachable.length ? [...ids, ...unreachable] : ids,
    options.progress ? { progress: options.progress } : {},
    true,
  );
  // the main pack: the first in name order (git's string list of names, which the midx's
  // preferred pack is picked from)
  const installed = [...parts].sort((a, b) =>
    a.packId < b.packId ? -1 : 1,
  )[0] as (typeof parts)[number];
  const splitPacks = parts.map((p) => p.packId);
  // Install before remove: every reader finds each object in the new pack from now on
  await packs.refresh();
  let bitmapWritten = false;
  // write_pack_file: packs split by the limit get no bitmap
  if (parts.length > 1) {
    if (bitmaps.mode === "loud")
      warnings.push("warning: disabling bitmap writing, packs are split due to pack.packSizeLimit");
    bitmaps.mode = "off";
  }
  try {
    if (parts.length === 1)
      bitmapWritten = await installBitmap(options, packDir, installed.packId, ids, bitmaps);
    // the bitmap just written is this run's
    for (const p of parts) await dropUnwritten(p.packId, bitmapWritten && p === installed);
  } catch (e) {
    // pack-objects died before naming the pack: repack replaces nothing, and the new pack is
    // not left installed (unless it is one of the packs already there, which stays)
    if (
      (e instanceof BitmapWriteError || e instanceof PseudoMergeConfigError) &&
      !before.some((p) => p.packId === installed.packId)
    )
      await packs.remove([installed.packId]);
    throw e;
  }

  return finishRepack(
    installed.packId,
    parts.reduce((n, p) => n + p.count, 0),
    bitmapWritten,
    splitPacks,
  );

  /** Removes what the new packs replace (`-d`), then the loose objects now packed. */
  async function finishRepack(
    /** the main pack, none when only --filter's pack is written */
    mainPack: string | undefined,
    mainCount: number,
    bitmapWritten: boolean,
    /** every pack of the main run (several under the pack size limit) */
    mainPacks: string[] = mainPack ? [mainPack] : [],
  ): Promise<RepackResult | null> {
    const newPacks = new Set([...mainPacks, ...promisorPacks]);
    // --filter (write_filtered_pack, -a or not): what the existing packs hold and the new packs
    // do not, in a pack of its own
    let filteredPack: string | undefined;
    const filteredPacks: string[] = [];
    let filteredCount = 0;
    if (options.filter) {
      const fresh = (await packs.packs()).filter((p) => newPacks.has(p.packId));
      const sources = packKeptObjects ? replaced.concat(kept) : replaced;
      const left: ListedObject[] = [];
      const seen = new Set<ObjectId>();
      for (const p of sources) {
        for (const id of p.ids()) {
          if (seen.has(id) || fresh.some((f) => f.has(id))) continue;
          seen.add(id);
          const o = await objects.get(id);
          if (!o) continue;
          if (!o.bytes) await o.content[Symbol.asyncIterator]().return?.();
          left.push({ id, type: o.type });
        }
      }
      if (left.length > 0) {
        const written = await installAll(left);
        for (const w of written) newPacks.add(w.packId);
        filteredPacks.push(...written.map((w) => w.packId));
        filteredPack = filteredPacks[0];
        filteredCount = left.length;
        await packs.refresh();
      }
    }
    const packId = mainPack ?? filteredPack;
    const count = mainPack ? mainCount : filteredCount;
    // Only packs of the snapshot, and none modified since the walk started (defence in depth)
    const replacedPacks: { pack: Pack; modified?: number }[] = [];
    if (all && (deleteRedundant || options.cruft)) {
      for (const p of replaced) {
        if (newPacks.has(p.packId)) continue;
        const modified = (await files.stats(joinPath(packDir, `${packNameOf(p)}.pack`)))
          ?.lastModified;
        if (modified !== undefined && modified > snapshot.walkStartedAt) continue;
        replacedPacks.push({ pack: p, modified });
      }
    }
    const removable = deleteRedundant ? [...replacedPacks] : [];

    // --cruft: the unreachable objects of the replaced packs (git's `-<pack>` lines, -d or
    // not), and the unreachable loose ones, into a cruft pack (pack-objects --cruft, the new
    // packs and .keep packs fresh)
    let cruft: { packNames: string[]; objectCount: number } | undefined;
    if (options.cruft && all) {
      cruft = await writeCruftPacks({
        files,
        gitDir,
        objects,
        packs,
        looseStorage,
        discard: replacedPacks,
        now: Math.floor(Date.now() / 1000),
        packOptions,
        writeReverseIndex: settings.writeReverseIndex,
        ...(options.cruftExpiration !== undefined ? { expiration: options.cruftExpiration } : {}),
        // repack.c: --max-cruft-size, else --max-pack-size (pack-objects then pack.packSizeLimit)
        ...(options.maxCruftSize || packSizeLimit
          ? { maxSize: options.maxCruftSize || packSizeLimit }
          : {}),
        skip: async (id) => {
          // -l: what an alternate holds; a partial clone's promisor objects stay out
          if (exclusions?.excluded.has(id)) return true;
          if (options.local)
            for (const alt of alternates) if (await alt.objects.has(id)) return true;
          return false;
        },
      });
      // a cruft pack that comes out the same as a replaced one stays
      for (const name of cruft?.packNames ?? []) {
        const id = name.slice("pack-".length);
        newPacks.add(id);
        const at = removable.findIndex((r) => r.pack.packId === id);
        if (at >= 0) removable.splice(at, 1);
      }
    }

    let unpackedObjects = 0;
    if (options.unpackUnreachable && !options.cruft && removable.length) {
      const loosenedNow = loosened ?? new Set<ObjectId>();
      unpackedObjects = await unpackUnreachable({
        files,
        gitDir,
        objects,
        packs,
        removable,
        // the new pack holds only reachable objects; .keep packs and the promisor pack stay
        keep: [
          ...kept,
          ...keptInCore,
          ...(await packs.packs()).filter(
            (p) => promisorPacks.includes(p.packId) || filteredPacks.includes(p.packId),
          ),
        ],
        reachable: new Set(reachable.map((o) => o.id)),
        cutoff:
          snapshot.walkStartedAt - (options.unpackUnreachableExpireMs ?? DEFAULT_PRUNE_EXPIRE_MS),
        loosened: loosenedNow,
      });
      // written beside the loose storage (its staging store): a cached listing lists them
      for (const id of loosenedNow) options.looseStorage.noteStored(id);
    }

    // A write that found one of its objects in a pack about to go freshened that pack since
    // the list was made (git's freshen_packed_object): the object is about to be named, the
    // pack stays (its objects are now in two packs, which every reader accepts)
    for (let i = removable.length - 1; i >= 0; i--) {
      const r = removable[i] as (typeof removable)[number];
      const modified = (await files.stats(joinPath(packDir, `${packNameOf(r.pack)}.pack`)))
        ?.lastModified;
      if (modified !== undefined && modified !== r.modified && modified > snapshot.walkStartedAt)
        removable.splice(i, 1);
    }
    const incrementalMidx = options.writeMidx === "incremental";
    // existing_packs_retain_midx_packs: with -a -d and an incremental midx, the packs the
    // chain names stay (its layers kept as they are still name them)
    if (incrementalMidx && all && deleteRedundant) {
      const chain = (
        await loadMultiPackIndex(files, packDir, { objectFormat: objectFormatOf(objects) }).catch(
          () => undefined,
        )
      )?.midx;
      if (chain)
        for (let i = removable.length - 1; i >= 0; i--)
          if (
            chain.containsPack(
              `${packNameOf((removable[i] as (typeof removable)[number]).pack)}.pack`,
            )
          )
            removable.splice(i, 1);
    }
    const packsRemoved = removable.map((r) => packNameOf(r.pack));
    // --write-midx: the midx of what stays, written before anything is removed
    let midxWritten: string | undefined;
    const include = new Set<string>();
    if (incrementalMidx) {
      // write_midx_incremental's append plan: the new packs on top of the chain
      let includedPacks: ((base: unknown) => string[]) | undefined;
      if (options.incrementalMidxClosure) {
        // midx_included_packs: kept packs, the new ones, the existing packs that stay, and the
        // cruft packs that stay when the midx must contain them (always without -a)
        const mustContainCruft =
          !all || (options.midxMustContainCruft ?? bitmaps.settings?.midxMustContainCruft ?? true);
        const removed = new Set(removable.map((r) => r.pack.packId));
        const names: string[] = [];
        for (const p of [...kept, ...keptInCore]) names.push(`${packNameOf(p)}.idx`);
        for (const id of newPacks) names.push(`pack-${id}.idx`);
        for (const p of replaced) {
          if (removed.has(p.packId)) continue;
          const cruftPack = await files.exists(joinPath(packDir, `${packNameOf(p)}.mtimes`));
          if (!cruftPack || mustContainCruft) names.push(`${packNameOf(p)}.idx`);
        }
        includedPacks = () => names;
      }
      const hashes = await writeIncrementalMidx({
        files,
        gitDir,
        names: [...newPacks].sort(),
        ...(includedPacks ? { includedPacks } : {}),
        ...(options.midxSplitFactor !== undefined ? { splitFactor: options.midxSplitFactor } : {}),
        bitmap: midxBitmap,
        compatibility: options.compatibility ?? "2.56",
        ...(options.environment ? { environment: options.environment } : {}),
        objectFormat: objectFormatOf(objects),
      });
      midxWritten = hashes.at(-1);
    } else if (options.writeMidx) {
      // midx_included_packs: kept packs, the new ones, the existing packs that stay, then the
      // cruft packs that stay when the midx must contain them
      const removed = new Set(removable.map((r) => r.pack.packId));
      for (const p of [...kept, ...keptInCore]) include.add(`${packNameOf(p)}.idx`);
      for (const id of newPacks) include.add(`pack-${id}.idx`);
      const cruft: Pack[] = [];
      for (const p of replaced) {
        if (removed.has(p.packId)) continue;
        if (await files.exists(joinPath(packDir, `${packNameOf(p)}.mtimes`))) cruft.push(p);
        else include.add(`${packNameOf(p)}.idx`);
      }
      if (cruft.length > 0) {
        // 2.43 has no repack.midxMustContainCruft: its midx takes every pack that stays
        let mustContainCruft =
          options.compatibility === "2.43" ||
          (options.midxMustContainCruft ?? bitmaps.settings?.midxMustContainCruft ?? true);
        // git master: an incremental repack copies no packed object, so the cruft packs may be
        // needed for the midx's closure; so may they for kept packs no walk went through
        if (options.masterMidxCruft && (!all || kept.length + keptInCore.length > 0))
          mustContainCruft = true;
        const existingMidx = (
          await loadMultiPackIndex(files, packDir, { objectFormat: objectFormatOf(objects) }).catch(
            () => undefined,
          )
        )?.midx;
        // nothing written and no midx before: the packs may refer to once-cruft objects (git's
        // `!names.nr`, checked after the main pack-objects run, before the cruft and filtered
        // packs are written)
        if (!mainPack && !promisorPack && !existingMidx) mustContainCruft = true;
        // midx_has_unknown_packs: git looks the midx's `.pack` names up among the base names of
        // the packs that stay, so none matches: any pack an existing midx names is unknown
        const unknownPacks = !!existingMidx && existingMidx.packNames.length > 0;
        if (mustContainCruft || unknownPacks)
          for (const p of cruft) include.add(`${packNameOf(p)}.idx`);
      }
    }
    // write_midx_included_packs writes nothing when no pack stays (nothing reachable)
    if (options.writeMidx && !incrementalMidx && include.size > 0) {
      const midx = await multiPackIndexWrite({
        files,
        gitDir,
        compatibility: options.compatibility ?? "2.56",
        ...(options.environment ? { environment: options.environment } : {}),
        stdinPacks: [...include].sort(),
        ...(packId ? { preferredPack: `pack-${packId}.pack` } : {}),
        bitmap: midxBitmap,
        ...(options.writeMidxBitmap ? { writeBitmap: options.writeMidxBitmap } : {}),
      });
      if (midx.exitCode !== 0) throw new RepackMidxError(midx.stderr);
      // the midx's own lines (a bitmap it could not close: git's warning and error, exit 0)
      warnings.push(...midx.stderr);
      midxWritten = midx.written;
      // remove_redundant_bitmaps: the packs' own bitmaps give way to the midx's
      if (midxBitmap)
        for (const name of include) {
          const bitmap = joinPath(packDir, name.replace(/\.idx$/, ".bitmap"));
          if (await files.exists(bitmap)) await files.remove(bitmap);
        }
    }
    // git's repack_remove_redundant_pack: a multi-pack-index naming a pack about to go is
    // cleared first (with its bitmaps and an incremental chain), or native git would read a
    // midx whose packs are missing (fsck and `multi-pack-index verify` fail, writes refuse it)
    if (packsRemoved.length)
      await clearMultiPackIndexNaming(
        files,
        packDir,
        packsRemoved.map((name) => `${name}.pack`),
        { wroteIncremental: incrementalMidx, objectFormat: objectFormatOf(objects) },
      );
    if (packsRemoved.length) await packs.remove(removable.map((r) => r.pack));

    const looseObjectsRemoved = deleteRedundant
      ? await prunePacked(looseStorage, packs, objectFormatOf(objects), alternates)
      : 0;
    // prune_packed_objects with PRUNE_PACKED_VERBOSE: shown at 256 whatever it removed
    if (deleteRedundant) {
      const removing = startProgress(options.progress, "Removing duplicate objects", 256);
      removing.update(256);
      removing.stop();
    }

    return {
      packName: packId ? `pack-${packId}` : "",
      objectCount: count,
      looseObjectsRemoved,
      packsRemoved,
      keptPacks,
      unpackedObjects,
      bitmapWritten,
      ...(promisorPack && promisorPack !== packId
        ? { promisorPack: { packName: `pack-${promisorPack}`, objectCount: promised.length } }
        : {}),
      ...(filteredPack ? { filteredPack: `pack-${filteredPack}` } : {}),
      ...(mainPacks.length > 1 ? { packNames: mainPacks.map((id) => `pack-${id}`) } : {}),
      ...(filteredPacks.length > 1
        ? { filteredPacks: filteredPacks.map((id) => `pack-${id}`) }
        : {}),
      ...(promisorPacks.length > 1
        ? { promisorPacks: promisorPacks.map((id) => `pack-${id}`) }
        : {}),
      ...(mainPack ? {} : { nothingNew: true }),
      ...(cruft ? { cruftPacks: cruft.packNames, cruftObjects: cruft.objectCount } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(midxWritten ? { midx: midxWritten } : {}),
    };
  }
}

interface BitmapPlan {
  mode: "loud" | "quiet" | "off";
  settings?: BitmapSettings;
  /** `writeBitmaps` or the config's, undefined when neither says (git's write_bitmaps < 0) */
  explicit?: boolean;
  /** the version whose `pack.preferBitmapTips` matching is followed */
  compatibility?: "2.43" | "2.56";
}

/** Whether and how the repack writes a bitmap: git's repack.c / pack-objects decisions. */
async function bitmapPlan(
  options: RepackOptions,
  all: boolean,
  hasAlternates: boolean,
  warnings: string[],
): Promise<BitmapPlan> {
  // the settings are read for -a even without a bitmap (repack.packKeptObjects)
  if ((options.writeBitmaps === false || options.dryRun) && !all)
    return { mode: "off", explicit: false };
  const read = await readBitmapSettings(options.files, options.gitDir ?? ".git", {
    ...(options.environment ? { environment: options.environment } : {}),
  });
  const settings: BitmapSettings = { ...read, ...options.bitmapSettings };
  const explicit = options.writeBitmaps ?? settings.writeBitmaps;
  const base = {
    settings,
    ...(explicit !== undefined ? { explicit } : {}),
    ...(options.compatibility ? { compatibility: options.compatibility } : {}),
  };
  if (options.writeBitmaps === false || options.dryRun) return { ...base, mode: "off" };
  // git's write_bitmaps: -1 (true, "quiet") stays with --write-midx, or -a in a bare repository
  let mode: BitmapPlan["mode"] =
    explicit === true
      ? "loud"
      : explicit === false
        ? "off"
        : (all && settings.bare) || options.writeMidx
          ? "quiet"
          : "off";
  if (mode === "off") return { ...base, mode };
  if (!all && !options.writeMidx) throw new IncrementalBitmapError();
  if (options.local && hasAlternates) {
    // git warns even for its default (write_bitmaps = -1 is true there)
    warnings.push(NO_CLOSURE_BITMAP_WARNING);
    return { ...base, mode: "off" };
  }
  // a shallow repository's commits lack parents: no bitmap (not git's: its walk grafts them)
  const shallow = (await options.history.refs.getShallow?.().catch(() => [])) ?? [];
  if (shallow.length > 0) mode = "off";
  return { ...base, mode };
}

/**
 * Whether `pack.preferBitmapTips` names a ref: 2.5x (pack-bitmap.c
 * for_each_preferred_bitmap_tip) appends `/` to a value lacking one, so `refs/heads/ma` names
 * nothing and `refs/heads/main` names the refs below `refs/heads/main/`; 2.43 matches the
 * value as a plain prefix (`refs_for_each_ref_in`). 2.43 dies with `BUG: attempt to trim too
 * many characters` when a value is a ref's full name (the iterator trims the whole name); ours
 * matches that ref instead.
 */
export function isPreferredBitmapTip(
  refName: string,
  prefixes: readonly string[],
  compatibility: "2.43" | "2.56" = "2.56",
): boolean {
  return prefixes.some((prefix) =>
    refName.startsWith(compatibility === "2.43" || prefix.endsWith("/") ? prefix : `${prefix}/`),
  );
}

/**
 * Writes the new pack's bitmap through a temporary file and a rename, or, when none is
 * written, removes a stale `.bitmap` of that pack name (git's generated_pack_install).
 * Throws `BitmapWriteError` when the pack lacks an object its commits reach.
 */
async function installBitmap(
  options: RepackOptions,
  packDir: string,
  packId: string,
  listed: readonly ListedObject[],
  plan: BitmapPlan,
): Promise<boolean> {
  const { files, packs } = options;
  const target = joinPath(packDir, `pack-${packId}.bitmap`);
  const pack = (await packs.packs()).find((p) => p.packId === packId) as PackFile | undefined;
  if (plan.mode === "off" || !plan.settings || !pack || typeof pack.packOrder !== "function") {
    if (await files.exists(target)) await files.remove(target);
    return false;
  }
  const preferred: ObjectId[] = [];
  if (plan.settings.preferredTips.length > 0) {
    for await (const ref of options.history.refs.list()) {
      if (!isPreferredBitmapTip(ref.name, plan.settings.preferredTips, plan.compatibility))
        continue;
      const resolved = await options.history.refs.resolve(ref.name).catch(() => undefined);
      if (resolved?.objectId) preferred.push(resolved.peeledObjectId ?? resolved.objectId);
    }
  }
  let bytes: Uint8Array;
  try {
    const pseudoMerges = await pseudoMergeInput(
      plan.settings,
      options.history.refs,
      options.objects,
      plan.compatibility,
    );
    bytes = await writePackBitmap({
      pack,
      objects: options.objects,
      listed,
      hashCache: plan.settings.hashCache,
      lookupTable: plan.settings.lookupTable,
      preferredTips: preferred,
      ...(pseudoMerges ? { pseudoMerges } : {}),
      ...(options.compatibility ? { compatibility: options.compatibility } : {}),
    });
  } catch (e) {
    // git warns (even for its quiet default) and pack-objects dies
    if (!(e instanceof BitmapClosureError)) throw e;
    throw new BitmapWriteError([`warning: ${e.message}`]);
  }
  const tmp = joinPath(packDir, `tmp_bitmap_${Math.random().toString(36).slice(2, 8)}`);
  await files.write(tmp, [bytes]);
  if (!(await files.move(tmp, target))) {
    await files.remove(tmp).catch(() => false);
    throw new Error(`unable to rename temporary bitmap file to '${target}'`);
  }
  return true;
}

/**
 * `--unpack-unreachable`: writes loose the objects of the packs about to be removed that are
 * not reachable and not held by a pack that stays, unless their pack expired (its mtime, in
 * whole seconds, is not after `cutoff`'s, as git keeps only `mtime > expiration`) and no
 * recent unreachable object reaches them: pack-objects' `loosened_object_can_be_discarded`
 * keeps what `recent_objects` holds, the objects reached from the unreachable loose objects and
 * packed objects younger than the cutoff (`add_unseen_recent_objects_to_traversal`), so a
 * recent commit never loses the tree an old pack held. Each object is streamed from its pack
 * into a staged loose file (temporary file and rename); none is collected. An object already
 * loose is rewritten when its loose file is older than the freshen window (one hour), which
 * renews its mtime: git gives it the pack's mtime, and an old loose copy of an object of a
 * young pack must not expire with the pack gone. Every id left loose goes into `loosened`.
 * Returns how many were written or renewed.
 */
async function unpackUnreachable(o: {
  files: FilesApi;
  gitDir: string;
  objects: GitObjects;
  packs: PackSet;
  removable: readonly { pack: Pack; modified?: number }[];
  keep: readonly Pack[];
  reachable: ReadonlySet<ObjectId>;
  cutoff: number;
  loosened: Set<ObjectId>;
}): Promise<number> {
  // Straight into the loose store: the object kernel would skip an object it finds packed
  const objectsDir = joinPath(o.gitDir, "objects");
  const staging = filesStagingStore(o.files, objectsDir);
  const objectFormat = objectFormatOf(o.objects);
  const loose = createGitObjects(staging, { objectFormat });
  // extensions.compatObjectFormat: pack-objects' force_object_loose writes an object loose
  // only with its compatibility id, which a packed object has only from an earlier loose
  // write (the map keeps it); one never mapped stops the repack, as git dies
  const { compatObjectFormat } = await readRepositoryFormat(o.files, o.gitDir);
  const compatMap = compatObjectFormat
    ? new LooseObjectMap({
        files: o.files,
        objectsDir,
        storage: objectFormat,
        compat: compatObjectFormat,
      })
    : undefined;
  // git compares whole seconds; an unknown age is never expired
  const cutoffSeconds = Math.floor(o.cutoff / 1000);
  const young = (modified: number | undefined) =>
    modified === undefined || Math.floor(modified / 1000) > cutoffSeconds;
  const expired = o.removable.filter((r) => !young(r.modified));
  const recent = expired.length > 0 ? await recentObjects(o, objectsDir, young) : new Set();
  let written = 0;
  for (const { pack, modified } of o.removable) {
    const packYoung = young(modified);
    for (const id of pack.ids()) {
      if (!packYoung && !recent.has(id)) continue;
      if (o.reachable.has(id) || o.keep.some((p) => p.has(id))) continue;
      if (o.loosened.has(id)) continue;
      o.loosened.add(id);
      // Young (or of unknown age) loose copy: kept as it is; an old one is renewed (touched
      // where the FilesApi can, else written again below)
      const kept = await staging.renew(id);
      if (kept === "renewed") written++;
      if (kept) continue;
      if (compatMap && (await compatMap.toCompat(id)) === undefined) {
        throw new CompatObjectConversionError([
          `error: cannot map object ${id} to ${compatMap.compat.name}`,
          "fatal: unable to force loose object",
        ]);
      }
      await loose.putRaw(id, o.objects.getRaw(id));
      written++;
    }
  }
  return written;
}

/**
 * pack-objects' `recent_objects`: the unreachable objects reached from the unreachable loose
 * objects and packed objects (every local pack, a cruft pack's by its `.mtimes`) younger than
 * the cutoff, the walk stopping at reachable objects and passing over missing links
 * (`ignore_missing_links`).
 */
async function recentObjects(
  o: {
    files: FilesApi;
    objects: GitObjects;
    packs: PackSet;
    reachable: ReadonlySet<ObjectId>;
    cutoff: number;
  },
  objectsDir: string,
  young: (modified: number | undefined) => boolean,
): Promise<Set<ObjectId>> {
  const format = objectFormatOf(o.objects);
  const pending: ObjectId[] = [];
  const name = objectIdPattern(format);
  for await (const dir of o.files.list(objectsDir)) {
    if (dir.kind !== "directory" || !/^[0-9a-f]{2}$/.test(dir.name)) continue;
    for await (const e of o.files.list(dir.path)) {
      const id = `${dir.name}${e.name}`;
      if (e.kind !== "file" || !name.test(id) || o.reachable.has(id)) continue;
      // an unknown age is recent (as an unknown pack age is never expired)
      if (young((await o.files.stats(e.path))?.lastModified)) pending.push(id);
    }
  }
  for (const id of await recentPackedObjects(
    o.files,
    objectsDir,
    o.packs,
    o.cutoff,
    o.reachable,
    format,
  ))
    pending.push(id);
  const recent = new Set<ObjectId>();
  while (pending.length > 0) {
    const id = pending.pop() as ObjectId;
    if (recent.has(id) || o.reachable.has(id)) continue;
    recent.add(id);
    for (const link of await objectLinks(o.objects, id))
      if (!recent.has(link) && !o.reachable.has(link)) pending.push(link);
  }
  return recent;
}

/**
 * Removes the loose objects a pack holds (`git prune-packed`): one of `packs`, or one of an
 * alternate's (git's `has_object_pack` looks in every source's packs). Returns how many.
 */
export async function prunePacked(
  looseStorage: FileRawStorage,
  packs: PackSet,
  /** the repository's object format: loose names of the other width are no objects */
  objectFormat: ObjectFormat,
  alternates: readonly { packs: PackSet }[] = [],
): Promise<number> {
  const packed = async (id: ObjectId) => {
    if (await packs.has(id)) return true;
    for (const alt of alternates) if (await alt.packs.has(id)) return true;
    return false;
  };
  const OBJECT_ID = objectIdPattern(objectFormat);
  const loose: ObjectId[] = [];
  for await (const id of looseStorage.keys()) {
    // Only object files: native git writes objects/ab/tmp_obj_* while it works.
    if (OBJECT_ID.test(id)) loose.push(id);
  }
  let removed = 0;
  const gone: ObjectId[] = [];
  for (const id of loose) {
    if ((await packed(id)) && (await looseStorage.remove(id))) {
      removed++;
      gone.push(id);
    }
  }
  // prune_subdir's rmdir of each fan-out directory it went through
  await looseStorage.removeEmptyDirectories(gone);
  return removed;
}

/**
 * The delta islands of a repack (`-i`): `pack.island` (config order) and `pack.islandCore`
 * over every ref under `refs/`, marks propagated through the commits walked and the trees packed.
 */
async function deltaIslandsOf(
  options: RepackOptions,
  listed: readonly ListedObject[],
  walkedCommits: readonly ObjectId[],
  warnings: string[],
): Promise<DeltaIslandRules> {
  const config = await createWorkingCopyConfig(
    configFilesApiOf(options.files, { readOnly: "reading pack.island never writes the config" }),
    options.gitDir ?? ".git",
    undefined,
    options.environment ? { environment: options.environment } : {},
  );
  const patterns: string[] = [];
  for (const v of config.getAll("pack.island")) {
    // config_error_nonbool
    if (v === null || v === undefined || v === true)
      throw new Error("error: missing value for 'pack.island'");
    patterns.push(String(v));
  }
  const core = config.get("pack.islandCore");
  const refs: { name: string; id: ObjectId }[] = [];
  if (patterns.length > 0) {
    for await (const ref of options.history.refs.list()) {
      if (!ref.name.startsWith("refs/")) continue;
      const resolved = await options.history.refs.resolve(ref.name).catch(() => undefined);
      if (resolved?.objectId) refs.push({ name: ref.name, id: resolved.objectId });
    }
    refs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }
  return computeDeltaIslands({
    patterns,
    ...(typeof core === "string" ? { core } : {}),
    refs,
    objects: options.objects,
    listed,
    walkedCommits,
    idLength: objectFormatOf(options.objects).rawLength,
    warn: (line) => warnings.push(line),
  });
}

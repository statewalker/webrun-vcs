/**
 * Atomic ref batches on git's files layout, with git's lock-file protocol.
 *
 * - A single-ref batch locks `<ref>.lock` (O_CREAT|O_EXCL), re-checks under the
 *   lock, writes the new value into the lock and renames it over the ref.
 * - A multi-ref batch locks every ref (in name order) and then
 *   `packed-refs.lock`, and commits as JGit's PackedBatchRefUpdate does: first
 *   the involved loose refs move into packed-refs (values unchanged for
 *   readers), then the whole batch lands in packed-refs with one rename.
 *
 * A crash at any point leaves every ref at its old or its new value once stale
 * locks are removed. Reflog lines are written in git's format under the ref
 * locks, before the commit: as in git, a line that cannot be written fails the
 * update with the refs unchanged (only a delete's log removal is best effort).
 *
 * Every rewrite of packed-refs (batches, pack-refs, the packed-refs writers)
 * follows git's packed-refs protocol (refs/packed-backend.c): take
 * `packed-refs.lock`, re-read under it, write the complete new content into
 * `packed-refs.new`, rename that over packed-refs while the lock is still held,
 * let the caller finish (a delete removes the loose file), and only then remove
 * the lock. Readers never see a partial packed-refs, and native git sees the
 * lock for the whole update. `packed-refs.new` is only ever written under the
 * lock, so one found by the lock holder is stale and is overwritten.
 */
import type {
  BatchOptions,
  BatchResult,
  ObjectId,
  PlannedRefUpdate,
  Ref,
  RefCommand,
  ReflogDeleteOptions,
  RefRejection,
  SymbolicRef,
  SymbolicRefLogOptions,
} from "@statewalker/vcs-core";
import {
  abortedTransactionUpdates,
  compareRefNames,
  deleteReflogLine,
  gitTransactionOrder,
  headSplitLevel,
  isRefObjectId,
  isUpdatableRefName,
  isValidRefName,
  planRefBatch,
  ReflogEntryNotFoundError,
  type RefRemoveAllOptions,
  type RefRemoveOptions,
  RefStorage,
  RefTransactionAbortedError,
  type RefTransactionHook,
  type RefTransactionUpdate,
  reflogAlsoOldId,
  refusedInPrepare,
  symrefReflogWrites,
} from "@statewalker/vcs-core";
import { decodeGitPath, encodeGitPath } from "@statewalker/vcs-utils/encoding";
import type { AtomicFiles } from "@statewalker/vcs-utils/files";
import {
  nullObjectIdLike,
  type ObjectFormat,
  SHA1_OBJECT_FORMAT,
} from "@statewalker/vcs-utils/hash";
import { verifyPackedRefs } from "./packed-refs-reader.js";
import { parseReflogLine } from "./reflog-reader.js";

/** `chunks` as one buffer. */
function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const c of chunks) length += c.length;
  const out = new Uint8Array(length);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

const PACKED = "packed-refs";
/** git's temporary for a packed-refs rewrite (packed-backend.c write_with_updates). */
const PACKED_NEW = "packed-refs.new";
/** Follow at most this many refs along a symbolic chain (git's read limit). */
const MAX_SYMREF_READS = 5;

export interface FilesRefBatchOptions {
  /** The repository's object format: the ids a direct value may be (default SHA-1) */
  objectFormat?: ObjectFormat;
  /**
   * Told about each batch's states (git's reference-transaction hook); read when each batch
   * starts, so it can be set after the store is made
   */
  transactionHook?: () => RefTransactionHook | undefined;
  /**
   * Retry a held ref lock for this long (git: core.filesRefLockTimeout, 100 ms); negative
   * waits forever, 0 tries once (lockfile.c lock_file_timeout).
   */
  refLockTimeoutMs?: number;
  /**
   * Retry a held packed-refs.lock for this long (git: core.packedRefsTimeout, 1000 ms);
   * negative waits forever, 0 tries once.
   */
  packedLockTimeoutMs?: number;
  /**
   * Which refs get a new reflog (git: core.logAllRefUpdates). `true` (the default here,
   * and git's for a non-bare repository): HEAD, refs/heads/, refs/remotes/ and refs/notes/;
   * `"always"`: every ref; `false` (git's default for a bare repository): none. An
   * existing reflog is appended to whatever the setting. `createGitFilesBackend` reads
   * it from the repository's config.
   */
  logAllRefUpdates?: boolean | "always";
  /**
   * The name and email of reflog lines when a batch passes no `ident` (git: user.name,
   * user.email). Defaults to `webrun-vcs <vcs@localhost>`.
   */
  reflogIdentity?: { name: string; email: string };
  /**
   * The id of a ref this store does not hold, where a symbolic ref of this store points
   * at it: a linked worktree's HEAD (`.git/worktrees/<id>/HEAD`) naming a branch of the
   * repository. Read while planning and as the old value (compared, and logged) of a
   * `noDeref` update of that symbolic ref, as git resolves it through the worktree's
   * combined ref store. Undefined: the ref does not exist.
   */
  resolveOutside?: (name: string) => Promise<ObjectId | undefined>;
  /**
   * Whether HEAD's reflog records an update of the branch HEAD points at (git's
   * split_head_update). Default true. False for the repository's refs as a linked worktree
   * updates them: that worktree's own HEAD records the update, the repository's does not.
   */
  logHeadUpdates?: boolean;
  /**
   * The id an annotated tag `id` peels to (undefined for an object that is not a tag): with
   * it, packed-refs is written as git writes it, every tag with its `^<id>` line under the
   * `peeled fully-peeled sorted` header. Without it, only the peel lines already known, under
   * a header claiming no more than those.
   */
  peel?: (id: ObjectId) => Promise<ObjectId | undefined>;
  /**
   * Whether the object `id` exists (git's `ref_resolves_to_object`): with it, `packRefs`
   * leaves a loose ref whose object is missing loose, reporting it as git does.
   */
  hasObject?: (id: ObjectId) => Promise<boolean>;
}

/** Options of {@link FilesRefOps.packRefs}. */
export interface FilesPackRefsOptions {
  all?: boolean;
  prune?: boolean;
  /** Every loose ref under one of these prefixes (`refs/tags/`: git's default) */
  prefixes?: string[];
  /**
   * git 2.5x's `pack-refs --auto` (`should_pack_refs`): pack only when at least
   * `max(16, log2(<packed-refs size> / 100) * 5)` loose refs could be packed; otherwise
   * nothing is locked and no hook runs.
   */
  auto?: boolean;
  /** With `auto`: return 1 when the check would pack, else 0, packing nothing */
  checkOnly?: boolean;
  /** Told each error line git prints while packing (`error: <ref> does not point to ...`). */
  onError?: (line: string) => void;
}

interface PackedEntry {
  id: string;
  peeled?: string;
  /**
   * Whether `peeled` is settled: an entry read with a peel line, or one the file's traits
   * settle (`fully-peeled`, or `peeled` for refs/tags/), or one peeled here; a ref written by
   * this store is not until peeled
   */
  known?: boolean;
}

type Loose = { id: string } | { target: string };

/** A planned update with the command's expected old value and its noDeref flag. */
type Update = PlannedRefUpdate & {
  old: ObjectId | null | undefined;
  noDeref: boolean;
  /** HEAD names the ref, not asked for through HEAD (see `RefTransactionUpdate.viaHead`) */
  viaHead?: boolean;
  /** The symbolic refs between the one asked for and the ref (see `RefTransactionUpdate.through`) */
  through?: string[];
  /**
   * The levels git's transaction splits the update into: the name asked for, the symbolic
   * refs after it, the ref (`[name]` for a ref written by its own name)
   */
  levels: string[];
  /** Where HEAD's log-only update is appended, an index into `levels` (split_head_update) */
  headSplit?: number;
};

/** What a batch tells its hook once its locks are released (see `afterLocks`). */
interface AfterLocks {
  committed?: boolean;
  refused?: RefTransactionAbortedError;
}

/** Refs git logs even without an existing reflog with core.logAllRefUpdates=true. */
const LOGGED_BY_DEFAULT = ["refs/heads/", "refs/remotes/", "refs/notes/"];

/** git's irregular root refs (refs.c is_root_ref): root refs that do not end in `_HEAD`. */
const IRREGULAR_ROOT_REFS = [
  "AUTO_MERGE",
  "BISECT_EXPECTED_REV",
  "NOTES_MERGE_PARTIAL",
  "NOTES_MERGE_REF",
  "MERGE_AUTOSTASH",
];

/**
 * Whether git writes and deletes `name` through a ref transaction (so its
 * reference-transaction hook hears of it), as refs.c `is_root_ref` names them: upper-case
 * names ending in `_HEAD` (ORIG_HEAD, CHERRY_PICK_HEAD, REVERT_HEAD, REBASE_HEAD, ...) and
 * AUTO_MERGE and kin, not HEAD itself and not the pseudo refs git writes as files
 * (FETCH_HEAD, MERGE_HEAD).
 */
export function isRootRefName(name: string): boolean {
  if (!/^[A-Z_-]+$/.test(name) || name === "HEAD") return false;
  if (name === "FETCH_HEAD" || name === "MERGE_HEAD") return false;
  return name.endsWith("_HEAD") || IRREGULAR_ROOT_REFS.includes(name);
}

/**
 * The hook of a root ref's transaction: git 2.43 writes AUTO_MERGE as a plain file, so only
 * 2.5x's hook hears of it.
 */
function rootRefHook(
  hook: RefTransactionHook | undefined,
  name: string,
): RefTransactionHook | undefined {
  if (!hook || name !== "AUTO_MERGE") return hook;
  return (state, updates, context) => hook(state, updates, { ...context, only: "2.56" });
}

/** Errors meaning "a file is where a directory must be" (refs/x is a ref, so refs/x/y.lock cannot exist). */
const isPathConflict = (e: unknown) =>
  ["ENOTDIR", "EISDIR", "EEXIST"].includes((e as { code?: string })?.code ?? "");

/** floor(log2(n)), 0 for 0 (git's log2u). */
function log2u(n: number): number {
  let l = 0;
  for (let v = n; v > 1; v = Math.floor(v / 2)) l++;
  return l;
}

function parsePacked(text: string | undefined, hexLength?: number): Map<string, PackedEntry> {
  const out = new Map<string, PackedEntry>();
  if (!text) return out;
  // git refuses the whole file before reading a ref (create_snapshot): an unterminated last
  // line, a bad header, a line too short to be a ref
  verifyPackedRefs(text, PACKED, hexLength);
  // the header's traits say which entries without a peel line are known not to peel
  // (packed-backend.c create_snapshot / next_record): every one under `fully-peeled`, those
  // under refs/tags/ under `peeled`; a `^` line makes its entry known whatever the traits
  let fully = false;
  let tags = false;
  let last: PackedEntry | undefined;
  for (const line of text.split("\n")) {
    if (line === "") continue;
    if (line.startsWith("#")) {
      if (out.size === 0 && line.startsWith("# pack-refs with:")) {
        const traits = line.slice("# pack-refs with:".length).split(" ");
        fully = traits.includes("fully-peeled");
        tags = traits.includes("peeled");
      }
      continue;
    }
    if (line.startsWith("^")) {
      if (last) {
        last.peeled = line.slice(1).trim().toLowerCase();
        last.known = true;
      }
      continue;
    }
    // a SHA-1 id (40 hex digits) or a SHA-256 one (64)
    const space = line.indexOf(" ");
    if (space !== 40 && space !== 64) throw new Error(`malformed packed-refs line: ${line}`);
    const name = line.slice(space + 1);
    last = {
      id: line.slice(0, space).toLowerCase(),
      known: fully || (tags && name.startsWith("refs/tags/")),
    };
    out.set(name, last);
  }
  return out;
}

/** git's packed-refs header (packed-backend.c `PACKED_REFS_HEADER`). */
const FULL_PACKED_HEADER = "# pack-refs with: peeled fully-peeled sorted \n";

/**
 * packed-refs as git writes it (packed-backend.c write_with_updates): with `peel`, every
 * entry whose peeled value is not known is peeled (an annotated tag gets its `^<id>` line):
 * the refs this store wrote and the entries of a file whose traits did not settle them (git
 * 2.43 peels those again; 2.5x copies them as read under its full header, which then claims
 * a peel it never wrote), under git's `peeled fully-peeled sorted` header. Without it, the
 * header claims only what holds: `peeled` while every unsettled entry is outside
 * refs/tags/, else `sorted` alone.
 */
async function serializePacked(
  entries: Map<string, PackedEntry>,
  peel?: (id: ObjectId) => Promise<ObjectId | undefined>,
): Promise<Uint8Array> {
  const names = [...entries.keys()].sort(compareRefNames);
  let full = true;
  let tags = true;
  let body = "";
  for (const name of names) {
    const e = entries.get(name) as PackedEntry;
    if (!e.known && peel) {
      const peeled = await peel(e.id as ObjectId).catch(() => undefined);
      if (peeled !== undefined && peeled !== e.id) e.peeled = peeled;
      else delete e.peeled;
      e.known = true;
    }
    if (!e.known) {
      full = false;
      if (name.startsWith("refs/tags/")) tags = false;
    }
    body += `${e.id} ${name}\n`;
    if (e.peeled) body += `^${e.peeled}\n`;
  }
  const header = full
    ? FULL_PACKED_HEADER
    : tags
      ? "# pack-refs with: peeled sorted \n"
      : "# pack-refs with: sorted \n";
  return encodeGitPath(header + body);
}

/** Thrown when `packed-refs.lock` stays held by another writer past the timeout. */
export class PackedRefsLockedError extends Error {
  readonly code = "ELOCKED";
  constructor(timeoutMs: number) {
    super(
      `Unable to lock packed-refs: packed-refs.lock is held by another writer (waited ${timeoutMs} ms)`,
    );
    this.name = "PackedRefsLockedError";
  }
}

/**
 * Thrown by the single-ref writes (`writeLoose`, `removeRef`, and so `FileRefStore.set`,
 * `setSymbolic`, `remove`) when the update is refused: `code` is "ELOCKED" when another
 * writer kept `<ref>.lock` past `refLockTimeoutMs`, "EREJECTED" otherwise (a D/F conflict).
 */
export class RefUpdateRejectedError extends Error {
  readonly code: "ELOCKED" | "EREJECTED";
  constructor(readonly rejected: RefRejection[]) {
    const why = rejected
      .map((r) =>
        r.reason === "locked"
          ? `${r.name}.lock is held by another writer`
          : `${r.name}: ${r.reason}`,
      )
      .join(", ");
    super(`Unable to update ref: ${why}`);
    this.name = "RefUpdateRejectedError";
    this.code = rejected.some((r) => r.reason === "locked") ? "ELOCKED" : "EREJECTED";
  }
}

/**
 * The ref operations of a git-files ref store, all under git's lock files.
 */
export interface FilesRefOps {
  /** An atomic ref batch (see `createFilesRefBatch`). */
  batch(commands: RefCommand[], batchOptions?: BatchOptions): Promise<BatchResult>;
  /**
   * Rewrite packed-refs under `packed-refs.lock`: `update` gets the file's text,
   * re-read under the lock (undefined if absent), and returns the new bytes,
   * `null` to delete the file, or `undefined` to leave it unchanged. Throws
   * `PackedRefsLockedError` if the lock stays held past `packedLockTimeoutMs`.
   */
  updatePackedRefs(
    update: (text: string | undefined) => Uint8Array | null | undefined,
  ): Promise<void>;
  /**
   * `git pack-refs`: under `packed-refs.lock`, copy the named loose refs into
   * packed-refs (`all`: every loose ref under `refs/`). With `prune`, then remove
   * each loose ref under its own `.lock`, only if it still holds the packed value.
   */
  packRefs(names: string[], options?: FilesPackRefsOptions): Promise<number>;
  /**
   * Remove `packed-refs.new` left by a crashed rewrite, if `packed-refs.lock` is free right
   * now (the temporary is only written under the lock, so it is stale then). Returns how
   * many files it removed (0 or 1).
   */
  sweepTemporaries(): Promise<number>;
  /**
   * Write a loose ref file as git's lock_ref / commit_ref: create `<name>.lock` with
   * `content` (waiting up to `refLockTimeoutMs`), check for D/F conflicts under it, and
   * rename it over the ref. No old-value check and no reflog (for symbolic refs and names
   * outside `refs/`; object ids under `refs/` go through `batch`). Throws
   * `RefUpdateRejectedError` with nothing changed.
   */
  writeLoose(name: string, content: string): Promise<void>;
  /**
   * Point `name` at `target` (`ref: <target>` through `writeLoose`). With a `log` message,
   * `name`'s reflog gets git's create_symref line: the id `name` resolved to before (zeros
   * if none) to the id `target` resolves to, nothing when `target` does not resolve. Tells
   * the transaction hook of the update (git 2.5x's `refs_update_symref`, `ref:<target>`).
   */
  writeSymbolic(name: string, target: string, log?: SymbolicRefLogOptions): Promise<void>;
  /**
   * Write a root ref (`isRootRefName`: ORIG_HEAD, CHERRY_PICK_HEAD, AUTO_MERGE, ...) as git's
   * refs_update_ref does, in a transaction the reference-transaction hook hears of
   * (`preparing`, `prepared`, `committed`; AUTO_MERGE for git 2.5x only): under its lock,
   * `old` (an id, or `null` for none) checked there when given, no reflog. Throws
   * `RefUpdateRejectedError` when the lock stays held or `old` does not match (`mismatch`),
   * `RefTransactionAbortedError` when the hook refuses, with nothing changed.
   */
  writeRootRef(name: string, id: ObjectId, old?: ObjectId | null): Promise<void>;
  /**
   * Delete a ref whatever its value, loose and packed, as a batch delete does: under
   * `<name>.lock` and then `packed-refs.lock`, in one pass. Removes its reflog. False if
   * there was nothing to delete. Throws `RefUpdateRejectedError` if `<name>.lock` stays
   * held, `PackedRefsLockedError` if `packed-refs.lock` does, with nothing changed.
   */
  removeRef(name: string, options?: RefRemoveOptions): Promise<boolean>;
  /**
   * Delete `names` whatever their values, as git's `delete_refs` (branch -d, tag -d, remote
   * prune): git 2.5x's refs_delete_refs, one transaction for all of them (a batch of
   * deletions: nothing deleted when one cannot be); with `legacy`, git 2.43's
   * files_delete_refs, which first drops them all from packed-refs in a transaction of the
   * packed store under packed-refs.lock (packed-refs is rewritten, created when absent),
   * then deletes each ref on its own (`removeRef`), going on past a failure. Throws once
   * done when a ref could not be deleted (`PackedRefsLockedError` before any change when
   * packed-refs.lock stays held in legacy mode, else the first failure).
   */
  removeRefs(names: string[], options?: RefRemoveAllOptions): Promise<void>;
  /**
   * Delete reflog entry `name@{index}` as git's files_reflog_expire does for `git reflog
   * delete`: under `<name>.lock` and `logs/<name>.lock`, the kept lines are written into
   * the log's lock and renamed over the log; with `updateRef` the newest kept value is
   * then committed from the ref's lock. Returns how many entries are kept. Throws
   * `ReflogEntryNotFoundError` without such an entry, `RefUpdateRejectedError` when a
   * lock stays held, with nothing changed.
   */
  deleteReflogEntry(name: string, index: number, options?: ReflogDeleteOptions): Promise<number>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DEFAULT_IDENTITY = { name: "webrun-vcs", email: "vcs@localhost" };
/** git's reflog message: whitespace runs collapsed to one space, trimmed (refs.c copy_reflog_msg). */
const normalizeMessage = (m: string | undefined) => (m ?? "").replace(/\s+/g, " ").trim();
const fail = (rejected: RefRejection[]): BatchResult => ({ ok: false, rejected });

/**
 * The batch operation of a git-files ref store, over `files` rooted at the
 * `.git` directory.
 *
 * @example
 * ```typescript
 * const batch = createFilesRefBatch(atomicFilesOver(files, ".git"));
 * await batch([{ name: "refs/heads/main", old: oldId, new: newId }], { message: "commit: x" });
 * ```
 */
export function createFilesRefBatch(
  files: AtomicFiles,
  options: FilesRefBatchOptions = {},
): (commands: RefCommand[], batchOptions?: BatchOptions) => Promise<BatchResult> {
  return createFilesRefOps(files, options).batch;
}

/**
 * Ref batches, pack-refs and packed-refs rewrites over `files` rooted at the
 * `.git` directory, sharing one lock protocol and its timeouts.
 *
 * @example
 * ```typescript
 * const ops = createFilesRefOps(atomicFilesOver(files, ".git"));
 * await ops.packRefs([], { all: true, prune: true }); // git pack-refs --all
 * ```
 */
export function createFilesRefOps(
  files: AtomicFiles,
  options: FilesRefBatchOptions = {},
): FilesRefOps {
  // the null id of the repository's format, as the placeholder of a ref being written
  const zeroId = (options.objectFormat ?? SHA1_OBJECT_FORMAT).nullId;
  const refLockTimeout = options.refLockTimeoutMs ?? 100;
  const packedLockTimeout = options.packedLockTimeoutMs ?? 1000;
  const logAll = options.logAllRefUpdates ?? true;
  const identity = options.reflogIdentity ?? DEFAULT_IDENTITY;
  /** git's should_autocreate_reflog (refs/files-backend.c). */
  const autocreateReflog = (name: string) =>
    logAll === "always" ||
    (logAll === true && (name === "HEAD" || LOGGED_BY_DEFAULT.some((p) => name.startsWith(p))));

  /**
   * File text, or undefined if absent (also when it vanishes between the check and the
   * read), as git's files_read_raw_ref: lstat first, then read.
   *
   * An absent file reads as nothing, as an empty one does, so the check must come before
   * the read: asked only after an empty read, it would see a file another process created
   * (renamed into place) in between and take the missing ref for an empty, broken one
   * ("refs/stash is broken" while processes create refs/stash at once). An empty read
   * after the check may still be a file removed in between (or removed and created
   * again): look once more, as git goes back to its lstat when the open finds no file.
   */
  async function readText(path: string): Promise<string | undefined> {
    for (let look = 0; ; look++) {
      if (!(await files.exists(path))) return undefined;
      const text = await readOnce(path);
      if (text !== "" || look === 1) return text;
    }
  }
  /** The file's text ("" for an empty or absent file), or undefined if a read that throws finds it gone. */
  async function readOnce(path: string): Promise<string | undefined> {
    // a FilesApi that throws for an absent file is asked whether the file is there, as
    // files-staging-store
    // git's bytes: a ref name that is not UTF-8 (packed-refs, a symref target, a reflog
    // message) keeps its bytes as decodeGitPath's escapes
    const chunks: Uint8Array[] = [];
    try {
      for await (const chunk of files.read(path)) chunks.push(chunk);
    } catch (e) {
      if (await files.exists(path)) throw e;
      return undefined;
    }
    return decodeGitPath(chunks.length === 1 ? (chunks[0] as Uint8Array) : concatBytes(chunks));
  }
  /** As git's parse_loose_ref_contents: `ref:` with optional spaces, or an id then whitespace/end. */
  async function readLoose(name: string): Promise<Loose | undefined> {
    const text = await readText(name);
    if (text === undefined) return undefined;
    const sym = /^ref:\s*(\S+)/.exec(text);
    if (sym) return { target: sym[1] as string };
    // git's parse_oid_hex reads either case; the id is kept lowercase, as git writes it
    const m = /^([0-9a-fA-F]{64}|[0-9a-fA-F]{40})(?:\s|$)/.exec(text);
    if (!m) throw new Error(`${name} is broken: ${JSON.stringify(text.slice(0, 50))}`);
    return { id: (m[1] as string).toLowerCase() };
  }
  const readPacked = async () =>
    parsePacked(await readText(PACKED), options.objectFormat?.hexLength);
  /** The names packed-refs lists, kept with the stat data they were read at. */
  let packedNames: { size?: number; lastModified?: number; names: Set<string> } | undefined;
  /**
   * Whether packed-refs lists `name`: read again only when its size or modification time
   * changed (git's packed-refs snapshot, validated by `stat_validity_check`).
   */
  async function packedLists(name: string): Promise<boolean> {
    if (!files.stats) return (await readPacked()).has(name);
    const stats = await files.stats(PACKED);
    if (!stats) {
      packedNames = undefined;
      return false;
    }
    const valid =
      packedNames !== undefined &&
      stats.lastModified !== undefined &&
      packedNames.size === stats.size &&
      packedNames.lastModified === stats.lastModified;
    if (!valid) {
      const names = new Set((await readPacked()).keys());
      packedNames = { size: stats.size, lastModified: stats.lastModified, names };
    }
    return packedNames?.names.has(name) ?? false;
  }
  type ReadLoose = (name: string) => Promise<Loose | undefined>;
  /**
   * `readLoose` reading each file once: for one look at the refs (a plan, or the checks
   * made under the locks, where the locked refs cannot change), not across them.
   */
  const onceEach = (): ReadLoose => {
    const seen = new Map<string, Promise<Loose | undefined>>();
    return (name) => {
      let value = seen.get(name);
      if (!value) {
        value = readLoose(name);
        seen.set(name, value);
      }
      return value;
    };
  };
  async function readRef(
    name: string,
    packed: Map<string, PackedEntry>,
    read: ReadLoose = readLoose,
  ): Promise<Ref | SymbolicRef | undefined> {
    const loose = await read(name);
    if (loose && "target" in loose) {
      return { name, target: loose.target, storage: RefStorage.LOOSE };
    }
    if (loose) return { name, objectId: loose.id, storage: RefStorage.LOOSE, peeled: false };
    const e = packed.get(name);
    return e ? { name, objectId: e.id, storage: RefStorage.PACKED, peeled: false } : undefined;
  }
  /** `readRef`, falling back to `options.resolveOutside` for a ref this store does not hold. */
  async function readRefOrOutside(
    name: string,
    packed: Map<string, PackedEntry>,
    read: ReadLoose = readLoose,
  ): Promise<Ref | SymbolicRef | undefined> {
    const own = await readRef(name, packed, read);
    if (own || !options.resolveOutside) return own;
    const id = await options.resolveOutside(name);
    return id === undefined
      ? undefined
      : { name, objectId: id, storage: RefStorage.PACKED, peeled: false };
  }
  async function deref(name: string, read: ReadLoose = readLoose): Promise<string> {
    let current = name;
    for (let i = 0; i < MAX_SYMREF_READS; i++) {
      const v = await read(current);
      if (!v || !("target" in v)) return current;
      current = v.target;
    }
    throw new Error(`symbolic ref ${name} nests too deeply`);
  }
  /**
   * Remove `path`, then its empty parent directories, keeping the category
   * directories git keeps (`refs/heads`, `refs/tags`, …, and `logs/refs/heads`, …).
   */
  async function removeAndPrune(path: string): Promise<void> {
    await files.remove(path);
    const keep = path.startsWith("logs/") ? 3 : 2; // components of the shortest kept directory
    for (
      let d = path.slice(0, path.lastIndexOf("/"));
      d.split("/").length > keep;
      d = d.slice(0, d.lastIndexOf("/"))
    ) {
      if (!(await files.removeEmptyDir(d))) break;
    }
  }
  /** "ok", "held" (someone else's lock) or "conflict" (a file where a directory is needed). */
  async function lock(
    path: string,
    timeoutMs: number,
    content: Uint8Array = new Uint8Array(0),
  ): Promise<"ok" | "held" | "conflict"> {
    // git's lock_file_timeout: a negative timeout retries forever
    const until = timeoutMs < 0 ? Number.POSITIVE_INFINITY : Date.now() + timeoutMs;
    for (let wait = 1; ; wait = Math.min(wait * 2, 20)) {
      try {
        if (await files.createExclusive(`${path}.lock`, content)) return "ok";
      } catch (e) {
        if (isPathConflict(e)) return "conflict";
        throw e; // EACCES, ENOSPC, EIO…: a real failure, not a D/F conflict
      }
      if (Date.now() >= until) return "held";
      await sleep(wait);
    }
  }
  const unlock = (path: string) => removeAndPrune(`${path}.lock`).catch(() => {});
  /**
   * Replace packed-refs (`null`: remove it). Only while holding `packed-refs.lock`, which
   * this does not release: the complete content goes into `packed-refs.new` first, then
   * one rename puts it in place, so a reader sees the old file or the new one.
   */
  async function commitPacked(content: Uint8Array | null): Promise<void> {
    if (content === null) {
      await files.remove(PACKED);
      return;
    }
    try {
      // Inside the try: a write that fails partway leaves no partial packed-refs.new.
      await files.write(PACKED_NEW, content); // overwrites a stale one: we hold the lock
      await files.replace(PACKED_NEW, PACKED);
    } catch (e) {
      await files.remove(PACKED_NEW).catch(() => false);
      throw e;
    }
  }
  /**
   * Run `fn` holding `packed-refs.lock` from start to end, as git's packed-refs
   * transaction: `fn` may commit packed-refs (`commitPacked`) and then finish its work
   * (remove loose refs) before the lock is removed. "held" if another writer keeps the
   * lock past the timeout.
   */
  async function withPackedLock<T>(
    fn: (commit: typeof commitPacked) => Promise<T>,
  ): Promise<T | "held"> {
    if ((await lock(PACKED, packedLockTimeout)) !== "ok") return "held";
    try {
      return await fn(commitPacked);
    } finally {
      await files.remove(`${PACKED}.lock`).catch(() => false);
    }
  }
  /**
   * Commit a lock over its target; an empty directory left at the target is removed
   * first. A directory still holding another writer's lock (a batch on `<path>/…`
   * that lost to ours and is unlocking) is waited for, up to the ref lock timeout.
   * False if the target stays a non-empty directory: a D/F conflict.
   */
  async function commit(path: string): Promise<boolean> {
    const until = Date.now() + refLockTimeout;
    for (let wait = 1; ; wait = Math.min(wait * 2, 20)) {
      await files.removeEmptyDir(path);
      try {
        await files.replace(`${path}.lock`, path);
        return true;
      } catch (e) {
        if (await files.exists(path)) throw e; // a file is there: not a directory in the way
        if (Date.now() >= until) return false;
        await sleep(wait);
      }
    }
  }
  /**
   * Reflog lines in git's format, after the decision (best effort, as git and JGit).
   * As git: a log is created as `logAllRefUpdates` says (`autocreateReflog`) or when
   * the batch asks for it (`createReflog`), and appended to whenever it exists. Called
   * while the updated refs' locks (and HEAD's, when it records the update) are held,
   * so no other writer appends between our read of the value and our line.
   * The updated ref gets no line for a no-op and loses its log on delete; the
   * refs that record the update too (`reflogAlso`, HEAD among them) always get one.
   *
   * With `strict` (every write that is still to be committed), a line that cannot be
   * written fails the update, as git's files backend refuses to commit a ref whose log
   * write failed: the caller has not renamed any lock yet, so the refs keep their values.
   * After a commit (deletes), log writes are best effort.
   */
  async function writeLogs(
    updates: Update[],
    current: (u: Update) => ObjectId | undefined,
    o: BatchOptions,
    strict = false,
  ): Promise<void> {
    const ident = o.ident ?? defaultIdent();
    const message = normalizeMessage(o.message);
    const append = appendLog;
    for (const u of updates) {
      try {
        const known = current(u);
        // the null id of the repository's format: as long as the other side's id
        const old = known ?? nullObjectIdLike(u.newValue ?? undefined);
        const next = u.newValue ?? nullObjectIdLike(known);
        const text = u.message !== undefined ? normalizeMessage(u.message) : message;
        const line = encodeGitPath(`${old} ${next} ${ident}${text ? `\t${text}` : ""}\n`);
        if (u.newValue === null) {
          if (await files.exists(`logs/${u.name}`)) await removeAndPrune(`logs/${u.name}`);
          if (o.skipReflog) continue;
        } else if (o.skipReflog) {
          continue; // git's initial transaction (clone): the refs are stored unlogged
        } else if (u.reflog) {
          // the command's own lines (a renamed ref's log), in place of this update's line
          for (const own of u.reflog) {
            const text = normalizeMessage(own.message);
            const who = own.ident ?? ident;
            const ownLine = `${own.oldId} ${own.newId} ${who}${text ? `\t${text}` : ""}\n`;
            await append(u.name, encodeGitPath(ownLine), true);
          }
        } else if (old !== u.newValue || (u.current && "target" in u.current)) {
          // a symbolic ref replaced by an id is written, so logged, even at the same id
          // (git's REF_NEEDS_COMMIT for a symref: `checkout --detach` logs `<id> <id>`)
          await append(u.name, line, o.createReflog === true);
        }
        // REF_FORCE_CREATE_REFLOG reaches the symbolic refs the update went through
        // (split_symref_update keeps the flags), not HEAD logging its branch's update
        for (const n of u.reflogAlso) {
          const alsoOld = reflogAlsoOldId(u, n, known);
          const alsoLine =
            alsoOld === known
              ? line
              : encodeGitPath(
                  `${alsoOld ?? nullObjectIdLike(u.newValue ?? undefined)} ${next} ${ident}${text ? `\t${text}` : ""}\n`,
                );
          await append(n, alsoLine, o.createReflog === true);
        }
      } catch (error) {
        if (strict) {
          const why = error instanceof Error ? error.message : String(error);
          throw new Error(`Unable to write the reflog of ${u.name}: ${why}`, { cause: error });
        }
        // after the commit: the ref update stands without its reflog line
      }
    }
  }
  /** The identity of a line written without one: the configured name and email, now. */
  function defaultIdent(): string {
    return `${identity.name} <${identity.email}> ${Math.floor(Date.now() / 1000)} +0000`;
  }
  /**
   * Append `line` to `name`'s reflog: created when git would create it (or with `force`),
   * else only appended to an existing log.
   */
  async function appendLog(name: string, line: Uint8Array, force = false): Promise<void> {
    const path = `logs/${name}`;
    if (!force && !autocreateReflog(name) && !(await files.exists(path))) return;
    try {
      await files.append(path, line);
    } catch (error) {
      // an empty directory where the log goes is removed, as git's log_ref_setup does
      if ((error as { code?: string })?.code !== "EISDIR") throw error;
      await files.removeEmptyDir(path);
      await files.append(path, line);
    }
  }
  /**
   * Directory/file checks under the locks, counting other writers' lock files
   * as pending names (`mine` are this batch's own locks).
   */
  async function conflicts(
    updates: Update[],
    packed: Map<string, PackedEntry>,
    mine: Set<string>,
    read: ReadLoose = readLoose,
  ): Promise<RefRejection[]> {
    const plan = await planRefBatch(
      updates.map((u) => ({ name: u.name, new: u.newValue, noDeref: true })),
      {
        ...(options.objectFormat ? { objectFormat: options.objectFormat } : {}),
        read: async (n) =>
          (await readRef(n, packed, read)) ??
          (!mine.has(n) && (await files.exists(`${n}.lock`))
            ? { name: n, objectId: zeroId, storage: RefStorage.LOOSE, peeled: false }
            : undefined),
        hasChildren: async (n) => {
          for (const k of packed.keys()) if (k.startsWith(`${n}/`)) return true;
          for await (const p of files.list(n)) {
            if (!p.endsWith(".lock") || !mine.has(p.slice(0, -5))) return true;
          }
          return false;
        },
      },
    );
    if (plan.ok) return [];
    const byName = new Map(updates.map((u) => [u.name, u.requested]));
    return plan.rejected.map((r) => ({ name: byName.get(r.name) ?? r.name, reason: r.reason }));
  }
  /**
   * Under the locks: every command still names the same target as when it was
   * planned. A name that became a symbolic ref meanwhile (say HEAD re-attached by
   * a checkout) now dereferences elsewhere, and is refused unless noDeref is set.
   */
  async function sameTargets(
    updates: Update[],
    read: ReadLoose = readLoose,
  ): Promise<RefRejection[]> {
    const out: RefRejection[] = [];
    for (const u of updates) {
      if (!u.noDeref && (await deref(u.requested, read)) !== u.name) {
        out.push({ name: u.requested, reason: "mismatch" });
      }
    }
    return out;
  }
  const mismatch = (old: ObjectId | null | undefined, current: ObjectId | undefined) =>
    old !== undefined && (old === null ? current !== undefined : current !== old);

  /** The updates of the packed store's nested transaction (see `packedPhase`). */
  function packedUpdates(names: string[]): RefTransactionUpdate[] {
    return names.map((name) => ({ requested: name, name, new: null }));
  }

  /**
   * The hook of a transaction git refuses while preparing it (files_transaction_prepare):
   * `preparing` with the updates as asked (a symbolic root ref written through, `requestedAs`,
   * by its own name), then, when updates before the refusal delete refs, the nested
   * packed-refs transaction those deletions opened, aborted (its `<zero> <zero> <ref>`
   * lines); `git update-ref` dies without telling the outer one more. Which deletions were
   * queued depends on where git finds the refusal ({@link refusalPoints}), and so on the
   * version.
   */
  async function tellRefusedPrepare(
    hook: RefTransactionHook,
    commands: RefCommand[],
    plan: { rejected: RefRejection[] },
    packed: Map<string, PackedEntry>,
    requestedAs?: string,
  ): Promise<void> {
    const asked = abortedTransactionUpdates(
      requestedAs === undefined ? commands : commands.map((c) => ({ ...c, name: requestedAs })),
    );
    const verdict = await hook("preparing", asked, { asAsked: true });
    if (verdict === false || typeof verdict === "string") {
      await hook("aborted", asked, { asAsked: true });
      throw new RefTransactionAbortedError("preparing", verdict || undefined);
    }
    // (a root ref written through is one update, refused before it queues a deletion)
    if (requestedAs !== undefined) return;
    const points = await refusalPoints(commands, plan, packed);
    // the deletions git queued before the update at `end`: those of the commands in order,
    // a deletion through a symbolic ref left out (its own update is log-only), then the
    // referents' deletions split_symref_update appended, each after the commands
    const deletedBefore = (end: number) => {
      const out: string[] = [];
      for (const [i, c] of commands.entries()) {
        if (i >= end) break;
        if (c.new === null && points.targets[i] === c.name && c.name.startsWith("refs/")) {
          out.push(c.name);
        }
      }
      const appended = [...points.slots.entries()].sort((a, b) => a[1] - b[1]);
      for (const [i, at] of appended) {
        if (at >= end) break;
        const c = commands[i];
        const target = points.targets[i];
        if (c && target && c.new === null && target.startsWith("refs/")) out.push(target);
      }
      return out;
    };
    const legacy = deletedBefore(points.legacy);
    const current = deletedBefore(points.current);
    if (legacy.join("\n") === current.join("\n")) {
      if (current.length) await hook("aborted", packedUpdates(current), { packed: true });
      return;
    }
    if (legacy.length) {
      await hook("aborted", packedUpdates(legacy), { packed: true, only: "2.43" });
    }
    if (current.length) {
      await hook("aborted", packedUpdates(current), { packed: true, only: "2.56" });
    }
  }

  /**
   * Where git refuses a transaction `planRefBatch` refused, as the index of the update whose
   * lock fails (the deletions before it are queued in the nested packed transaction), or
   * `Infinity` when git finds the refusal only after locking every update. An update through
   * a symbolic ref is split (split_symref_update): its referent's update is appended to the
   * transaction, at `commands.length` plus the number of such updates before it, so a
   * refusal there comes after every command; `targets` gives each command's ref as locked
   * (its referent when updated through a symbolic ref). This follows
   * `files_transaction_prepare`'s loop: each update is locked in order (`lock_raw_ref`), which
   * fails on a loose ref at an ancestor's name, on a directory holding loose refs or the lock
   * of an update locked before it (a lock makes its directories: `X/y` locked, then `X`), and
   * on an old value that does not match; a ref neither loose nor packed is checked against
   * the other refs and the transaction's names right there by git 2.43, but only after every
   * update is locked by 2.5x (`refs_verify_refnames_available`).
   */
  async function refusalPoints(
    commands: RefCommand[],
    plan: { rejected: RefRejection[] },
    packed: Map<string, PackedEntry>,
  ): Promise<{ legacy: number; current: number; targets: string[]; slots: Map<number, number> }> {
    const targets: string[] = [];
    let legacy = Number.POSITIVE_INFINITY;
    let current = Number.POSITIVE_INFINITY;
    const ancestorsOf = (name: string) => {
      const parts = name.split("/");
      const out: string[] = [];
      for (let k = 2; k < parts.length; k++) out.push(parts.slice(0, k).join("/"));
      return out;
    };
    // the transaction's names, and for each directory the first update below it
    const names = new Set(commands.map((c) => c.name));
    const firstBelow = new Map<string, number>();
    for (const [i, c] of commands.entries()) {
      for (const a of ancestorsOf(c.name)) if (!firstBelow.has(a)) firstBelow.set(a, i);
    }
    // the packed refs' directories (built once, only when a name must be checked)
    let packedDirs: Set<string> | undefined;
    const packedDirectory = (name: string) => {
      if (!packedDirs) {
        packedDirs = new Set();
        for (const k of packed.keys()) for (const a of ancestorsOf(k)) packedDirs.add(a);
      }
      return packedDirs.has(name);
    };
    // (a directory, even an empty one a refused lock left, is no loose ref: its read fails)
    const looseFiles = new Map<string, Promise<boolean>>();
    const isLooseFile = (name: string) => {
      let known = looseFiles.get(name);
      if (!known) {
        known = readText(name).then(
          (t) => t !== undefined,
          () => false,
        );
        looseFiles.set(name, known);
      }
      return known;
    };
    const hasLooseChildren = async (name: string) => {
      try {
        for await (const p of files.list(name)) if (!p.endsWith(".lock")) return true;
      } catch {
        // not a directory
      }
      return false;
    };
    const read = onceEach();
    const refused = new Map(plan.rejected.map((r) => [r.name, r.reason]));
    // a symbolic ref updated through (split_symref_update): its referent's update is
    // appended to the transaction, so its refusal comes after every command; an old value
    // that does not match fails its lock there in every version
    let throughSymref = Number.POSITIVE_INFINITY;
    // each symbolic ref is followed one level per appended update, as lock_raw_ref reads one
    // level: `sym -> sym2 -> ref` appends `sym2` after the commands, and `sym2`'s own split
    // appends `ref` after everything appended before it; `slots` gives the index of each
    // command's last level (the ref locked, whose old value is checked and whose deletion is
    // queued)
    const chains: string[][] = [];
    for (const [i, c] of commands.entries()) {
      const chain: string[] = [];
      if (!c.noDeref) {
        let at = c.name;
        for (let k = 0; k < MAX_SYMREF_READS; k++) {
          const v = await read(at).catch(() => undefined);
          if (!v || !("target" in v)) break;
          at = v.target;
          chain.push(at);
        }
      }
      chains[i] = chain;
      targets[i] = chain[chain.length - 1] ?? c.name;
    }
    const slots = new Map<number, number>();
    const queue: [number, number][] = [];
    for (const [i, chain] of chains.entries()) if (chain.length) queue.push([i, 0]);
    for (let k = 0; k < queue.length; k++) {
      const [i, level] = queue[k] as [number, number];
      if (level + 1 < (chains[i]?.length ?? 0)) queue.push([i, level + 1]);
      else slots.set(i, commands.length + k);
    }
    for (const [i, c] of commands.entries()) {
      const target = targets[i] ?? c.name;
      if (target !== c.name) {
        const at = slots.get(i) ?? Number.POSITIVE_INFINITY;
        const reason = refused.get(c.name);
        let lockFails = reason === "mismatch" || reason === "locked";
        if (reason === undefined && c.old !== undefined) {
          const ref = await readRefOrOutside(target, packed, read).catch(() => undefined);
          lockFails = mismatch(c.old, ref && "objectId" in ref ? ref.objectId : undefined);
        }
        if (lockFails) current = Math.min(current, at);
        if (lockFails || reason !== undefined) throughSymref = Math.min(throughSymref, at);
        continue;
      }
      const early = async (): Promise<boolean> => {
        if (refused.get(c.name) === "locked") return true;
        for (const a of ancestorsOf(c.name)) if (await isLooseFile(a)) return true;
        // (a packed ref is read through a directory a lock made: files_read_raw_ref falls
        // back to packed-refs, and the conflict is found later)
        if (!packed.has(c.name)) {
          if ((firstBelow.get(c.name) ?? i) < i) return true;
          if (await hasLooseChildren(c.name)) return true;
        }
        if (c.old === undefined) return false;
        if (refused.get(c.name) === "mismatch") return true;
        // (an old value planRefBatch did not get to: it stops at name conflicts)
        const ref = await readRefOrOutside(c.name, packed, read).catch(() => undefined);
        return mismatch(c.old, ref && "objectId" in ref ? ref.objectId : undefined);
      };
      if (await early()) {
        legacy = Math.min(legacy, i);
        current = i;
        break;
      }
      // a ref that does not exist (unless it must: an old value given): 2.43 checks its
      // name while locking it, a deletion's too
      const mustExist = c.old !== undefined && c.old !== null;
      if (legacy === Number.POSITIVE_INFINITY && !mustExist && !packed.has(c.name)) {
        if (await isLooseFile(c.name)) continue;
        const clash =
          ancestorsOf(c.name).some((a) => packed.has(a) || names.has(a)) ||
          firstBelow.has(c.name) ||
          packedDirectory(c.name);
        if (clash) legacy = i;
      }
    }
    legacy = Math.min(legacy, throughSymref);
    if (legacy === Number.POSITIVE_INFINITY) {
      // (none recognised: git's first refused update)
      const first = commands.findIndex((c) => refused.has(c.name));
      legacy = first < 0 ? commands.length : first;
    }
    // (the commands after a refusal are never read)
    for (let i = targets.length; i < commands.length; i++) targets[i] = commands[i]?.name ?? "";
    return { legacy, current, targets, slots };
  }

  /**
   * Where git's files_transaction_prepare takes each lock of a transaction, as positions in
   * its (growing) update list, and the position at which each deletion is queued in the
   * nested packed-refs transaction (sorted). Its loop runs lock_ref_for_update on each
   * update in turn: split_head_update first appends HEAD's log-only update when the update
   * names HEAD's branch (not reached through HEAD), then the update's own name is locked
   * (`lock_raw_ref`, before it is read), then, for a symbolic ref, split_symref_update
   * appends the next level. Appended updates run through the same loop, so a referent is
   * locked after every command, a chain one level per appended update. A deletion through
   * a symbolic ref is queued at its referent's position (the symbolic ref's own update is
   * log-only).
   */
  function gitLockSlots(updates: Update[]): {
    slotOf: Map<string, number>;
    deletions: [string, number][];
  } {
    const slotOf = new Map<string, number>();
    const deletions: [string, number][] = [];
    for (const [p, e] of gitTransactionOrder(updates).entries()) {
      if (!slotOf.has(e.name)) slotOf.set(e.name, p);
      const u = updates[e.update] as Update;
      if (!e.head && e.level === u.levels.length - 1 && u.newValue === null) {
        deletions.push([u.name, p]);
      }
    }
    return { slotOf, deletions: deletions.filter(([d]) => d.startsWith("refs/")) };
  }

  /** The updates as the transaction hook is told them. */
  function transactionUpdates(updates: Update[]): RefTransactionUpdate[] {
    return updates.map((u) => {
      const through = u.levels.slice(1, -1);
      return {
        requested: u.requested,
        name: u.name,
        ...(u.old !== undefined ? { old: u.old } : {}),
        new: u.newValue,
        ...(u.viaHead ? { viaHead: true } : {}),
        ...(through.length ? { through } : {}),
        ...(u.headSplit !== undefined ? { headSplit: u.headSplit } : {}),
      };
    });
  }

  /**
   * The `prepared` state: a refusal is recorded in `after` (told `aborted` and thrown once
   * the locks are released, as git's ref_transaction_abort after transaction_abort).
   */
  async function prepared(
    hook: RefTransactionHook | undefined,
    updates: Update[],
    after: AfterLocks,
  ): Promise<boolean> {
    if (!hook) return true;
    const verdict = await hook("prepared", transactionUpdates(updates));
    if (verdict === false || typeof verdict === "string") {
      after.refused = new RefTransactionAbortedError("prepared", verdict || undefined);
      return false;
    }
    return true;
  }

  /**
   * What the hook is told once a batch's locks are released: `committed` after a commit
   * (ref_transaction_commit runs it after transaction_finish), `aborted` (then the throw)
   * after a refusal in `prepared`.
   */
  async function afterLocks(
    hook: RefTransactionHook | undefined,
    updates: Update[],
    after: AfterLocks,
  ): Promise<void> {
    if (!hook) return;
    if (after.refused) {
      await hook("aborted", transactionUpdates(updates));
      throw after.refused;
    }
    if (after.committed) await hook("committed", transactionUpdates(updates));
  }

  /**
   * git's nested transaction on the packed store for the deletions of a transaction
   * (files_transaction_prepare): `<zero> <zero> <ref>` lines; prepared when one of the refs
   * is packed (`preparing` and `prepared`, a refusal telling it `aborted` and throwing, as
   * git dies there), else given up at once (`aborted`). Whether it is to be committed.
   */
  async function packedPhase(
    hook: RefTransactionHook | undefined,
    names: string[],
    packed: boolean,
    only?: "2.43" | "2.56",
  ): Promise<boolean> {
    if (!hook || names.length === 0) return false;
    const told = packedUpdates(names);
    const context = { packed: true, ...(only ? { only } : {}) };
    if (!packed) {
      await hook("aborted", told, context);
      return false;
    }
    for (const state of ["preparing", "prepared"] as const) {
      const verdict = await hook(state, told, context);
      if (verdict === false || typeof verdict === "string") {
        await hook("aborted", told, context);
        throw new RefTransactionAbortedError(state, verdict || undefined);
      }
    }
    return true;
  }

  async function single(
    u: Update,
    o: BatchOptions,
    hook?: RefTransactionHook,
  ): Promise<BatchResult> {
    const after: AfterLocks = {};
    const result = await singleLocked(u, o, hook, after);
    await afterLocks(hook, [u], after);
    return result;
  }

  async function singleLocked(
    u: Update,
    o: BatchOptions,
    hook: RefTransactionHook | undefined,
    after: AfterLocks,
  ): Promise<BatchResult> {
    const content = u.newValue === null ? new Uint8Array(0) : encodeGitPath(`${u.newValue}\n`);
    // The refs that log this update too (HEAD, symbolic refs on the way) are locked as
    // git locks them (REF_LOG_ONLY updates), so their log lines are appended under a lock.
    const extra = [...new Set(u.reflogAlso)].filter((n) => n !== u.name);
    const held: string[] = [];
    let ours = true;
    let packedHeld = false;
    try {
      // the ref itself first, then the refs that only log the update, as git orders them
      // (a multi-ref batch takes the refs it updates in name order, then these: see there)
      for (const n of [u.name, ...extra]) {
        const r = await lock(n, refLockTimeout, n === u.name ? content : new Uint8Array(0));
        if (r !== "ok") {
          // (git names the update as asked, whichever of its refs is locked:
          // original_update_refname)
          return fail([{ name: u.requested, reason: r === "held" ? "locked" : "df-conflict" }]);
        }
        held.push(n);
      }
      // every loose ref read once under the locks: those held cannot change meanwhile
      const read = onceEach();
      const moved = await sameTargets([u], read);
      if (moved.length) return fail(moved);
      const packed = await readPacked();
      const df = await conflicts([u], packed, new Set(held), read);
      if (df.length) return fail(df);
      const cur = await readRef(u.name, packed, read);
      // With noDeref on a symbolic ref, `old` (and the log line) use the value it resolves to, as git.
      const curId =
        cur && "target" in cur ? await resolveId(u.name) : cur ? cur.objectId : undefined;
      if (mismatch(u.old, curId)) {
        return fail([{ name: u.requested, reason: "mismatch" }]);
      }
      const deleting = u.newValue === null ? [u.name] : [];
      // a deletion locks packed-refs before the hook hears `prepared`, as
      // files_transaction_prepare: held, the packed store's transaction is given up
      // (`aborted`), the main one only freed
      if (deleting.length > 0) {
        if ((await lock(PACKED, packedLockTimeout)) !== "ok") {
          await hook?.("aborted", packedUpdates(deleting), { packed: true });
          return fail([{ name: PACKED, reason: "locked" }]);
        }
        packedHeld = true;
      }
      const packedCommit = await packedPhase(hook, deleting, packed.has(u.name));
      if (!(await prepared(hook, [u], after))) return fail([]);
      if (u.newValue === null) {
        await deleteHoldingPackedLock(u.name);
        await files.remove(`${PACKED}.lock`).catch(() => false);
        packedHeld = false;
        if (packedCommit) await hook?.("committed", packedUpdates(deleting), { packed: true });
        await writeLogs([u], () => curId, o);
      } else {
        // under the ref lock, before the rename (as git); a failed line fails the update
        await writeLogs([u], () => curId, o, true);
        if (!(await commit(u.name))) return fail([{ name: u.requested, reason: "df-conflict" }]);
        ours = false;
      }
      after.committed = true;
      return { ok: true, rejected: [] };
    } finally {
      if (packedHeld) await files.remove(`${PACKED}.lock`).catch(() => false);
      for (const n of held) if (n !== u.name || ours) await unlock(n);
    }
  }

  /**
   * As git, every delete goes through packed-refs.lock, decided on a copy re-read under
   * it: a pack-refs that holds the lock may be packing this loose ref right now. In one
   * pass under the lock: drop the ref from packed-refs if the fresh copy names it, then
   * remove the loose file, before the lock is released, so no pack-refs can copy the
   * loose value back in between. The caller holds `packed-refs.lock` (released by the
   * caller) and `<name>.lock` (or knows no loose file can exist there).
   */
  async function deleteHoldingPackedLock(
    name: string,
  ): Promise<{ packed: boolean; loose: boolean }> {
    const fresh = await readPacked();
    const packed = fresh.delete(name);
    if (packed) await commitPacked(await serializePacked(fresh, options.peel));
    const loose = await files.exists(name);
    if (loose) await removeAndPrune(name);
    return { packed, loose };
  }

  async function multi(
    updates: Update[],
    o: BatchOptions,
    hook?: RefTransactionHook,
  ): Promise<BatchResult> {
    const after: AfterLocks = {};
    const result = await multiLocked(updates, o, hook, after);
    await afterLocks(hook, updates, after);
    return result;
  }

  async function multiLocked(
    updates: Update[],
    o: BatchOptions,
    hook: RefTransactionHook | undefined,
    after: AfterLocks,
  ): Promise<BatchResult> {
    // git's files_transaction_prepare takes the locks in the transaction's order, then the
    // refs that only log an update (HEAD). Ours takes the refs it updates in name order, so
    // two batches naming the same refs in opposite orders can never each hold a lock the
    // other waits for (with core.filesRefLockTimeout < 0 they would wait forever), then the
    // log-only ones, as a single update (ours or git's) takes them after its ref. The hook's
    // lines keep the transaction's order; the ref a held lock fails on follows name order
    // when several locks are held (git reports the first held in transaction order)
    const extra = updates.flatMap((u) => u.reflogAlso);
    const own = [...new Set(updates.map((u) => u.name))];
    const names = [...new Set([...own, ...extra])];
    const lockOrder = [...[...own].sort(compareRefNames), ...names.filter((n) => !own.includes(n))];
    const deleting = updates.filter((u) => u.newValue === null).map((u) => u.name);
    const held: string[] = [];
    let packedHeld = false;
    try {
      for (const n of lockOrder) {
        const r = await lock(n, refLockTimeout);
        if (r !== "ok") {
          // the packed store's transaction, holding the deletions git queued before it got
          // to this lock (gitLockSlots), given up
          const slots = gitLockSlots(updates);
          const at = slots.slotOf.get(n) ?? Number.POSITIVE_INFINITY;
          const before = slots.deletions.filter(([, p]) => p < at).map(([d]) => d);
          if (before.length > 0) {
            await hook?.("aborted", packedUpdates(before), { packed: true });
          }
          // (git names the update as asked: original_update_refname)
          const owner =
            updates.find((u) => u.requested === n) ??
            updates.find((u) => u.name === n) ??
            updates.find((u) => u.reflogAlso.includes(n));
          const name = owner?.requested ?? n;
          return fail([{ name, reason: r === "held" ? "locked" : "df-conflict" }]);
        }
        held.push(n);
      }
      // git locks packed-refs only for a transaction that deletes (files_transaction_prepare);
      // one that does not is committed through packed-refs when packed-refs.lock is free at
      // once, else loose as git commits it, so a held packed-refs.lock never fails it
      // (and `loose` asks for the loose commit outright when nothing is deleted)
      if (
        !(o.loose && deleting.length === 0) &&
        (await lock(PACKED, deleting.length > 0 ? packedLockTimeout : 0)) === "ok"
      ) {
        packedHeld = true;
      } else if (deleting.length > 0) {
        // the packed store's transaction of the deletions given up (files_transaction_cleanup)
        await hook?.("aborted", packedUpdates(deleting), { packed: true });
        return fail([{ name: PACKED, reason: "locked" }]);
      }
      const read = onceEach();
      const moved = await sameTargets(updates, read);
      if (moved.length) return fail(moved);
      const packed = await readPacked();
      const df = await conflicts(updates, packed, new Set(held), read);
      if (df.length) return fail(df);
      const loose = new Map<string, string>();
      const current = new Map<string, string | undefined>();
      for (const u of updates) {
        const l = await read(u.name);
        if (l && "target" in l) throw new Error(`${u.name} became a symbolic ref`);
        if (l) loose.set(u.name, l.id);
        current.set(u.name, l?.id ?? packed.get(u.name)?.id);
      }
      const mismatched = updates.filter((u) => mismatch(u.old, current.get(u.name)));
      if (mismatched.length) {
        return fail(mismatched.map((u) => ({ name: u.requested, reason: "mismatch" as const })));
      }
      const packedCommit = await packedPhase(
        hook,
        deleting,
        deleting.some((n) => packed.has(n)),
      );
      if (!(await prepared(hook, updates, after))) return fail([]);
      const at = (u: Update) => current.get(u.name);
      if (!packedHeld) {
        // git's commit of a transaction without deletions: each new value written into its
        // lock (with the log lines, before any rename: a line that cannot be written fails
        // the batch with every ref unchanged), then each lock renamed over its ref
        await writeLogs(updates, at, o, true);
        for (const u of updates) {
          await files.write(`${u.name}.lock`, encodeGitPath(`${u.newValue}\n`));
        }
        for (const u of updates) {
          if (!(await commit(u.name))) return fail([{ name: u.requested, reason: "df-conflict" }]);
          held.splice(held.indexOf(u.name), 1);
        }
        after.committed = true;
        return { ok: true, rejected: [] };
      }
      if (deleting.length === updates.length || o.loose) {
        if (deleting.length < updates.length) {
          // `loose` with deletions, as git's files_transaction_finish: the updates first,
          // each new value (and its log lines) written before any rename, then each lock
          // renamed over its loose ref; the deletions follow
          const writing = updates.filter((u) => u.newValue !== null);
          await writeLogs(writing, at, o, true);
          for (const u of writing) {
            await files.write(`${u.name}.lock`, encodeGitPath(`${u.newValue}\n`));
          }
          for (const u of writing) {
            if (!(await commit(u.name))) {
              return fail([{ name: u.requested, reason: "df-conflict" }]);
            }
            held.splice(held.indexOf(u.name), 1);
          }
        }
        // the deletions, as git commits them: packed-refs rewritten when it names one of
        // them, then the loose files removed, all before packed-refs.lock is released
        const fresh = await readPacked();
        let dropped = false;
        for (const n of deleting) dropped = fresh.delete(n) || dropped;
        if (dropped) await commitPacked(await serializePacked(fresh, options.peel));
        for (const n of deleting) if (await files.exists(n)) await removeAndPrune(n);
      } else {
        if (loose.size) {
          // Phase 1: move the involved loose refs into packed-refs (values unchanged for
          // readers), committing packed-refs BEFORE removing the loose files.
          for (const [n, v] of loose) {
            const prev = packed.get(n);
            packed.set(n, prev?.id === v ? prev : { id: v });
          }
          // packed-refs.lock stays held: no other writer runs between the phases.
          await commitPacked(await serializePacked(packed, options.peel));
          for (const n of loose.keys()) await removeAndPrune(n);
        }
        // The log lines of the refs still to be committed, before the commit: a line that
        // cannot be written fails the batch with every ref unchanged (as git).
        await writeLogs(
          updates.filter((u) => u.newValue !== null),
          at,
          o,
          true,
        );
        // Phase 2: the whole batch in one rename.
        for (const u of updates) {
          if (u.newValue === null) packed.delete(u.name);
          else packed.set(u.name, { id: u.newValue });
        }
        await commitPacked(await serializePacked(packed, options.peel));
      }
      if (packedCommit) await hook?.("committed", packedUpdates(deleting), { packed: true });
      await files.remove(`${PACKED}.lock`);
      packedHeld = false;
      await writeLogs(
        updates.filter((u) => u.newValue === null),
        at,
        o,
      );
      after.committed = true;
      return { ok: true, rejected: [] };
    } finally {
      if (packedHeld) await files.remove(`${PACKED}.lock`).catch(() => false);
      for (const n of held) await unlock(n);
    }
  }

  /** The id `name` resolves to (through symbolic refs), as `old` is compared with it. */
  async function resolveId(name: string): Promise<ObjectId | undefined> {
    const packed = await readPacked();
    const ref = await readRefOrOutside(await deref(name), packed);
    return ref && "objectId" in ref ? ref.objectId : undefined;
  }

  async function updatePackedRefs(
    update: (text: string | undefined) => Uint8Array | null | undefined,
  ): Promise<void> {
    const r = await withPackedLock(async (commit) => {
      const text = await readText(PACKED);
      const next = update(text);
      if (next === undefined || (next === null && text === undefined)) return;
      await commit(next);
    });
    if (r === "held") throw new PackedRefsLockedError(packedLockTimeout);
  }

  /**
   * As git's files_pack_refs (`files_optimize`) and JGit's RefDirectory.pack: the loose refs
   * are read and packed-refs is written under packed-refs.lock; only then is each packed
   * loose ref removed, under its own lock and only if it still holds the packed value, so a
   * ref updated meanwhile stays loose with its new value.
   *
   * The reference-transaction hook hears what git's runs: the packed store's transaction
   * (`<zero> <id> <ref>` for every loose ref packed, in name order, run even when there is
   * none), then one transaction per pruned ref (`<id> <zero> <ref>`, in reverse name order,
   * git's `refs_to_prune` stack). A refusal tells the hook `aborted` and throws
   * {@link RefTransactionAbortedError}, as git dies there: nothing packed after it, no ref
   * pruned. A loose ref whose object is missing stays loose (`error: <ref> does not point to
   * a valid object!`); one changed before its prune keeps its new value (`error: cannot lock
   * ref ...`, its transaction ending after `preparing`). Returns how many refs were packed.
   */
  async function packRefs(names: string[], o: FilesPackRefsOptions = {}): Promise<number> {
    const report = (line: string) => o.onError?.(line);
    const wantedNames = async () =>
      [
        ...new Set(
          o.all || o.prefixes
            ? (await looseRefNames()).filter(
                (n) => o.all || (o.prefixes ?? []).some((prefix) => n.startsWith(prefix)),
              )
            : names,
        ),
      ].sort(compareRefNames);
    /** The id of loose ref `n` when git's should_pack_ref packs it. */
    const packable = async (n: string): Promise<string | undefined> => {
      // git keeps per-worktree refs loose (refs/bisect/, refs/worktree/, refs/rewritten/)
      if (/^refs\/(bisect|worktree|rewritten)\//.test(n)) return undefined;
      // a name failing check_refname_format is broken to git's loose-ref cache
      if (!isValidRefName(n, { allowOneLevel: true })) return undefined;
      // absent, broken (git's iteration skips those) or symbolic (git keeps symrefs loose)
      const l = await readLoose(n).catch(() => undefined);
      if (!l || "target" in l) return undefined;
      if (options.hasObject && !(await options.hasObject(l.id))) {
        report(`error: ${n} does not point to a valid object!`);
        return undefined;
      }
      return l.id;
    };
    if (o.auto) {
      // should_pack_refs: the packed-refs size against the number of packable loose refs,
      // counted until the limit is reached
      const size = files.stats
        ? ((await files.stats(PACKED))?.size ?? 0)
        : ((await readText(PACKED))?.length ?? 0);
      const limit = Math.max(16, log2u(Math.floor(size / 100)) * 5);
      let count = 0;
      for (const n of await wantedNames()) {
        if ((await packable(n)) !== undefined) count++;
        if (count >= limit) break;
      }
      if (count < limit) return 0;
      if (o.checkOnly) return 1;
    }
    const packedNow = new Map<string, string>();
    const hook = options.transactionHook?.();
    let told: RefTransactionUpdate[] = [];
    const r = await withPackedLock(async (commit) => {
      const packed = await readPacked();
      for (const n of await wantedNames()) {
        const id = await packable(n);
        if (id === undefined) continue;
        const prev = packed.get(n);
        packed.set(n, prev?.id === id ? prev : { id });
        packedNow.set(n, id);
      }
      told = [...packedNow].map(([name, id]) => ({ requested: name, name, new: id }));
      if (hook) {
        for (const state of ["preparing", "prepared"] as const) {
          const verdict = await hook(state, told, { packed: true });
          if (verdict === false || typeof verdict === "string") {
            await hook("aborted", told, { packed: true });
            throw new RefTransactionAbortedError(state, verdict || undefined);
          }
        }
      }
      // git's packed transaction writes packed-refs even with nothing to pack (an empty
      // repository's gc leaves the header alone)
      await commit(await serializePacked(packed, options.peel));
    });
    if (r === "held") throw new PackedRefsLockedError(packedLockTimeout);
    await hook?.("committed", told, { packed: true });
    if (!o.prune) return packedNow.size;
    for (const [n, id] of [...packedNow].reverse()) {
      const update: RefTransactionUpdate[] = [{ requested: n, name: n, old: id, new: null }];
      const refuse = async (state: "preparing" | "prepared", verdict: false | string) => {
        await hook?.("aborted", update);
        throw new RefTransactionAbortedError(state, verdict || undefined);
      };
      const preparing = hook ? await hook("preparing", update) : undefined;
      if (preparing === false || typeof preparing === "string")
        await refuse("preparing", preparing);
      // A ref someone is updating right now keeps its loose file (git fails to prune it).
      if ((await lock(n, refLockTimeout)) !== "ok") continue;
      let verdict: boolean | string | undefined;
      let changed = false;
      try {
        // git's lock_ref_for_update checks the old value under the lock (check_old_oid): a
        // ref changed since it was packed keeps its loose file, the transaction failing in
        // the backend's prepare (no further state reaches the hook); a loose file gone reads
        // packed-refs
        const l = await readLoose(n).catch(() => null);
        const current =
          l === null
            ? null
            : l === undefined
              ? (await readPacked()).get(n)?.id
              : "id" in l
                ? l.id
                : null;
        if (current !== id) {
          changed = true;
          if (current === undefined)
            report(`error: cannot lock ref '${n}': reference is missing but expected ${id}`);
          else if (current !== null)
            report(`error: cannot lock ref '${n}': is at ${current} but expected ${id}`);
        } else {
          verdict = hook ? await hook("prepared", update) : undefined;
          if (verdict !== false && typeof verdict !== "string" && l) await files.remove(n);
        }
      } finally {
        await unlock(n); // also prunes the directories the removal emptied
      }
      if (changed) continue;
      if (verdict === false || typeof verdict === "string") await refuse("prepared", verdict);
      await hook?.("committed", update);
    }
    return packedNow.size;
  }

  /** Loose refs under refs/ (lock files skipped). */
  async function looseRefNames(): Promise<string[]> {
    const out: string[] = [];
    for await (const p of files.list("refs")) if (!p.endsWith(".lock")) out.push(p);
    return out;
  }

  const batch = (commands: RefCommand[], batchOptions: BatchOptions = {}) =>
    batchAs(commands, batchOptions);

  /**
   * `batch`; `requestedAs`: the symbolic root ref the one command was asked of (see there),
   * `through` the symbolic refs between it and the ref written.
   */
  const batchAs = async (
    commands: RefCommand[],
    batchOptions: BatchOptions,
    requestedAs?: string,
    through: string[] = [],
  ): Promise<BatchResult> => {
    // git's ref_transaction_abort of an open transaction: the hook hears `aborted` alone
    if (batchOptions.abortTransaction) {
      const hook = batchOptions.transactionHook ?? options.transactionHook?.();
      await hook?.("aborted", abortedTransactionUpdates(commands), { asAsked: true });
      return { ok: false, rejected: [] };
    }
    // (an empty initial transaction still writes packed-refs: git's write_remote_refs)
    if (commands.length === 0 && !batchOptions.initial) {
      const hook = batchOptions.emptyTransaction
        ? (batchOptions.transactionHook ?? options.transactionHook?.())
        : undefined;
      if (hook) {
        for (const state of ["preparing", "prepared"] as const) {
          const verdict = await hook(state, []);
          if (verdict === false || typeof verdict === "string") {
            await hook("aborted", []);
            throw new RefTransactionAbortedError(state, verdict || undefined);
          }
        }
        await hook("committed", []);
      }
      return { ok: true, rejected: [] };
    }
    // an initial transaction creates refs under refs/ only (packed-refs holds no other)
    const notInitial = batchOptions.initial
      ? commands.filter((c) => c.new === null || !c.name.startsWith("refs/"))
      : [];
    if (notInitial.length) {
      return fail(notInitial.map((c) => ({ name: c.name, reason: "invalid-command" as const })));
    }
    // a root ref (ORIG_HEAD, ...) written on its own, as git's refs_update_ref writes it; a
    // symbolic one naming a ref under refs/ (unless replaced) is written through to that ref,
    // the hook told the root ref asked for, as git splits a symbolic ref's update
    const only = commands.length === 1 ? commands[0] : undefined;
    const rootTarget =
      only && !only.noDeref && isRootRefName(only.name)
        ? await symbolicTarget(only.name)
        : undefined;
    // (through further symbolic refs: an ORIG_HEAD naming HEAD writes HEAD's branch)
    const throughTo =
      rootTarget === undefined ? undefined : await deref(rootTarget).catch(() => rootTarget);
    if (only && rootTarget !== undefined && throughTo?.startsWith("refs/")) {
      const through: string[] = [];
      for (let n: string | undefined = rootTarget; n && n !== throughTo; ) {
        through.push(n);
        n = await symbolicTarget(n);
      }
      return batchAs([{ ...only, name: throughTo }], batchOptions, only.name, through);
    }
    if (
      only &&
      only.new !== null &&
      isRootRefName(only.name) &&
      isRefObjectId(only.new, options.objectFormat)
    ) {
      // update-ref's `invalid <old-oid>`, before any hook call or lock (as planRefBatch)
      if (only.old != null && !isRefObjectId(only.old, options.objectFormat)) {
        return fail([{ name: only.name, reason: "invalid-object-id" }]);
      }
      try {
        await writeRootRef(only.name, only.new, only.old);
        return { ok: true, rejected: [] };
      } catch (error) {
        if (error instanceof RefUpdateRejectedError) return fail(error.rejected);
        throw error;
      }
    }
    // Plan without locks: names, policy, D/F conflicts and old values (all re-checked under the locks).
    const packed = await readPacked();
    const read = onceEach();
    const plan = await planRefBatch(commands, {
      ...(options.objectFormat ? { objectFormat: options.objectFormat } : {}),
      read: (name) => readRefOrOutside(name, packed, read),
      hasChildren: async (name) => {
        for (const k of packed.keys()) if (k.startsWith(`${name}/`)) return true;
        for await (const p of files.list(name)) if (!p.endsWith(".lock")) return true;
        return false;
      },
    });
    if (!plan.ok) {
      const hook = batchOptions.transactionHook ?? options.transactionHook?.();
      if (hook && refusedInPrepare(plan.rejected)) {
        await tellRefusedPrepare(hook, commands, plan, packed, requestedAs);
      }
      return fail(plan.rejected);
    }
    // HEAD read one level, for a root ref written through (`requestedAs`), whose plan
    // names the final ref alone: split_head_update may fire at a symbolic level on the way
    const headReferent = requestedAs !== undefined ? await symbolicTarget("HEAD") : undefined;
    const updates: Update[] = plan.updates.map((u, i) => {
      // a root ref written through (`requestedAs`): its symbolic refs come before the ref
      // planned by its own name, HEAD split at the first level naming HEAD's referent
      // unless reached through HEAD
      const levels =
        requestedAs !== undefined
          ? [requestedAs, ...through, u.name]
          : [...(u.chain ?? []), u.name];
      let headSplit =
        requestedAs !== undefined ? headSplitLevel(levels, headReferent) : u.headSplit;
      let reflogAlso = u.reflogAlso;
      let headLogOld = u.headLogOld;
      if (requestedAs !== undefined) {
        // the symbolic levels on the way log as split_symref_update's log-only updates
        // (HEAD among them: ORIG_HEAD -> HEAD -> branch), then HEAD split at a level
        reflogAlso = [
          ...reflogAlso.filter((n) => n !== "HEAD" && !through.includes(n)),
          ...through,
        ];
        headLogOld = undefined;
        if (headSplit !== undefined && u.name !== "HEAD" && !reflogAlso.includes("HEAD")) {
          reflogAlso = [...reflogAlso, "HEAD"];
          if (headSplit < levels.length - 1) headLogOld = commands[i]?.old ?? null;
        }
      }
      // (a store whose HEAD logs elsewhere: a linked worktree's repository refs)
      if (options.logHeadUpdates === false && u.name !== "HEAD") {
        headSplit = undefined;
        reflogAlso = reflogAlso.filter((n) => n !== "HEAD");
      }
      const { headSplit: _planned, headLogOld: _plannedOld, ...rest } = u;
      return {
        ...rest,
        ...(requestedAs !== undefined ? { requested: requestedAs } : {}),
        reflogAlso,
        ...(headLogOld !== undefined ? { headLogOld } : {}),
        old: commands[i]?.old,
        noDeref: commands[i]?.noDeref === true,
        levels,
        ...(headSplit !== undefined ? { headSplit } : {}),
        viaHead: headSplit !== undefined && headSplit === levels.length - 1,
        ...(through.length ? { through } : {}),
      };
    });
    if (updates.length > 1) {
      // Replacing a symbolic ref (noDeref) cannot join the packed-refs commit: its loose
      // file would shadow the packed value. git can; this store refuses it as a whole.
      const symrefs = updates.filter((u) => u.current && "target" in u.current);
      if (symrefs.length) {
        return fail(updates.map((u) => ({ name: u.requested, reason: "unsupported" as const })));
      }
    }
    // the reference-transaction hook: `preparing` before any lock
    const hook = batchOptions.transactionHook ?? options.transactionHook?.();
    const verdict = hook ? await hook("preparing", transactionUpdates(updates)) : undefined;
    if (verdict === false || typeof verdict === "string") {
      // ref_transaction_abort tells the hook whatever the state (the updates as asked: the
      // backend has not split them yet)
      await hook?.("aborted", transactionUpdates(updates), { asAsked: true });
      throw new RefTransactionAbortedError("preparing", verdict || undefined);
    }
    if (batchOptions.initial) return initial(updates, hook);
    return updates.length === 1
      ? single(updates[0] as Update, batchOptions, hook)
      : multi(updates, batchOptions, hook);
  };

  /**
   * git's initial ref transaction (files_transaction_finish_initial, `git clone`'s
   * write_remote_refs): the new refs go straight into packed-refs under packed-refs.lock, no
   * loose file and no reflog. Told to the hook as the version makes it: `prepared` (both),
   * then 2.5x's nested packed-store transaction (`preparing`, `prepared`; neither version's
   * initial commit runs `committed` there) and 2.43's `committed`. `preparing` was told by
   * the caller (2.5x only: 2.43's hook never hears it). A ref that exists already, a
   * deletion or a name outside `refs/` is refused (git's BUG for an initial transaction).
   */
  async function initial(
    updates: Update[],
    hook: RefTransactionHook | undefined,
  ): Promise<BatchResult> {
    const invalid = updates.filter(
      (u) => u.newValue === null || !u.name.startsWith("refs/") || u.name !== u.requested,
    );
    if (invalid.length) {
      return fail(invalid.map((u) => ({ name: u.requested, reason: "invalid-command" as const })));
    }
    const existing = updates.filter((u) => u.current !== undefined);
    if (existing.length) {
      return fail(existing.map((u) => ({ name: u.requested, reason: "mismatch" as const })));
    }
    const told = transactionUpdates(updates);
    const refuse = async (
      state: "preparing" | "prepared",
      verdict: boolean | string | undefined,
      context?: { packed: true; only: "2.56" },
    ): Promise<RefTransactionAbortedError | undefined> => {
      if (verdict !== false && typeof verdict !== "string") return undefined;
      await hook?.("aborted", told, context);
      return new RefTransactionAbortedError(state, verdict || undefined);
    };
    if (hook) {
      const refused = await refuse("prepared", await hook("prepared", told));
      if (refused) throw refused;
    }
    let refused: RefTransactionAbortedError | undefined;
    const result = await withPackedLock(async (commitNew) => {
      const packed = await readPacked();
      const df = await conflicts(updates, packed, new Set());
      if (df.length) return fail(df);
      if (hook) {
        const context = { packed: true, only: "2.56" } as const;
        for (const state of ["preparing", "prepared"] as const) {
          refused = await refuse(state, await hook(state, told, context), context);
          if (refused) return fail([]);
        }
      }
      for (const u of updates) packed.set(u.name, { id: u.newValue as ObjectId });
      await commitNew(await serializePacked(packed, options.peel));
      return { ok: true, rejected: [] } as BatchResult;
    });
    if (refused) throw refused;
    if (result === "held") return fail([{ name: PACKED, reason: "locked" }]);
    if (result.ok) await hook?.("committed", told, { only: "2.43" });
    return result;
  }

  async function sweepTemporaries(): Promise<number> {
    if (!(await files.exists(PACKED_NEW))) return 0;
    if ((await lock(PACKED, 0)) !== "ok") return 0; // a rewrite in flight owns it
    try {
      return (await files.remove(PACKED_NEW)) ? 1 : 0;
    } finally {
      await files.remove(`${PACKED}.lock`).catch(() => false);
    }
  }

  async function writeLoose(
    name: string,
    content: string,
    /** Run once the lock is held and checked, before the rename; throwing gives the write up */
    beforeCommit?: () => Promise<void>,
  ): Promise<void> {
    const r = await lock(name, refLockTimeout, encodeGitPath(content));
    if (r !== "ok") {
      throw new RefUpdateRejectedError([{ name, reason: r === "held" ? "locked" : "df-conflict" }]);
    }
    let ours = true;
    try {
      if (isUpdatableRefName(name)) {
        const u = { name, requested: name, newValue: zeroId } as Update;
        const df = await conflicts([u], await readPacked(), new Set([name]));
        if (df.length) throw new RefUpdateRejectedError(df);
      }
      await beforeCommit?.();
      if (!(await commit(name)))
        throw new RefUpdateRejectedError([{ name, reason: "df-conflict" }]);
      ours = false;
    } finally {
      if (ours) await unlock(name);
    }
  }

  /**
   * A symbolic ref written as git 2.5x's `refs_update_symref`: one update in a transaction
   * of its own (`<zero> ref:<target> <ref>`, no old value) told to the hook as `preparing`
   * before the lock, `prepared` under it, `committed` once it is released and the reflog
   * line written; a refusal gives the write up (`aborted`, then the throw). git 2.43 writes
   * symbolic refs outside any transaction, so the calls are marked `only: "2.56"`.
   */
  async function writeSymbolic(
    name: string,
    target: string,
    log?: SymbolicRefLogOptions,
  ): Promise<void> {
    const hook = options.transactionHook?.();
    const told: RefTransactionUpdate[] = [{ requested: name, name, new: null, newTarget: target }];
    const context = { only: "2.56" as const };
    const refusal = (state: "preparing" | "prepared", verdict: unknown) =>
      verdict === false || typeof verdict === "string"
        ? new RefTransactionAbortedError(state, verdict || undefined)
        : undefined;
    if (hook) {
      const refused = refusal("preparing", await hook("preparing", told, context));
      if (refused) {
        await hook("aborted", told, context);
        throw refused;
      }
    }
    const logged = log !== undefined && (log.message !== undefined || Boolean(log.reflog));
    // git's create_symref: the old value is what `name` resolved to before the write
    const old = logged && !log?.reflog ? await resolveId(name).catch(() => undefined) : undefined;
    let refused: RefTransactionAbortedError | undefined;
    try {
      await writeLoose(
        name,
        `ref: ${target}\n`,
        hook
          ? async () => {
              refused = refusal("prepared", await hook("prepared", told, context));
              if (refused) throw refused;
            }
          : undefined,
      );
    } catch (error) {
      if (hook && refused) await hook("aborted", told, context);
      throw error;
    }
    if (logged && log) {
      // an unborn target: git logs nothing
      const next = log.reflog ? undefined : await resolveId(target).catch(() => undefined);
      const ident = log.ident ?? defaultIdent();
      for (const w of symrefReflogWrites(name, old, next, { ...log, ident })) {
        if (w.op !== "append") continue;
        const { oldId, newId, message } = w.line;
        const line = `${oldId} ${newId} ${w.line.ident}${message ? `\t${message}` : ""}\n`;
        // after the commit, as git's files_create_symref: the ref stands without its line
        await appendLog(name, encodeGitPath(line), w.create && Boolean(log.reflog)).catch(() => {});
      }
    }
    if (hook) await hook("committed", told, context);
  }

  /** The ref the loose file of `name` names when it is a symbolic ref (`ref: ...`). */
  async function symbolicTarget(name: string): Promise<string | undefined> {
    const loose = await readLoose(name).catch(() => undefined);
    return loose && "target" in loose ? loose.target : undefined;
  }

  async function writeRootRef(name: string, id: ObjectId, old?: ObjectId | null): Promise<void> {
    const hook = rootRefHook(options.transactionHook?.(), name);
    const told: RefTransactionUpdate[] = [
      { requested: name, name, ...(old !== undefined ? { old } : {}), new: id },
    ];
    const refusal = async (state: "preparing" | "prepared", verdict: unknown) => {
      if (verdict !== false && typeof verdict !== "string") return undefined;
      return new RefTransactionAbortedError(state, verdict || undefined);
    };
    if (hook) {
      const refused = await refusal("preparing", await hook("preparing", told));
      if (refused) {
        await hook("aborted", told);
        throw refused;
      }
    }
    const r = await lock(name, refLockTimeout, encodeGitPath(`${id}\n`));
    if (r !== "ok") {
      throw new RefUpdateRejectedError([{ name, reason: r === "held" ? "locked" : "df-conflict" }]);
    }
    let ours = true;
    let refused: RefTransactionAbortedError | undefined;
    try {
      if (old !== undefined) {
        // checked under the lock (lock_ref_for_update): a mismatch fails before `prepared`
        const current = await readLoose(name).catch(() => undefined);
        if (mismatch(old, current && "id" in current ? current.id : undefined)) {
          throw new RefUpdateRejectedError([{ name, reason: "mismatch" }]);
        }
      }
      refused = hook ? await refusal("prepared", await hook("prepared", told)) : undefined;
      if (!refused) {
        if (!(await commit(name))) {
          throw new RefUpdateRejectedError([{ name, reason: "df-conflict" }]);
        }
        ours = false;
      }
    } finally {
      if (ours) await unlock(name);
    }
    if (hook) {
      if (refused) {
        await hook("aborted", told);
        throw refused;
      }
      await hook("committed", told);
    }
  }

  async function removeRef(name: string, o: RefRemoveOptions = {}): Promise<boolean> {
    // the reference-transaction hook for the refs git deletes in a transaction (refs/... and
    // the root refs): `<zero> <zero> <ref>`, no old value (delete_ref and delete_refs give none)
    const hook =
      name.startsWith("refs/") || isRootRefName(name)
        ? rootRefHook(options.transactionHook?.(), name)
        : undefined;
    if (!hook && isRootRefName(name) && !(await packedLists(name))) {
      // a root ref (AUTO_MERGE, CHERRY_PICK_HEAD, ...) git never packs: without a hook to
      // tell of git's nested packed-refs transaction, unlinked under its own lock, with no
      // packed-refs.lock taken and packed-refs read only when its stat data changed (as
      // every commit, reset and checkout deletes some). One packed-refs lists all the same
      // (git reads and deletes those) goes the whole way below.
      const r = await lock(name, refLockTimeout);
      if (r === "held") throw new RefUpdateRejectedError([{ name, reason: "locked" }]);
      try {
        const loose = await files.exists(name);
        if (loose) await removeAndPrune(name);
        if (await files.exists(`logs/${name}`)) {
          await removeAndPrune(`logs/${name}`).catch(() => {});
        }
        return loose;
      } finally {
        if (r === "ok") await unlock(name);
      }
    }
    const told = packedUpdates([name]);
    // packed-refs.lock found held: git 2.43's delete_refs gives up before any hook runs
    let packedBusy = false;
    if (hook && o.deleteRefs) {
      // git 2.43's files_delete_refs: the packed store's own transaction first, under
      // packed-refs.lock (released before the loose refs go)
      if ((await lock(PACKED, packedLockTimeout)) !== "ok") packedBusy = true;
      else {
        try {
          for (const state of ["prepared", "committed"] as const) {
            const verdict = await hook(state, told, { packed: true, only: "2.43" });
            if (state === "prepared" && (verdict === false || typeof verdict === "string")) {
              await hook("aborted", told, { packed: true, only: "2.43" });
              throw new RefTransactionAbortedError("prepared", verdict || undefined);
            }
          }
        } finally {
          await files.remove(`${PACKED}.lock`).catch(() => false);
        }
      }
    }
    if (hook) {
      const verdict = await hook("preparing", told);
      if (verdict === false || typeof verdict === "string") {
        await hook("aborted", told);
        throw new RefTransactionAbortedError("preparing", verdict || undefined);
      }
    }
    // a held lock fails the deletion with the hook told no more of the transaction (git
    // frees it without ref_transaction_abort), only the packed store's given up
    const after: AfterLocks = {};
    const r = await lock(name, refLockTimeout);
    if (r === "held") throw new RefUpdateRejectedError([{ name, reason: "locked" }]);
    // "conflict": a file where a parent directory would be, so no loose file at `name`
    let removed = false;
    let packedHeld = false;
    try {
      // packed-refs.lock taken before the hook hears `prepared` (files_transaction_prepare)
      if (packedBusy || (await lock(PACKED, packedLockTimeout)) !== "ok") {
        await hook?.("aborted", told, {
          packed: true,
          ...(o.deleteRefs ? { only: "2.56" as const } : {}),
        });
        throw new PackedRefsLockedError(packedLockTimeout);
      }
      packedHeld = true;
      let packedCommit = false;
      if (hook) {
        const inPacked = (await readPacked()).has(name);
        if (o.deleteRefs) {
          // 2.43 deleted it from packed-refs already: its nested transaction is not needed
          await packedPhase(hook, [name], false, "2.43");
          packedCommit = await packedPhase(hook, [name], inPacked, "2.56");
        } else packedCommit = await packedPhase(hook, [name], inPacked);
        const verdict = await hook("prepared", told);
        if (verdict === false || typeof verdict === "string") {
          after.refused = new RefTransactionAbortedError("prepared", verdict || undefined);
        }
      }
      if (!after.refused) {
        const d = await deleteHoldingPackedLock(name);
        await files.remove(`${PACKED}.lock`).catch(() => false);
        packedHeld = false;
        if (packedCommit) {
          await hook?.("committed", told, {
            packed: true,
            ...(o.deleteRefs ? { only: "2.56" as const } : {}),
          });
        }
        removed = d.packed || d.loose;
        // as git: the log goes too (also of a ref git 2.43's delete_refs unpacked already)
        if (await files.exists(`logs/${name}`)) {
          await removeAndPrune(`logs/${name}`).catch(() => {});
        }
        after.committed = true;
      }
    } finally {
      if (packedHeld) await files.remove(`${PACKED}.lock`).catch(() => false);
      if (r === "ok") await unlock(name);
    }
    if (hook) {
      if (after.refused) {
        await hook("aborted", told);
        throw after.refused;
      }
      await hook("committed", told);
    }
    return removed;
  }

  async function removeRefs(names: string[], o: RefRemoveAllOptions = {}): Promise<void> {
    const unique = [...new Set(names)];
    if (unique.length === 0) return;
    /** Each ref deleted on its own, going on past a failure; the first one thrown at the end */
    const eachOnItsOwn = async () => {
      let first: unknown;
      for (const name of unique) {
        try {
          await removeRef(name);
        } catch (error) {
          first ??= error;
        }
      }
      if (first !== undefined) throw first;
    };
    if (!o.legacy) {
      // refs_delete_refs: one transaction deleting them all, no old values checked
      const result = await batch(
        unique.map((name) => ({ name, new: null, noDeref: true })),
        o.message !== undefined ? { message: o.message } : {},
      );
      if (result.ok) return;
      // a symbolic ref among several cannot join the batch (see `batch`)
      if (result.rejected.length > 0 && result.rejected.every((r) => r.reason === "unsupported")) {
        return eachOnItsOwn();
      }
      if (result.rejected.some((r) => r.name === PACKED)) {
        throw new PackedRefsLockedError(packedLockTimeout);
      }
      throw new RefUpdateRejectedError(result.rejected);
    }
    // git 2.43's files_delete_refs: the packed store's transaction first, under
    // packed-refs.lock (a held lock fails the whole deletion before any hook runs); it
    // rewrites packed-refs whatever it holds
    const hook = options.transactionHook?.();
    if ((await lock(PACKED, packedLockTimeout)) !== "ok") {
      throw new PackedRefsLockedError(packedLockTimeout);
    }
    try {
      const told = packedUpdates(unique);
      const verdict = await hook?.("prepared", told, { packed: true });
      if (verdict === false || typeof verdict === "string") {
        await hook?.("aborted", told, { packed: true });
        throw new RefTransactionAbortedError("prepared", verdict || undefined, { packed: true });
      }
      const fresh = await readPacked();
      for (const name of unique) fresh.delete(name);
      await commitPacked(await serializePacked(fresh, options.peel));
      await hook?.("committed", told, { packed: true });
    } finally {
      await files.remove(`${PACKED}.lock`).catch(() => false);
    }
    // then each ref in a transaction of its own (refs_delete_ref)
    return eachOnItsOwn();
  }

  async function deleteReflogEntry(
    name: string,
    index: number,
    o: ReflogDeleteOptions = {},
  ): Promise<number> {
    const log = `logs/${name}`;
    const r = await lock(name, refLockTimeout);
    if (r !== "ok") {
      throw new RefUpdateRejectedError([{ name, reason: r === "held" ? "locked" : "df-conflict" }]);
    }
    let refLockOurs = true;
    let logLockHeld = false;
    try {
      // no log, no entry: refused before logs/<name>.lock (and its directories) exist
      if (!(await files.exists(log))) throw new ReflogEntryNotFoundError(name, index);
      const lr = await lock(log, refLockTimeout);
      if (lr !== "ok") {
        throw new RefUpdateRejectedError([
          { name: log, reason: lr === "held" ? "locked" : "df-conflict" },
        ]);
      }
      logLockHeld = true;
      const text = (await readText(log)) ?? "";
      // Entries are the lines the reader accepts (parseReflogLine), so `index` names the
      // entry `name@{index}` lists; lines it rejects are dropped, as git's expire does.
      const lines = text
        .split("\n")
        .filter((l) => l !== "" && parseReflogLine(l) !== undefined)
        .map((l) => {
          // ids of the repository's format: 40 hex digits, or 64 (SHA-256)
          const n = l.indexOf(" ");
          return {
            oldId: l.slice(0, n),
            newId: l.slice(n + 1, 2 * n + 1),
            rest: l.slice(2 * n + 1),
          };
        });
      const kept = deleteReflogLine(lines, index, o.rewrite);
      if (!kept) throw new ReflogEntryNotFoundError(name, index);
      const out = kept.map((l) => `${l.oldId} ${l.newId}${l.rest}\n`).join("");
      await files.write(`${log}.lock`, encodeGitPath(out)); // ours: we hold the lock
      // git: the ref is updated only when an entry is kept and the ref is not symbolic
      const top = kept.at(-1);
      let updateRef = false;
      if (o.updateRef && top) {
        const current = await readLoose(name).catch(() => undefined);
        if (!current || !("target" in current)) {
          await files.write(`${name}.lock`, encodeGitPath(`${top.newId}\n`));
          updateRef = true;
        }
      }
      await files.replace(`${log}.lock`, log);
      logLockHeld = false;
      if (updateRef) {
        if (!(await commit(name)))
          throw new RefUpdateRejectedError([{ name, reason: "df-conflict" }]);
        refLockOurs = false;
      }
      return kept.length;
    } finally {
      if (logLockHeld) await files.remove(`${log}.lock`).catch(() => false);
      if (refLockOurs) await unlock(name);
    }
  }

  return {
    batch,
    updatePackedRefs,
    packRefs,
    sweepTemporaries,
    writeLoose,
    writeSymbolic,
    writeRootRef,
    removeRef,
    removeRefs,
    deleteReflogEntry,
  };
}

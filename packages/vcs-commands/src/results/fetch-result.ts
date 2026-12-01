import type { ObjectId } from "@statewalker/vcs-core";

/**
 * Result of a ref update during fetch.
 *
 * Based on JGit's TrackingRefUpdate.
 */
export interface TrackingRefUpdate {
  /** Local ref name that was updated */
  localRef: string;
  /** Remote ref name this tracks */
  remoteRef: string;
  /** Old object ID (before update) */
  oldObjectId?: ObjectId;
  /** New object ID (after update) */
  newObjectId: ObjectId;
  /** Update result status */
  status: RefUpdateStatus;
  /**
   * How git prints the update: `[new branch]`, `[new tag]`, `abc1234..def5678` (fast-forward),
   * `+ abc1234...def5678` (forced), `[rejected]`, `[up to date]`
   */
  summary?: string;
  /** Why a ref was rejected (`non-fast-forward`, `would clobber existing tag`, a lock failure) */
  reason?: string;
}

/**
 * Status of a ref update.
 *
 * Based on JGit's RefUpdate.Result.
 */
export enum RefUpdateStatus {
  /** Update was performed successfully */
  NEW = "new",
  /** Update was a fast-forward */
  FAST_FORWARD = "fast-forward",
  /** Update was forced (non-fast-forward) */
  FORCED = "forced",
  /** No update needed (already up to date) */
  NO_CHANGE = "no-change",
  /** Update rejected (non-fast-forward without force) */
  REJECTED = "rejected",
  /** Update rejected (ref is locked) */
  LOCK_FAILURE = "lock-failure",
  /** Ref was deleted */
  DELETED = "deleted",
  /** Update renamed the ref */
  RENAMED = "renamed",
}

/**
 * Result of a fetch operation.
 *
 * Based on JGit's FetchResult.
 */
export interface FetchResult {
  /** URI of the remote that was fetched from */
  uri: string;
  /**
   * upload-pack's session id, advertised under its `transfer.advertiseSID` (git's trace2
   * `server-sid`); this side sends its own (`processSessionId()`) under its own setting
   */
  serverSessionId?: string;
  /** Refs advertised by the remote */
  advertisedRefs: Map<string, ObjectId>;
  /** Tracking ref updates that were performed */
  trackingRefUpdates: TrackingRefUpdate[];
  /**
   * Default branch of the remote, exactly as advertised: the target of the
   * `symref=HEAD:` capability, so a fully qualified `refs/heads/<name>` from
   * any remote that qualifies it. Deliberately not normalised — see
   * {@link CloneResult.defaultBranch} for the bare branch name.
   */
  defaultBranch?: string;
  /** Total bytes received */
  bytesReceived: number;
  /** Whether the remote repository was empty */
  isEmpty: boolean;
  /**
   * Messages as git prints them: the `followRemoteHEAD=warn` warning and its hint lines,
   * the symbolic refs a prune left dangling
   */
  messages: string[];
  /**
   * What git writes to stderr for the server's side-band messages while the objects come
   * (sideband.c's `demultiplex_sideband`, before the `From` and ref lines): each line as
   * `remote: <line>` plus eight spaces and its own CR or LF, a band-3 error as
   * `remote: <message>`; control characters masked as git 2.5x masks them
   * (`sideband.allowControlCharacters`, matched against the URL), raw under 2.43. A fetch that
   * throws (a band-3 error) carries the same text: vcs-transport's `remoteStderrOf(error)`
   */
  remoteStderr?: string;
  /**
   * `--negotiate-only`: the commits the server acknowledged (git prints them on stdout, one
   * per line, in its object set's order: sort to compare)
   */
  negotiatedCommits?: ObjectId[];
  /**
   * git's exit status where it is neither 0 nor 1: `--negotiate-only` that could not negotiate
   * (protocol v0, no `wait-for-done`), 255; git 2.43's `--atomic` transaction failing on a
   * refused new value, 254
   */
  exitCode?: number;
  /**
   * The ref lines git prints on stderr (`From <url>`, ` * [new branch]  main -> origin/main`,
   * `   1a2b3c4..5d6e7f8  dev  -> origin/dev`, ` - [deleted]  (none) -> origin/gone`), ids
   * abbreviated as git's find_unique_abbrev under `core.abbrev`, the columns as wide as git
   * makes them; empty when no ref changed. With `setVerbose(true)` (`-v`) the refs already up
   * to date have their ` = [up to date]` lines too; with `fetch.output=compact` a shared tail
   * of the names is `*`; with `setPorcelain(true)` (`--porcelain`, on stdout) these are
   * `<flag> <old-id> <new-id> <local-ref>` lines without the `From` line.
   */
  display?: string[];
  /**
   * The refusals of new values git reports as `error: ` lines among the ref lines
   * (`trying to write non-commit object <id> to branch '<ref>'`, `trying to write ref
   * '<ref>' with nonexistent object <id>`; under git 2.43 `cannot update ref '<ref>': `
   * first), each printed before the {@link display} line at index `at` (2.5x: all first; 2.43:
   * right before the refused ref's line); with `-q` they are printed all the same. A refused
   * ref's own line reads `! ... (unable to update local ref)`.
   */
  refErrors?: { line: string; at: number }[];
  /**
   * What failed without stopping the fetch (a refused prune), where git reports an error
   * and exits 1; absent when nothing failed
   */
  errors?: string[];
  /**
   * The submodules' fetch results (`--recurse-submodules`), by submodule path; absent when
   * no submodule was fetched
   */
  submodules?: Map<string, FetchResult>;
  /**
   * What the submodule recursion printed on stderr after the superproject's lines, as git
   * prints it: `Fetching submodule <path>`, each submodule's fetch output, `Errors during
   * submodule fetch:` and the failed submodules' names
   */
  submoduleOutput?: string;
  /** A submodule's fetch failed (or one could not be accessed): git exits 1 */
  submodulesFailed?: boolean;
  /**
   * The layer hashes of the commit-graph chain the fetch wrote (`fetch.writeCommitGraph`,
   * `--write-commit-graph`), base first; absent when it wrote none
   */
  commitGraph?: string[];
}

/**
 * Check if fetch result has any updates.
 */
export function hasUpdates(result: FetchResult): boolean {
  return result.trackingRefUpdates.some((u) => u.status !== RefUpdateStatus.NO_CHANGE);
}

/**
 * Get successful updates from fetch result.
 */
export function getSuccessfulUpdates(result: FetchResult): TrackingRefUpdate[] {
  return result.trackingRefUpdates.filter(
    (u) =>
      u.status === RefUpdateStatus.NEW ||
      u.status === RefUpdateStatus.FAST_FORWARD ||
      u.status === RefUpdateStatus.FORCED,
  );
}

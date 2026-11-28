import type { ObjectId } from "@statewalker/vcs-core";

import type { MergeFailureReason } from "../errors/merge-errors.js";

/**
 * Status of a cherry-pick operation.
 *
 * Based on JGit's CherryPickResult.CherryPickStatus.
 */
export enum CherryPickStatus {
  /** Cherry-pick completed successfully */
  OK = "ok",
  /** Cherry-pick failed due to conflicts */
  CONFLICTING = "conflicting",
  /** Cherry-pick failed (preconditions not met) */
  FAILED = "failed",
}

/**
 * Result of a cherry-pick operation.
 *
 * Based on JGit's CherryPickResult.
 */
export interface CherryPickResult {
  /** Status of the cherry-pick operation */
  readonly status: CherryPickStatus;
  /** New HEAD commit after cherry-pick (if successful) */
  readonly newHead?: ObjectId;
  /** Cherry-picked commits (for OK status) */
  readonly cherryPickedRefs: ObjectId[];
  /** Paths with conflicts (for CONFLICTING status) */
  readonly conflicts?: string[];
  /** Paths that failed (for FAILED status) */
  readonly failingPaths?: Map<string, MergeFailureReason>;
  /** The error printed on stderr for a refusal, or for a stop at a conflict (with hints) */
  readonly message?: string;
  /** What is printed on stdout: merge-ort's `Auto-merging f`, `CONFLICT (...)` lines */
  readonly output?: string[];
  /**
   * Warnings git printed on stderr, line by line: first git 2.5x's `core.commentChar=auto`
   * deprecation warning and its advice, then what the sparse checkout printed while the
   * result was written (the patterns' warnings, git's "The following paths are not up to
   * date and were left despite sparse patterns:" block). Absent when there was nothing to say.
   */
  readonly warnings?: string[];
  /**
   * What rerere printed on stderr: at a stopped pick (`Recorded preimage for 'f'`, `Resolved
   * 'f' using previous resolution.`), after a `--continue`'s commit (`Recorded resolution
   * for 'f'.`); absent when it said nothing.
   */
  readonly rerereOutput?: string[];
}

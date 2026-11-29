import type { ObjectId } from "@statewalker/vcs-core";

import type { MergeFailureReason } from "../errors/merge-errors.js";

/**
 * Status of a revert operation.
 *
 * Based on JGit's RevertCommand result patterns.
 */
export enum RevertStatus {
  /** Revert completed successfully */
  OK = "ok",
  /** Revert resulted in conflicts */
  CONFLICTING = "conflicting",
  /** Revert failed due to dirty working tree or other issues */
  FAILED = "failed",
}

/**
 * Result of a revert operation.
 *
 * Contains the status, new HEAD, and details about reverted commits or conflicts.
 */
export interface RevertResult {
  /** Status of the revert operation */
  readonly status: RevertStatus;
  /** New HEAD commit after revert (undefined if failed/conflicting) */
  readonly newHead?: ObjectId;
  /** Commits that were successfully reverted */
  readonly revertedRefs: ObjectId[];
  /** Conflicting paths (if status is CONFLICTING) */
  readonly conflicts?: string[];
  /** Paths that failed (if status is FAILED) */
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

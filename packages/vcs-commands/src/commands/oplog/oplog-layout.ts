/**
 * The layout of an operations-log snapshot (statewalker/webrun-vcs#855): what a snapshot
 * commit on {@link OPLOG_REF} holds, and the names it is read and written by.
 *
 * A snapshot is an ordinary commit, so native git reads, transfers, checks and keeps it:
 *
 * ```text
 * index/stage0/<path>       the index's stage-0 entries as a tree (gitlinks as gitlinks)
 * index/stage1..3/<path>    the conflict stages of unmerged paths, one tree per stage
 * index/flags               NUL-terminated "<flags> <path>" records of stage-0 entries with
 *                           flags a tree cannot hold: skip-worktree, intent-to-add,
 *                           assume-unchanged (absent when none has any)
 * worktree/<path>           every file of the worktree as `git stash` stores it (cleaned):
 *                           tracked files as they are on disk, untracked ones unless asked
 *                           otherwise; ignored files only when asked
 * refs/<i>/name             a recorded ref's name (`HEAD`, `refs/heads/main`, `ORIG_HEAD`)
 * refs/<i>/target           its value as a loose ref file holds it: `<id>\n` or `ref: <name>\n`
 * refs/<i>/tag/<k>          the raw bytes of the annotated tags a direct value peels
 *                           through, outermost first (a deleted tag object is written back)
 * refs/<i>/peeled           the tree or blob a direct value peels to
 * state/<path>              the files of an operation in progress, by their path in git's
 *                           directory: rebase-merge/, rebase-apply/, sequencer/, MERGE_HEAD,
 *                           MERGE_MSG, MERGE_MODE, MERGE_RR, SQUASH_MSG, BISECT_*
 * keep/<id>                 trees and blobs the state files name, kept reachable
 * ```
 *
 * The commit's first parent is the previous snapshot (named again by the
 * `Oplog-Previous:` trailer; the first snapshot has none); the other parents are the commits
 * the recorded refs and the state files name, so `git gc` keeps them. The message is the
 * operation's name followed by the trailers `Oplog-Operation:`, `Oplog-Arguments:` (a JSON
 * array of strings), `Oplog-Refs:` (a JSON array of the ref prefixes recorded, absent: every
 * ref), `Oplog-Untracked:`, `Oplog-Worktree:` (the worktree the snapshot was taken in: `main`, a
 * linked worktree's id, also for a bare repository's own admin), `Oplog-Files: none` (no index
 * and worktree were recorded: a bare repository),
 * `Oplog-Previous:` and `Oplog-Version: 1`.
 *
 * Root refs (`ORIG_HEAD`, `CHERRY_PICK_HEAD`, `REBASE_HEAD`, `AUTO_MERGE`, ...) are refs
 * entries, not state files: they live in the ref store (a reftable repository has no file
 * for them).
 */

import type { ObjectId } from "@statewalker/vcs-core";

/** The ref the snapshots chain on. */
export const OPLOG_REF = "refs/oplog";

/**
 * Refs never recorded nor moved: the log itself, and `refs/stash`, whose entries live in its
 * reflog (deleting or rewinding the ref would lose every stash but the newest).
 */
export const OPLOG_UNRECORDED_REFS = [OPLOG_REF, "refs/stash"] as const;

/** The layout version a snapshot's `Oplog-Version:` trailer names. */
export const OPLOG_VERSION = 1;

/** The root refs recorded with every snapshot (refs.c's `is_root_ref` names git writes). */
export const OPLOG_ROOT_REFS = [
  "ORIG_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "REBASE_HEAD",
  "AUTO_MERGE",
  "MERGE_AUTOSTASH",
  "BISECT_HEAD",
  "BISECT_EXPECTED_REV",
  "NOTES_MERGE_PARTIAL",
  "NOTES_MERGE_REF",
] as const;

/** The state directories of an operation in progress. */
export const OPLOG_STATE_DIRS = ["rebase-merge", "rebase-apply", "sequencer"] as const;

/** The state files of an operation in progress (pseudo refs git keeps as files included). */
export const OPLOG_STATE_FILES = [
  "MERGE_HEAD",
  "MERGE_MSG",
  "MERGE_MODE",
  "MERGE_RR",
  "SQUASH_MSG",
  "BISECT_LOG",
  "BISECT_START",
  "BISECT_ANCESTORS_OK",
  "BISECT_NAMES",
  "BISECT_TERMS",
  "BISECT_RUN",
  "BISECT_FIRST_PARENT",
] as const;

/** The flags a tree cannot hold, as `index/flags` names them. */
export type OplogIndexFlag = "skip-worktree" | "intent-to-add" | "assume-unchanged";

/** What a snapshot's message says. */
export interface OplogTrailers {
  operation: string;
  arguments: string[];
  /** The ref prefixes recorded; undefined: every ref */
  refs?: string[];
  untracked: boolean;
  /** Whether the snapshot recorded an index and a worktree */
  worktree: boolean;
  /** The worktree it was taken in: `main` or a linked worktree's id */
  worktreeId?: string;
  previous?: ObjectId;
  version: number;
}

/** The message of a snapshot commit. */
export function oplogMessage(trailers: OplogTrailers): string {
  const lines = [
    `Oplog-Operation: ${trailers.operation}`,
    `Oplog-Arguments: ${JSON.stringify(trailers.arguments)}`,
  ];
  if (trailers.refs) lines.push(`Oplog-Refs: ${JSON.stringify(trailers.refs)}`);
  lines.push(`Oplog-Untracked: ${trailers.untracked}`);
  lines.push(`Oplog-Worktree: ${trailers.worktreeId ?? "main"}`);
  if (!trailers.worktree) lines.push("Oplog-Files: none");
  if (trailers.previous) lines.push(`Oplog-Previous: ${trailers.previous}`);
  lines.push(`Oplog-Version: ${trailers.version}`);
  return `${trailers.operation}\n\n${lines.join("\n")}\n`;
}

/** The trailers of a snapshot's message; undefined for a commit that is no snapshot. */
export function parseOplogMessage(message: string): OplogTrailers | undefined {
  const values = new Map<string, string>();
  for (const line of message.split("\n")) {
    const match = /^Oplog-([A-Za-z]+): (.*)$/.exec(line);
    if (match) values.set(match[1] as string, match[2] as string);
  }
  const version = Number(values.get("Version"));
  const operation = values.get("Operation");
  if (!Number.isInteger(version) || operation === undefined) return undefined;
  const list = (text: string | undefined): string[] | undefined => {
    if (text === undefined) return undefined;
    try {
      const parsed: unknown = JSON.parse(text);
      return Array.isArray(parsed) && parsed.every((v) => typeof v === "string")
        ? parsed
        : undefined;
    } catch {
      return undefined;
    }
  };
  const refs = list(values.get("Refs"));
  const previous = values.get("Previous");
  return {
    operation,
    arguments: list(values.get("Arguments")) ?? [],
    ...(refs ? { refs } : {}),
    untracked: values.get("Untracked") !== "false",
    worktree: values.get("Files") !== "none",
    worktreeId: values.get("Worktree") ?? "main",
    ...(previous ? { previous } : {}),
    version,
  };
}

/** Whether `name` is recorded under the prefixes (undefined: every ref). */
export function refRecorded(name: string, prefixes: readonly string[] | undefined): boolean {
  if (!prefixes) return true;
  return prefixes.some((p) => name === p || (p.endsWith("/") && name.startsWith(p)));
}

/** `index/flags`: NUL-terminated `<flag>[,<flag>...] <path>` records. */
export function encodeIndexFlags(records: Array<[string, OplogIndexFlag[]]>): string {
  return records.map(([path, flags]) => `${flags.join(",")} ${path}\0`).join("");
}

export function decodeIndexFlags(text: string): Map<string, Set<OplogIndexFlag>> {
  const out = new Map<string, Set<OplogIndexFlag>>();
  for (const record of text.split("\0")) {
    const at = record.indexOf(" ");
    if (at < 0) continue;
    out.set(record.slice(at + 1), new Set(record.slice(0, at).split(",") as OplogIndexFlag[]));
  }
  return out;
}

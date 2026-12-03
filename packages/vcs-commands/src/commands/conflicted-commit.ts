/**
 * GitButler's conflicted commits: a commit that records a conflicted cherry-pick instead of
 * stopping at it, so that a replay (or rebase) never stops and the conflicts are resolved later,
 * without a checkout. git has no counterpart; the format is GitButler's, so that both tools
 * read the same commits (GitButler `crates/but-core/src/commit/conflict.rs` and
 * `crates/but-core/src/commit/mod.rs` at commit 989c470,
 * https://github.com/gitbutlerapp/gitbutler/blob/989c470dbb96756c7cf392d296b4eeae49614c89/crates/but-core/src/commit/conflict.rs).
 *
 * @example
 * ```typescript
 * // a conflicted commit's message
 * addConflictMarkers("fix the bug\n");
 * // "[conflict] fix the bug\n\nGitButler-Conflict: This is a GitButler-managed conflicted ...\n"
 * stripConflictMarkers(addConflictMarkers("fix the bug")); // "fix the bug"
 *
 * // its tree
 * const tree = await writeConflictedTree(trees, blobs, {
 *   autoResolution, base, ours, theirs,
 *   entries: { ancestorEntries: ["a.txt"], ourEntries: ["a.txt"], theirEntries: ["a.txt"] },
 * });
 * ```
 *
 * A conflicted commit carries three marks:
 * - the `gitbutler-conflicted <n>` commit header, `n` the number of conflicted paths
 *   (`HEADERS_CONFLICTED_FIELD`; current GitButler writes only the trailer, older versions
 *   both, and GitButler reads either);
 * - the `[conflict] ` prefix before the subject (`CONFLICT_MESSAGE_PREFIX`, informational);
 * - the multi-line `GitButler-Conflict:` trailer, after any other trailers (`CONFLICT_TRAILER`).
 *
 * Its tree is the auto-resolved tree (the files resolved to "ours") with five more top-level
 * entries (`TreeKind::as_tree_entry_name`, `write_conflicted_tree`):
 * - `.conflict-side-0`: our tree (the tree the commit was replayed onto);
 * - `.conflict-side-1`: their tree (the replayed commit's own tree);
 * - `.conflict-base-0`: the merge base tree (the replayed commit's parent's tree);
 * - `.auto-resolution`: the auto-resolved tree itself;
 * - `.conflict-files`: a blob, the TOML of `ConflictEntries` (`ancestorEntries`, `ourEntries`,
 *   `theirEntries`: the paths with a stage 1, 2 or 3 index entry).
 *
 * A commit counts as conflicted (`Commit::is_conflicted`) when its message has the trailer or
 * it has the header, and its tree has `.auto-resolution` or an entry whose name starts with
 * `.conflict-`.
 */

import { FileMode, type ObjectId } from "@statewalker/vcs-core";
import { compareGitPaths } from "@statewalker/vcs-utils/encoding";

import type { CommandTrees } from "../git-command.js";

/** The prefix prepended to the commit subject line to mark a conflicted commit. */
export const CONFLICT_MESSAGE_PREFIX = "[conflict] ";

/** The git trailer token that identifies GitButler-managed conflicted commits. */
export const CONFLICT_TRAILER_TOKEN = "GitButler-Conflict";

/**
 * The full multi-line trailer appended to conflicted commit messages, as conflict.rs's
 * `CONFLICT_TRAILER` (continuation lines indented by three spaces).
 */
export const CONFLICT_TRAILER = [
  "GitButler-Conflict: This is a GitButler-managed conflicted commit. Files are auto-resolved",
  '   using the "ours" side. The commit tree contains additional directories:',
  "     .conflict-side-0  \u2014 our tree",
  "     .conflict-side-1  \u2014 their tree",
  "     .conflict-base-0  \u2014 the merge base tree",
  "     .auto-resolution  \u2014 the auto-resolved tree",
  "     .conflict-files   \u2014 metadata about conflicted files",
  "   To manually resolve, check out this commit, remove the directories",
  "   listed above, resolve the conflicts, and amend the commit.",
].join("\n");

/** The commit header holding the number of conflicted paths (`HEADERS_CONFLICTED_FIELD`). */
export const HEADERS_CONFLICTED_FIELD = "gitbutler-conflicted";

/** The names of the synthetic entries of a conflicted tree (`TreeKind::as_tree_entry_name`). */
export const CONFLICT_TREE_ENTRIES = {
  ours: ".conflict-side-0",
  theirs: ".conflict-side-1",
  base: ".conflict-base-0",
  autoResolution: ".auto-resolution",
  conflictFiles: ".conflict-files",
} as const;

/** One of the trees a conflicted commit keeps (`TreeKind`, without the metadata blob). */
export type ConflictTreeKind = "ours" | "theirs" | "base" | "autoResolution";

/** What a conflicted commit records as conflicted (`ConflictEntries`, serde camelCase). */
export interface ConflictEntries {
  /** The paths with a base (stage 1) entry */
  ancestorEntries: string[];
  /** The paths with an "ours" (stage 2) entry */
  ourEntries: string[];
  /** The paths with a "theirs" (stage 3) entry */
  theirEntries: string[];
}

/** The conflicted paths of `entries`, each once, in git's path order. */
export function conflictedPaths(entries: ConflictEntries): string[] {
  const set = new Set([...entries.ancestorEntries, ...entries.ourEntries, ...entries.theirEntries]);
  return [...set].sort(compareGitPaths);
}

// ---------------------------------------------------------------------------------------------
// messages (conflict.rs), over binary strings (one character per byte): the `B`-suffixed
// functions; the exported plain ones take and give text
// ---------------------------------------------------------------------------------------------

const PREFIX_B = CONFLICT_MESSAGE_PREFIX;
const TRAILER_B = toBinary(CONFLICT_TRAILER);

/**
 * `add_conflict_markers`: `[conflict] ` before the subject and the trailer after any other
 * trailers. One trailing newline is trimmed first; a message that already has the trailer is
 * returned unchanged.
 */
export function addConflictMarkers(message: string): string {
  return fromBinary(addConflictMarkersB(toBinary(message)));
}

/**
 * `strip_conflict_markers`: the message without the prefix and the trailer (and its
 * continuation lines); unchanged when it carries no trailer. Trailing newlines are dropped.
 */
export function stripConflictMarkers(message: string): string {
  return fromBinary(stripConflictMarkersB(toBinary(message)));
}

/** `message_is_conflicted`: whether the message has a `GitButler-Conflict:` trailer. */
export function messageIsConflicted(message: string): boolean {
  return messageIsConflictedB(toBinary(message));
}

/** @internal `add_conflict_markers` over a binary string. */
export function addConflictMarkersB(message: string): string {
  if (messageIsConflictedB(message)) return message;
  const trimmed = stripSingleTrailingNewline(message);
  const clean = trimmed.startsWith(PREFIX_B) ? trimmed.slice(PREFIX_B.length) : trimmed;
  const le = lineEndingFor(message);
  const body = messageBody(clean);
  const hasTrailerBlock = body !== undefined && trailersOf(body.text).length > 0;
  let out = PREFIX_B + clean + le;
  if (!hasTrailerBlock) out += le;
  out += withLineEndings(TRAILER_B, le) + le;
  return out;
}

/** @internal `strip_conflict_markers` over a binary string. */
export function stripConflictMarkersB(message: string): string {
  const le = lineEndingFor(message);
  const withoutPrefix = message.startsWith(PREFIX_B) ? message.slice(PREFIX_B.length) : message;
  const trailerBytes = withLineEndings(TRAILER_B, le) + le;
  const body = messageBody(withoutPrefix);
  let trailerStart: number | undefined;
  if (body !== undefined) {
    const trailer = trailersOf(body.text).find((t) => sameToken(t.token));
    if (trailer) trailerStart = body.offset + trailer.offset;
  }
  if (trailerStart !== undefined) {
    if (withoutPrefix.startsWith(trailerBytes, trailerStart)) {
      const before = withoutPrefix.slice(0, trailerStart);
      const after = withoutPrefix.slice(trailerStart + trailerBytes.length);
      return trimTrailingLineEndings(before + after);
    }
    return trimTrailingLineEndings(withoutPrefix.slice(0, trailerStart));
  }
  const at = withoutPrefix.indexOf(trailerBytes);
  if (at < 0) return message;
  const before = trimTrailingLineEndings(withoutPrefix.slice(0, at));
  return before + withoutPrefix.slice(at + trailerBytes.length);
}

/** @internal `message_is_conflicted` over a binary string. */
export function messageIsConflictedB(message: string): boolean {
  const body = messageBody(message);
  if (body === undefined) return false;
  return trailersOf(body.text).some((t) => sameToken(t.token));
}

const sameToken = (token: string) => token.toLowerCase() === CONFLICT_TRAILER_TOKEN.toLowerCase();

function lineEndingFor(message: string): string {
  return message.includes("\r\n") ? "\r\n" : "\n";
}

function stripSingleTrailingNewline(text: string): string {
  if (text.endsWith("\r\n")) return text.slice(0, -2);
  if (text.endsWith("\n")) return text.slice(0, -1);
  return text;
}

function trimTrailingLineEndings(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === "\n" || text[end - 1] === "\r")) end--;
  return text.slice(0, end);
}

function withLineEndings(text: string, le: string): string {
  return le === "\n" ? text : text.split("\n").join(le);
}

/**
 * gix's `MessageRef::from_bytes`: the body after the title (which ends at the first empty
 * line), with its offset in the message; none for a message of one paragraph.
 */
function messageBody(message: string): { text: string; offset: number } | undefined {
  const m = /\r?\n\r?\n/.exec(message);
  if (!m) return undefined;
  let at = m.index + m[0].length;
  while (message.startsWith("\n", at) || message.startsWith("\r\n", at)) {
    at += message[at] === "\r" ? 2 : 1;
  }
  if (at >= message.length) return undefined;
  return { text: message.slice(at), offset: at };
}

/**
 * gix's `BodyRef::trailers`: the `token: value` lines (with indented continuation lines) of
 * the body's last paragraph, trailing blank lines ignored, up to the first line that is
 * neither; offsets are the tokens' within the body.
 */
function trailersOf(body: string): { token: string; offset: number }[] {
  const end = trimTrailingLineEndings(body).length;
  const text = body.slice(0, end);
  const m = /(?:\r?\n){2,}(?![\s\S]*(?:\r?\n){2})/.exec(text);
  let at = m ? m.index + m[0].length : 0;
  const out: { token: string; offset: number }[] = [];
  while (at < text.length) {
    let lineEnd = text.indexOf("\n", at);
    if (lineEnd < 0) lineEnd = text.length;
    const line = text.slice(at, lineEnd).replace(/\r$/, "");
    if (/^[ \t]/.test(line)) {
      if (out.length === 0) break;
    } else {
      const t = /^([A-Za-z0-9][A-Za-z0-9_-]*):(?:[ \t]|$)/.exec(line);
      if (!t) break;
      out.push({ token: t[1] as string, offset: at });
    }
    at = lineEnd + 1;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// commit headers
// ---------------------------------------------------------------------------------------------

/**
 * The `gitbutler-conflicted` header's value in a raw commit header (binary string, the part
 * before the blank line), or undefined.
 */
export function conflictedHeaderOf(header: string): number | undefined {
  for (const line of header.split("\n")) {
    if (line.startsWith(`${HEADERS_CONFLICTED_FIELD} `)) {
      const value = Number.parseInt(line.slice(HEADERS_CONFLICTED_FIELD.length + 1), 10);
      return Number.isNaN(value) ? undefined : value;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// `.conflict-files` (TOML, as the `toml` crate's `to_string` writes `ConflictEntries`)
// ---------------------------------------------------------------------------------------------

/** `toml::to_string(&ConflictEntries)`: one inline array per field, in field order. */
export function encodeConflictEntries(entries: ConflictEntries): string {
  const array = (paths: string[]) => `[${paths.map(tomlString).join(", ")}]`;
  return (
    `ancestorEntries = ${array(entries.ancestorEntries)}\n` +
    `ourEntries = ${array(entries.ourEntries)}\n` +
    `theirEntries = ${array(entries.theirEntries)}\n`
  );
}

/** toml_edit's string repr: a literal string where it avoids escapes, else a basic one. */
function tomlString(value: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: TOML's control characters
  const control = /[\u0000-\u001f\u007f]/;
  if (/["\\]/.test(value) && !value.includes("'") && !control.test(value)) return `'${value}'`;
  let out = '"';
  for (const ch of value) {
    const code = ch.codePointAt(0) as number;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return `${out}"`;
}

/** Thrown for a `.conflict-files` blob that is not the TOML of `ConflictEntries`. */
export class ConflictEntriesParseError extends Error {
  constructor(message: string) {
    super(`malformed .conflict-files: ${message}`);
    this.name = "ConflictEntriesParseError";
  }
}

/**
 * The `ConflictEntries` a `.conflict-files` blob holds: the TOML subset serde reads it from
 * (`key = [strings]`, arrays over several lines, basic and literal strings, comments);
 * missing keys are empty lists.
 */
export function parseConflictEntries(text: string): ConflictEntries {
  const out: ConflictEntries = { ancestorEntries: [], ourEntries: [], theirEntries: [] };
  let at = 0;
  const fail = (what: string): never => {
    throw new ConflictEntriesParseError(`${what} at offset ${at}`);
  };
  const skipSpace = (newlines: boolean) => {
    for (;;) {
      const ch = text[at];
      if (ch === " " || ch === "\t" || (newlines && (ch === "\n" || ch === "\r"))) at++;
      else if (ch === "#") {
        while (at < text.length && text[at] !== "\n") at++;
      } else break;
    }
  };
  const readString = (): string => {
    const quote = text[at];
    at++;
    let value = "";
    if (quote === "'") {
      const end = text.indexOf("'", at);
      if (end < 0) fail("unterminated string");
      value = text.slice(at, end);
      at = end + 1;
      return value;
    }
    for (;;) {
      const ch = text[at];
      if (ch === undefined || ch === "\n") fail("unterminated string");
      at++;
      if (ch === '"') return value;
      if (ch !== "\\") {
        value += ch;
        continue;
      }
      const e = text[at++];
      const simple: Record<string, string> = {
        '"': '"',
        "\\": "\\",
        n: "\n",
        t: "\t",
        r: "\r",
        b: "\b",
        f: "\f",
      };
      if (e !== undefined && e in simple) value += simple[e];
      else if (e === "u" || e === "U") {
        const len = e === "u" ? 4 : 8;
        const hex = text.slice(at, at + len);
        if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== len) fail("bad escape");
        value += String.fromCodePoint(Number.parseInt(hex, 16));
        at += len;
      } else fail("bad escape");
    }
  };
  for (;;) {
    skipSpace(true);
    if (at >= text.length) break;
    const key = /^[A-Za-z0-9_-]+/.exec(text.slice(at))?.[0] ?? fail("expected a key");
    at += key.length;
    skipSpace(false);
    if (text[at] !== "=") fail("expected '='");
    at++;
    skipSpace(false);
    if (text[at] !== "[") fail("expected an array");
    at++;
    const values: string[] = [];
    for (;;) {
      skipSpace(true);
      if (text[at] === "]") {
        at++;
        break;
      }
      if (text[at] !== '"' && text[at] !== "'") fail("expected a string");
      values.push(readString());
      skipSpace(true);
      if (text[at] === ",") at++;
      else if (text[at] !== "]") fail("expected ',' or ']'");
    }
    if (key === "ancestorEntries" || key === "ourEntries" || key === "theirEntries") {
      out[key] = values;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// trees
// ---------------------------------------------------------------------------------------------

/** The trees and paths a conflicted tree records. */
export interface ConflictedTreeParts {
  /** The auto-resolved tree, which is also the commit tree's visible content */
  autoResolution: ObjectId;
  /** `.conflict-base-0` */
  base: ObjectId;
  /** `.conflict-side-0` */
  ours: ObjectId;
  /** `.conflict-side-1` */
  theirs: ObjectId;
  /** `.conflict-files` */
  entries: ConflictEntries;
}

/**
 * `write_conflicted_tree`: the auto-resolved tree's entries plus the three conflict trees,
 * `.auto-resolution` and the `.conflict-files` blob (replacing top-level entries of those
 * names).
 */
export async function writeConflictedTree(
  trees: CommandTrees,
  blobs: { store(content: Iterable<Uint8Array>): Promise<ObjectId> },
  parts: ConflictedTreeParts,
): Promise<ObjectId> {
  const meta = new Set<string>(Object.values(CONFLICT_TREE_ENTRIES));
  const list: { name: string; mode: number; id: ObjectId }[] = [];
  for await (const entry of trees.loadTree(parts.autoResolution)) {
    if (!meta.has(entry.name)) list.push({ name: entry.name, mode: entry.mode, id: entry.id });
  }
  const files = await blobs.store([new TextEncoder().encode(encodeConflictEntries(parts.entries))]);
  list.push(
    { name: CONFLICT_TREE_ENTRIES.base, mode: FileMode.TREE, id: parts.base },
    { name: CONFLICT_TREE_ENTRIES.ours, mode: FileMode.TREE, id: parts.ours },
    { name: CONFLICT_TREE_ENTRIES.theirs, mode: FileMode.TREE, id: parts.theirs },
    { name: CONFLICT_TREE_ENTRIES.autoResolution, mode: FileMode.TREE, id: parts.autoResolution },
    { name: CONFLICT_TREE_ENTRIES.conflictFiles, mode: FileMode.REGULAR_FILE, id: files },
  );
  return trees.storeTree(list);
}

/** Whether a tree holds one of the synthetic entries (`Commit::is_conflicted`'s tree check). */
export async function treeHasConflictEntries(
  trees: CommandTrees,
  tree: ObjectId,
): Promise<boolean> {
  for await (const entry of trees.loadTree(tree)) {
    if (
      entry.name === CONFLICT_TREE_ENTRIES.autoResolution ||
      entry.name.startsWith(".conflict-")
    ) {
      return true;
    }
  }
  return false;
}

/** The ids of a conflicted tree's synthetic entries, by name. */
export async function conflictTreeEntries(
  trees: CommandTrees,
  tree: ObjectId,
): Promise<Map<string, ObjectId>> {
  const out = new Map<string, ObjectId>();
  for await (const entry of trees.loadTree(tree)) {
    if (entry.name.startsWith(".")) out.set(entry.name, entry.id);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// binary strings
// ---------------------------------------------------------------------------------------------

/** Text as a binary string of its UTF-8 bytes. */
export function toBinary(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let out = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return out;
}

/** A binary string of UTF-8 bytes as text. */
export function fromBinary(binary: string): string {
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i) & 0xff;
  return new TextDecoder().decode(bytes);
}

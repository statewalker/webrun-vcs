/**
 * `git log`'s output: the commits of a walk printed as git prints them (log-tree.c's
 * log_tree_commit and show_log, pretty.c's pretty_print_commit), with the history graph
 * (graph.c, see {@link LogGraph}) and each commit's diff.
 *
 * @example
 * ```typescript
 * const text = await git.log().setMaxCount(3).callText({ pretty: "oneline", graph: true });
 * // "* 1a2b3c4 Merge branch 'topic'\n|\\  \n| * 5d6e7f8 Topic work\n..."
 * const patch = await git.log().addPath("src").callText({ patch: true, stat: true });
 * ```
 *
 * The options are `git log`'s: `pretty` takes what `--pretty=`/`--format=` take (`medium`,
 * `short`, `full`, `fuller`, `reference`, `email`, `mboxrd`, `raw`, `oneline`, a
 * `pretty.<name>` alias, `format:<fmt>`, `tformat:<fmt>`, or a format with a `%`), `date`
 * what `--date=` takes, and so on; unset, the configuration's defaults apply (`format.pretty`,
 * `log.date`, `log.abbrevCommit`, `log.decorate`, `log.showRoot`, `log.mailmap`,
 * `log.follow`, `log.graphIndent`, `log.excludeDecoration`, `notes.displayRef`...). Colors
 * are written as `git log --color=always` writes them when the diff options or `color.ui` /
 * `color.diff` ask for `always` (`auto` is git without a terminal: none), the graph's columns
 * in `log.graphColors` (graph.c's `column_colors_ansi` by default).
 *
 * A commit with an `encoding` header is shown in UTF-8 (git's default `i18n.logOutputEncoding`);
 * another output encoding is not supported. One quirk of git is not reproduced: where its C
 * code takes a user format's output as a NUL-terminated string under `--graph`, a `%x00`
 * can cut what git prints; the whole text is printed here. Combined diffs (`-c`, `--cc`)
 * compare each path with the same path in every parent: git's per-parent rename detection
 * there (find_paths_generic under `diff.renames`, which pairs a merge's path with the file a
 * parent has it under) is not reproduced, but for the one path `--follow` follows.
 *
 * @module
 */

import {
  type Commit,
  type ObjectId,
  type PersonIdent,
  parsePersonIdent,
} from "@statewalker/vcs-core";
import { decodeGitPath, encodeGitPath, gitCharWidth } from "@statewalker/vcs-utils/encoding";

import { InvalidArgumentError } from "../errors/index.js";
import type { DiffColors } from "../results/diff-color.js";
import { ChangeType } from "../results/diff-entry.js";
import { insertLinePrefix } from "../results/line-prefix-sink.js";
import { type DateMode, DEFAULT_DATE_MODE, parseDateMode, showDate } from "./date-format.js";
import { type DiffOutputFormat, type DiffTextOptions, hasPickaxe } from "./diff-command.js";
import { LogGraph } from "./log-graph.js";
import type { Mailmap } from "./mailmap.js";
import { parsePathspecItem } from "./pathspec.js";
import {
  type DecorationPalette,
  formatCommitPretty,
  formatRefDecorations,
  type PrettyCommit,
  PrettyFormatError,
  type RefDecorations,
  wrapText,
} from "./pretty-format.js";
import type { SignatureCheck } from "./signature-check.js";
import { appendSignoff, type TrailerConfig } from "./trailers.js";

/** How `git log` treats merges in its diffs (`--diff-merges=<mode>`, `-m`, `-c`, `--cc`). */
export type LogDiffMerges =
  | "off"
  | "first-parent"
  | "separate"
  | "combined"
  | "dense-combined"
  | "remerge";

/** What `git log` prints of each commit (its command-line options). */
export interface LogOutputOptions {
  /** `--pretty=<format>` / `--format=<format>` (default `format.pretty`, else `medium`) */
  pretty?: string;
  /** `--oneline`: `--pretty=oneline --abbrev-commit` */
  oneline?: boolean;
  /** `--abbrev-commit` / `--no-abbrev-commit` (default `log.abbrevCommit`, false) */
  abbrevCommit?: boolean;
  /**
   * `--parents`: each commit's parents after its id in the header, rewritten past the commits
   * a path-limited walk leaves out (as `%P` and the graph see them)
   */
  parents?: boolean;
  /**
   * `--abbrev=<n>` (default `core.abbrev`, automatic): at least n digits (4 to 40, as git
   * clamps it), in the commits' ids and in the diffs' `index` lines (combined diffs keep the
   * default length, as git's do)
   */
  abbrev?: number;
  /** `--no-abbrev`: full ids everywhere */
  noAbbrev?: boolean;
  /** `--date=<mode>` (default `log.date`, else `default`) */
  date?: string;
  /**
   * `--decorate[=short|full|auto|no]` / `--no-decorate` (default `log.decorate`, else none,
   * as without a terminal); `true` is `short`
   */
  decorate?: boolean | "short" | "full" | "auto" | "no";
  /** `--decorate-refs=<pattern>` */
  decorateRefs?: string[];
  /** `--decorate-refs-exclude=<pattern>` */
  decorateRefsExclude?: string[];
  /** `--clear-decorations` */
  clearDecorations?: boolean;
  /** `--graph` */
  graph?: boolean;
  /** `--graph-indent` / `--no-graph-indent` (git 2.5x; default `log.graphIndent`, true) */
  graphIndent?: boolean;
  /** `--graph-lane-limit=<n>` (git 2.5x) */
  graphLaneLimit?: number;
  /** `--topo-order` (`--graph` implies it) */
  topoOrder?: boolean;
  /** `--reverse` */
  reverse?: boolean;
  /** `--date-order` */
  dateOrder?: boolean;
  /** `--author-date-order` */
  authorDateOrder?: boolean;
  /**
   * `--boundary`: the excluded parents of the commits shown too, marked `-` (`commit - <id>`,
   * `- <id> <subject>` with `--oneline`, `%m`)
   */
  boundary?: boolean;
  /**
   * `--source`: after each commit's id, a tab and the name it was reached from (a `%S` in
   * the format asks for the names too)
   */
  source?: boolean;
  /** `-p` / `--patch` */
  patch?: boolean;
  /** `-s` / `--no-patch`: no diff output, whatever else asks for it */
  noPatch?: boolean;
  /** `--stat` */
  stat?: boolean;
  /** `--shortstat` */
  shortstat?: boolean;
  /**
   * `--summary`: the files created and deleted, renamed and copied (with their similarity),
   * and the mode changes (diff.c's diff_summary)
   */
  summary?: boolean;
  /** `--numstat` */
  numstat?: boolean;
  /**
   * `--raw`: each pair as `:<modes> <ids> <status>\t<path>` (ids abbreviated, as `git log`
   * prints them, unless the diff options' `rawFullIds`); a merge's combined diff as
   * `::<modes> <ids> <statuses>\t<path>`
   */
  raw?: boolean;
  /**
   * `git diff-tree`'s log_tree_commit: a commit whose diff is empty is not shown
   * (`always_show_header` off), and without `pretty` the header is the commit's id alone,
   * ended by the diff's line termination (`verbose_header` off), with no blank line before
   * the diff
   *
   * @internal
   */
  diffTree?: boolean;
  /** `git diff-tree --no-commit-id`: no header before a commit's diff */
  noCommitId?: boolean;
  /** `--name-only` */
  nameOnly?: boolean;
  /** `--name-status` */
  nameStatus?: boolean;
  /**
   * `--check`: each commit's whitespace errors and leftover conflict markers, in place of
   * the other formats; the log's exit status is then 2 when any were found
   */
  check?: boolean;
  /** `-m`: merges' diffs against each parent (`log.diffMerges`, default `separate`) */
  m?: boolean;
  /** `-c`: combined diffs of merges (implies `-p`) */
  c?: boolean;
  /** `--cc`: dense combined diffs of merges (implies `-p`) */
  cc?: boolean;
  /** `--diff-merges=<mode>` */
  diffMerges?: LogDiffMerges;
  /**
   * `--remerge-diff`: each two-parent merge shown as the diff from merge-ort's automatic
   * result of its parents (conflict markers included, merged in memory) to the merge, with
   * the merge's conflicts as `remerge CONFLICT` headers (implies `-p`)
   */
  remergeDiff?: boolean;
  /**
   * `--full-diff`: a path-limited log shows the commits' whole diffs (against their parents
   * before `--graph` rewrote them)
   */
  fullDiff?: boolean;
  /**
   * `--follow`: follow the one path given across renames and copies (default `log.follow`,
   * which needs exactly one plain path; `--follow` throws git's error otherwise)
   */
  follow?: boolean;
  /** `--root` / `log.showRoot` (default true): a root commit's diff against the empty tree */
  showRoot?: boolean;
  /**
   * `--notes` / `--no-notes` (default: notes shown unless a format is given, or the format
   * has `%N`)
   */
  notes?: boolean;
  /**
   * `--notes=<ref>` (each one): the notes of these refs shown (`x` is `refs/notes/x`, globs
   * expanded); without `notes: true` (`--notes`) only these, not the default notes ref
   */
  notesRefs?: string[];
  /** `--use-mailmap` / `--no-mailmap` (default `log.mailmap`, true) */
  mailmap?: boolean;
  /** Options of the diff text (context, algorithm, `--stat=<width>`...) */
  diff?: DiffTextOptions;
  /** Now, in seconds, for relative and human dates (git's GIT_TEST_DATE_NOW) */
  now?: number;
  /** The local zone's offset east of UTC in minutes at a time (default the host's) */
  localTzOffset?: (time: number) => number;
  /** The local zone's name at a time, for `%Z` of `format-local:` (default `Intl`'s) */
  localTzName?: (time: number) => string;
  /** `git format-patch`'s mail settings (with the `email` or `mboxrd` format) */
  mail?: LogMailOptions;
  /**
   * `--show-signature` / `--no-show-signature` (default `log.showSignature`, false; never for
   * `format-patch`, whose `mail` settings are given): each signed commit's check, then each
   * `mergetag`'s, after the commit's header
   */
  showSignature?: boolean;
  /**
   * pretty.c's `pretty_print_commit` alone, as `git format-rev` prints a commit: no
   * `commit <id>` (or mail `From <id>`) header line, no separator between commits, no notes,
   * and tabs not expanded (format-rev's pretty context is zeroed: `expand_tabs_in_log` 0)
   */
  prettyOnly?: boolean;
}

/** What `git format-patch` adds to the `email` format (log-tree.c, pretty.c). */
export interface LogMailOptions {
  /** The subject's start (`fmt_output_email_subject`), e.g. `Subject: [PATCH 1/3] ` */
  subject?: (id: ObjectId) => string;
  /** `Message-ID`, `In-Reply-To` and `References` lines after the `From <id>` line */
  threadHeaders?: (id: ObjectId) => string;
  /** Headers after the subject (`format.headers`, `To:`, `Cc:`), each with its LF */
  afterSubject?: string;
  /** `--zero-commit`: an all-zero id on the `From` line */
  zeroCommit?: boolean;
  /** `-k`: the subject kept as it is (its lines not joined) */
  preserveSubject?: boolean;
  /** `--signoff`: this `Signed-off-by: ...` line (with LF) appended, unless already there */
  signoff?: string;
  /** The `trailer.*` settings the sign-off is added with (see `trailerConfigOf`) */
  trailerConfig?: TrailerConfig;
  /**
   * A multipart mail (`--attach`, `--inline`): `afterSubject` carries the MIME headers, and
   * no 8bit `Content-Type` header is added (log-tree.c's need_8bit_cte of -1)
   */
  multipart?: boolean;
  /** `--from=<ident>`: the `From:` header's ident (the author moves to an in-body From) */
  from?: { name: string; email: string };
  /** `--force-in-body-from` */
  forceInBodyFrom?: boolean;
  /** `format.encodeEmailHeaders` (default true): RFC 2047 for non-ASCII subjects and names */
  encodeHeaders?: boolean;
  /**
   * The mail's character set (`i18n.logOutputEncoding`, else `i18n.commitEncoding`, else
   * UTF-8): the commit converted to it (kept as stored when it is in it already), named in
   * `Content-Type` and the RFC 2047 words. Conversions are to UTF-8 and ISO-8859-1 only; a
   * commit that cannot be converted is shown as stored, as git shows it when iconv fails.
   */
  outputEncoding?: string;
  /**
   * Blocks shown after the message as commentary (git before 2.46 writes format-patch's
   * `Interdiff:` and `Range-diff:` there): each after `---` (the first) or an empty line,
   * its title line included
   */
  commentary?: Uint8Array[];
}

/** A commit the walk shows, with the parents it is shown with (rewritten under `--graph`). */
export interface LogOutputEntry {
  id: ObjectId;
  commit: Commit;
  parents: ObjectId[];
  /** The parents before `--graph` rewrote them (git's saved parents, for `--full-diff`) */
  savedParents?: ObjectId[];
  /** The reflog entry a reflog walk (`git log -g <ref>`) shows this commit for */
  reflog?: LogReflogEntry;
  /** A boundary commit (`--boundary`), marked `-` */
  boundary?: boolean;
  /** On the left side of a symmetric difference (`<` under `--left-right` and in `%m`) */
  left?: boolean;
  /** `--cherry-mark`: the other side has its change (`=`) */
  patchSame?: boolean;
  /** The name the commit was reached from (`--source`, `%S`) */
  source?: string;
}

/** A reflog entry of a reflog walk (reflog-walk.c's `reflog_info`). */
export interface LogReflogEntry {
  /** The ref as given (`refs/stash`, `HEAD`) */
  ref: string;
  /** Its position, newest first (`<ref>@{n}`) */
  index: number;
  /** The entry's message, without its line end */
  message: string;
  /** Who made the change, and when */
  who: PersonIdent;
  /** The ref shortened (shorten_unambiguous_ref), for `%gd`; a prefix-stripped `ref` without */
  shortRef?: string;
  /**
   * The selector the walk was given the ref with: `@{<n>}` shows indexes, `@{<date>}` dates,
   * neither (undefined) indexes unless `--date` is given
   */
  selector?: "index" | "date";
}

/** shorten_unambiguous_ref of a reflog's ref, for `%gd` */
function shortRefName(ref: string): string {
  for (const prefix of ["refs/heads/", "refs/tags/", "refs/remotes/", "refs/"]) {
    if (ref.startsWith(prefix)) return ref.slice(prefix.length);
  }
  return ref;
}

/** What the printer reads of the repository (see `LogCommand.callBytes`). */
export interface LogOutputHost {
  /** A configuration value (the last), undefined when unset */
  config(key: string): string | undefined;
  /** Every value of a configuration key */
  configAll(key: string): string[];
  /** The names configured under `<section>.` (for `pretty.<name>`) */
  configNames(section: string): string[];
  /** An id abbreviated to at least `minLength` digits (default: automatic, `core.abbrev`) */
  abbreviate(id: ObjectId, minLength?: number): Promise<string>;
  /** The commit as stored, decoded as paths decode (header and message) */
  rawCommit(id: ObjectId): Promise<string | undefined>;
  /** The decorations shown (loaded when asked for) */
  decorations(options: {
    decorate: "short" | "full";
    decorateRefs?: string[];
    decorateRefsExclude?: string[];
    clearDecorations?: boolean;
  }): Promise<RefDecorations>;
  /** The notes of a commit in each display notes ref: the ref and the note's text */
  notes(id: ObjectId): Promise<{ ref: string; text: string }[]>;
  /** The mailmap */
  mailmap(): Promise<Mailmap>;
  /** The `%G` check of a commit (`check_commit_signature`), made once per commit */
  signature?(id: ObjectId): Promise<SignatureCheck>;
  /**
   * `--show-signature`'s lines of a commit (log-tree.c's `show_signature` and
   * `show_mergetag`): each block of text with whether its check failed
   */
  signatureLines?(entry: LogOutputEntry): Promise<{ failed: boolean; text: string }[]>;
  /**
   * The diff of a commit against a parent (the empty tree for none): undefined bytes when
   * nothing differs; `follow` the path followed, `followPath` the path to follow in the
   * parent, `followChange` set when it was found as a rename or a copy
   */
  diff(
    entry: LogOutputEntry,
    parent: ObjectId | undefined,
    formats: DiffOutputFormat[],
    options: {
      statWidth?: number;
      follow?: string;
      fullDiff?: boolean;
      abbrev?: number;
      /**
       * diff.c's `diff_line_prefix` (the graph's padding) is inserted by the log: a host
       * may say where with `prefixPoints` (git's word diff leaves it out of most lines);
       * without them the log prefixes every line
       */
      linePrefix?: boolean;
    },
  ): Promise<{
    bytes?: Uint8Array;
    followPath?: string;
    followChange?: ChangeType.RENAME | ChangeType.COPY;
    /** The offsets in `bytes` where the line prefix goes, ascending */
    prefixPoints?: readonly number[];
  }>;
  /**
   * The combined diff of a merge (`-c`, `--cc`): the paths that differ from every parent,
   * `names` as `--name-only` / `--name-status` list them (undefined for neither), `patch`
   * the combined patch (when asked); `follow` the one path `--follow` limits it to
   */
  /**
   * `--remerge-diff`'s diff of a two-parent merge: from merge-ort's in-memory re-merge of
   * `parents` to the merge, with the re-merge's `remerge CONFLICT` headers; nothing it
   * stores reaches the repository
   */
  remergeDiff?(
    entry: LogOutputEntry,
    parents: [ObjectId, ObjectId],
    formats: DiffOutputFormat[],
    options: {
      statWidth?: number;
      follow?: string;
      fullDiff?: boolean;
      abbrev?: number;
      /** As {@link LogOutputHost.diff}'s */
      linePrefix?: boolean;
      /** The commits the log has processed before this one (git 2.43 freed their parents) */
      processed?: ReadonlySet<ObjectId>;
    },
  ): Promise<{ bytes?: Uint8Array; followPath?: string; prefixPoints?: readonly number[] }>;
  combinedDiff(
    entry: LogOutputEntry,
    options: {
      dense: boolean;
      names?: "name-only" | "name-status" | "raw";
      patch: boolean;
      follow?: string;
      /** With `follow`: the path each parent has it under (a rename or copy found) */
      parentPaths?: string[];
      /** With `parentPaths`: `R` or `C` for a parent whose path was found as a rename or copy */
      parentStatus?: (string | undefined)[];
    },
  ): Promise<{ paths: number; names: Uint8Array; patch: Uint8Array }>;
  /**
   * `git log -L` (2.5x): the commit's pairs that touched the line ranges, through the diff
   * pipeline with each patch cut to the ranges (line_log_queue_pairs, log_tree_diff_flush)
   */
  lineLogDiff?(
    entry: LogOutputEntry,
    formats: DiffOutputFormat[],
    options: { abbrev?: number },
  ): Promise<{ bytes?: Uint8Array }>;
  /**
   * `git log -L` (2.43): line-log's own diff of the commit (dump_diff_hacky), each line after
   * `prefix`
   */
  lineLogHacky?(entry: LogOutputEntry, prefix: string, colors?: DiffColors): Promise<Uint8Array>;
}

type Fmt = "raw" | "medium" | "short" | "email" | "mboxrd" | "fuller" | "full" | "oneline" | "user";

interface CommitFormat {
  fmt: Fmt;
  user?: string;
  useTerminator: boolean;
  expandTabs: number;
  dateShort?: boolean;
}

const BUILTIN_FORMATS: { name: string; fmt: Fmt; terminator: boolean; tabs: number }[] = [
  { name: "raw", fmt: "raw", terminator: false, tabs: 0 },
  { name: "medium", fmt: "medium", terminator: false, tabs: 8 },
  { name: "short", fmt: "short", terminator: false, tabs: 0 },
  { name: "email", fmt: "email", terminator: false, tabs: 0 },
  { name: "mboxrd", fmt: "mboxrd", terminator: false, tabs: 0 },
  { name: "fuller", fmt: "fuller", terminator: false, tabs: 8 },
  { name: "full", fmt: "full", terminator: false, tabs: 8 },
  { name: "oneline", fmt: "oneline", terminator: true, tabs: 0 },
  { name: "reference", fmt: "user", terminator: true, tabs: 0 },
];

/** pretty.c's get_commit_format (with the `pretty.<name>` aliases of the configuration). */
function parseCommitFormat(arg: string | undefined, host: LogOutputHost): CommitFormat {
  if (arg === undefined) return { fmt: "medium", useTerminator: false, expandTabs: 8 };
  if (arg.startsWith("format:")) {
    return { fmt: "user", user: arg.slice(7), useTerminator: false, expandTabs: 0 };
  }
  if (arg === "" || arg.startsWith("tformat:") || arg.includes("%")) {
    const user = arg.startsWith("tformat:") ? arg.slice(8) : arg;
    return { fmt: "user", user, useTerminator: true, expandTabs: 0 };
  }
  // find_commit_format: the shortest name that starts with it, aliases followed
  const custom = host
    .configNames("pretty")
    .filter((name) => !BUILTIN_FORMATS.some((b) => b.name === name));
  const names = [...BUILTIN_FORMATS.map((b) => b.name), ...custom];
  let sought = arg;
  for (let depth = 0; depth <= names.length; depth++) {
    const lower = sought.toLowerCase();
    let found: string | undefined;
    for (const name of names) {
      if (!name.toLowerCase().startsWith(lower)) continue;
      if (found === undefined || found.length > name.length) found = name;
    }
    if (found === undefined) throw new PrettyFormatError(`fatal: invalid --pretty format: ${arg}`);
    const builtin = BUILTIN_FORMATS.find((b) => b.name === found);
    if (builtin) {
      if (builtin.name === "reference") {
        return {
          fmt: "user",
          user: "%C(auto)%h (%s, %ad)",
          useTerminator: true,
          expandTabs: 0,
          dateShort: true,
        };
      }
      return { fmt: builtin.fmt, useTerminator: builtin.terminator, expandTabs: builtin.tabs };
    }
    const value = host.config(`pretty.${found}`) ?? "";
    if (value.startsWith("format:")) {
      return { fmt: "user", user: value.slice(7), useTerminator: false, expandTabs: 0 };
    }
    if (value.startsWith("tformat:")) {
      return { fmt: "user", user: value.slice(8), useTerminator: true, expandTabs: 0 };
    }
    if (value.includes("%"))
      return { fmt: "user", user: value, useTerminator: true, expandTabs: 0 };
    sought = value;
  }
  throw new PrettyFormatError(
    `fatal: invalid --pretty format: '${arg}' references an alias which points to itself`,
  );
}

/** git_parse_maybe_bool */
function bool(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const v = value.trim().toLowerCase();
  if (v === "true" || v === "yes" || v === "on" || v === "1") return true;
  if (v === "false" || v === "no" || v === "off" || v === "0" || v === "") return false;
  if (/^-?\d+$/.test(v)) return Number(v) !== 0;
  return undefined;
}

/** log-tree.c's parse_decoration_style */
function decorationStyle(value: string | boolean | undefined): "short" | "full" | undefined {
  if (value === undefined) return undefined;
  if (value === true) return "short";
  if (value === false) return undefined;
  const b = bool(value);
  if (b !== undefined) return b ? "short" : undefined;
  if (value === "full") return "full";
  if (value === "short") return "short";
  // auto: decorated only on a terminal
  return undefined;
}

const isSpace = (c: string | undefined) => c === " " || c === "\t" || c === "\n" || c === "\r";

/** The text with git's isspace trimmed at the end (strbuf_rtrim). */
function rtrim(text: string): string {
  let end = text.length;
  while (end > 0 && isSpace(text[end - 1])) end--;
  return text.slice(0, end);
}

/** The lines of a message, each with its newline (get_one_line). */
function linesOf(msg: string): string[] {
  const out: string[] = [];
  let at = 0;
  while (at < msg.length) {
    const nl = msg.indexOf("\n", at);
    const next = nl < 0 ? msg.length : nl + 1;
    out.push(msg.slice(at, next));
    at = next;
  }
  return out;
}

/** pretty.c's skip_blank_lines over line arrays: the index of the first non-blank line */
function skipBlank(lines: string[], from: number): number {
  let i = from;
  while (i < lines.length && rtrim(lines[i] as string) === "") i++;
  return i;
}

/** pp_utf8_width: the columns of a text, -1 when it has a control or invalid character */
function utf8Width(text: string): number {
  let w = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i) as number;
    i += cp > 0xffff ? 2 : 1;
    if (cp >= 0xd800 && cp <= 0xdfff) return -1;
    const cw = gitCharWidth(cp);
    if (cw < 0) return -1;
    w += cw;
  }
  return w;
}

/** strbuf_add_tabexpand */
function tabExpand(line: string, tabWidth: number): string {
  let out = "";
  let rest = line;
  for (let tab = rest.indexOf("\t"); tab >= 0; tab = rest.indexOf("\t")) {
    const width = utf8Width(rest.slice(0, tab));
    if (width < 0) break;
    out += rest.slice(0, tab) + " ".repeat(tabWidth - (width % tabWidth));
    rest = rest.slice(tab + 1);
  }
  return out + rest;
}

/** The UTF-8 bytes of a string whose raw bytes are escaped as paths escape them */
const bytesOf = encodeGitPath;

const hasNonAscii = (text: string) => [...text].some((c) => c.charCodeAt(0) > 0x7f);

/** pretty.c's needs_rfc2047_encoding */
function needsRfc2047(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0x80 || c === 0x0a) return true;
    if (c === 0x3d && text[i + 1] === "?") return true;
  }
  return false;
}

const RFC822_SPECIALS = '()<>[]:;@,."\\';

/** pretty.c's last_line_length, in bytes */
function lastLineLength(sb: string): number {
  const nl = sb.lastIndexOf("\n");
  return bytesOf(sb.slice(nl + 1)).length;
}

/** pretty.c's add_rfc2047 */
function addRfc2047(sb: string, text: string, address: boolean, encoding = "UTF-8"): string {
  const max = 76;
  let lineLen = lastLineLength(sb);
  let out = `=?${encoding}?q?`;
  lineLen += encoding.length + 5;
  // mbs_chrlen: UTF-8 sequences are one character, any other encoding goes byte by byte
  const utf8 = isUtf8(encoding);
  const bytes = bytesOf(text);
  const special = (ch: number) => {
    if (ch >= 0x80 || ch < 0x20 || ch === 0x7f) return true;
    if (ch === 0x20 || ch === 0x09 || ch === 0x3d || ch === 0x3f || ch === 0x5f) return true;
    if (!address) return false;
    const c = String.fromCharCode(ch);
    return !(/[A-Za-z0-9]/.test(c) || "!*+-/".includes(c));
  };
  for (let i = 0; i < bytes.length; ) {
    const lead = bytes[i] as number;
    let len = 1;
    if (utf8 && lead >= 0xc0) {
      const want = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : 2;
      let ok = i + want <= bytes.length;
      for (let k = 1; ok && k < want; k++) ok = ((bytes[i + k] as number) & 0xc0) === 0x80;
      if (ok) len = want;
    }
    const isSpecial = len > 1 || special(lead);
    const encodedLen = isSpecial ? 3 * len : 1;
    if (lineLen + encodedLen + 2 > max) {
      out += `?=\n =?${encoding}?q?`;
      lineLen = encoding.length + 5 + 1;
    }
    for (let k = 0; k < len; k++) {
      const b = bytes[i + k] as number;
      out += isSpecial
        ? `=${b.toString(16).toUpperCase().padStart(2, "0")}`
        : String.fromCharCode(b);
    }
    lineLen += encodedLen;
    i += len;
  }
  return `${out}?=`;
}

/**
 * pp_email_subject's subject header: `start` (`Subject: [PATCH 1/2] `) and the title, in
 * RFC 2047 (unless `encodeHeaders` is false) or wrapped at 78 columns, with its LF.
 */
export function mailSubjectLine(
  start: string,
  title: string,
  options: { encodeHeaders?: boolean; encoding?: string } = {},
): string {
  if ((options.encodeHeaders ?? true) && needsRfc2047(title))
    return `${start}${addRfc2047(start, title, false, options.encoding ?? "UTF-8")}\n`;
  return `${start}${wrapText(title, -lastLineLength(start), 1, 78)}\n`;
}

/**
 * The `From:` header of the email format (pp_user_info): RFC 2047 (unless
 * `format.encodeEmailHeaders` is off) or quoted as needed.
 */
export function mailFromHeader(
  name: string,
  email: string,
  options: { encodeHeaders?: boolean; encoding?: string } = {},
): string {
  let max = 78;
  let out = "From: ";
  if ((options.encodeHeaders ?? true) && needsRfc2047(name)) {
    out += addRfc2047(out, name, true, options.encoding);
    max = 76;
  } else if ([...name].some((c) => RFC822_SPECIALS.includes(c))) {
    const quoted = `"${name.replace(/["\\]/g, (c) => `\\${c}`)}"`;
    out += wrapText(quoted, -6, 1, max);
  } else out += wrapText(name, -6, 1, max);
  if (max < lastLineLength(out) + 2 + bytesOf(email).length + 1) out += "\n";
  return `${out} <${email}>\n`;
}

/** The parts of a commit as git's pretty printer reads them. */
interface ParsedCommit {
  headerLines: string[];
  body: string;
}

function parseRaw(raw: string): ParsedCommit {
  const lines = linesOf(raw);
  const headerLines: string[] = [];
  let i = 0;
  for (; i < lines.length; i++) {
    const line = lines[i] as string;
    if (line === "\n") {
      i++;
      break;
    }
    headerLines.push(line);
  }
  return { headerLines, body: lines.slice(i).join("") };
}

/** utf8.c's is_encoding_utf8 */
const isUtf8 = (name: string) => /^utf-?8$/i.test(name);

/** The ISO-8859-1 names iconv knows (TextDecoder reads them as windows-1252). */
const LATIN1 = /^(iso[-_]?8859-1|iso8859-1|latin-?1|l1|iso-ir-100|cp819|ibm819|csisolatin1)$/i;

/** Bytes in a character set as text; undefined when it is unknown or the bytes are not in it */
function decodeCharset(bytes: Uint8Array, charset: string): string | undefined {
  if (LATIN1.test(charset)) {
    let out = "";
    for (const b of bytes) out += String.fromCharCode(b);
    return out;
  }
  try {
    return new TextDecoder(charset, { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** utf8.c's same_encoding */
const sameEncoding = (a: string, b: string) =>
  (isUtf8(a) && isUtf8(b)) || a.toLowerCase() === b.toLowerCase();

/**
 * pretty.c's repo_logmsg_reencode into the output encoding (UTF-8 by default: git's
 * `i18n.logOutputEncoding`, `i18n.commitEncoding` default): a commit with an `encoding`
 * header (UTF-8 without one) is converted from it, then the header dropped when the output
 * is UTF-8 (an `encoding UTF-8` header too) or naming the output encoding; one already in
 * the output encoding keeps its bytes. One whose bytes do not convert (or with a character
 * set this host cannot convert) is kept as it is, header and all, as git keeps it when
 * iconv fails. Undefined when nothing changes.
 */
function reencodeCommit(
  raw: string,
  parsed: ParsedCommit,
  outputEncoding = "UTF-8",
): string | undefined {
  const at = parsed.headerLines.findIndex((l) => l.startsWith("encoding "));
  const charset =
    at < 0 ? undefined : (parsed.headerLines[at] as string).slice(9).replace(/\n$/, "");
  const use = charset ?? "UTF-8";
  let text = raw;
  if (sameEncoding(use, outputEncoding)) {
    if (charset === undefined) return undefined;
  } else {
    const decoded = isUtf8(use)
      ? decodeCharset(encodeGitPath(raw), "UTF-8")
      : decodeCharset(encodeGitPath(raw), use);
    if (decoded === undefined) return undefined;
    if (isUtf8(outputEncoding)) text = decoded;
    else if (LATIN1.test(outputEncoding)) {
      const bytes = new Uint8Array(decoded.length);
      for (let i = 0; i < decoded.length; i++) {
        const c = decoded.charCodeAt(i);
        if (c > 0xff) return undefined;
        bytes[i] = c;
      }
      text = decodeGitPath(bytes);
    } else return undefined;
  }
  // replace_encoding_header: the first `encoding ` line of the header removed (UTF-8) or
  // naming the output encoding
  const lines = linesOf(text);
  const k = lines.findIndex((l, i) => l.startsWith("encoding ") && i < parsed.headerLines.length);
  if (k >= 0) {
    if (isUtf8(outputEncoding)) lines.splice(k, 1);
    else lines[k] = `encoding ${outputEncoding}\n`;
  }
  return lines.join("");
}

/**
 * pretty.c's repo_logmsg_reencode of a stored commit into `outputEncoding`, as `git commit`
 * reads one for `-C`, `--amend`, `--fixup` and `--squash` (`read_commit_message`,
 * `format_commit_message` with `get_commit_output_encoding()`): the message and the author
 * from the converted buffer; undefined when nothing changes (no `encoding` header in another
 * character set, or bytes that do not convert).
 */
export function reencodedCommitParts(
  raw: Uint8Array,
  outputEncoding: string,
): { message: string; author: PersonIdent | undefined } | undefined {
  const text = decodeGitPath(raw);
  const reencoded = reencodeCommit(text, parseRaw(text), outputEncoding);
  if (reencoded === undefined) return undefined;
  const parsed = parseRaw(reencoded);
  const author = parsed.headerLines.find((l) => l.startsWith("author "));
  return { message: parsed.body, author: author ? identOf(author) : undefined };
}

/** An `author`/`committer` header line's ident, read as git's `split_ident_line` reads it */
function identOf(line: string): PersonIdent | undefined {
  const space = line.indexOf(" ");
  if (space < 0) return undefined;
  return parsePersonIdent(line.slice(space + 1, line.endsWith("\n") ? -1 : undefined));
}

/** A commit's raw text synthesized from its fields (a store that keeps no raw bytes). */
function synthesizeRaw(commit: Commit): string {
  const ident = (p: PersonIdent) => `${p.name} <${p.email}> ${p.timestamp} ${p.tzOffset}`;
  let out = `tree ${commit.tree}\n`;
  for (const p of commit.parents) out += `parent ${p}\n`;
  out += `author ${ident(commit.author)}\ncommitter ${ident(commit.committer)}\n`;
  if (commit.encoding) out += `encoding ${commit.encoding}\n`;
  return `${out}\n${commit.message}`;
}

/** A sink of text and bytes. */
class Output {
  private readonly chunks: Uint8Array[] = [];
  private pendingText = "";

  text(s: string): void {
    this.pendingText += s;
  }

  bytes(b: Uint8Array): void {
    this.flush();
    this.chunks.push(b);
  }

  private flush(): void {
    if (this.pendingText) {
      this.chunks.push(bytesOf(this.pendingText));
      this.pendingText = "";
    }
  }

  result(): Uint8Array {
    this.flush();
    const size = this.chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(size);
    let at = 0;
    for (const c of this.chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  }
}

/**
 * Each line of `bytes` with `prefix` before it (diff_line_prefix); `bare` lines are left
 * without it (combine-diff.c prints its `mode` and `Binary files differ` lines with a plain
 * printf, without the prefix).
 */
function prefixLines(
  bytes: Uint8Array,
  prefix: string,
  bare?: (line: string) => boolean,
): Uint8Array {
  if (!prefix || bytes.length === 0) return bytes;
  const p = bytesOf(prefix);
  let lines = 0;
  for (let at = bytes.indexOf(0x0a); at >= 0; at = bytes.indexOf(0x0a, at + 1)) lines++;
  const out = new Uint8Array(bytes.length + (lines + 1) * p.length);
  let size = 0;
  let at = 0;
  while (at < bytes.length) {
    let end = bytes.indexOf(0x0a, at);
    end = end < 0 ? bytes.length : end + 1;
    const head = bare ? String.fromCharCode(...bytes.subarray(at, Math.min(end, at + 19))) : "";
    if (!bare?.(head)) {
      out.set(p, size);
      size += p.length;
    }
    out.set(bytes.subarray(at, end), size);
    size += end - at;
    at = end;
  }
  return out.subarray(0, size);
}

const combinedBare = (head: string) =>
  head.startsWith("mode ") || head.startsWith("Binary files differ");

/** The commit printer: git's rev_info output state over one walk. */
export class LogPrinter {
  private readonly out = new Output();
  private readonly format: CommitFormat;
  private readonly dateMode: DateMode;
  private readonly abbrevCommit: boolean;
  private readonly abbrevLength: number | undefined;
  private readonly formats: DiffOutputFormat[];
  /** git's `revs->diff`: every commit's diff is run (diff formats asked for, `-c`, `--follow`) */
  private readonly allNeedDiff: boolean;
  private readonly diffMerges: LogDiffMerges | undefined;
  private readonly mergesNeedDiff: boolean;
  /** git's `simplify_history` turned off (`-m`, `--diff-merges=separate`) */
  readonly fullHistory: boolean;
  private readonly showRoot: boolean;
  private readonly useMailmap: boolean;
  private readonly showNotes: boolean;
  private readonly showSignature: boolean;
  private readonly decorate: "short" | "full" | undefined;
  private readonly follow: boolean;
  private decorations?: RefDecorations;
  private mailmap?: Mailmap;
  private graph?: LogGraph;
  private shownOne = false;
  private missingNewline = false;
  private shownDashes = false;
  /** The path `--follow` follows in each commit still to come */
  private readonly followPaths = new Map<ObjectId, string>();
  private followPath: string | undefined;

  constructor(
    private readonly host: LogOutputHost,
    private readonly options: LogOutputOptions,
    private readonly walk: {
      interesting: (id: ObjectId) => boolean;
      firstParentOnly: boolean;
      paths: string[];
      /** `--left-right`: commits marked `<` or `>` */
      leftRight?: boolean;
      /** `--cherry-mark`: commits marked `=` or `+` */
      cherryMark?: boolean;
      /** The colors (`--color`, `color.ui`...), undefined for none */
      colors?: { diff: DiffColors; decorations: DecorationPalette; graph: readonly string[] };
      /** `-L`: the line-log of that git version prints each commit's diff */
      lineLog?: "2.43" | "2.56";
    },
  ) {
    const prettyGiven = options.pretty !== undefined || !!options.oneline;
    this.verboseHeader = !options.diffTree || prettyGiven;
    const pretty = options.oneline ? "oneline" : (options.pretty ?? host.config("format.pretty"));
    this.format = parseCommitFormat(pretty, host);
    if (options.prettyOnly) this.format = { ...this.format, expandTabs: 0 };
    const dateSpec = options.date ?? host.config("log.date");
    this.dateMode = dateSpec
      ? parseDateMode(dateSpec)
      : this.format.dateShort
        ? { type: "short", local: false }
        : DEFAULT_DATE_MODE;
    if (options.date === undefined && this.format.dateShort) {
      this.dateMode = { type: "short", local: false };
    }
    const raw = prettyGiven && this.format.fmt === "raw";
    this.abbrevCommit =
      options.abbrevCommit ??
      (options.oneline ? true : raw ? false : (bool(host.config("log.abbrevCommit")) ?? false));
    // --abbrev=<n> is clamped to 4..40 (an --abbrev=0 is 4)
    if (options.noAbbrev) this.abbrevLength = 40;
    else if (options.abbrev !== undefined) {
      this.abbrevLength = Math.min(40, Math.max(4, Math.trunc(options.abbrev)));
    }
    // decorations: a user format decorates only when it shows them
    let decorate =
      options.decorate !== undefined
        ? decorationStyle(options.decorate)
        : raw
          ? undefined
          : decorationStyle(host.config("log.decorate"));
    if (this.format.fmt === "user") {
      const wants = /%(d|D|\(decorate)/.test(this.format.user ?? "");
      decorate = wants ? (decorate ?? "short") : undefined;
    }
    this.decorate = decorate;
    // diffs
    const formats: DiffOutputFormat[] = [];
    if (options.raw) formats.push("raw");
    if (options.nameOnly) formats.push("name-only");
    else if (options.nameStatus) formats.push("name-status");
    else if (options.check) formats.push("check");
    if (options.numstat) formats.push("numstat");
    if (options.stat) formats.push("stat");
    if (options.shortstat) formats.push("shortstat");
    if (options.summary) formats.push("summary");
    if (options.patch) formats.push("patch");
    // revs->diff: decided from the formats asked for before the merges' default patch
    const userDiff = !options.noPatch && formats.length > 0;
    let diffMerges: LogDiffMerges | undefined = options.diffMerges;
    let mergesNeedDiff = diffMerges !== undefined && diffMerges !== "off";
    let implyPatch = false;
    // diff-merges.c's set_separate turns simplify_history off, and nothing turns it back on
    const configuredMerges = host.config("log.diffMerges");
    const mDefault = configuredMerges ? mergesMode(configuredMerges) : "separate";
    this.fullHistory =
      diffMerges === "separate" ||
      diffMerges === "first-parent" ||
      diffMerges === "remerge" ||
      !!options.remergeDiff ||
      (!!options.m &&
        (mDefault === "separate" || mDefault === "first-parent" || mDefault === "remerge"));
    if (options.remergeDiff) {
      diffMerges = "remerge";
      mergesNeedDiff = true;
      implyPatch = true;
    } else if (options.cc) {
      diffMerges = "dense-combined";
      mergesNeedDiff = true;
      implyPatch = true;
    } else if (options.c) {
      diffMerges = "combined";
      mergesNeedDiff = true;
      implyPatch = true;
    } else if (options.m && diffMerges === undefined) {
      diffMerges = mDefault;
      mergesNeedDiff = false;
    }
    // log_setup_revisions_tweak's diff_merges_default_to_first_parent: under --first-parent a
    // merge's separate diff (the default, -m, --diff-merges=separate) is against the first
    // parent only
    if (walk.firstParentOnly && (diffMerges === undefined || diffMerges === "separate")) {
      diffMerges = "first-parent";
    }
    if ((implyPatch || mergesNeedDiff) && formats.length === 0) formats.push("patch");
    // revision.c: -L shows patches unless a format (or -s) is given
    if (walk.lineLog && formats.length === 0 && !options.noPatch) formats.push("patch");
    // --name-only, --name-status and --check turn the other formats off (diff_setup_done)
    const names = formats.find((f) => f === "name-only" || f === "name-status" || f === "check");
    this.formats = options.noPatch ? [] : names ? [names] : formats;
    this.diffMerges = diffMerges;
    this.mergesNeedDiff = mergesNeedDiff;
    this.showRoot = options.showRoot ?? bool(host.config("log.showRoot")) ?? true;
    this.useMailmap = options.mailmap ?? bool(host.config("log.mailmap")) ?? true;
    this.showSignature =
      options.showSignature ??
      (options.mail ? false : (bool(host.config("log.showSignature")) ?? false));
    this.showNotes =
      options.notes ??
      ((options.notesRefs?.length ?? 0) > 0 || !prettyGiven || /%N/.test(this.format.user ?? ""));
    // --follow needs one path, without magic but `:(top)` and `:(literal)`
    // (diff_check_follow_pathspec); log.follow is ignored otherwise
    const followPath = followPathOf(walk.paths, options.follow === true);
    this.follow = (options.follow ?? bool(host.config("log.follow")) ?? false) && !!followPath;
    if (this.follow) this.followPath = followPath;
    // revision.c: --full-diff sets revs->diff too
    // revision.c: --diff-filter needs the diffs too, and cmd_log_init_finish shows only
    // the commits whose filtered diff is not empty (always_show_header off)
    this.diffFiltered =
      options.diff?.diffFilter !== undefined || (!!options.diff && hasPickaxe(options.diff));
    this.allNeedDiff =
      userDiff ||
      implyPatch ||
      this.follow ||
      !!options.fullDiff ||
      this.diffFiltered ||
      (!!walk.lineLog && this.formats.length > 0);
  }

  /** `--diff-filter` or a pickaxe (`-S`, `-G`, `--find-object`) given */
  private readonly diffFiltered: boolean;

  /** Whether a commit whose diff is empty is still shown (git's `always_show_header`) */
  get alwaysShowHeader(): boolean {
    return !this.follow && !this.diffFiltered && !this.options.diffTree;
  }

  /** git's `verbose_header`: the log message is shown (not `diff-tree` without `--pretty`) */
  private readonly verboseHeader: boolean;

  /** The diff's line termination (`-z`: NUL), which ends a `diff-tree` header too */
  private lineTermination(): string {
    return this.options.diff?.nullTerminated ? "\0" : "\n";
  }

  /**
   * Whether the format shows the names commits were reached from (`%S`, as pretty.c's
   * userformat_find_requirements finds it): the walk keeps them then, as with `--source`.
   */
  get wantsSource(): boolean {
    if (this.format.fmt !== "user") return false;
    const text = this.format.user ?? "";
    for (let i = 0; i < text.length; i++) {
      if (text[i] !== "%") continue;
      i++;
      if (text[i] === "%") continue;
      if (text[i] === "+" || text[i] === "-" || text[i] === " ") i++;
      if (text[i] === "S") return true;
    }
    return false;
  }

  /** Whether commits not shown (their diff empty) do not count (`--follow`) */
  get followsPath(): boolean {
    return this.follow;
  }

  /** Prepares what the format reads (decorations, mailmap) and the graph */
  async start(): Promise<void> {
    if (this.decorate) {
      this.decorations = await this.host.decorations({
        decorate: this.decorate,
        ...(this.options.decorateRefs ? { decorateRefs: this.options.decorateRefs } : {}),
        ...(this.options.decorateRefsExclude
          ? { decorateRefsExclude: this.options.decorateRefsExclude }
          : {}),
        ...(this.options.clearDecorations ? { clearDecorations: true } : {}),
      });
    }
    this.mailmap = await this.host.mailmap();
  }

  /** Starts the graph over the entries shown */
  useGraph(parentsOf: (id: ObjectId) => readonly ObjectId[]): void {
    const indent = this.options.graphIndent ?? bool(this.host.config("log.graphIndent")) ?? true;
    this.graph = new LogGraph({
      parents: parentsOf,
      interesting: this.walk.interesting,
      firstParentOnly: this.walk.firstParentOnly,
      indent,
      ...(this.options.graphLaneLimit ? { maxLanes: this.options.graphLaneLimit } : {}),
      ...(this.walk.colors ? { colors: this.walk.colors.graph } : {}),
    });
  }

  /**
   * revision.c's get_revision_mark: `-` boundary, `=` patch-same, `<`/`>` by side (always
   * without the walk's options, `%m`'s), else `*` in a graph, `+` under `--cherry-mark`, none.
   */
  private revisionMark(entry: LogOutputEntry, withOptions: boolean): string {
    if (entry.boundary) return "-";
    if (entry.patchSame) return "=";
    if (!withOptions || this.walk.leftRight) return entry.left ? "<" : ">";
    if (this.graph) return "*";
    if (this.walk.cherryMark) return "+";
    return "";
  }

  private padding(): string {
    return this.graph ? this.graph.showPadding() : "";
  }

  private oneline(): string {
    return this.graph ? this.graph.showOneline() : "";
  }

  private async abbrevId(id: ObjectId, abbreviated: boolean): Promise<string> {
    if (!abbreviated || this.abbrevLength === 40) return id;
    return this.host.abbreviate(id, this.abbrevLength);
  }

  /**
   * get_reflog_selector: `<ref>@{n}`, or `<ref>@{<date>}` for a ref given as `@{<date>}` or,
   * given without a selector, under an explicit `--date`; `shorten` for `%gd`
   */
  private reflogSelector(reflog: LogReflogEntry, shorten: boolean): string {
    const ref = shorten ? (reflog.shortRef ?? shortRefName(reflog.ref)) : reflog.ref;
    const byDate =
      reflog.selector === "date" ||
      (reflog.selector === undefined && this.options.date !== undefined);
    const at = byDate ? this.formatDate(reflog.who) : String(reflog.index);
    return `${ref}@{${at}}`;
  }

  private formatDate(ident: PersonIdent, mode: DateMode = this.dateMode): string {
    return showDate(ident.timestamp, ident.tzOffset, mode, {
      ...(this.options.now !== undefined ? { now: this.options.now } : {}),
      ...(this.options.localTzOffset ? { localTzOffset: this.options.localTzOffset } : {}),
      ...(this.options.localTzName ? { localTzName: this.options.localTzName } : {}),
    });
  }

  private mapped(ident: PersonIdent): { name: string; email: string } {
    if (this.useMailmap && this.mailmap && !this.mailmap.empty) {
      return this.mailmap.map(ident.name, ident.email);
    }
    return { name: ident.name, email: ident.email };
  }

  /**
   * One commit (log_tree_commit): its header and message, and its diff; false when it was
   * not shown (`--follow` and nothing of the path changed).
   */
  async showCommit(entry: LogOutputEntry, lookahead: ObjectId[]): Promise<boolean> {
    try {
      return await this.showCommitOnce(entry, lookahead);
    } finally {
      this.processed.add(entry.id);
    }
  }

  /** The commits {@link showCommit} was given so far (cmd_log_walk's loop) */
  private readonly processed = new Set<ObjectId>();

  private async showCommitOnce(entry: LogOutputEntry, lookahead: ObjectId[]): Promise<boolean> {
    this.graph?.update(entry.id, lookahead, this.revisionMark(entry, true));
    if (this.follow) {
      const stored = this.followPaths.get(entry.id);
      if (stored !== undefined) this.followPath = stored;
    }
    const log = { pending: true, parent: undefined as ObjectId | undefined };
    let shown = await this.logTreeDiff(entry, log);
    if (!shown && log.pending && this.alwaysShowHeader) {
      log.parent = undefined;
      await this.showLog(entry, log);
      shown = true;
    }
    if (this.follow) {
      const parents = entry.parents;
      if (parents.length > 1) {
        // each parent gets the path its own diff follows to
        for (const p of parents) {
          const r = await this.host.diff(entry, p, [], { follow: this.followPath as string });
          if (r.followPath !== undefined) this.followPaths.set(p, r.followPath);
        }
      } else if (parents.length === 1 && this.followPath !== undefined) {
        this.followPaths.set(parents[0] as ObjectId, this.followPath);
      }
    }
    return shown;
  }

  /** log-tree.c's log_tree_diff: true when it showed the log */
  private async logTreeDiff(
    entry: LogOutputEntry,
    log: { pending: boolean; parent: ObjectId | undefined },
  ): Promise<boolean> {
    if (this.walk.lineLog === "2.43") {
      // line_log_print: the log, then line-log's own diff unless -s
      await this.showLog(entry, log);
      if (!this.options.noPatch && this.host.lineLogHacky) {
        this.out.bytes(await this.host.lineLogHacky(entry, this.padding(), this.walk.colors?.diff));
      }
      return true;
    }
    const allNeedDiff = this.allNeedDiff;
    if (!allNeedDiff && !this.mergesNeedDiff) return false;
    if (this.walk.lineLog) {
      // log_tree_diff: line_log_queue_pairs, then log_tree_diff_flush
      await this.diffFlush(entry, undefined, log, undefined, true);
      return !log.pending;
    }
    const parents = this.diffParents(entry);
    const isMerge = parents.length > 1;
    if (!isMerge && !allNeedDiff) return false;
    if (parents.length === 0) {
      if (this.showRoot) await this.diffFlush(entry, undefined, log);
      return !log.pending;
    }
    const firstParentMerges = this.diffMerges === "first-parent";
    if (isMerge && this.diffMerges === "remerge") {
      if (parents.length > 2) {
        await this.showLog(entry, log);
        this.out.text("diff: warning: Skipping remerge-diff for octopus merges.\n");
        return true;
      }
      await this.diffFlush(entry, parents[0], log, [
        parents[0] as ObjectId,
        parents[1] as ObjectId,
      ]);
      return !log.pending;
    }
    if (isMerge) {
      if (this.diffMerges === "combined" || this.diffMerges === "dense-combined") {
        await this.combined(entry, log, this.diffMerges === "dense-combined");
        return !log.pending;
      }
      if (this.diffMerges === "separate" || this.diffMerges === "first-parent") {
        if (!firstParentMerges) log.parent = parents[0];
      } else return false;
    }
    let showed = false;
    for (let k = 0; k < parents.length; k++) {
      await this.diffFlush(entry, parents[k], log);
      showed ||= !log.pending;
      if (k + 1 >= parents.length || firstParentMerges) break;
      log.parent = parents[k + 1];
      log.pending = true;
    }
    return showed;
  }

  /** get_saved_parents: the parents before rewriting under `--full-diff`, else as shown */
  private diffParents(entry: LogOutputEntry): ObjectId[] {
    return this.options.fullDiff && entry.savedParents ? entry.savedParents : entry.parents;
  }

  /** The `--abbrev=<n>` of the diffs' `index` lines (revs->diffopt.abbrev) */
  private diffAbbrev(): { abbrev?: number } {
    return this.options.abbrev !== undefined && !this.options.noAbbrev && this.abbrevLength
      ? { abbrev: this.abbrevLength }
      : {};
  }

  private formatIsEmpty(): boolean {
    return this.format.fmt === "user" && this.format.user === "";
  }

  /** log-tree.c's log_tree_diff_flush */
  private async diffFlush(
    entry: LogOutputEntry,
    parent: ObjectId | undefined,
    log: { pending: boolean; parent: ObjectId | undefined },
    /** do_remerge_diff: the diff from these parents' re-merge instead of from `parent` */
    remerge?: [ObjectId, ObjectId],
    /** `-L`: the commit's pairs cut to the line ranges (line_log_queue_pairs) */
    lineLog = false,
  ): Promise<void> {
    this.shownDashes = false;
    const width = this.graph ? this.graph.getWidth() : 0;
    const diffOptions = {
      ...(width ? { statWidth: 80 - width } : {}),
      ...(this.graph ? { linePrefix: true } : {}),
      ...(this.follow && this.followPath !== undefined ? { follow: this.followPath } : {}),
      ...(this.options.fullDiff ? { fullDiff: true } : {}),
      ...this.diffAbbrev(),
    };
    if (remerge && !this.host.remergeDiff) {
      throw new Error("--remerge-diff: the log's host cannot re-merge");
    }
    const result: {
      bytes?: Uint8Array;
      followPath?: string;
      prefixPoints?: readonly number[];
    } =
      lineLog && this.host.lineLogDiff
        ? await this.host.lineLogDiff(entry, this.formats, this.diffAbbrev())
        : remerge && this.host.remergeDiff
          ? await this.host.remergeDiff(entry, remerge, this.formats, {
              ...diffOptions,
              processed: this.processed,
            })
          : await this.host.diff(entry, parent, this.formats, diffOptions);
    if (this.follow && result.followPath !== undefined) this.followPath = result.followPath;
    if (!result.bytes) return;
    if (log.pending) {
      await this.showLog(entry, log);
      if (
        this.verboseHeader &&
        this.formats.length > 0 &&
        this.format.fmt !== "oneline" &&
        !this.formatIsEmpty()
      ) {
        this.out.text(this.padding());
        if (!this.shownDashes && this.formats.includes("stat") && this.formats.includes("patch")) {
          this.out.text("---");
        }
        this.out.text("\n");
      }
    }
    // the graph's padding once the commit's header is out (git's prefix callback runs then)
    const padding = this.padding();
    this.out.bytes(
      result.prefixPoints
        ? insertLinePrefix(result.bytes, result.prefixPoints, bytesOf(padding))
        : prefixLines(result.bytes, padding),
    );
  }

  /** combine-diff.c's diff_tree_combined for a merge */
  private async combined(
    entry: LogOutputEntry,
    log: { pending: boolean; parent: ObjectId | undefined },
    dense: boolean,
  ): Promise<void> {
    if (log.pending) {
      await this.showLog(entry, log);
      if (this.verboseHeader && this.formats.length > 0 && !this.formatIsEmpty()) {
        this.out.text(`${this.padding()}\n`);
      }
    }
    // find_paths_generic prints the stat of the diff against the first parent as it scans
    // (STAT_FORMAT_MASK: the summary too)
    const stats = this.formats.filter(
      (f) => f === "numstat" || f === "stat" || f === "shortstat" || f === "summary",
    );
    const follow = this.follow && this.followPath !== undefined ? this.followPath : undefined;
    const first = this.diffParents(entry)[0];
    if (stats.length > 0 && first) {
      const width = this.graph ? this.graph.getWidth() : 0;
      const r = await this.host.diff(entry, first, stats, {
        ...(width ? { statWidth: 80 - width } : {}),
        ...(this.options.fullDiff ? { fullDiff: true } : {}),
        ...(follow !== undefined ? { follow } : {}),
      });
      if (r.bytes) this.out.bytes(prefixLines(r.bytes, this.padding()));
    }
    const names = this.formats.includes("name-only")
      ? "name-only"
      : this.formats.includes("name-status")
        ? "name-status"
        : this.formats.includes("raw")
          ? "raw"
          : undefined;
    const patch = this.formats.includes("patch");
    const parents = this.diffParents(entry);
    // --follow: find_paths_generic diffs the parents in order with one set of options, whose
    // pathspec try_to_follow_renames moves to the file a parent renamed or copied: the next
    // parents' diffs then list that path, not the one followed, and intersect_paths keeps
    // nothing; a rename or copy only the last parent finds is shown
    let parentPaths: string[] | undefined;
    let parentStatus: (string | undefined)[] | undefined;
    if (follow !== undefined) {
      parentPaths = [];
      parentStatus = [];
      for (let k = 0; k < parents.length; k++) {
        const r = await this.host.diff(entry, parents[k], [], { follow });
        if (r.followChange === undefined) {
          parentPaths.push(follow);
          parentStatus.push(undefined);
          continue;
        }
        if (k + 1 < parents.length) return;
        parentPaths.push(r.followPath ?? follow);
        parentStatus.push(r.followChange === ChangeType.COPY ? "C" : "R");
      }
    }
    const result = await this.host.combinedDiff(
      { ...entry, parents },
      {
        dense,
        ...(names ? { names } : {}),
        patch,
        ...(follow !== undefined ? { follow } : {}),
        ...(parentPaths ? { parentPaths } : {}),
        ...(parentStatus ? { parentStatus } : {}),
      },
    );
    if (!result.paths) return;
    // show_raw_diff writes names without the line prefix
    this.out.bytes(result.names);
    const needsep =
      names !== undefined ||
      this.formats.some(
        (f) => f === "stat" || f === "numstat" || f === "shortstat" || f === "summary",
      );
    if (patch) {
      if (needsep) this.out.text(`${this.padding()}\n`);
      this.out.bytes(prefixLines(result.patch, this.padding(), combinedBare));
    }
  }

  /** log-tree.c's show_log */
  private async showLog(
    entry: LogOutputEntry,
    log: { pending: boolean; parent: ObjectId | undefined },
  ): Promise<void> {
    log.pending = false;
    const { fmt } = this.format;
    if (this.options.noCommitId) return;
    if (this.options.prettyOnly) {
      this.out.text(await this.prettyPrint(entry, ""));
      return;
    }
    if (!this.verboseHeader) {
      // show_log without verbose_header: the id (and parents), the line termination
      if (this.graph) this.out.text(this.graph.showCommit());
      else {
        const mark = this.revisionMark(entry, true);
        if (mark) this.out.text(mark);
      }
      this.out.text(await this.abbrevId(entry.id, this.abbrevCommit));
      if (this.options.parents) {
        for (const p of entry.parents)
          this.out.text(` ${await this.abbrevId(p, this.abbrevCommit)}`);
      }
      this.out.text(this.lineTermination());
      return;
    }
    if (this.shownOne && !this.format.useTerminator) {
      if (!this.missingNewline) this.out.text(this.padding());
      this.out.text("\n");
    }
    this.shownOne = true;
    if (this.graph) this.out.text(this.graph.showCommit());
    const isMail = fmt === "email" || fmt === "mboxrd";
    if (isMail) {
      const mail = this.options.mail;
      const shownId = mail?.zeroCommit ? "0".repeat(entry.id.length) : entry.id;
      this.out.text(`From ${shownId} Mon Sep 17 00:00:00 2001\n`);
      this.out.text(this.oneline());
      const thread = mail?.threadHeaders?.(entry.id);
      if (thread) this.out.text(thread);
    } else if (fmt !== "user") {
      const colors = this.walk.colors;
      this.out.text(colors?.diff.commit ?? "");
      if (fmt !== "oneline") this.out.text("commit ");
      // put_revision_mark
      if (!this.graph) {
        const mark = this.revisionMark(entry, true);
        if (mark) this.out.text(`${mark} `);
      }
      this.out.text(await this.abbrevId(entry.id, this.abbrevCommit));
      // show_parents
      if (this.options.parents) {
        for (const p of entry.parents)
          this.out.text(` ${await this.abbrevId(p, this.abbrevCommit)}`);
      }
      if (log.parent)
        this.out.text(` (from ${await this.abbrevId(log.parent, this.abbrevCommit)})`);
      this.out.text(colors?.diff.reset ?? "");
      // show_decorations: the source first
      if (entry.source !== undefined) this.out.text(`\t${entry.source}`);
      if (this.decorate) {
        this.out.text(formatRefDecorations(this.decorations, entry.id, {}, colors?.decorations));
      }
      if (fmt === "oneline") this.out.text(" ");
      else {
        this.out.text("\n");
        this.out.text(this.oneline());
      }
      const reflog = entry.reflog;
      if (reflog) {
        // show_reflog_message: the selector unshortened; oneline shows nothing else
        const selector = this.reflogSelector(reflog, false);
        if (fmt === "oneline") {
          this.out.text(`${selector}: ${reflog.message}\n`);
          this.missingNewline = false;
          return;
        }
        this.out.text(
          `Reflog: ${selector} (${reflog.who.name} <${reflog.who.email}>)\nReflog message: ${reflog.message}\n`,
        );
      }
    }
    if (this.showSignature && this.host.signatureLines) {
      // show_sig_lines: each line, then the graph's padding for the next one
      for (const { text } of await this.host.signatureLines(entry)) {
        let at = 0;
        while (at < text.length) {
          const nl = text.indexOf("\n", at);
          const end = nl < 0 ? text.length : nl;
          this.out.text(`${text.slice(at, end)}${nl < 0 ? "" : "\n"}`);
          this.out.text(this.oneline());
          at = nl < 0 ? end : nl + 1;
        }
      }
    }
    let notes: string | undefined;
    if (this.showNotes) notes = await this.notesText(entry.id, fmt === "user");
    let msg = await this.prettyPrint(entry, notes ?? "");
    if (isMail && this.options.mail?.signoff)
      msg = appendSignoff(msg, this.options.mail.signoff, this.options.mail.trailerConfig, true);
    if (fmt !== "user" && notes) {
      if (isMail) {
        msg += this.shownDashes ? "\n" : "---\n";
        this.shownDashes = true;
      }
      msg += notes;
    }
    this.missingNewline = !msg.endsWith("\n");
    this.out.text(this.graph ? this.graph.showCommitMessage(msg) : msg);
    if (this.format.useTerminator && !this.formatIsEmpty()) {
      if (!this.missingNewline) this.out.text(this.padding());
      this.out.text("\n");
    }
    // git before 2.46: format-patch's interdiff and range-diff as commentary blocks
    if (isMail) {
      for (const block of this.options.mail?.commentary ?? []) {
        this.out.text(this.shownDashes ? "\n" : "---\n");
        this.shownDashes = true;
        this.out.bytes(block);
      }
    }
  }

  /** notes.c's format_display_notes */
  private async notesText(id: ObjectId, raw: boolean): Promise<string> {
    let out = "";
    for (const { ref, text } of await this.host.notes(id)) {
      let msg = text;
      if (msg.endsWith("\n")) msg = msg.slice(0, -1);
      if (!raw) {
        if (ref === "refs/notes/commits") out += "\nNotes:\n";
        else out += `\nNotes (${ref.replace(/^refs\//, "").replace(/^notes\//, "")}):\n`;
      }
      if (msg === "") continue;
      for (const line of msg.split("\n")) out += `${raw ? "" : "    "}${line}\n`;
    }
    return out;
  }

  /** pretty.c's pretty_print_commit */
  private async prettyPrint(entry: LogOutputEntry, notes: string): Promise<string> {
    const { fmt } = this.format;
    const stored = (await this.host.rawCommit(entry.id)) ?? synthesizeRaw(entry.commit);
    let parsed = parseRaw(stored);
    // the message and the idents in UTF-8 (logmsg_reencode); the idents read from the
    // converted header then
    const reencoded = reencodeCommit(
      stored,
      parsed,
      fmt === "email" || fmt === "mboxrd" ? this.options.mail?.outputEncoding : undefined,
    );
    if (reencoded !== undefined) parsed = parseRaw(reencoded);
    // the idents as the (converted) header has them: bytes that are no UTF-8 kept
    const author = parsed.headerLines.find((l) => l.startsWith("author "));
    const committer = parsed.headerLines.find((l) => l.startsWith("committer "));
    const idents: { author: PersonIdent; committer: PersonIdent } = {
      author: (author && identOf(author)) || entry.commit.author,
      committer: (committer && identOf(committer)) || entry.commit.committer,
    };
    if (fmt === "user") {
      const commit: PrettyCommit = {
        ...entry.commit,
        ...idents,
        parents: entry.parents,
        message: parsed.body,
      };
      const mailmap = this.mailmap;
      return formatCommitPretty(this.format.user ?? "", commit, entry.id, {
        abbreviate: (id) => this.abbrevId(id, this.abbrevLength !== 40),
        ...(this.decorations ? { decorations: this.decorations } : {}),
        ...(this.walk.colors
          ? { color: true, decorationColors: this.walk.colors.decorations }
          : {}),
        // get_revision_mark(NULL, commit)
        mark: this.revisionMark(entry, false),
        ...(entry.source !== undefined ? { source: entry.source } : {}),
        // %N stays as written unless notes are shown
        ...(this.showNotes ? { notes } : {}),
        ...(entry.reflog
          ? {
              reflog: {
                selector: this.reflogSelector(entry.reflog, false),
                shortSelector: this.reflogSelector(entry.reflog, true),
                message: entry.reflog.message,
                ident: entry.reflog.who,
              },
            }
          : {}),
        formatDate: (ident) => this.formatDate(ident),
        ...(this.host.signature
          ? {
              signature: () =>
                (this.host.signature as (id: ObjectId) => Promise<SignatureCheck>)(entry.id),
            }
          : {}),
        ...(mailmap && !mailmap.empty ? { mailmap: (n, e) => mailmap.map(n, e) } : {}),
        ...(this.options.now !== undefined ? { now: this.options.now } : {}),
        ...(this.options.localTzOffset ? { localTzOffset: this.options.localTzOffset } : {}),
      });
    }
    const isMail = fmt === "email" || fmt === "mboxrd";
    const indent = fmt === "oneline" || isMail ? 0 : 4;
    const mail = isMail ? this.options.mail : undefined;
    const inBody: string[] = [];
    let sb = "";
    // pp_header
    if (fmt === "raw") {
      for (const line of parsed.headerLines) sb += line;
    } else {
      if (fmt !== "oneline" && !isMail && entry.parents.length > 1) {
        sb += "Merge:";
        for (const p of entry.parents) sb += ` ${await this.abbrevId(p, this.abbrevLength !== 40)}`;
        sb += "\n";
      }
      if (fmt !== "oneline") {
        sb = this.userInfo(sb, "Author", idents.author, isMail, inBody);
        if (fmt === "full" || fmt === "fuller") {
          sb = this.userInfo(sb, "Commit", idents.committer, false);
        }
      }
    }
    if (fmt !== "oneline" && !isMail) sb += "\n";
    const lines = linesOf(parsed.body);
    let at = skipBlank(lines, 0);
    if (fmt === "oneline" || isMail) {
      const parts: string[] = [];
      for (; at < lines.length; at++) {
        const trimmed = rtrim(lines[at] as string);
        if (trimmed === "") {
          at++;
          break;
        }
        parts.push(trimmed);
      }
      const title = parts.join(mail?.preserveSubject ? "\n" : " ");
      if (fmt === "oneline") sb += `${title}\n`;
      else {
        sb += mailSubjectLine(mail?.subject ? mail.subject(entry.id) : "Subject: [PATCH] ", title, {
          encodeHeaders: mail?.encodeHeaders ?? true,
          encoding: mail?.outputEncoding ?? "UTF-8",
        });
        // need_8bit_cte: never in a multipart mail; else a sign-off by a committer whose
        // ident is not ASCII, a body (after the header) with a byte above 0x7f, or an
        // in-body header with one
        if (
          !mail?.multipart &&
          ((mail?.signoff !== undefined && hasNonAscii(mail.signoff)) ||
            hasNonAscii(parsed.body) ||
            inBody.some(hasNonAscii))
        ) {
          sb += `MIME-Version: 1.0\nContent-Type: text/plain; charset=${mail?.outputEncoding ?? "UTF-8"}\nContent-Transfer-Encoding: 8bit\n`;
        }
        if (mail?.afterSubject) sb += mail.afterSubject;
        sb += "\n";
        if (inBody.length) sb += `${inBody.join("")}\n`;
      }
    }
    const beginningOfBody = sb.length;
    if (fmt !== "oneline") {
      // pp_remainder
      let first = true;
      for (; at < lines.length; at++) {
        const line = rtrim(lines[at] as string);
        if (line === "") {
          if (first) continue;
          if (fmt === "short") break;
        }
        first = false;
        const tabs = this.format.expandTabs;
        if (indent) sb += " ".repeat(indent) + (tabs ? tabExpand(line, tabs) : line);
        else if (tabs) sb += tabExpand(line, tabs);
        else {
          if (fmt === "mboxrd" && line.length > 4 && line.replace(/^>*/, "").startsWith("From ")) {
            sb += ">";
          }
          sb += line;
        }
        sb += "\n";
      }
    }
    sb = rtrim(sb);
    if (fmt !== "oneline") sb += "\n";
    if (isMail && sb.length <= beginningOfBody) sb += "\n";
    return sb;
  }

  /** pretty.c's pp_user_info */
  private userInfo(
    sb: string,
    what: string,
    ident: PersonIdent,
    mail: boolean,
    inBody: string[] = [],
    tagger = false,
  ): string {
    // split_ident_line found no `<...>`: nothing is printed; no date: show_ident_date's 0
    if (ident.malformed === "ident") return sb;
    if (ident.malformed === "date") ident = { ...ident, timestamp: 0, tzOffset: "+0000" };
    const mailmap = !tagger;
    let { name, email } = mailmap ? this.mapped(ident) : ident;
    let out = sb;
    const from = mail ? this.options.mail?.from : undefined;
    if (
      from &&
      (this.options.mail?.forceInBodyFrom || from.email !== email || from.name !== name)
    ) {
      inBody.push(`From: ${name} <${email}>\n`);
      name = from.name;
      email = from.email;
    }
    if (mail) {
      out += mailFromHeader(name, email, {
        // show_tagger's context sets no encode_email_headers
        encodeHeaders: tagger ? false : (this.options.mail?.encodeHeaders ?? true),
        encoding: this.options.mail?.outputEncoding ?? "UTF-8",
      });
    } else {
      out += `${what}: `;
      if (this.format.fmt === "fuller") out += "    ";
      out += `${name} <${email}>\n`;
    }
    switch (this.format.fmt) {
      case "medium":
        out += `Date:   ${this.formatDate(ident)}\n`;
        break;
      case "email":
      case "mboxrd":
        out += `Date: ${this.formatDate(ident, { type: "rfc2822", local: false })}\n`;
        break;
      case "fuller":
        out += `${what}Date: ${this.formatDate(ident)}\n`;
        break;
    }
    return out;
  }

  /**
   * `git show`'s `putchar('\n')` before a tag or tree header once something was shown
   * (git's `rev.shown_one`, shared with the commits' separators)
   */
  separateObject(): void {
    if (this.shownOne) this.out.text("\n");
  }

  /** `git show` showed a tag or tree header (`rev.shown_one = 1`) */
  markShown(): void {
    this.shownOne = true;
  }

  /** Text written as it is (a tag's or tree's header) */
  writeText(text: string): void {
    this.out.text(text);
  }

  /** Bytes written as they are (a blob, a tag's message, tree entry names) */
  writeBytes(bytes: Uint8Array): void {
    this.out.bytes(bytes);
  }

  /**
   * builtin/log.c's show_tagger: pp_user_info of a tag's `tagger` line in the commits'
   * format and date mode, without the mailmap and, in the email formats, without RFC 2047
   * (git's context sets neither)
   */
  writeTagger(ident: PersonIdent): void {
    if (this.format.fmt === "oneline") return;
    const mail = this.format.fmt === "email" || this.format.fmt === "mboxrd";
    this.out.text(this.userInfo("", "Tagger", ident, mail, [], true));
  }

  /** The output so far */
  result(): Uint8Array {
    return this.out.result();
  }
}

/** pathspec.c's magic names, as git lists them in its errors */
const MAGIC_NAMES: [keyof { glob: 1; icase: 1; exclude: 1 }, string][] = [
  ["glob", "'glob'"],
  ["icase", "'icase'"],
  ["exclude", "'exclude' (mnemonic: '!')"],
];

/**
 * The path `--follow` follows (diff_check_follow_pathspec): exactly one element, with no
 * magic but `:(top)` and `:(literal)`; undefined otherwise, or git's error when `--follow`
 * was given.
 */
function followPathOf(paths: string[], explicit: boolean): string | undefined {
  if (paths.length !== 1) {
    if (explicit) {
      throw new InvalidArgumentError("follow", paths, "--follow requires exactly one pathspec");
    }
    return undefined;
  }
  const item = parsePathspecItem(paths[0] as string, { attr: true });
  const names = MAGIC_NAMES.filter(([key]) => item[key]).map(([, name]) => name);
  if (item.attr) names.push("'attr'");
  if (names.length > 0) {
    if (explicit) {
      throw new InvalidArgumentError(
        "follow",
        paths,
        `pathspec magic not supported by --follow: ${names.join(", ")}`,
      );
    }
    return undefined;
  }
  return item.match;
}

/** diff-merges.c's func_by_opt */
export function mergesMode(value: string): LogDiffMerges | undefined {
  switch (value) {
    case "off":
    case "none":
      return "off";
    case "1":
    case "first-parent":
      return "first-parent";
    case "separate":
    case "m":
    case "on":
      return "separate";
    case "c":
    case "combined":
      return "combined";
    case "cc":
    case "dense-combined":
      return "dense-combined";
    case "r":
    case "remerge":
      return "remerge";
    default:
      return undefined;
  }
}

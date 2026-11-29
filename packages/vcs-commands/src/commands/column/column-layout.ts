/**
 * column.c: git's column layouts (`--column[=<options>]`, `column.ui`, `column.<command>`,
 * `git column`). The options are git's `colopts` bits: a layout (`column`, `row`, `plain`),
 * whether the layout is used (`always`, `never`, `auto`), `dense`, and whether `--column`
 * came from the command line.
 *
 * @example
 * ```typescript
 * let colopts = parseColumnMode(0, "column,dense");
 * colopts = finalizeColopts(colopts); // auto never lays out: no terminal
 * printColumns(["a", "b", "c"], colopts, { width: 19 });
 * // "a  b  c\n"
 * ```
 *
 * @module
 */

import { encodeGitPath, gitCharWidth } from "@statewalker/vcs-utils/encoding";

import { GitApiError } from "../../errors/index.js";

/** The layout bits (`COL_LAYOUT_MASK`) */
export const COL_LAYOUT_MASK = 0x000f;
/** always, never or auto (`COL_ENABLE_MASK`) */
export const COL_ENABLE_MASK = 0x0030;
/** `--column` was given on the command line (`COL_PARSEOPT`) */
export const COL_PARSEOPT = 0x0040;
/** Shrink columns when possible, making space for more columns (`COL_DENSE`) */
export const COL_DENSE = 0x0080;
/** `never` */
export const COL_DISABLED = 0x0000;
/** `always` */
export const COL_ENABLED = 0x0010;
/** `auto` */
export const COL_AUTO = 0x0020;
/** Fill columns before rows */
export const COL_COLUMN = 0;
/** Fill rows before columns */
export const COL_ROW = 1;
/** One item per line */
export const COL_PLAIN = 15;

/**
 * A column option git refuses (`error: unsupported option '<word>'` from `--column=<word>`,
 * exit 129) or a combination it dies on (`fatal: options '--column' and '--verbose' cannot be
 * used together`, exit 128). `message` holds git's stderr lines.
 */
export class ColumnOptionError extends GitApiError {
  /**
   * What the command had written to its standard output before it died (git's stdout is
   * flushed at exit): `git clean -i`'s listing header before its layout's `size_t overflow`
   */
  output?: string;

  constructor(
    message: string,
    /** git's exit status */
    readonly exitCode: number,
  ) {
    super(message);
    this.name = "ColumnOptionError";
  }
}

/** A word of a column mode git does not know (`parse_option`'s error). */
class UnsupportedColumnOption extends Error {}

const LAYOUT_SET = 1;
const ENABLE_SET = 2;

const OPTIONS: readonly { name: string; value: number; mask: number }[] = [
  { name: "always", value: COL_ENABLED, mask: COL_ENABLE_MASK },
  { name: "never", value: COL_DISABLED, mask: COL_ENABLE_MASK },
  { name: "auto", value: COL_AUTO, mask: COL_ENABLE_MASK },
  { name: "plain", value: COL_PLAIN, mask: COL_LAYOUT_MASK },
  { name: "column", value: COL_COLUMN, mask: COL_LAYOUT_MASK },
  { name: "row", value: COL_ROW, mask: COL_LAYOUT_MASK },
  { name: "dense", value: COL_DENSE, mask: 0 },
];

/** parse_config: the words of `value` (separated by spaces and commas) applied to `colopts`. */
function parseConfig(colopts: number, value: string): number {
  let group = 0;
  let out = colopts;
  for (const word of value.split(/[ ,]+/)) {
    if (word === "") continue;
    let found = false;
    for (const opt of OPTIONS) {
      let name = word;
      let set = true;
      // only `dense` takes a `no` (case matters: git compares with strncmp)
      if (!opt.mask && name.length > 2 && name.startsWith("no")) {
        name = name.slice(2);
        set = false;
      }
      if (name !== opt.name) continue;
      if (opt.mask === COL_ENABLE_MASK) group |= ENABLE_SET;
      else if (opt.mask === COL_LAYOUT_MASK) group |= LAYOUT_SET;
      if (opt.mask) out = (out & ~opt.mask) | opt.value;
      else out = set ? out | opt.value : out & ~opt.value;
      found = true;
      break;
    }
    if (!found) throw new UnsupportedColumnOption(word);
  }
  // a layout without always, never or auto implies always (the current one is disregarded)
  if (group & LAYOUT_SET && !(group & ENABLE_SET)) {
    out = (out & ~COL_ENABLE_MASK) | COL_ENABLED;
  }
  return out;
}

/**
 * The words of a column mode (`column.ui`'s value, `--column=<options>`) applied to
 * `colopts`, as column.c's `parse_config`.
 *
 * @throws ColumnOptionError for a word git does not know (`error: unsupported option 'x'`,
 *   exit 129 as parse-options gives it)
 */
export function parseColumnMode(colopts: number, value: string): number {
  try {
    return parseConfig(colopts, value);
  } catch (error) {
    if (!(error instanceof UnsupportedColumnOption)) throw error;
    throw new ColumnOptionError(`error: unsupported option '${error.message}'`, 129);
  }
}

/**
 * parseopt_column_callback: `--column` (`true`), `--column=<options>` (a string) or
 * `--no-column` (`false`) applied to `colopts`. `--column` alone is `always`; the layout
 * read from the configuration stays.
 *
 * @throws ColumnOptionError for an option word git does not know (exit 129)
 */
export function applyColumnOption(colopts: number, option: string | boolean): number {
  let out = (colopts | COL_PARSEOPT) & ~COL_ENABLE_MASK;
  if (option === false) return out;
  out |= COL_ENABLED;
  return typeof option === "string" ? parseColumnMode(out, option) : out;
}

/** A configuration variable as git's config callbacks see it. */
export interface ColumnConfigEntry {
  /** The canonical (lower-case) key */
  key: string;
  /** Its text; undefined for a variable without `=` */
  value: string | undefined;
  /** Where it was read; none for the command line */
  file?: string;
  line?: number;
}

/**
 * git_column_config over the configuration in its order: `column.ui` and
 * `column.<command>` applied to `colopts` (0 to start).
 *
 * @returns The options, or git's death on a bad value (`error: unsupported option 'x'`,
 *   `error: invalid column.ui mode x`, then `fatal: bad config variable ...`; exit 128)
 */
export function readColumnConfig(
  entries: readonly ColumnConfigEntry[],
  command?: string,
  colopts = 0,
): { colopts: number } | { key: string; message: string } {
  let out = colopts;
  for (const { key, value, file, line } of entries) {
    if (!key.startsWith("column.")) continue;
    const it = key.slice(7);
    if (it !== "ui" && (command === undefined || it !== command)) continue;
    const fatal =
      file !== undefined && line !== undefined
        ? `fatal: bad config variable '${key}' in file '${file}' at line ${line}`
        : `fatal: unable to parse '${key}' from command-line config`;
    if (value === undefined) {
      return { key, message: `error: missing value for '${key}'\n${fatal}` };
    }
    try {
      out = parseConfig(out, value);
    } catch (error) {
      if (!(error instanceof UnsupportedColumnOption)) throw error;
      return {
        key,
        message: `error: unsupported option '${error.message}'\nerror: invalid column.${it} mode ${value}\n${fatal}`,
      };
    }
  }
  return { colopts: out };
}

/** finalize_colopts: `auto` lays out only on a terminal (or a pager). */
export function finalizeColopts(colopts: number, terminal = false): number {
  if ((colopts & COL_ENABLE_MASK) !== COL_AUTO) return colopts;
  return (colopts & ~COL_ENABLE_MASK) | (terminal ? COL_ENABLED : COL_DISABLED);
}

/** column_active: the layout is used. */
export function columnActive(colopts: number): boolean {
  return (colopts & COL_ENABLE_MASK) === COL_ENABLED;
}

/** explicitly_enable_column: `--column` given on the command line and active. */
export function explicitlyEnableColumn(colopts: number): boolean {
  return (colopts & COL_PARSEOPT) !== 0 && columnActive(colopts);
}

/**
 * term_columns: `$COLUMNS` read as `atoi` when positive, else 80 (no terminal is asked).
 *
 * @param columns `$COLUMNS` as the environment gives it
 */
export function termColumns(columns: string | undefined): number {
  if (columns === undefined) return 80;
  const n = Number.parseInt(columns.trimStart(), 10);
  return Number.isFinite(n) && n > 0 && n <= 0x7fffffff ? n : 80;
}

/** The byte length of a string as git holds it (`strlen`). */
const byteLength = (s: string) => encodeGitPath(s).length;

/** display_mode_esc_sequence_len: `ESC [ <digits and ;> m`, else 0. */
function escapeLength(text: string, at: number): number {
  if (text.charCodeAt(at) !== 0x1b || text[at + 1] !== "[") return 0;
  let i = at + 2;
  while (i < text.length && /[0-9;]/.test(text[i] as string)) i++;
  return text[i] === "m" ? i + 1 - at : 0;
}

/**
 * item_length: utf8_strnwidth with ANSI escapes skipped (wide characters 2, combining ones
 * 0, control characters none); a string that is no UTF-8 (bytes kept as `decodeGitPath`'s
 * U+DC80..U+DCFF) counts its bytes.
 */
export function columnItemWidth(text: string): number {
  let width = 0;
  for (let i = 0; i < text.length; ) {
    const esc = escapeLength(text, i);
    if (esc) {
      i += esc;
      continue;
    }
    const cp = text.codePointAt(i) as number;
    if (cp >= 0xd800 && cp <= 0xdfff) return byteLength(text);
    const w = gitCharWidth(cp);
    if (w > 0) width += w;
    i += cp > 0xffff ? 2 : 1;
  }
  return width;
}

/**
 * `(size_t)a / (size_t)b` stored in an `int`, as column.c computes its columns and rows
 * (`width - strlen(indent)` and `DIV_ROUND_UP(list->nr, cols)` are unsigned: a negative
 * width wraps around).
 */
function udiv(a: number, b: number): number {
  const d = BigInt.asUintN(64, BigInt(b));
  if (d === 0n) return 0;
  return Number(BigInt.asIntN(32, BigInt.asUintN(64, BigInt(a)) / d));
}

/** `(int)x`: C's wrap of int arithmetic. */
const int32 = (x: number) => Number(BigInt.asIntN(32, BigInt(x)));

/** The options of {@link printColumns} (column.h's `struct column_options`). */
export interface ColumnPrintOptions {
  /** The width to fill; 0 or none: the terminal's columns less one */
  width?: number;
  /** Spaces between cells (default 1) */
  padding?: number;
  /** Before each line (default none) */
  indent?: string;
  /** After each line (default `\n`) */
  nl?: string;
  /** term_columns (default 80) */
  termColumns?: number;
}

/**
 * print_columns: `list` laid out as `colopts` says (inactive or `plain`: one item per line;
 * `column`/`row`: a table filled down or across, `dense` shrinking the columns), as the
 * text git prints. `colopts` must be finalized (no `auto`).
 *
 * @throws ColumnOptionError where git dies (a dense layout of a negative width wrapping to a
 *   negative column count: `fatal: size_t overflow`)
 */
export function printColumns(
  list: readonly string[],
  colopts: number,
  options: ColumnPrintOptions = {},
): string {
  if (list.length === 0) return "";
  const indent = options.indent ?? "";
  const nl = options.nl ?? "\n";
  const padding = options.padding ?? 1;
  const width = options.width ? options.width : (options.termColumns ?? 80) - 1;
  if (!columnActive(colopts)) return list.map((s) => `${s}\n`).join("");
  const layout = colopts & COL_LAYOUT_MASK;
  if (layout === COL_PLAIN) return list.map((s) => `${indent}${s}${nl}`).join("");
  if (layout !== COL_COLUMN && layout !== COL_ROW) {
    throw new Error(`BUG: invalid layout mode ${layout}`);
  }
  return displayTable(list, layout === COL_COLUMN, (colopts & COL_DENSE) !== 0, {
    indent,
    nl,
    padding,
    width,
  });
}

/** display_table: COL_COLUMN or COL_ROW. */
function displayTable(
  list: readonly string[],
  column: boolean,
  dense: boolean,
  opts: { indent: string; nl: string; padding: number; width: number },
): string {
  const nr = list.length;
  const len = list.map(columnItemWidth);
  const indentLength = byteLength(opts.indent);
  const lenAt = (i: number) => len[i] as number;
  let rows = 0;
  let cols = 0;
  const linear = (x: number, y: number) =>
    int32(column ? Math.imul(x, rows) + y : Math.imul(y, cols) + x);
  // `i < list->nr` compares unsigned: a negative index is past the end
  const past = (i: number) => i < 0 || i >= nr;

  // layout: equal cells as wide as the widest item plus the padding
  let initialWidth = 0;
  for (const l of len) if (initialWidth < l) initialWidth = l;
  initialWidth += opts.padding;
  cols = udiv(opts.width - indentLength, initialWidth);
  if (cols === 0) cols = 1;
  rows = udiv(nr + cols - 1, cols);

  // compute_column_width: the index of each column's widest item
  const computeColumnWidth = (): number[] => {
    const w: number[] = [];
    // columns past the items' count are never shown (git computes them anyway)
    const shown = Math.min(cols, nr);
    for (let x = 0; x < shown; x++) {
      let widest = linear(x, 0);
      for (let y = 0; y < rows; y++) {
        const i = linear(x, y);
        if (!past(i) && lenAt(widest) < lenAt(i)) widest = i;
      }
      w[x] = widest;
    }
    return w;
  };

  // shrink_columns: one row less (and more columns) while the whole still fits
  let widths: number[] | undefined;
  if (dense) {
    // REALLOC_ARRAY(width, cols): a negative count is a huge size_t
    if (cols < 0) {
      throw new ColumnOptionError(
        `fatal: size_t overflow: 4 * ${BigInt.asUintN(64, BigInt(cols))}`,
        128,
      );
    }
    while (rows > 1) {
      const oldRows = rows;
      const oldCols = cols;
      rows--;
      cols = udiv(nr + rows - 1, rows);
      const w = computeColumnWidth();
      let total = indentLength;
      for (let x = 0; x < cols; x++) total += lenAt(w[x] as number) + opts.padding;
      if (total > opts.width) {
        rows = oldRows;
        cols = oldCols;
        break;
      }
    }
    widths = computeColumnWidth();
  }

  let out = "";
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      // display_cell
      const i = linear(x, y);
      if (past(i)) break;
      let l = lenAt(i);
      if (widths) {
        const widest = lenAt(widths[x] as number);
        if (widest < initialWidth) {
          // the column is narrower than the cell: fill less
          l += initialWidth - widest;
          l -= opts.padding;
        }
      }
      const newline = column ? past(int32(i + rows)) : x === cols - 1 || i === nr - 1;
      out += x === 0 ? opts.indent : "";
      out += list[i];
      out += newline ? opts.nl : " ".repeat(Math.max(0, initialWidth - Math.max(0, l)));
    }
  }
  return out;
}

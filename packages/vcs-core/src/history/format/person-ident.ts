/**
 * Person identity formatting and parsing
 *
 * Git uses a specific format for author/committer/tagger identity:
 * "Name <email> timestamp timezone"
 *
 * Example: "John Doe <john@example.com> 1234567890 +0100"
 *
 * Reference: jgit/org.eclipse.jgit/src/org/eclipse/jgit/lib/PersonIdent.java
 */

import type { PersonIdent } from "../../common/person/person-ident.js";

/**
 * Format a PersonIdent to Git format string
 *
 * Format: "Name <email> timestamp timezone"
 *
 * @param ident Person identity
 * @returns Formatted string
 * @throws Error for an ident read from a malformed line ({@link PersonIdent.malformed}):
 *   writers never store one, unless it is marked to be copied as stored
 *   ({@link copyPersonIdentVerbatim}), when its {@link PersonIdent.raw} line is written
 */
export function formatPersonIdent(ident: PersonIdent): string {
  if (ident.malformed) {
    if (ident.verbatim && ident.raw !== undefined) return ident.raw;
    throw new Error(`Invalid person ident (malformed ${ident.malformed}): ${ident.name}`);
  }
  // Git timestamps are always integers (seconds since epoch).
  // Floor to prevent float timestamps from causing hash mismatches
  // during pack import round-trips (parseInt in parsePersonIdent truncates).
  const ts = Math.floor(ident.timestamp);
  return `${ident.name} <${ident.email}> ${ts} ${ident.tzOffset}`;
}

/**
 * The ident of a stored line to be written back as git copies a raw header (sequencer.c
 * `get_author` → `commit_tree_extended`, replay.c's `create_commit`): a malformed one is
 * marked {@link PersonIdent.verbatim}, so {@link formatPersonIdent} writes its line as it
 * is stored; a well-formed one is returned as it is.
 *
 * ```ts
 * formatPersonIdent(copyPersonIdentVerbatim(parsePersonIdent("Bad Author"))); // "Bad Author"
 * ```
 */
export function copyPersonIdentVerbatim(ident: PersonIdent): PersonIdent {
  return ident.malformed && ident.raw !== undefined ? { ...ident, verbatim: true } : ident;
}

/** C's isspace in the "C" locale */
function isSpace(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13);
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

/**
 * Parse a Git person identity string as git's readers do (ident.c `split_ident_line`):
 *
 * ```ts
 * parsePersonIdent("A U Thor <a@example.com> 1112911993 -0700");
 * // { name: "A U Thor", email: "a@example.com", timestamp: 1112911993, tzOffset: "-0700" }
 * parsePersonIdent("A U Thor <a@example.com>");
 * // { name: "A U Thor", email: "a@example.com", timestamp: 0, tzOffset: "+0000", malformed: "date" }
 * ```
 *
 * The name runs up to the first `<` (trailing blanks dropped), the email up to the first `>`
 * after it, the date and zone follow the last `>` of the line. A line without `<` or `>` reads
 * as `malformed: "ident"`, one without a number then a `+`/`-` zone after its last `>` as
 * `malformed: "date"` (git's "person only"): git walks and prints such objects, so reading
 * never refuses one; writing it back does ({@link formatPersonIdent}). A malformed ident's
 * timestamp is the one git's walks read (commit.c `parse_commit_date`: the number after the
 * last `>`, else 0), its zone `+0000`, and its `raw` the line as given; git's formats print
 * it without a date.
 *
 * @param str String in format "Name <email> timestamp timezone"
 * @returns Parsed PersonIdent
 */
export function parsePersonIdent(str: string): PersonIdent {
  const len = str.length;
  const mailBegin = str.indexOf("<") + 1;
  const mailEnd = mailBegin > 0 ? str.indexOf(">", mailBegin) : -1;
  if (mailEnd < 0) {
    return {
      name: "",
      email: "",
      timestamp: walkDate(str),
      tzOffset: "+0000",
      malformed: "ident",
      raw: str,
    };
  }
  let nameEnd = mailBegin - 1;
  while (nameEnd > 0 && isSpace(str.charCodeAt(nameEnd - 1))) nameEnd--;
  const name = str.slice(0, nameEnd);
  const email = str.slice(mailBegin, mailEnd);
  // the date and zone follow the line's last '>' (an extra '>' in the email is skipped)
  let cp = str.lastIndexOf(">") + 1;
  while (cp < len && isSpace(str.charCodeAt(cp))) cp++;
  const dateBegin = cp;
  while (cp < len && isDigit(str.charCodeAt(cp))) cp++;
  const dateEnd = cp;
  while (cp < len && isSpace(str.charCodeAt(cp))) cp++;
  const sign = str[cp];
  const tzBegin = cp + 1;
  cp = tzBegin;
  while (cp < len && isDigit(str.charCodeAt(cp))) cp++;
  if (dateEnd === dateBegin || (sign !== "+" && sign !== "-") || cp === tzBegin) {
    return {
      name,
      email,
      timestamp: walkDate(str),
      tzOffset: "+0000",
      malformed: "date",
      raw: str,
    };
  }
  const timestamp = Number(str.slice(dateBegin, dateEnd));
  return { name, email, timestamp, tzOffset: `${sign}${zoneDigits(str.slice(tzBegin, cp))}` };
}

/**
 * Parse a reflog line's ident strictly (`Name <email> timestamp ±hhmm`), as git's reflog
 * readers (refs/files-backend.c `show_one_reflog_ent`) take a line that fails to read so
 * for corrupt; objects are read with {@link parsePersonIdent}.
 *
 * @throws Error if the format is invalid
 */
export function parseStrictPersonIdent(str: string): PersonIdent {
  const emailStart = str.lastIndexOf("<");
  const emailEnd = str.indexOf(">", emailStart);
  if (emailStart === -1 || emailEnd === -1) {
    throw new Error(`Invalid person ident format (no email): ${str}`);
  }
  const name = str.substring(0, emailStart).trim();
  const email = str.substring(emailStart + 1, emailEnd);
  const rest = str.substring(emailEnd + 1).trim();
  const space = rest.indexOf(" ");
  if (space < 0) {
    throw new Error(`Invalid person ident format (missing timestamp/timezone): ${str}`);
  }
  const first = rest.substring(0, space);
  const timestamp = parseInt(first, 10);
  if (Number.isNaN(timestamp)) {
    throw new Error(`Invalid timestamp in person ident: ${first}`);
  }
  const next = rest.indexOf(" ", space + 1);
  const tzOffset = next < 0 ? rest.substring(space + 1) : rest.substring(space + 1, next);
  if (!/^[+-]\d{4}$/.test(tzOffset)) {
    throw new Error(`Invalid timezone in person ident: ${tzOffset}`);
  }
  return { name, email, timestamp, tzOffset };
}

/**
 * The date git's walks give a malformed ident (commit.c `parse_commit_date`): the number
 * after the line's last `>` (blanks skipped), else 0. Printing ignores it: git's formats
 * show such an ident without a date.
 */
function walkDate(str: string): number {
  let cp = str.lastIndexOf(">");
  if (cp < 0) return 0;
  cp++;
  while (cp < str.length && isSpace(str.charCodeAt(cp))) cp++;
  const begin = cp;
  while (cp < str.length && isDigit(str.charCodeAt(cp))) cp++;
  return cp === begin ? 0 : Number(str.slice(begin, cp));
}

/**
 * The zone's digits as four, as git reads them (`strtol`: `+700` is seven hours, `+7` seven
 * minutes); longer ones are kept as they are.
 */
function zoneDigits(digits: string): string {
  return digits.length >= 4 ? digits : digits.padStart(4, "0");
}

/**
 * Create a PersonIdent for the current time
 *
 * @param name Person name
 * @param email Person email
 * @returns PersonIdent with current timestamp
 */
export function createPersonIdent(name: string, email: string): PersonIdent {
  const now = Math.floor(Date.now() / 1000);
  const tzOffsetMinutes = new Date().getTimezoneOffset();
  const tzSign = tzOffsetMinutes <= 0 ? "+" : "-";
  const tzAbsMinutes = Math.abs(tzOffsetMinutes);
  const tzHours = Math.floor(tzAbsMinutes / 60);
  const tzMins = tzAbsMinutes % 60;
  const tzOffset = `${tzSign}${tzHours.toString().padStart(2, "0")}${tzMins.toString().padStart(2, "0")}`;

  return { name, email, timestamp: now, tzOffset };
}

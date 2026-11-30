/**
 * git's boolean config values (`git_config_bool`, through `git_parse_maybe_bool`).
 *
 * @example
 * ```typescript
 * parseGitBool(true); // true: `[core] bare` (a key with no `=`)
 * parseGitBool(""); // false: `[core] bare =` (an empty value)
 * parseGitBool("Yes"); // true
 * parseGitBool("0x10"); // true: an integer, read as strtoimax with base 0
 * parseGitBool("0k"); // false
 * parseGitBool(" true"); // undefined: git refuses it ("bad boolean config value")
 * ```
 *
 * A key written without `=` has no value at all, which git reads as true; the config
 * readers here hand it over as the boolean `true`. A key written as `key =` has the empty
 * string as its value, which git reads as false. The spellings `true`/`yes`/`on` and
 * `false`/`no`/`off` match in any case; anything else must be an integer as `git_parse_int`
 * reads it (leading whitespace, a sign, decimal, `0x` hex or `0` octal digits, an optional
 * `k`/`m`/`g` unit), true when it is not zero. The integer must fit git's `int` with the unit
 * applied: within the range of an `int` (`2g` and `1.5` are refused). `-2147483648` itself is
 * accepted, as git 2.5x accepts it (git 2.43's `git_parse_signed` still refused it: an
 * off-by-one since fixed).
 *
 * @module
 */

/** git's `int` limit: `git_parse_int` refuses a magnitude above it (ERANGE). */
const INT_MAX = 2147483647;
const INT_MIN = -2147483648;

/** `get_unit_factor`: the unit's factor, undefined for anything but `k`/`m`/`g` or nothing. */
function unitFactor(unit: string): bigint | undefined {
  // strcasecmp folds ASCII only (the Kelvin sign is no `k`)
  switch (unit) {
    case "":
      return 1n;
    case "k":
    case "K":
      return 1024n;
    case "m":
    case "M":
      return 1024n * 1024n;
    case "g":
    case "G":
      return 1024n * 1024n * 1024n;
    default:
      return undefined;
  }
}

/**
 * A git boolean config value (`git_parse_maybe_bool`): `true` for a key with no `=`
 * (passed as the boolean `true`), false for the empty string, the boolean spellings in any
 * case, an integer (non-zero is true); undefined when unset or not a boolean, which git
 * refuses.
 */
export function parseGitBool(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    // the config reader hands `k = 1.5` over as the number 1.5; git refuses it, and any
    // integer outside its `int`
    return Number.isInteger(value) && value >= INT_MIN && value <= INT_MAX
      ? value !== 0
      : undefined;
  }
  const text = String(value);
  if (text === "") return false;
  const lower = text.toLowerCase();
  if (lower === "true" || lower === "yes" || lower === "on") return true;
  if (lower === "false" || lower === "no" || lower === "off") return false;
  const n = parseGitInt(text);
  return n === undefined ? undefined : n !== 0;
}

/**
 * A git integer config value (`git_config_int`, through `git_parse_int`): leading
 * whitespace, a sign, decimal, `0x` hex or `0` octal digits and an optional `k`/`m`/`g` unit,
 * within git's `int`; undefined when unset or not such an integer (a key without `=`
 * included), which git refuses ("bad numeric config value").
 *
 * @example
 * ```typescript
 * parseGitInt("6700"); // 6700
 * parseGitInt("1k"); // 1024
 * parseGitInt("0x10"); // 16
 * parseGitInt("lots"); // undefined
 * ```
 */
export function parseGitInt(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= INT_MIN && value <= INT_MAX ? value : undefined;
  }
  if (typeof value !== "string") return undefined;
  const n = parseGitIntWithReason(value);
  return typeof n === "number" ? n : undefined;
}

/** git's `intmax_t` limit: `strtoimax` sets ERANGE past it, before the unit is looked at. */
const INTMAX_MAX = (1n << 63n) - 1n;

/** git's `uintmax_t` limit: `strtoumax` sets ERANGE past it, before the unit is looked at. */
const UINTMAX_MAX = (1n << 64n) - 1n;

/**
 * `strtoimax`/`strtoumax` with base 0 over `value`: leading whitespace, a sign, then `0x` hex,
 * `0` octal or decimal digits, as far as they go (`089` reads `0`, leaving `89`; `0x` without
 * hex digits reads `0`, leaving `x`). Undefined when no digit starts the value (`end ==
 * value`).
 */
function scanGitNumber(
  value: string,
): { negative: boolean; magnitude: bigint; rest: string } | undefined {
  const m = /^[ \t\n\v\f\r]*([+-]?)(?:0[xX]([0-9a-fA-F]+)|0([0-7]*)|([1-9][0-9]*))/.exec(value);
  if (!m) return undefined;
  const magnitude =
    m[2] !== undefined
      ? BigInt(`0x${m[2]}`)
      : m[3] !== undefined
        ? m[3] === ""
          ? 0n
          : BigInt(`0o${m[3]}`)
        : BigInt(m[4] as string);
  return { negative: m[1] === "-", magnitude, rest: value.slice(m[0].length) };
}

/**
 * A git `int` config value with git's reason for refusing it (`git_parse_int` through
 * `git_parse_signed`, `die_bad_number`): the number, else `out of range` when the digits
 * overflow `intmax_t` (checked first, whatever follows them) or the value with its unit
 * leaves the `int`, else `invalid unit` (no digits, or a suffix other than `k`/`m`/`g`).
 *
 * @example
 * ```typescript
 * parseGitIntWithReason("2k"); // 2048
 * parseGitIntWithReason("9999999999x"); // "invalid unit"
 * parseGitIntWithReason("99999999999999999999x"); // "out of range": strtoimax's ERANGE
 * ```
 */
export function parseGitIntWithReason(value: string): number | "invalid unit" | "out of range" {
  const scanned = scanGitNumber(value);
  if (!scanned) return "invalid unit";
  const { negative, magnitude, rest } = scanned;
  if (magnitude > (negative ? INTMAX_MAX + 1n : INTMAX_MAX)) return "out of range";
  const factor = unitFactor(rest);
  if (factor === undefined) return "invalid unit";
  const product = magnitude * factor;
  if (product > (negative ? -BigInt(INT_MIN) : BigInt(INT_MAX))) return "out of range";
  return product === 0n ? 0 : Number(negative ? -product : product);
}

/** git's `unsigned long` limit on 64-bit hosts. */
const ULONG_MAX = (1n << 64n) - 1n;

/**
 * A git `unsigned long` config value (`git_config_ulong`, through `git_parse_ulong`): as
 * {@link parseGitInt}, but up to 2^64 - 1 and without a sign (a `-` anywhere is refused).
 * Gives git's reason for a value it refuses, `bad numeric config value '<v>' for '<key>':
 * <reason>`: `out of range` when the digits overflow `uintmax_t` (`strtoumax`'s ERANGE, checked
 * before the unit) or the value with its unit passes the limit, else `invalid unit` (not such a
 * number, a suffix other than `k`/`m`/`g`, a key without `=`, given as undefined). Values past 2^53 lose precision.
 *
 * @example
 * ```typescript
 * parseGitUlong("4g"); // 4294967296
 * parseGitUlong("-1"); // "invalid unit"
 * parseGitUlong("99999999999g"); // "out of range"
 * ```
 */
export function parseGitUlong(value: string | undefined): number | "invalid unit" | "out of range" {
  if (value === undefined || value.includes("-")) return "invalid unit";
  const scanned = scanGitNumber(value);
  if (!scanned) return "invalid unit";
  if (scanned.magnitude > UINTMAX_MAX) return "out of range"; // strtoumax's ERANGE first
  const factor = unitFactor(scanned.rest);
  if (factor === undefined) return "invalid unit";
  const magnitude = scanned.magnitude * factor;
  if (magnitude > ULONG_MAX) return "out of range";
  return Number(magnitude);
}

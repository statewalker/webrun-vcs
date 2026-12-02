/**
 * `git read-tree`'s command line as builtin/read-tree.c parses it: its option table read by
 * parse-options.c (long options abbreviated, negated with `no-`, ambiguities refused), the
 * callbacks' deaths, then the arguments left (the tree-ishes).
 *
 * ```typescript
 * const parsed = parseReadTreeArgv(["-u", "-m", "--aggressive", "--theirs", base, "HEAD", id]);
 * // { death: { exitCode: 129, stderr: ["error: unknown option `theirs'"] } }
 * parseReadTreeArgv(["-m", "--ag", base, "HEAD", id]);
 * // { options: { merge: true, aggressive: true, ... }, trees: [base, "HEAD", id] }
 * ```
 *
 * git-merge-resolve hands `--<option>` of every `-X <option>` to its read-tree, so these are
 * the rules a resolve merge's `-X` meets. Usage text (printed by git after an unknown or
 * ambiguous option and for `--help`) is left out, as for every plumbing command here.
 */

import { parseGitBool } from "@statewalker/vcs-utils";

/** What read-tree's options set (unpack_trees_options and the command's own variables). */
export interface ReadTreeArgvOptions {
  /** `--super-prefix=<prefix>` (hidden) */
  superPrefix?: string;
  /** `--index-output=<file>` */
  indexOutput?: string;
  /** `--empty` */
  empty: boolean;
  /** `-v`, `--verbose` (counted) */
  verbose: number;
  /** `-m` */
  merge: boolean;
  /** `--trivial` */
  trivial: boolean;
  /** `--aggressive` */
  aggressive: boolean;
  /** `--reset` */
  reset: boolean;
  /** `--prefix=<subdirectory>/` */
  prefix?: string;
  /** `-u` */
  update: boolean;
  /** `-i` */
  indexOnly: boolean;
  /** `-n`, `--dry-run` */
  dryRun: boolean;
  /** `--no-sparse-checkout` */
  skipSparseCheckout: boolean;
  /** `--debug-unpack` */
  debugUnpack: boolean;
  /** `--[no-]recurse-submodules[=<bool>]`: unset when not given */
  recurseSubmodules?: boolean;
  /** `-q`, `--quiet` (counted) */
  quiet: number;
}

/** read-tree's death while parsing: its exit status and stderr (usage text left out). */
export interface ReadTreeArgvDeath {
  exitCode: number;
  stderr: string[];
}

export type ReadTreeArgv =
  | {
      options: ReadTreeArgvOptions;
      trees: string[];
      /**
       * `--help`/`--help-all` under 2.56: the usage printed on stdout and read-tree done,
       * exit 0 (2.56's parse_options exits 0 for a help that is no error), nothing read
       */
      help?: boolean;
      death?: undefined;
    }
  | { death: ReadTreeArgvDeath };

type Kind = "bool" | "countup" | "string" | "callback";

interface OptionSpec {
  short?: string;
  long?: string;
  kind: Kind;
  key: keyof ReadTreeArgvOptions | "excludePerDirectory";
  /** PARSE_OPT_NONEG */
  noneg?: boolean;
  /** PARSE_OPT_OPTARG */
  optarg?: boolean;
}

/**
 * builtin/read-tree.c's `read_tree_options`, in table order (the order decides which two
 * candidates an ambiguity names). OPT_BOOL and OPT_COUNTUP take no value (PARSE_OPT_NOARG).
 */
const TABLE: readonly OptionSpec[] = [
  { long: "super-prefix", kind: "string", key: "superPrefix" },
  { long: "index-output", kind: "callback", key: "indexOutput", noneg: true },
  { long: "empty", kind: "bool", key: "empty" },
  { short: "v", long: "verbose", kind: "countup", key: "verbose" },
  { short: "m", kind: "bool", key: "merge" },
  { long: "trivial", kind: "bool", key: "trivial" },
  { long: "aggressive", kind: "bool", key: "aggressive" },
  { long: "reset", kind: "bool", key: "reset" },
  { long: "prefix", kind: "string", key: "prefix", noneg: true },
  { short: "u", kind: "bool", key: "update" },
  { long: "exclude-per-directory", kind: "callback", key: "excludePerDirectory", noneg: true },
  { short: "i", kind: "bool", key: "indexOnly" },
  { short: "n", long: "dry-run", kind: "bool", key: "dryRun" },
  { long: "no-sparse-checkout", kind: "bool", key: "skipSparseCheckout" },
  { long: "debug-unpack", kind: "bool", key: "debugUnpack" },
  { long: "recurse-submodules", kind: "callback", key: "recurseSubmodules", optarg: true },
  { short: "q", long: "quiet", kind: "countup", key: "quiet" },
];

const noArg = (o: OptionSpec) => o.kind === "bool" || o.kind === "countup";

/** parse-options' `enum opt_parsed`. */
const LONG = 0;
const SHORT = 1;
const UNSET = 2;

/** Thrown to end the parse: an `error()` (exit 129) or a callback's `die()` (exit 128). */
class Stop extends Error {
  constructor(
    readonly exitCode: number,
    readonly line: string,
  ) {
    super(line);
  }
}

/** parse-options' `optname`. */
function optname(o: OptionSpec, flags: number): string {
  if (flags & SHORT) return `switch \`${o.short}'`;
  if (flags & UNSET) return `option \`no-${o.long}'`;
  return `option \`${o.long}'`;
}

/**
 * Parses read-tree's argv (without `read-tree`) as git's `parse_options` does. `compatibility`
 * picks parse_long_opt's version: 2.43's matched negations by rewriting each name, 2.5x's
 * (from 2.45) strips `no-` from the argument once, which changes some ambiguities' names;
 * "2.56" also exits 0 after `--help`/`--help-all` (129 before 2.56).
 */
export function parseReadTreeArgv(
  argv: readonly string[],
  compatibility: "2.43" | "2.56" = "2.56",
): ReadTreeArgv {
  const options: ReadTreeArgvOptions = {
    empty: false,
    verbose: 0,
    merge: false,
    trivial: false,
    aggressive: false,
    reset: false,
    update: false,
    indexOnly: false,
    dryRun: false,
    skipSparseCheckout: false,
    debugUnpack: false,
    quiet: 0,
  };
  const trees: string[] = [];
  /** parse-options' `p->opt`: the value after `=` */
  let opt: string | undefined;
  let i = 0;

  const getArg = (o: OptionSpec, flags: number): string => {
    if (opt !== undefined) {
      const value = opt;
      opt = undefined;
      return value;
    }
    if (i + 1 < argv.length) return argv[++i] as string;
    throw new Stop(129, `error: ${optname(o, flags)} requires a value`);
  };

  const callback = (o: OptionSpec, arg: string | undefined, unset: boolean) => {
    switch (o.key) {
      case "indexOutput":
        options.indexOutput = arg;
        return;
      case "excludePerDirectory":
        // exclude_per_directory_cb (-u comes first in git-merge-resolve's argv)
        if (!options.update) {
          throw new Stop(128, "fatal: --exclude-per-directory is meaningless unless -u");
        }
        if (arg !== ".gitignore") {
          throw new Stop(128, "fatal: --exclude-per-directory argument must be .gitignore");
        }
        return;
      case "recurseSubmodules": {
        // option_parse_recurse_submodules_worktree_updater
        if (unset) options.recurseSubmodules = false;
        else if (arg === undefined) options.recurseSubmodules = true;
        else {
          const value = parseGitBool(arg);
          if (value === undefined) {
            throw new Stop(128, `fatal: bad ${o.long} argument: ${arg}`);
          }
          options.recurseSubmodules = value;
        }
        return;
      }
    }
  };

  /** parse-options' `do_get_value` */
  const getValue = (o: OptionSpec, flags: number) => {
    const unset = (flags & UNSET) !== 0;
    if (unset && opt !== undefined) {
      throw new Stop(129, `error: ${optname(o, flags)} takes no value`);
    }
    if (unset && o.noneg) throw new Stop(129, `error: ${optname(o, flags)} isn't available`);
    if (!(flags & SHORT) && opt !== undefined && noArg(o)) {
      throw new Stop(129, `error: ${optname(o, flags)} takes no value`);
    }
    const record = options as unknown as Record<string, unknown>;
    switch (o.kind) {
      case "bool":
        record[o.key] = !unset;
        return;
      case "countup": {
        const count = Math.max(0, record[o.key] as number);
        record[o.key] = unset ? 0 : count + 1;
        return;
      }
      case "string":
        record[o.key] = unset ? undefined : getArg(o, flags);
        return;
      case "callback":
        if (unset) callback(o, undefined, true);
        else if (o.optarg && opt === undefined) callback(o, undefined, false);
        else callback(o, getArg(o, flags), false);
        return;
    }
  };

  type Found = { option: OptionSpec; flags: number };
  const ambiguity = (arg: string, ambiguous: Found, abbrev: Found) =>
    new Stop(
      129,
      `error: ambiguous option: ${arg} (could be --${ambiguous.flags & UNSET ? "no-" : ""}${
        ambiguous.option.long
      } or --${abbrev.flags & UNSET ? "no-" : ""}${abbrev.option.long})`,
    );

  /** parse-options.c's `parse_long_opt` of git 2.43; false: unknown */
  const parseLong243 = (arg: string): boolean => {
    const eq = arg.indexOf("=");
    const argEnd = eq < 0 ? arg.length : eq;
    let abbrev: Found | undefined;
    let ambiguous: Found | undefined;
    for (const o of TABLE) {
      if (!o.long) continue;
      let longName = o.long;
      let flags = LONG;
      let optFlags = LONG;
      let rest: string | undefined;
      // `again:` of the C code
      for (;;) {
        rest = arg.startsWith(longName) ? arg.slice(longName.length) : undefined;
        if (rest !== undefined) break;
        const isAbbreviated = () => {
          if (abbrev) ambiguous = abbrev;
          if (!(flags & UNSET) && argEnd < arg.length) opt = arg.slice(argEnd + 1);
          abbrev = { option: o, flags: flags ^ optFlags };
        };
        // abbreviated?
        if (longName.startsWith(arg.slice(0, argEnd))) {
          isAbbreviated();
          break;
        }
        if (o.noneg) break;
        // negated and abbreviated very much?
        if ("no-".startsWith(arg)) {
          flags |= UNSET;
          isAbbreviated();
          break;
        }
        // negated?
        if (!arg.startsWith("no-")) {
          if (longName.startsWith("no-")) {
            longName = longName.slice(3);
            optFlags |= UNSET;
            continue;
          }
          break;
        }
        flags |= UNSET;
        if (arg.slice(3).startsWith(longName)) {
          rest = arg.slice(3 + longName.length);
          break;
        }
        // abbreviated and negated?
        if (longName.startsWith(arg.slice(3))) isAbbreviated();
        break;
      }
      if (rest === undefined) continue;
      if (rest) {
        if (!rest.startsWith("=")) continue;
        opt = rest.slice(1);
      }
      getValue(o, flags ^ optFlags);
      return true;
    }
    if (ambiguous && abbrev) throw ambiguity(arg, ambiguous, abbrev);
    if (abbrev) {
      getValue(abbrev.option, abbrev.flags);
      return true;
    }
    return false;
  };

  /** parse-options.c's `parse_long_opt` of git 2.45 and later; false: unknown */
  const parseLong256 = (arg: string): boolean => {
    const eq = arg.indexOf("=");
    const argEnd = eq < 0 ? arg.length : eq;
    let argStart = arg;
    let flags = LONG;
    let noNo = false;
    if (argStart.startsWith("no-")) {
      argStart = argStart.slice(3);
      if (argStart.startsWith("no-")) {
        argStart = argStart.slice(3);
        noNo = true;
      } else flags |= UNSET;
    }
    const abbrevEnd = argEnd - (arg.length - argStart.length);
    let abbrev: Found | undefined;
    let ambiguous: Found | undefined;
    const register = (option: OptionSpec, f: number) => {
      // is_alias never holds: read-tree has no alias groups
      if (abbrev) ambiguous = abbrev;
      abbrev = { option, flags: f };
    };
    for (const o of TABLE) {
      if (!o.long) continue;
      let longName = o.long;
      let optFlags = LONG;
      const allowUnset = !o.noneg;
      if (longName.startsWith("no-")) {
        longName = longName.slice(3);
        optFlags |= UNSET;
      } else if (noNo) continue;
      if ((flags ^ optFlags) & UNSET && !allowUnset) continue;
      if (argStart.startsWith(longName)) {
        const rest = argStart.slice(longName.length);
        if (rest.startsWith("=")) opt = rest.slice(1);
        else if (rest) continue;
        getValue(o, flags ^ optFlags);
        return true;
      }
      // abbreviated?
      if (longName.startsWith(argStart.slice(0, Math.max(0, abbrevEnd)))) {
        register(o, flags ^ optFlags);
      }
      // negated and abbreviated very much?
      if (allowUnset && "no-".startsWith(arg)) register(o, UNSET ^ optFlags);
    }
    if (ambiguous && abbrev) throw ambiguity(arg, ambiguous, abbrev);
    if (abbrev) {
      if (argEnd < arg.length) opt = arg.slice(argEnd + 1);
      getValue(abbrev.option, abbrev.flags);
      return true;
    }
    return false;
  };

  const parseShort = (arg: string) => {
    // parse_short_opt over every character of a cluster (no read-tree switch takes a value)
    for (const c of arg.slice(1)) {
      const o = TABLE.find((t) => t.short === c);
      if (!o) throw new Stop(129, `error: unknown switch \`${c}'`);
      getValue(o, SHORT);
    }
  };

  try {
    for (; i < argv.length; i++) {
      const arg = argv[i] as string;
      opt = undefined;
      if (!arg.startsWith("-") || arg.length === 1) {
        trees.push(arg);
        continue;
      }
      if (arg[1] !== "-") {
        parseShort(arg);
        continue;
      }
      const name = arg.slice(2);
      if (name === "" || name === "end-of-options") {
        trees.push(...argv.slice(i + 1));
        break;
      }
      // parse-options' internal help: usage on stdout, exit 129 (2.56: exit 0)
      if (name === "help" || name === "help-all") {
        if (compatibility === "2.56") return { options, trees, help: true };
        throw new Stop(129, "");
      }
      const known = compatibility === "2.43" ? parseLong243(name) : parseLong256(name);
      if (!known) throw new Stop(129, `error: unknown option \`${name}'`);
    }
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    return {
      death: { exitCode: error.exitCode, stderr: error.line ? [error.line] : [] },
    };
  }
  return { options, trees };
}

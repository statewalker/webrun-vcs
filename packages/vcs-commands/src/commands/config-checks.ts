/**
 * git's config callbacks die on the first value they refuse, in the configuration's order:
 * builtin/commit.c's `git_commit_config` → `git_status_config` → `git_diff_ui_config`, or
 * builtin/clean.c's `git_clean_config`, are one pass over every variable. A command that
 * checks several keys runs their checks here, one entry at a time in that order, so the
 * first bad value in file order decides the death and its `in file <f> at line <n>`.
 *
 * @example
 * ```typescript
 * checkConfigInOrder(workingCopy, [columnCheck("clean"), boolCheck("clean.requireForce")]);
 * ```
 *
 * @module
 */

import { parseGitBool } from "@statewalker/vcs-utils";
import type { WorkingCopy } from "@statewalker/vcs-working-tree";
import { InvalidConfigError } from "../errors/index.js";
import { type ConfigValueWhere, RemoteConfigStore } from "../remote-config/index.js";
import { parseGitColor } from "./config-value-types.js";
import { badConfigVariableLine, readColorBool } from "./diff-color-config.js";

/** One variable as a config callback sees it: canonical key, text, where it was read. */
export type ConfigCheckEntry = ConfigValueWhere & { key: string };

/** One of a config callback's checks. */
export interface ConfigEntryCheck {
  /** Whether the check looks at `key` (canonical: section and name lower case) */
  matches(key: string): boolean;
  /** Checks one value, in the configuration's order (state may carry over): throws git's death */
  check(entry: ConfigCheckEntry): void;
}

/**
 * Runs `checks` over every variable in the configuration's order, each entry handed to every
 * check that matches it, so the first value git refuses decides the death. A config that
 * cannot list its variables in order runs each check over its matching values of
 * `fallbackKeys` instead, one check after the other.
 *
 * @throws InvalidConfigError (or the check's error) for the first value git refuses
 */
export function checkConfigInOrder(
  workingCopy: WorkingCopy,
  checks: readonly ConfigEntryCheck[],
  fallbackKeys: readonly string[] = [],
): void {
  if (!workingCopy.config || checks.length === 0) return;
  const config = RemoteConfigStore.from(workingCopy);
  const entries = config.allEntriesWithOrigin();
  if (entries) {
    for (const entry of entries) {
      for (const c of checks) if (c.matches(entry.key)) c.check(entry);
    }
    return;
  }
  for (const c of checks) {
    for (const key of fallbackKeys) {
      const canonical = canonicalKey(key);
      if (!c.matches(canonical)) continue;
      for (const where of config.valuesWithOrigin(key)) c.check({ key: canonical, ...where });
    }
  }
}

/** A key's canonical form: section and name lower case, a subsection as written. */
function canonicalKey(key: string): string {
  const first = key.indexOf(".");
  const last = key.lastIndexOf(".");
  if (first < 0) return key.toLowerCase();
  return first === last
    ? key.toLowerCase()
    : `${key.slice(0, first).toLowerCase()}${key.slice(first, last)}${key.slice(last).toLowerCase()}`;
}

/**
 * A boolean `git_config_bool` reads: a value it refuses dies `fatal: bad boolean config value
 * '<value>' for '<key>'` (a `die`, no location); a variable without `=` is true.
 */
export function boolCheck(key: string): ConfigEntryCheck {
  const lower = key.toLowerCase();
  return {
    matches: (k) => k === lower,
    check({ text }) {
      if (text === undefined || parseGitBool(text) !== undefined) return;
      throw new InvalidConfigError(key, `fatal: bad boolean config value '${text}' for '${lower}'`);
    },
  };
}

/** A color bool `git_config_colorbool` reads (`color.ui`, `color.interactive`). */
export function colorBoolCheck(key: string): ConfigEntryCheck {
  const lower = key.toLowerCase();
  return {
    matches: (k) => k === lower,
    check({ key: k, text }) {
      readColorBool(k, text);
    },
  };
}

/**
 * Color slots read through `color_parse` (`color.interactive.<slot>`): a slot `slots` does
 * not list is ignored, a known one without a value (`config_error_nonbool`) or with a value
 * git refuses dies.
 */
export function colorSlotCheck(
  prefix: string,
  slots: readonly string[],
  compatibility: "2.43" | "2.56" = "2.56",
): ConfigEntryCheck {
  const lower = `${prefix.toLowerCase()}.`;
  const known = new Set(slots.map((s) => s.toLowerCase()));
  return {
    matches: (k) => k.startsWith(lower) && known.has(k.slice(lower.length).toLowerCase()),
    check({ key, text, file, line }) {
      if (text === undefined) {
        throw new InvalidConfigError(
          key,
          `error: missing value for '${key}'\n${badConfigVariableLine(key, file, line)}`,
        );
      }
      if (parseGitColor(text, compatibility) === undefined) {
        throw new InvalidConfigError(
          key,
          `error: invalid color value: ${text}\n${badConfigVariableLine(key, file, line)}`,
        );
      }
    },
  };
}

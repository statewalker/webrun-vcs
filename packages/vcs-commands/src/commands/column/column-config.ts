/**
 * The column settings of a command as git reads them: `column.ui` and `column.<command>`
 * in the configuration's order (git_column_config), then the command line's `--column`.
 *
 * @module
 */

import type { WorkingCopy } from "@statewalker/vcs-working-tree";

import { InvalidConfigError } from "../../errors/index.js";
import { RemoteConfigStore } from "../../remote-config/index.js";
import type { ConfigEntryCheck } from "../config-checks.js";
import { hostEnvironmentOf } from "../git-ident.js";
import {
  applyColumnOption,
  finalizeColopts,
  readColumnConfig,
  termColumns,
} from "./column-layout.js";

/**
 * `colopts` from `column.ui` and `column.<command>` (none: `column.ui` alone).
 *
 * @throws InvalidConfigError with git's lines for a value git refuses (exit 128)
 */
export function columnConfigOf(workingCopy: WorkingCopy, command?: string): number {
  if (!workingCopy.config) return 0;
  const config = RemoteConfigStore.from(workingCopy);
  const keys = command === undefined ? ["column.ui"] : ["column.ui", `column.${command}`];
  const entries = (
    config.entriesWithOriginFor(keys) ??
    keys.flatMap((key) => config.valuesWithOrigin(key).map((where) => ({ key, ...where })))
  ).map(({ key, text, file, line }) => ({
    key: key.toLowerCase(),
    value: text,
    ...(file !== undefined ? { file } : {}),
    ...(line !== undefined ? { line } : {}),
  }));
  const read = readColumnConfig(entries, command);
  if ("message" in read) throw new InvalidConfigError(read.key, read.message);
  return read.colopts;
}

/**
 * `git_column_config` as one check of a command's config pass ({@link checkConfigInOrder}):
 * `column.ui` and `column.<command>` in order, a value git refuses dying with git's lines.
 */
export function columnCheck(command?: string): ConfigEntryCheck {
  let colopts = 0;
  return {
    matches: (key) => key === "column.ui" || (command !== undefined && key === `column.${command}`),
    check({ key, text, file, line }) {
      const read = readColumnConfig(
        [
          {
            key,
            value: text,
            ...(file !== undefined ? { file } : {}),
            ...(line !== undefined ? { line } : {}),
          },
        ],
        command,
        colopts,
      );
      if ("message" in read) throw new InvalidConfigError(read.key, read.message);
      colopts = read.colopts;
    },
  };
}

/**
 * A listing's finalized `colopts`: the configuration's, then `option` (`--column`,
 * `--column=<options>`, `--no-column`), `auto` off (no terminal).
 *
 * @throws InvalidConfigError for a bad configured value, ColumnOptionError for a bad option
 */
export function columnSettingsOf(
  workingCopy: WorkingCopy,
  command: string,
  option: string | boolean | undefined,
): number {
  let colopts = columnConfigOf(workingCopy, command);
  if (option !== undefined) colopts = applyColumnOption(colopts, option);
  return finalizeColopts(colopts);
}

/** term_columns: the explicit width, else the host's `$COLUMNS`, else 80. */
export function terminalColumnsOf(workingCopy: WorkingCopy, explicit?: number): number {
  if (explicit !== undefined && explicit > 0) return explicit;
  return termColumns(hostEnvironmentOf(workingCopy)?.columns);
}

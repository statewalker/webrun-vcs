/**
 * The colors of `git status` (and `git commit --dry-run`) as builtin/commit.c's
 * `git_status_config` reads them: `color.status` or `status.color` (a color bool, the last
 * one read wins), else `color.ui`; the slots through `color.status.<slot>` or
 * `status.color.<slot>` (`header`, `updated` or `added`, `changed`, `untracked`,
 * `noBranch`, `unmerged`, `localBranch`, `remoteBranch`, `branch`), each parsed as git's
 * colors. A slot git does not know is ignored, a known one without a value or with a value
 * git refuses dies as git dies. Without a terminal `auto` means no color.
 *
 * @example
 * ```typescript
 * const colors = readStatusColors(workingCopy); // undefined: no color
 * formatStatusText(status, header, { format: "short", colors });
 * ```
 *
 * @module
 */

import type { WorkingCopy } from "@statewalker/vcs-working-tree";

import { InvalidConfigError } from "../errors/index.js";
import { RemoteConfigStore } from "../remote-config/index.js";
import { parseGitColor } from "./config-value-types.js";
import { badConfigVariableLine, readColorBool } from "./diff-color-config.js";
import { DEFAULT_STATUS_COLORS, type StatusColors } from "./status-format.js";

/** builtin/commit.c's `color_status_slots` (and `added`), by lowercased name */
const STATUS_SLOTS: Record<string, keyof StatusColors> = {
  header: "header",
  updated: "updated",
  added: "updated",
  changed: "changed",
  untracked: "untracked",
  nobranch: "noBranch",
  unmerged: "unmerged",
  localbranch: "localBranch",
  remotebranch: "remoteBranch",
  branch: "branch",
};

/** What the caller says about colors (each unset: the configuration's) */
export interface StatusColorOptions {
  /** A color option: true is `always`, false `never` */
  color?: boolean | "always" | "never" | "auto";
  /** 2.43 knows no `#rgb` colors (default 2.56) */
  compatibility?: "2.43" | "2.56";
}

/**
 * The palette of status's human formats, or undefined for no color.
 *
 * @throws InvalidConfigError for a value git refuses (exit 128)
 */
export function readStatusColors(
  workingCopy: WorkingCopy,
  options: StatusColorOptions = {},
): StatusColors | undefined {
  const compatibility = options.compatibility ?? "2.56";
  const colors: StatusColors = { ...DEFAULT_STATUS_COLORS };
  let ui: "never" | "always" | "auto" | undefined;
  let status: "never" | "always" | "auto" | undefined;
  const entries = workingCopy.config
    ? (RemoteConfigStore.from(workingCopy).allEntriesWithOrigin() ?? [])
    : [];
  for (const { key, text, file, line } of entries) {
    if (key === "color.ui") ui = readColorBool(key, text);
    else if (key === "color.status" || key === "status.color") status = readColorBool(key, text);
    else if (key.startsWith("color.status.") || key.startsWith("status.color.")) {
      const slot = STATUS_SLOTS[key.slice(13).toLowerCase()];
      if (!slot) continue;
      if (text === undefined) {
        throw new InvalidConfigError(
          key,
          `error: missing value for '${key}'\n${badConfigVariableLine(key, file, line)}`,
        );
      }
      const color = parseGitColor(text, compatibility);
      if (color === undefined) {
        throw new InvalidConfigError(
          key,
          `error: invalid color value: ${text}\n${badConfigVariableLine(key, file, line)}`,
        );
      }
      colors[slot] = color;
    }
  }
  let want = status ?? ui ?? "auto";
  if (options.color !== undefined) {
    want = options.color === true ? "always" : options.color === false ? "never" : options.color;
  }
  return want === "always" ? colors : undefined;
}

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
import type { ConfigEntryCheck } from "./config-checks.js";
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
  const check = statusColorCheck(compatibility, (read) => {
    if (read.ui) ui = read.ui;
    if (read.status) status = read.status;
    if (read.slot) colors[read.slot[0]] = read.slot[1];
  });
  for (const entry of entries) if (check.matches(entry.key)) check.check(entry);
  let want = status ?? ui ?? "auto";
  if (options.color !== undefined) {
    want = options.color === true ? "always" : options.color === false ? "never" : options.color;
  }
  return want === "always" ? colors : undefined;
}

/** What one variable told {@link statusColorCheck}. */
interface StatusColorRead {
  ui?: "never" | "always" | "auto";
  status?: "never" | "always" | "auto";
  slot?: [keyof StatusColors, string];
}

/**
 * `git_status_config`'s colors as one check of a command's config pass
 * ({@link checkConfigInOrder}): `color.ui`, `color.status`/`status.color` and the known
 * slots, a value git refuses dying with git's lines.
 */
export function statusColorCheck(
  compatibility: "2.43" | "2.56" = "2.56",
  onRead?: (read: StatusColorRead) => void,
): ConfigEntryCheck {
  return {
    matches: (key) =>
      key === "color.ui" ||
      key === "color.status" ||
      key === "status.color" ||
      ((key.startsWith("color.status.") || key.startsWith("status.color.")) &&
        STATUS_SLOTS[key.slice(13).toLowerCase()] !== undefined),
    check({ key, text, file, line }) {
      if (key === "color.ui") {
        onRead?.({ ui: readColorBool(key, text) });
        return;
      }
      if (key === "color.status" || key === "status.color") {
        onRead?.({ status: readColorBool(key, text) });
        return;
      }
      const slot = STATUS_SLOTS[key.slice(13).toLowerCase()] as keyof StatusColors;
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
      onRead?.({ slot: [slot, color] });
    },
  };
}

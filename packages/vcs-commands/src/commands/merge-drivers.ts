/**
 * Merge drivers (git's `merge` attribute and `merge.<driver>.*`): the builtin `text`,
 * `binary` and `union` drivers are merge-ort's own; a host may register its drivers as
 * callbacks, much as it registers filter drivers. A configured `merge.<driver>.driver` with
 * no registered driver runs as git's `ll_ext_merge` runs it, through the host's hook runner
 * ({@link MergeDriverCommandRunner}, `merge-driver-command.ts`); without a runner the path
 * is a conflict keeping ours, with a warning.
 *
 * @example
 * ```typescript
 * installMergeDrivers(workingCopy, {
 *   // `*.json merge=keep-ours` in .gitattributes
 *   "keep-ours": createMergeDriver(async ({ ours }) => ({ content: ours, conflict: false })),
 * });
 * await git.merge().include("feature").call();
 * ```
 */

import {
  type ConflictStyle,
  type LineMergeOptions,
  mergeLines,
  parseGitBool,
} from "@statewalker/vcs-utils";
import type { WorkingCopy, Worktree } from "@statewalker/vcs-working-tree";
import { GitApiError } from "../errors/index.js";
import { RemoteConfigStore } from "../remote-config/index.js";
import { SimilarityIndex } from "../rename/index.js";
import { configBool, configValue } from "./merge-config.js";
import type { MergeAttributes, OrtMergeOptions } from "./ort-merge.js";

/** A `merge` attribute: set, unset, a driver name, or unspecified. */
export type MergeAttributeValue = true | false | string | undefined;

/** What a merge driver gets (git's `%O`, `%A`, `%B`, `%L`, `%P`, `%S`, `%X`, `%Y`). */
export interface MergeDriverInput {
  /** The path being merged */
  path: string;
  /** The merge base's content (empty when there is none) */
  base: Uint8Array;
  /** Our content */
  ours: Uint8Array;
  /** Their content */
  theirs: Uint8Array;
  /** The base's name (`%S`), ours (`%X`), theirs (`%Y`) */
  baseLabel: string;
  oursLabel: string;
  theirsLabel: string;
  /** The conflict marker length to use (`%L`) */
  markerSize: number;
  /**
   * The command git would run (`merge.<driver>.driver`), when the configuration has one: a
   * host that runs commands runs it (its `%O`, `%A`, `%B` temporary files of the three
   * versions, `%A` read back as the result), others ignore it
   */
  command?: string;
}

/**
 * What a merge driver gives back: the merged content, and whether it holds conflicts (git:
 * the command exited with a status from 1 to 128). `error` is a driver that could not merge
 * at all (git: the command died of a signal): the merge stops with git's `error: failed to
 * execute internal merge`, as ll_ext_merge's `LL_MERGE_ERROR`; a driver that throws is
 * taken the same way.
 */
export interface MergeDriverResult {
  content: Uint8Array;
  conflict: boolean;
  error?: boolean;
}

/** A merge driver a host registers. */
export interface MergeDriver {
  merge(input: MergeDriverInput): Promise<MergeDriverResult>;
  /**
   * The driver used for the merges of merge bases that build a virtual base
   * (`merge.<driver>.recursive`); the configuration's value wins when it has one
   */
  recursive?: string;
}

/**
 * Runs a configured driver's command (`merge.<name>.driver`) for a path, as git's
 * `ll_ext_merge`: commands give one over their hook session
 * (`mergeDriverCommandRunnerOf`). A runner that cannot run the command answers a conflict
 * keeping ours.
 */
export interface MergeDriverCommandRunner {
  run(driver: string, command: string, input: MergeDriverInput): Promise<MergeDriverResult>;
}

/** Merge drivers by name. */
export type MergeDriverRegistry = ReadonlyMap<string, MergeDriver> | Record<string, MergeDriver>;

/** A merge driver from a callback. */
export function createMergeDriver(
  merge: (input: MergeDriverInput) => Promise<MergeDriverResult>,
  options: { recursive?: string } = {},
): MergeDriver {
  return { merge, ...(options.recursive ? { recursive: options.recursive } : {}) };
}

/**
 * A merge driver failed to run (ll_merge's `LL_MERGE_ERROR`): merge-ort gives up, the
 * merge's result `clean < 0`. git 2.5x reports it as `error: failed to execute internal
 * merge for <path>` (an ERROR path message, printed only for the outer merge: an inner
 * merge of merge bases fails without it); git 2.43 said `error: failed to execute internal
 * merge` and aborted on a failure in an inner merge.
 */
export class MergeDriverFailedError extends Error {
  constructor(
    /** The path whose merge failed */
    readonly path: string,
    /** Whether it failed in a merge of merge bases (merge-ort's call_depth > 0) */
    readonly inner = false,
  ) {
    super(`failed to execute internal merge for ${path}`);
    this.name = "MergeDriverFailedError";
  }

  /** The lines git 2.5x prints on stderr for it (none for an inner merge) */
  get lines(): string[] {
    return this.inner ? [] : [`error: ${this.message}`];
  }
}

/**
 * A path's merge driver is configured (`merge.<name>.*`) without a command
 * (`merge.<name>.driver`) and the host registers none of that name: git's `ll_ext_merge`
 * dies `fatal: custom merge driver <name> lacks command line.` (exit 128) before the merge
 * writes anything.
 */
export class MergeDriverCommandMissingError extends GitApiError {
  constructor(
    /** The driver's name */
    readonly driver: string,
  ) {
    super(`fatal: custom merge driver ${driver} lacks command line.`, { exitCode: 128 });
    this.name = "MergeDriverCommandMissingError";
  }
}

/** The driver registered under `name`, if any. */
export function lookupMergeDriver(
  registry: MergeDriverRegistry | undefined,
  name: string,
): MergeDriver | undefined {
  if (!registry) return undefined;
  if (registry instanceof Map) return registry.get(name);
  const record = registry as Record<string, MergeDriver>;
  return Object.hasOwn(record, name) ? record[name] : undefined;
}

const installed = new WeakMap<object, MergeDriverRegistry>();

/** Registers the merge drivers the merges of `workingCopy` use. */
export function installMergeDrivers(workingCopy: WorkingCopy, drivers: MergeDriverRegistry): void {
  installed.set(workingCopy, drivers);
}

/** The merge drivers registered for `workingCopy`. */
export function mergeDriversOf(workingCopy: WorkingCopy): MergeDriverRegistry | undefined {
  return installed.get(workingCopy);
}

/**
 * The driver for a path's `merge` attribute (git's `find_ll_merge_driver`): `text` when set
 * (or unspecified without `merge.default`), `binary` when unset, else the named driver: a
 * registered one, one the configuration names (`configured`: any `merge.<name>.*` key makes
 * `<name>` a user driver in git, winning over a builtin of that name), a builtin (`text`,
 * `binary`, `union`), or `text` for an unknown name.
 */
export function findMergeDriver(
  attr: MergeAttributeValue,
  drivers: MergeDriverRegistry | undefined,
  defaultDriver?: string,
  isConfigured?: (name: string) => boolean,
): { name: string; custom?: MergeDriver; configured?: boolean } {
  let name: string;
  if (attr === true) return { name: "text" };
  if (attr === false) return { name: "binary" };
  if (attr === undefined) {
    if (!defaultDriver) return { name: "text" };
    name = defaultDriver;
  } else name = attr;
  const custom = lookupMergeDriver(drivers, name);
  if (custom) return { name, custom };
  if (isConfigured?.(name)) return { name, configured: true };
  if (name === "binary" || name === "text" || name === "union") return { name };
  return { name: "text" };
}

/** The three versions of a path {@link lowLevelMerge} merges, with their marker labels. */
export interface LowLevelMergeInput {
  path: string;
  base: Uint8Array;
  ours: Uint8Array;
  theirs: Uint8Array;
  baseLabel: string;
  oursLabel: string;
  theirsLabel: string;
}

/** How {@link lowLevelMerge} merges (git's `ll_merge_options` and the path's attributes). */
export interface LowLevelMergeOptions {
  /** The path's `merge` and `conflict-marker-size` attributes */
  attributes?: MergeAttributes;
  /** Registered drivers, `merge.default`, `merge.<driver>.recursive` */
  drivers?: MergeDriverRegistry;
  defaultDriver?: string;
  recursiveDriver?: (name: string) => string | undefined;
  /** merge.<driver>.driver: the command a registered driver is given ({@link MergeDriverInput.command}) */
  driverCommand?: (name: string) => string | undefined;
  /**
   * Whether the configuration has a `merge.<name>` section (any `merge.<name>.*` key): such a
   * driver without a registered one dies when it has no `merge.<name>.driver`
   * ({@link MergeDriverCommandMissingError}), else runs that command through
   * {@link commandRunner}
   */
  configuredDriver?: (name: string) => boolean;
  /**
   * Runs a configured driver's command (git's `ll_ext_merge`); without one the path is a
   * conflict keeping ours (the command cannot run), never the builtin `text` merge
   */
  commandRunner?: MergeDriverCommandRunner;
  /** A merge of merge bases (`virtual_ancestor`): the recursive driver, the base on binary */
  virtualAncestor?: boolean;
  /** `-X ours` / `-X theirs` / `-X union` (ignored for a merge of merge bases) */
  favor?: "ours" | "theirs" | "union";
  style?: ConflictStyle;
  /** Added to the marker size (merge-ort's nested conflicts) */
  extraMarkerSize?: number;
  /** Files above this size are binary (core.bigFileThreshold; default 512 MiB) */
  bigFileThreshold?: number;
  /** The diff algorithm: merge-ort's histogram, `checkout -m`'s myers */
  algorithm?: LineMergeOptions["algorithm"];
  /** xdiff's whitespace bits (merge-ort's `-X ignore-space-change` and the like) */
  whitespace?: number;
}

/**
 * What {@link lowLevelMerge} gives: `binary` is git's `LL_MERGE_BINARY_CONFLICT`, `error`
 * its `LL_MERGE_ERROR` (a driver that failed to run).
 */
export interface LowLevelMergeResult {
  status: "ok" | "conflict" | "binary" | "error";
  content: Uint8Array;
}

/**
 * git's `ll_merge`: the driver of the path's `merge` attribute (text, binary, union or a
 * registered one) with the `conflict-marker-size` markers; binary content (or a `binary`
 * driver) keeps ours as a binary conflict, the base in a merge of merge bases.
 */
export async function lowLevelMerge(
  input: LowLevelMergeInput,
  options: LowLevelMergeOptions = {},
): Promise<LowLevelMergeResult> {
  const { path, base: orig, ours: src1, theirs: src2 } = input;
  const attrs = options.attributes ?? {};
  let markerSize = 7;
  const size = attrs.conflictMarkerSize;
  if (typeof size === "string") {
    const parsed = /^[+-]?\d+$/.test(size.trim()) ? Number.parseInt(size, 10) : Number.NaN;
    markerSize = Number.isNaN(parsed) || parsed <= 0 ? 7 : parsed;
  }
  const find = (attr: MergeAttributeValue) =>
    findMergeDriver(attr, options.drivers, options.defaultDriver, options.configuredDriver);
  let driver = find(attrs.merge);
  if (options.virtualAncestor && (driver.custom || driver.configured)) {
    // merge.<driver>.recursive wins over the registered driver's own; only user drivers
    // have one (the builtins' `recursive` is always NULL in git)
    const recursive = options.recursiveDriver?.(driver.name) ?? driver.custom?.recursive;
    if (recursive) driver = find(recursive);
  }
  const configuredCommand = driver.configured ? options.driverCommand?.(driver.name) : undefined;
  if (driver.configured && configuredCommand === undefined) {
    throw new MergeDriverCommandMissingError(driver.name);
  }
  markerSize += options.extraMarkerSize ?? 0;
  const favor = options.virtualAncestor ? undefined : options.favor;
  const binaryMerge = (): LowLevelMergeResult => {
    // ll_binary_merge: the base for an inner merge, else ours (or the favored side)
    if (options.virtualAncestor) return { status: "ok", content: orig };
    if (favor === "ours") return { status: "ok", content: src1 };
    if (favor === "theirs") return { status: "ok", content: src2 };
    return { status: "binary", content: src1 };
  };
  if (configuredCommand !== undefined) {
    // ll_ext_merge: the command through the host; none: it cannot run, a conflict keeping ours
    const runner = options.commandRunner;
    if (!runner) return { status: "conflict", content: src1 };
    let out: MergeDriverResult;
    try {
      out = await runner.run(driver.name, configuredCommand, {
        path,
        base: orig,
        ours: src1,
        theirs: src2,
        baseLabel: input.baseLabel,
        oursLabel: input.oursLabel,
        theirsLabel: input.theirsLabel,
        markerSize,
        command: configuredCommand,
      });
    } catch {
      return { status: "error", content: new Uint8Array(0) };
    }
    if (out.error) return { status: "error", content: out.content };
    return { status: out.conflict ? "conflict" : "ok", content: out.content };
  }
  if (driver.custom) {
    const command = options.driverCommand?.(driver.name);
    let out: MergeDriverResult;
    try {
      out = await driver.custom.merge({
        path,
        base: orig,
        ours: src1,
        theirs: src2,
        baseLabel: input.baseLabel,
        oursLabel: input.oursLabel,
        theirsLabel: input.theirsLabel,
        markerSize,
        ...(command !== undefined ? { command } : {}),
      });
    } catch {
      return { status: "error", content: new Uint8Array(0) };
    }
    if (out.error) return { status: "error", content: out.content };
    return { status: out.conflict ? "conflict" : "ok", content: out.content };
  }
  if (driver.name === "binary") return binaryMerge();
  const threshold = options.bigFileThreshold ?? 512 * 1024 * 1024;
  if (
    [orig, src1, src2].some((bytes) => bytes.length > threshold || SimilarityIndex.isBinary(bytes))
  ) {
    return binaryMerge();
  }
  const lines = mergeLines(orig, src1, src2, {
    oursLabel: input.oursLabel,
    theirsLabel: input.theirsLabel,
    baseLabel: input.baseLabel,
    style: options.style,
    favor: driver.name === "union" ? "union" : favor,
    markerSize,
    ...(options.algorithm ? { algorithm: options.algorithm } : {}),
    ...(options.whitespace ? { whitespace: options.whitespace } : {}),
  });
  return { status: lines.conflicts > 0 ? "conflict" : "ok", content: lines.content };
}

/** The attributes interface a content filter may offer (GitContentFilter's). */
interface AttributeReader {
  attributes?(
    path: string,
    names: readonly string[],
    context?: { direction: "checkin" | "checkout"; index?: unknown },
  ): Promise<Map<string, MergeAttributeValue>>;
  renormalize?(
    path: string,
    content: Uint8Array,
    context?: { direction: "checkin" | "checkout"; index?: unknown },
  ): Promise<Uint8Array>;
}

/**
 * The settings of a merge from the configuration and the worktree: `merge.renames`,
 * `merge.directoryRenames`, `merge.renameLimit`, `merge.renormalize`, `merge.default`,
 * `merge.<driver>.recursive`, the `merge` / `conflict-marker-size` attributes as merge-ort
 * reads them (the worktree's `.gitattributes`, as git reads them with no index of its own),
 * and the registered drivers.
 */
export function ortConfigOptions(
  workingCopy: WorkingCopy,
  worktree: Worktree | undefined,
  overrides: {
    renormalize?: boolean;
    /**
     * Read the attributes as `ll_merge` reads them for a path of the index (`checkout -m`):
     * the worktree's `.gitattributes`, then the index's (merge-ort's attribute index is
     * none)
     */
    indexAttributes?: boolean;
    /** Runs configured drivers' commands (the command's hook session: `mergeDriverCommandRunnerOf`) */
    commandRunner?: MergeDriverCommandRunner;
  } = {},
): Partial<OrtMergeOptions> {
  const out: Partial<OrtMergeOptions> = {};
  // merge.renames over diff.renames (`copies` counts as on)
  const renamesKey =
    configValue(workingCopy, "merge.renames") !== undefined ? "merge.renames" : "diff.renames";
  const renames = configValue(workingCopy, renamesKey)?.trim().toLowerCase();
  if (renames !== undefined && renames !== "copies" && renames !== "copy") {
    if (!configBool(workingCopy, renamesKey, true)) out.renames = false;
  }
  const dirRenamesValue = configValue(workingCopy, "merge.directoryRenames");
  if (dirRenamesValue !== undefined) {
    const dirRenames = parseGitBool(dirRenamesValue);
    if (dirRenames === false) out.directoryRenames = "false";
    else if (dirRenames === true) out.directoryRenames = "true";
    else if (dirRenamesValue.toLowerCase() === "conflict") out.directoryRenames = "conflict";
  }
  const limit =
    configValue(workingCopy, "merge.renameLimit") ?? configValue(workingCopy, "diff.renameLimit");
  if (limit !== undefined && /^-?\d+$/.test(limit.trim())) {
    const n = Number.parseInt(limit, 10);
    out.renameLimit = n <= 0 ? 7000 : n;
  }
  const renormalize = overrides.renormalize ?? configBool(workingCopy, "merge.renormalize", false);
  const defaultDriver = configValue(workingCopy, "merge.default");
  if (defaultDriver) out.defaultDriver = defaultDriver;
  out.recursiveDriver = (name) => configValue(workingCopy, `merge.${name}.recursive`);
  out.driverCommand = (name) => configValue(workingCopy, `merge.${name}.driver`);
  // read_merge_config: every `merge.<name>.<key>` makes <name> a user driver
  const configured = new Set(RemoteConfigStore.from(workingCopy).subsections("merge"));
  out.configuredDriver = (name) => configured.has(name);
  if (overrides.commandRunner) out.commandRunner = overrides.commandRunner;
  const drivers = mergeDriversOf(workingCopy);
  if (drivers) out.drivers = drivers;
  const filter = worktree?.contentFilter as AttributeReader | undefined;
  if (filter?.attributes) {
    const read = filter.attributes.bind(filter);
    // merge-ort's attribute index is empty (no merge.renormalize) or holds the merged
    // .gitattributes; the worktree's files are read first either way
    const context = overrides.indexAttributes
      ? { direction: "checkin" as const }
      : { direction: "checkin" as const, index: { attributesBlob: () => undefined } };
    out.attributes = async (path): Promise<MergeAttributes> => {
      const values = await read(path, ["merge", "conflict-marker-size"], context);
      return { merge: values.get("merge"), conflictMarkerSize: values.get("conflict-marker-size") };
    };
  }
  if (renormalize) {
    out.renormalize = true;
    if (filter?.renormalize) {
      const norm = filter.renormalize.bind(filter);
      out.renormalizeContent = (path, content) => norm(path, content);
    }
  }
  return out;
}

import type { FilesApi, History } from "@statewalker/vcs-core";
import {
  FileRawStorage,
  IncrementalMidxError,
  parseExpiryDate,
  RepackMidxError,
  type RepackResult,
  repack as storeRepack,
} from "@statewalker/vcs-store-files";
import { parseGitBool, parseGitInt } from "@statewalker/vcs-utils/encoding";
import { AttributesMemo, attributesSourceSetting } from "@statewalker/vcs-working-tree";
import { GitApiError } from "../errors/index.js";
import { GitCommand } from "../git-command.js";
import { RemoteConfigStore } from "../remote-config/index.js";
import { bareAttributesResolver } from "./attributes-source.js";
import { hostEnvironmentOf } from "./git-ident.js";
import { configValue } from "./merge-config.js";
import { worktreeIndexDeathLines } from "./worktree-index-names.js";

/** What `git repack` did. */
export interface RepackCommandResult {
  /** The store's repack (the new pack, the packs and loose objects removed), null when nothing was written. */
  repack: RepackResult | null;
  /** git's stdout: `Nothing new to pack.` when no pack was written (unless `--quiet`). */
  output: string[];
  /** git's warnings (`disabling bitmap writing, ...`), and the alternates' read errors. */
  warnings: string[];
}

/**
 * git_config_int of `config` as repack_config reads it: every value in config order, the last
 * one kept (`fallback` when unset), git's death on the first that is no number (`in file <f>`
 * when it comes from a file).
 */
function repackConfigInt(config: RemoteConfigStore, key: string, fallback: number): number {
  let result = fallback;
  for (const { text, file } of config.valuesWithOrigin(key)) {
    const n = text === undefined ? undefined : parseGitInt(text);
    if (n === undefined) {
      const where = file !== undefined ? ` in file ${file}` : "";
      throw new GitApiError(
        `fatal: bad numeric config value '${text ?? ""}' for '${key.toLowerCase()}'${where}: invalid unit`,
      );
    }
    result = n;
  }
  return result;
}

/**
 * repack_config's git_config_int death on the first unparsable `repack.midxSplitFactor` or
 * `repack.midxNewLayerThreshold` value, both keys in config order; undefined when all parse.
 */
function midxSettingsParseDeath(config: RemoteConfigStore): string | undefined {
  const keys = ["repack.midxSplitFactor", "repack.midxNewLayerThreshold"];
  for (const e of config.entriesWithOriginFor(keys) ?? []) {
    const n = e.text === undefined ? undefined : parseGitInt(e.text);
    if (n === undefined) {
      const where = e.file !== undefined ? ` in file ${e.file}` : "";
      return `fatal: bad numeric config value '${e.text ?? ""}' for '${e.key}'${where}: invalid unit`;
    }
  }
  return undefined;
}

/**
 * The deaths of git 2.55+'s repack on `repack.midxSplitFactor` and
 * `repack.midxNewLayerThreshold`, whatever the mode (repack_config, then cmd_repack's checks):
 * the `fatal:` line of the first refused value, or undefined. 2.43 reads neither.
 */
export function repackMidxSettingsDeath(
  config: RemoteConfigStore,
  compatibility: "2.43" | "2.56" | "2.57",
): string | undefined {
  if (compatibility === "2.43") return undefined;
  try {
    const parse = midxSettingsParseDeath(config);
    if (parse) return parse;
    const splitFactor = repackConfigInt(config, "repack.midxSplitFactor", 2);
    const threshold = repackConfigInt(config, "repack.midxNewLayerThreshold", 8);
    if (splitFactor < 2) return `fatal: invalid value for --midx-split-factor: ${splitFactor}`;
    if (threshold < 1) return `fatal: invalid value for --midx-new-layer-threshold: ${threshold}`;
  } catch (e) {
    if (e instanceof GitApiError) return e.message;
    throw e;
  }
  return undefined;
}

/**
 * `git repack` (builtin/repack.c) over a files repository: the store's `repack` with git's
 * options and their defaults from the configuration (`repack.useDeltaIslands`,
 * `repack.updateServerInfo`, `repack.writeBitmaps`, `repack.packKeptObjects`, `pack.*`).
 *
 * Without `-a`/`-A`/`--cruft`/`--geometric` it packs the reachable loose objects into a new
 * pack (`-d` then removes those loose copies). The objects of a path whose `delta` attribute is
 * unset (`-delta` in `.gitattributes` or `info/attributes`) are never searched for a delta.
 *
 * @example
 * ```typescript
 * await git.repack().setAll(true).setDeleteRedundant(true).call(); // git repack -a -d
 * await git.repack().setGeometric(2).setDeleteRedundant(true).setWriteMidx(true).call();
 * ```
 */
export class RepackCommand extends GitCommand<RepackCommandResult> {
  /** git's repack reads the objects as stored, never through replace refs. */
  protected override readsReplacedObjects(): boolean {
    return false;
  }

  private _all = false;
  private _loosen = false;
  private _delete = false;
  private _cruft = false;
  private _cruftExpiration?: string;
  private _maxCruftSize?: number;
  private _maxPackSize?: number;
  private _local = false;
  private _keepUnreachable = false;
  private _unpackUnreachable?: string;
  private _reuseDeltas = true;
  private _reuseObjects = true;
  private _writeBitmaps?: boolean;
  private _writeMidx: boolean | string = false;
  private _compatibility?: "2.43" | "2.56" | "2.57";
  private _geometric?: number;
  private _filter?: string;
  private _keepPacks: string[] = [];
  private _packKeptObjects?: boolean;
  private _updateServerInfo?: boolean;
  private _window?: number;
  private _depth?: number;
  private _deltaIslands?: boolean;
  private _quiet = false;

  /** `-a`: everything reachable into one pack (with `-d`, the other packs go). */
  setAll(all: boolean): this {
    this.checkCallable();
    this._all = all;
    return this;
  }

  /**
   * `-A`: as `-a`, and with `-d` the unreachable objects of the removed packs are written
   * loose (all of them, or those younger than `setUnpackUnreachable`'s date).
   */
  setLoosenUnreachable(loosen: boolean): this {
    this.checkCallable();
    this._loosen = loosen;
    return this;
  }

  /** `-d`: remove the packs the new one makes redundant, then the loose objects packed. */
  setDeleteRedundant(deleteRedundant: boolean): this {
    this.checkCallable();
    this._delete = deleteRedundant;
    return this;
  }

  /** `--cruft`: unreachable objects into a cruft pack (without `-d` the old packs stay). */
  setCruft(cruft: boolean): this {
    this.checkCallable();
    this._cruft = cruft;
    return this;
  }

  /** `--cruft-expiration=<approxidate>`: cruft objects older than this are dropped. */
  setCruftExpiration(expiration: string): this {
    this.checkCallable();
    this._cruftExpiration = expiration;
    return this;
  }

  /** `--max-cruft-size=<bytes>`. */
  setMaxCruftSize(bytes: number): this {
    this.checkCallable();
    this._maxCruftSize = bytes;
    return this;
  }

  /**
   * `--max-pack-size=<bytes>`: pack-objects splits its packs there (else `pack.packSizeLimit`;
   * at least 1 MiB, with git's warning). Split packs get no bitmap.
   */
  setMaxPackSize(bytes: number): this {
    this.checkCallable();
    this._maxPackSize = bytes;
    return this;
  }

  /** `-l`: leave out what alternates hold. */
  setLocal(local: boolean): this {
    this.checkCallable();
    this._local = local;
    return this;
  }

  /**
   * `-k` (`--keep-unreachable`): with `-a -d`, the unreachable objects of the replaced packs
   * and the loose ones go into the new pack instead of being dropped.
   */
  setKeepUnreachable(keep: boolean): this {
    this.checkCallable();
    this._keepUnreachable = keep;
    return this;
  }

  /** `--unpack-unreachable=<approxidate>`: with `-A`, only objects newer than this are loosened. */
  setUnpackUnreachable(when: string): this {
    this.checkCallable();
    this._unpackUnreachable = when;
    return this;
  }

  /** `-f` (false): search every delta again instead of copying stored ones. */
  setReuseDeltas(reuse: boolean): this {
    this.checkCallable();
    this._reuseDeltas = reuse;
    return this;
  }

  /** `-F` (false): recompress every object (no stored entry copied). */
  setReuseObjects(reuse: boolean): this {
    this.checkCallable();
    this._reuseObjects = reuse;
    return this;
  }

  /** `-b`/`--no-write-bitmap-index` (default `repack.writeBitmaps`, bare repositories with `-a`). */
  setWriteBitmaps(write: boolean): this {
    this.checkCallable();
    this._writeBitmaps = write;
    return this;
  }

  /**
   * `-m` (`--write-midx[=<mode>]`): a multi-pack-index over the packs that stay (`true` or
   * `""`), or (`"incremental"`, git 2.55+) the incremental chain rebuilt with a new layer on top,
   * its layers compacted by `repack.midxSplitFactor` under `--geometric`. Any other value is
   * git's `error: unknown value for write-midx` (exit 129); under 2.43 compatibility every value
   * is (`option `write-midx' takes no value`).
   */
  setWriteMidx(mode: boolean | string): this {
    this.checkCallable();
    this._writeMidx = mode;
    return this;
  }

  /**
   * The git version followed where versions differ: "2.43", "2.56" (2.55 and 2.56 alike), or
   * "2.57" (git master after 2.56, whose incremental midx layer also takes the packs its bitmap
   * needs: kept packs, packs that stay, cruft packs). Default: the hooks' compatibility (2.43 or
   * 2.56).
   */
  setCompatibility(compatibility: "2.43" | "2.56" | "2.57"): this {
    this.checkCallable();
    this._compatibility = compatibility;
    return this;
  }

  /** git_config_int of the configuration: `fallback` when unset, git's death on a bad unit. */
  private configInt(key: string, fallback: number): number {
    return repackConfigInt(RemoteConfigStore.from(this.workingCopy), key, fallback);
  }

  /** `--geometric=<factor>` (`-g`): roll small packs up into a geometric progression. */
  setGeometric(factor: number): this {
    this.checkCallable();
    this._geometric = factor;
    return this;
  }

  /**
   * `--filter=<spec>`: the new pack leaves out what the filter omits, and the objects of the
   * existing packs the new ones lack go into a pack of their own (git's `write_filtered_pack`,
   * with or without `-a`).
   */
  setFilter(spec: string): this {
    this.checkCallable();
    this._filter = spec;
    return this;
  }

  /** `--keep-pack=<name>`: packs treated as kept (repeatable). */
  addKeepPack(name: string): this {
    this.checkCallable();
    this._keepPacks.push(name);
    return this;
  }

  /** `--pack-kept-objects`: with `-a`, pack the objects of `.keep` packs too. */
  setPackKeptObjects(pack: boolean): this {
    this.checkCallable();
    this._packKeptObjects = pack;
    return this;
  }

  /** `-n` (false): do not run `update-server-info` (default `repack.updateServerInfo`, true). */
  setUpdateServerInfo(update: boolean): this {
    this.checkCallable();
    this._updateServerInfo = update;
    return this;
  }

  /** `--window=<n>`. */
  setWindow(window: number): this {
    this.checkCallable();
    this._window = window;
    return this;
  }

  /** `--depth=<n>`. */
  setDepth(depth: number): this {
    this.checkCallable();
    this._depth = depth;
    return this;
  }

  /** `-i` (`--delta-islands`, default `repack.useDeltaIslands`): `pack.island` restricts deltas. */
  setDeltaIslands(islands: boolean): this {
    this.checkCallable();
    this._deltaIslands = islands;
    return this;
  }

  /** `-q`: no `Nothing new to pack.` line. */
  setQuiet(quiet: boolean): this {
    this.checkCallable();
    this._quiet = quiet;
    return this;
  }

  /** The repository's files backend: its FilesApi, common git directory and history. */
  private async filesRepository(): Promise<
    { files: FilesApi; gitDir: string; history: History } | undefined
  > {
    const history = this.workingCopy.history as History | undefined;
    if (!history?.objects || !history.packs) return undefined;
    const objects = await this.hooks.commonGitFile("objects");
    if (!objects) return undefined;
    return { files: objects.files, gitDir: objects.path.replace(/\/?objects$/, ""), history };
  }

  /** A boolean of the configuration, `fallback` when unset. */
  private configBool(key: string, fallback: boolean): boolean {
    const value = RemoteConfigStore.from(this.workingCopy).value(key);
    return value === undefined ? fallback : (parseGitBool(value) ?? fallback);
  }

  /**
   * The `delta` attribute's check (git's `no_try_delta`): through the worktree's attributes, or
   * in a bare repository builtin, system, global and `info/attributes` plus an attribute source
   * (`$GIT_ATTR_SOURCE`, `attr.tree`); 2.43 reads HEAD's tree as the source when none is set
   * (attr.c's `compute_default_attr_source` for a bare repository).
   */
  private async noDeltaCheck(): Promise<((path: string) => Promise<boolean>) | undefined> {
    const worktree = "worktree" in this.workingCopy ? this.worktreeAccess : undefined;
    const filter = worktree?.contentFilter as
      | {
          attributes?: (
            path: string,
            names?: readonly string[],
            direction?: "checkin",
          ) => Promise<Map<string, true | false | string | undefined>>;
        }
      | undefined;
    const attributes = filter?.attributes?.bind(filter);
    if (attributes)
      return async (path) => (await attributes(path, ["delta"], "checkin")).get("delta") === false;
    if (worktree) return undefined;
    const { history } = this.workingCopy;
    let sourceTree: string | undefined;
    if (
      this.hooks.compatibility === "2.43" &&
      !attributesSourceSetting(
        hostEnvironmentOf(this.workingCopy)?.attrSource,
        configValue(this.workingCopy, "attr.tree"),
      )
    )
      sourceTree = await this.revisionResolver()
        .resolve("HEAD^{tree}")
        .catch(() => undefined);
    const resolver = bareAttributesResolver({
      workingCopy: this.workingCopy,
      trees: history.trees,
      blobs: history.blobs,
      revisions: () => this.revisionResolver(),
      ...(sourceTree !== undefined ? { sourceTree } : {}),
    });
    const memo = new AttributesMemo();
    return async (path) => (await resolver.get(path, ["delta"], { memo })).get("delta") === false;
  }

  /**
   * Run the repack.
   *
   * @throws GitApiError for git's refusals (`--geometric` with `-a`, `-k` with `-A`, `--cruft`)
   */
  async call(): Promise<RepackCommandResult> {
    this.checkCallable();
    this.setCallable(false);
    const compatibility = this._compatibility ?? this.hooks.compatibility;
    const legacy = compatibility === "2.43";
    // repack_config (before the options): git_config_int dies on a value that is no number,
    // the first of either key in config order
    if (!legacy) {
      const parse = midxSettingsParseDeath(RemoteConfigStore.from(this.workingCopy));
      if (parse) throw new GitApiError(parse);
    }
    const midxSplitFactor = legacy ? 2 : this.configInt("repack.midxSplitFactor", 2);
    const midxNewLayerThreshold = legacy ? 8 : this.configInt("repack.midxNewLayerThreshold", 8);
    // option_parse_write_midx (2.43: a boolean option, which takes no value)
    let writeMidx: boolean | "incremental" = false;
    if (typeof this._writeMidx === "string" && legacy)
      throw new GitApiError("error: option `write-midx' takes no value", { exitCode: 129 });
    if (this._writeMidx === true || this._writeMidx === "") writeMidx = true;
    else if (this._writeMidx === "incremental") writeMidx = "incremental";
    else if (typeof this._writeMidx === "string")
      throw new GitApiError(`error: unknown value for write-midx: ${this._writeMidx}`, {
        exitCode: 129,
      });
    // die_for_incompatible_opt3: --unpack-unreachable counts as -A there
    const loosenAsked = this._loosen || this._unpackUnreachable !== undefined;
    const incompatible = [
      ...(loosenAsked ? ["-A"] : []),
      ...(this._keepUnreachable ? ["-k/--keep-unreachable"] : []),
      ...(this._cruft ? ["--cruft"] : []),
    ];
    // 2.43 checks the pairs one by one, in its own words
    if (legacy) {
      const pair = (x: string, y: string) =>
        new GitApiError(`fatal: options '${x}' and '${y}' cannot be used together`);
      if (this._keepUnreachable && loosenAsked) throw pair("--keep-unreachable", "-A");
      if (this._cruft && loosenAsked) throw pair("--cruft", "-A");
      if (this._cruft && this._keepUnreachable) throw pair("--cruft", "-k");
    }
    if (incompatible.length === 3)
      throw new GitApiError(
        "fatal: options '-A', '-k/--keep-unreachable', and '--cruft' cannot be used together",
      );
    if (incompatible.length === 2)
      throw new GitApiError(
        `fatal: options '${incompatible[0]}' and '${incompatible[1]}' cannot be used together`,
      );
    const all = this._all || this._loosen || this._cruft;
    // whatever the mode, git (2.55+) dies on a split factor below 2 or a threshold below 1
    if (midxSplitFactor < 2)
      throw new GitApiError(`fatal: invalid value for --midx-split-factor: ${midxSplitFactor}`);
    if (midxNewLayerThreshold < 1)
      throw new GitApiError(
        `fatal: invalid value for --midx-new-layer-threshold: ${midxNewLayerThreshold}`,
      );
    // git's split_factor 0 is no geometric repack
    const geometric = this._geometric ? this._geometric : undefined;
    if (geometric !== undefined && all)
      throw new GitApiError("fatal: options '--geometric' and '-A/-a' cannot be used together");

    const repository = await this.filesRepository();
    if (!repository) throw new GitApiError("repack needs a files repository");
    const { files, gitDir, history } = repository;
    const environment = hostEnvironmentOf(this.workingCopy);
    const nowSeconds = Math.floor(Date.now() / 1000);
    const deltaSearch =
      this._window !== undefined || this._depth !== undefined
        ? {
            ...(this._window !== undefined ? { window: this._window } : {}),
            ...(this._depth !== undefined ? { depth: this._depth } : {}),
          }
        : undefined;
    const noDelta = await this.noDeltaCheck();
    const geometricWarnings: string[] = [];
    const unpackExpireMs = (() => {
      if (this._unpackUnreachable === undefined) return Number.POSITIVE_INFINITY;
      const cutoff = parseExpiryDate(this._unpackUnreachable, nowSeconds, "--unpack-unreachable");
      if (cutoff === 0) return Number.POSITIVE_INFINITY;
      return Math.max(0, Date.now() - cutoff * 1000);
    })();
    const cruftExpiration =
      this._cruftExpiration === undefined
        ? undefined
        : parseExpiryDate(this._cruftExpiration, nowSeconds, "--cruft-expiration");

    const worktree = "worktree" in this.workingCopy ? this.worktreeAccess : undefined;
    // one worktree batch: the attribute files the delta attribute reads are read once
    const run = () =>
      storeRepack({
        history,
        objects: history.objects as NonNullable<History["objects"]>,
        packs: history.packs as NonNullable<History["packs"]>,
        looseStorage: new FileRawStorage(files, `${gitDir}/objects`),
        files,
        gitDir,
        ...(environment ? { environment } : {}),
        compatibility: legacy ? "2.43" : "2.56",
        ...(compatibility === "2.57"
          ? { incrementalMidxClosure: true, masterMidxCruft: true }
          : {}),
        // -q: no progress (git's show_progress = !quiet && isatty(2))
        ...(this.progress && !this._quiet ? { progress: this.progress } : {}),
        all,
        deleteRedundant: this._delete,
        local: this._local,
        reuseDeltas: this._reuseDeltas,
        reuseObjects: this._reuseObjects,
        ...(deltaSearch ? { deltaSearch } : {}),
        // inside an all-into-one repack with -d, --unpack-unreachable=<date> loosens as -A does
        ...(this._loosen || (all && this._unpackUnreachable !== undefined)
          ? { unpackUnreachable: true, unpackUnreachableExpireMs: unpackExpireMs }
          : {}),
        ...(this._keepUnreachable ? { keepUnreachable: true } : {}),
        ...(this._cruft
          ? {
              cruft: true,
              ...(cruftExpiration !== undefined && cruftExpiration > 0 ? { cruftExpiration } : {}),
              ...(this._maxCruftSize !== undefined ? { maxCruftSize: this._maxCruftSize } : {}),
            }
          : {}),
        ...(this._maxPackSize ? { maxPackSize: this._maxPackSize } : {}),
        ...(this._writeBitmaps !== undefined ? { writeBitmaps: this._writeBitmaps } : {}),
        ...(writeMidx ? { writeMidx, midxSplitFactor, midxNewLayerThreshold } : {}),
        ...(geometric !== undefined ? { geometric } : {}),
        ...(this._filter !== undefined ? { filter: this._filter } : {}),
        ...(this._keepPacks.length ? { keepPacks: this._keepPacks } : {}),
        ...(this._packKeptObjects !== undefined ? { packKeptObjects: this._packKeptObjects } : {}),
        updateServerInfo:
          this._updateServerInfo ?? this.configBool("repack.updateServerInfo", true),
        deltaIslands: this._deltaIslands ?? this.configBool("repack.useDeltaIslands", false),
        ...(noDelta ? { noDelta } : {}),
        onWarning: (line) => geometricWarnings.push(line),
      });
    let result: RepackResult | null;
    try {
      result = noDelta && worktree?.batch ? await worktree.batch(run) : await run();
    } catch (e) {
      // write_midx_incremental's failures: git's error lines, repack returning -1 (exit 255);
      // its lock taken by another process is a death (128)
      if (e instanceof IncrementalMidxError || e instanceof RepackMidxError)
        throw new GitApiError(e.lines.join("\n"), {
          exitCode: e.lines[0]?.startsWith("fatal:") ? 128 : 255,
        });
      // pack-objects' `--indexed-objects` reads every worktree's index (do_read_index's death;
      // repack's own `failed to run` is not printed after a child's death)
      const index = await worktreeIndexDeathLines(this.hooks, this.workingCopy, e);
      if (index) throw new GitApiError(index.join("\n"), { exitCode: 128 });
      throw e;
    }
    const output: string[] = [];
    if ((!result || result.nothingNew) && !this._quiet) output.push("Nothing new to pack.");
    return {
      repack: result,
      output,
      warnings: [
        ...this.alternatesErrors(),
        ...geometricWarnings,
        ...(result?.warnings ?? []),
        ...(result?.errors ?? []).filter((l) => !this.alternatesErrors().includes(l)),
      ],
    };
  }
}

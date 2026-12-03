/**
 * File-based WorkingCopyConfig implementation.
 *
 * Design:
 * - Per-worktree config in .git/worktrees/NAME/config (for additional worktrees)
 * - Main worktree uses .git/config section worktree.*
 * - Allows working-copy-specific settings
 */

import {
  decodeGitPath,
  decodeGitPatternFile,
  encodeGitPath,
  parseGitBool,
} from "@statewalker/vcs-utils/encoding";
import { type FilesApi, type PosixFilesApi, readFile } from "@statewalker/vcs-utils/files";
import {
  expandUserPath,
  type GitHostEnvironment,
  type WorkingCopyConfig,
  wildmatch,
  xdgConfigPath,
} from "@statewalker/vcs-working-tree";
import {
  ConfigCursor,
  headerNames,
  isAlpha,
  isAsciiKeyChar,
  isConfigSpace,
  isKeyChar,
  readConfigValue,
  readSectionHeader,
} from "./config-scanner.js";

/**
 * The config files of a repository in `files`: read and written through it, with its root
 * directory and, where it has them, `lstat` / `readlink` (what `includes: "files"` needs to
 * confine includes; it follows none without them).
 *
 * @example
 * ```ts
 * const config = await createWorkingCopyConfig(configFilesApiOf(files), ".git", undefined, {
 *   includes: "files",
 * });
 * ```
 */
export function configFilesApiOf(
  files: FilesApi,
  options: { readOnly?: string } = {},
): ConfigFilesApi {
  const posix = files as PosixFilesApi;
  const readOnly = options.readOnly;
  return {
    read: async (path) => ((await files.exists(path)) ? readFile(files, path) : undefined),
    readPrefix: async (path, maxBytes) =>
      (await files.exists(path)) ? readPrefix(files, path, maxBytes) : undefined,
    write: readOnly
      ? async () => {
          throw new Error(readOnly);
        }
      : (path, content) => files.write(path, [content]),
    // `git config`'s own edits go through the storage itself (a lock file renamed into place)
    ...(readOnly ? {} : { storage: files }),
    ...(posix.rootDirectory ? { rootDirectory: posix.rootDirectory } : {}),
    ...(posix.lstat && posix.readlink
      ? { lstat: posix.lstat.bind(posix), readlink: posix.readlink.bind(posix) }
      : {}),
    kind: async (path) => (await files.stats(path))?.kind,
  };
}

/** At most `maxBytes` bytes from the start of the file at `path`. */
async function readPrefix(files: FilesApi, path: string, maxBytes: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of files.read(path, { start: 0, length: maxBytes })) {
    const part = chunk.length > maxBytes - total ? chunk.subarray(0, maxBytes - total) : chunk;
    chunks.push(part);
    total += part.length;
    if (total >= maxBytes) break;
  }
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/**
 * Thrown where git refuses a config file (`fatal: bad config line <n> in file <file>`): an
 * unknown escape (`\x`), a quote still open at the end of a line, a header or variable
 * name git does not accept. The line follows git's count: a value continued with a
 * backslash ends on the last of its lines.
 *
 * @example
 * ```typescript
 * try {
 *   await config.load();
 * } catch (error) {
 *   if (error instanceof ConfigParseError) console.error(`fatal: ${error.message}`);
 * }
 * ```
 */
export class ConfigParseError extends Error {
  constructor(
    /** The file as git names it (`.git/config`, or a host path) */
    readonly file: string,
    /** The line git names, from 1 */
    readonly line: number,
    /**
     * What git prints before its `fatal:` line (`error: missing value for 'include.path'`,
     * `warning: unable to access '<dir>/': Is a directory`), and whether the file is one an
     * include brought in (its `file` is then the name git gives it, not the file read)
     */
    readonly details: { messages?: readonly string[]; included?: boolean } = {},
  ) {
    super(`bad config line ${line} in file ${file}`);
    this.name = "ConfigParseError";
  }

  /**
   * The entries read before git died, in order, where they are known (an include's failure in
   * the file loaded): what `git config --list` prints before its `fatal:` line
   */
  entriesBefore?: (ConfigValueOrigin & { key: string })[];

  /** The lines before git's `fatal:` line (none for a line git cannot parse) */
  get messages(): readonly string[] {
    return this.details.messages ?? [];
  }
}

/**
 * Files API subset needed for config operations
 */
export interface ConfigFilesApi {
  read(path: string): Promise<Uint8Array | undefined>;
  /**
   * At most `maxBytes` bytes from the start of the file, so a confined include (`includes:
   * "files"`) never reads more than its cap plus one byte; without it the whole file is read
   * and its length checked after
   */
  readPrefix?(path: string, maxBytes: number): Promise<Uint8Array | undefined>;
  write(path: string, content: Uint8Array): Promise<void>;
  /**
   * The storage these paths are in, when the config may be edited as `git config` edits it
   * (`setConfigMultivarInFile`, `renameConfigSectionInFile`: under `<file>.lock`); absent,
   * such edits are refused
   */
  storage?: FilesApi;
  /**
   * The host directory these paths are relative to: an include climbing above it is read
   * from the host (git's), or, with `includes: "files"`, an absolute include inside it is
   * read through these paths
   */
  rootDirectory?: string;
  /**
   * What `path` is without following a last symbolic link, and its size (checked by
   * `includes: "files"`, which follows no include without it)
   */
  lstat?(path: string): Promise<{ kind: string; size?: number } | undefined>;
  /** The target of the symbolic link at `path` (followed by `includes: "files"`) */
  readlink?(path: string): Promise<Uint8Array | undefined>;
  /**
   * What `path` is, through its symbolic links (`directory`, `file`; undefined when absent):
   * an include naming a directory fails the including file, as git's `fopen_or_warn`
   */
  kind?(path: string): Promise<string | undefined>;
}

/**
 * A line of the config file: one physical line, or the physical lines of a variable whose
 * value runs on with backslashes at their ends (its `text` then holds them joined by `\n`).
 *
 * The parsed line list is what makes `save()` non-destructive: lines that were
 * not touched are written back verbatim, so comments, blank lines, key order
 * and hand-written formatting survive a round-trip.
 */
/**
 * A key edited line by line ({@link GitWorkingCopyConfig.editValues}): what becomes of each
 * of its lines in the file (in file order), and the values written after the section's last
 * variable. Its values are those of the lines not dropped, then the appended ones.
 */
interface ValuePlan {
  /** The key's values array this plan describes (it is valid while they are the same) */
  values: unknown[];
  slots: { line: ConfigLine; kind: "keep" | "write" | "drop"; value: unknown }[];
  appended: unknown[];
  /** When the first appended value was given (see `givenAt`) */
  appendedAt: number;
}

/**
 * The plan giving a key `newValues` as git's pattern edits do, from `plan`: the longest
 * common run of values stays (kept lines as written), between two kept values the old ones
 * are replaced in order on their lines and the extra old ones dropped, and new values after
 * every line go to the appended ones. Undefined where a new value would need a line of its
 * own between the key's lines (no pattern edit of git does that).
 */
function editPlan(plan: ValuePlan, newValues: unknown[]): ValuePlan | undefined {
  type Slot = { line?: ConfigLine; value: unknown };
  const old: Slot[] = [
    ...plan.slots
      .filter((slot) => slot.kind !== "drop")
      .map((slot): Slot => ({ line: slot.line, value: slot.value })),
    ...plan.appended.map((value): Slot => ({ value })),
  ];
  // values read from the file are converted (`1` a number): compare them as text
  const textOf = (value: unknown) => (value === undefined ? undefined : String(value));
  const same = (a: unknown, b: unknown) => textOf(a) === textOf(b);
  const n = old.length;
  const m = newValues.length;
  // longest common subsequence of the values
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  const at = (i: number, j: number): number => lcs[i]?.[j] ?? 0;
  for (let i = n - 1; i >= 0; i--) {
    const row = lcs[i] as number[];
    for (let j = m - 1; j >= 0; j--) {
      row[j] = same(old[i]?.value, newValues[j])
        ? at(i + 1, j + 1) + 1
        : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  const dropped = new Set<ConfigLine>();
  const written = new Map<ConfigLine, unknown>();
  const appended: unknown[] = [];
  let lastLine = -1;
  for (const [index, slot] of old.entries()) if (slot.line) lastLine = index;
  let i = 0;
  let j = 0;
  // the old values from i and the new ones from j up to a common value (or the ends)
  const gap = (oldEnd: number, newEnd: number): boolean => {
    const olds = old.slice(i, oldEnd);
    const news = newValues.slice(j, newEnd);
    for (const [k, slot] of olds.entries()) {
      if (k < news.length) {
        if (slot.line) written.set(slot.line, news[k]);
        else appended.push(news[k]);
      } else if (slot.line) {
        dropped.add(slot.line);
      }
    }
    if (news.length > olds.length) {
      // a value with no old one to take the place of: only after every line of the key
      if (oldEnd <= lastLine) return false;
      appended.push(...news.slice(olds.length));
    }
    return true;
  };
  let a = 0;
  let b = 0;
  while (a < n && b < m) {
    if (same(old[a]?.value, newValues[b])) {
      if (!gap(a, b)) return undefined;
      const slot = old[a] as Slot;
      if (!slot.line) appended.push(slot.value);
      a++;
      b++;
      i = a;
      j = b;
    } else if (at(a + 1, b) >= at(a, b + 1)) {
      a++;
    } else {
      b++;
    }
  }
  if (!gap(n, m)) return undefined;
  const values: unknown[] = [];
  const slots = plan.slots.map((slot): ValuePlan["slots"][number] => {
    if (slot.kind === "drop" || dropped.has(slot.line)) {
      return { line: slot.line, kind: "drop", value: undefined };
    }
    if (written.has(slot.line)) {
      const value = written.get(slot.line);
      values.push(value);
      return { line: slot.line, kind: "write", value };
    }
    values.push(slot.value);
    return slot;
  });
  values.push(...appended);
  return { values, slots, appended, appendedAt: plan.appendedAt };
}

type ConfigLine =
  | {
      kind: "text";
      text: string;
      /**
       * A variable written before any section header: git lists it under its bare name
       * (`git config --list` shows `top=1`) but no key with a section reaches it, and
       * git's commands warn `key does not contain a section`. Kept as text otherwise.
       */
      topLevel?: { key: string; value: unknown; written: string | undefined };
    }
  | {
      kind: "section";
      text: string;
      section: string;
      /**
       * The sections of the headers written before this one on its line (`[a][b]`: `a`),
       * which a removal of this section keeps, as git's does
       */
      priorSections?: string[];
      /** Canonical key of a variable written on the same line as the header. */
      inlineKey?: string;
      inlineValue?: unknown;
      /** Its value as written (see {@link writtenValueOfLine}) */
      inlineWritten?: string;
    }
  | {
      kind: "entry";
      text: string;
      section: string;
      key: string;
      value: unknown;
      /** The value as written: unquoted and unescaped, not converted; none without `=` */
      written?: string;
    };

/**
 * Git-compatible working copy configuration.
 *
 * Reads and writes the git config file format (`.git/config`), so a config
 * written here is readable by native `git` and a config written by native
 * `git` is readable here.
 *
 * ## Keys
 *
 * A key is `section.name` or `section.subsection.name`. Following git, the
 * *section* and *name* parts are case-insensitive (normalised to lower case)
 * while the *subsection* keeps its case: `remote.Origin.url` and
 * `remote.origin.url` are two different keys. A subsection may contain dots
 * and spaces; when a key has more than three parts, the first part is the
 * section, the last is the name and everything between is the subsection.
 *
 * {@link set}, {@link add}, {@link unset} reject a key git's `git_config_parse_key`
 * rejects (no section, a name not of letters, digits and `-` starting with a letter, a
 * newline in the subsection), with git's message, so nothing is written that git's parser
 * would refuse; {@link get} simply returns `undefined` for a key without a section (a
 * variable written before any header is only listed, as git lists it).
 *
 * ## Multiple values
 *
 * git config keys may repeat (`fetch` in a `[remote]` section is the common
 * case). All values are kept: {@link getAll} returns them in file order,
 * {@link get} returns the last one (git's `--get` semantics), {@link add}
 * appends one and {@link set} replaces all of them.
 *
 * ## Value types
 *
 * git config values are untyped text; this class applies two conveniences on
 * read:
 * - git's boolean spellings (`true`/`false`, `yes`/`no`, `on`/`off`) become
 *   booleans;
 * - a value that is a *canonical* JS number becomes a number — canonical
 *   meaning `String(Number(text)) === text`, so `0` and `512` are numbers
 *   while `007`, `0x10`, `1e3`, `1.50`, `+5`, `Infinity` and `NaN` stay
 *   strings. The restriction keeps the conversion lossless: every value this
 *   class returns as a number serialises back to the identical text.
 *
 * A quoted value is unquoted and unescaped, and an unquoted `#` or `;` starts
 * a comment, as in git. On write, values are escaped and quoted using git's
 * own rules (quote when empty, when there is leading/trailing whitespace, or
 * when the value contains `#` or `;`).
 *
 * ## The configuration chain
 *
 * Reads see git's whole chain, lowest precedence first: the system file and the global
 * files (`$XDG_CONFIG_HOME/git/config`, then `~/.gitconfig`) when the host passes an
 * {@link GitConfigOptions.environment}, this file, then `config.worktree` when
 * `extensions.worktreeConfig` is set. `include.path` and `includeIf.<condition>.path`
 * (`gitdir:`, `gitdir/i:`, `onbranch:`, `hasconfig:remote.*.url:`) are followed in every file, their values read where
 * the directive stands, as git does. `includeIf.hasconfig:remote.*.url:` is evaluated as git's
 * `include_condition_is_true`: against the `remote.<name>.url` values of the whole sequence
 * (`populate_remote_urls`, every include followed, `hasconfig` ones taken as true and
 * forbidden to set remote URLs). Writes go to this file only; included files are never
 * written, and a directive round-trips as just another line.
 *
 * ## Known limitations
 *
 * - A malformed section header (e.g. an unterminated quote) is kept verbatim
 *   but ignored, so the following variables are attributed to the previous
 *   section. `git` rejects the whole file instead. Reading such a file is
 *   therefore lenient where git is strict.
 * - `save()` writes the whole file, so it must not race another writer; there
 *   is no lock file (git uses `config.lock`). Callers that only mutate through
 *   this class are safe.
 */
export class GitWorkingCopyConfig implements WorkingCopyConfig {
  [key: string]: unknown;

  /** Canonical key -> values, in file order. An empty array means "unset". */
  private values: Map<string, unknown[]> = new Map();
  /** The file as parsed by the last load/save; empty when never loaded. */
  private lines: ConfigLine[] = [];
  /** Keys whose values differ from the parsed file. */
  private readonly dirtyKeys: Set<string> = new Set();
  /**
   * Keys unset and then given values again before a save: git's `set_multivar` finds no
   * line of them left, so their new lines go to the end of the section, not where the old
   * ones stood.
   */
  private readonly relocated: Set<string> = new Set();
  /**
   * Keys as `set`/`add` spelled them: a line written for one names the variable as given
   * (`sparseCheckout`), as git's `write_pair` does.
   */
  private readonly spelling: Map<string, string> = new Map();
  /** Sections removed by {@link unsetSection}. */
  private readonly removedSections: Set<string> = new Set();
  /**
   * How a key's lines are written where its values were edited line by line, as git's
   * writer edits them ({@link add}, {@link editValues}); a key changed otherwise has none.
   */
  private plans: Map<string, ValuePlan> = new Map();
  /**
   * When each key got its first value in this session (or after an unset), so the new lines
   * of a section are written in that order, as git appends each at the section's end
   */
  private givenAt: Map<string, number> = new Map();
  private given = 0;
  /** Keys mirrored as own properties (for the WorkingCopyConfig index signature). */
  private readonly mirroredKeys: Set<string> = new Set();
  private trailingNewline = true;
  private loaded = false;
  /** whether the file began with a UTF-8 BOM: git keeps it when it rewrites the file */
  private bom = false;
  /** Entries of the system and global files (with their includes), lowest first */
  private baseEntries: ConfigEntry[] = [];
  /** Entries of `config.worktree`, when `extensions.worktreeConfig` is set */
  private overlayEntries: ConfigEntry[] = [];
  /**
   * Entries of the command line ({@link GitHostEnvironment.commandLineConfig}, with what
   * their includes bring in), read last in scope `command`
   */
  private commandEntries: ConfigEntry[] = [];
  /** Entries an include directive of this file brings in, by the directive's line */
  private includedEntries = new Map<ConfigLine, ConfigEntry[]>();
  /** Every value of the chain in order, computed when first read after a change */
  private resolvedCache?: ConfigEntry[];
  /** git's `error:` lines of the last read of the chain */
  private errorLines: string[] = [];

  /**
   * The `error:` lines git prints while it reads this configuration, from the last
   * {@link load} (git prints them on every config read, so a command reading the
   * configuration twice prints them twice): `error: relative config include conditionals
   * must come from files` for a `includeIf.gitdir:./…` of the command line.
   */
  get loadErrors(): readonly string[] {
    return this.errorLines;
  }

  /** @internal Records one of git's error lines of the current read. */
  noteLoadError(line: string): void {
    this.errorLines.push(line);
    this.options.onError?.(line);
  }

  /** The user's environment the chain reads global files from (absent: none are read) */
  readonly environment?: GitHostEnvironment;

  constructor(
    private readonly files: ConfigFilesApi,
    private readonly configPath: string,
    private readonly options: GitConfigOptions = {},
  ) {
    if (options.environment) this.environment = options.environment;
  }

  /** The files this configuration is read from and written to */
  get configFiles(): ConfigFilesApi {
    return this.files;
  }

  /** The path of this file in {@link configFiles} (`.git/config`) */
  get filePath(): string {
    return this.configPath;
  }

  /**
   * The path of the worktree's `config.worktree` in {@link configFiles}, read on top of this
   * file under `extensions.worktreeConfig` (git's `repo_git_path(r, "config.worktree")`)
   */
  get worktreeFilePath(): string {
    return this.options.worktreeConfigPath ?? `${dirOf(this.configPath)}config.worktree`;
  }

  /** The git directory as the host names it ({@link GitConfigOptions.gitDirPath}), when given */
  get hostGitDir(): string | undefined {
    return this.options.gitDirPath;
  }

  /**
   * Load configuration from file, replacing any previously loaded state.
   *
   * A missing file loads as an empty configuration.
   */
  async load(): Promise<void> {
    const content = await this.files.read(this.configPath);
    // bytes, as git reads them: a value that is no UTF-8 (a latin-1 path) keeps its bytes
    // through a rewrite of the file; a leading BOM is skipped, as git skips it
    this.bom =
      !!content &&
      content.length >= 3 &&
      content[0] === 0xef &&
      content[1] === 0xbb &&
      content[2] === 0xbf;
    const text = content ? decodeGitPatternFile(content) : "";
    this.adoptText(text);
    this.loaded = true;
    await this.loadChain();
  }

  /** Reads the files around this one: system, global, includes and `config.worktree`. */
  private async loadChain(): Promise<void> {
    const env = this.options.environment;
    const followIncludes = this.options.includes !== false;
    const reader = new ChainReader(this, env, this.options, followIncludes);
    const base: ConfigEntry[] = [];
    this.commandEntries = [];
    this.errorLines = [];
    const fileOnly = this.options.fileOnly === true;
    if (env && !fileOnly) {
      const hostSource = (path: string, scope: ConfigScope): ConfigSource => ({
        read: env.readFile,
        path,
        host: true,
        scope,
      });
      if (env.systemConfig) await reader.readFile(hostSource(env.systemConfig, "system"), base, 0);
      if (env.globalConfig) {
        // $GIT_CONFIG_GLOBAL replaces both global files
        await reader.readFile(hostSource(env.globalConfig, "global"), base, 0);
      } else {
        const xdg = xdgConfigPath(env, "config");
        if (xdg) await reader.readFile(hostSource(xdg, "global"), base, 0);
        const userConfig = expandUserPath("~/.gitconfig", env);
        if (userConfig) await reader.readFile(hostSource(userConfig, "global"), base, 0);
      }
    }
    this.baseEntries = base;
    await this.resolveOwnIncludes(reader);
    this.overlayEntries = [];
    this.resolvedCache = undefined;
    if (!fileOnly && isTrue(this.get("extensions.worktreeconfig"))) {
      const overlay: ConfigEntry[] = [];
      const path = this.options.worktreeConfigPath ?? `${dirOf(this.configPath)}config.worktree`;
      await reader.readFile(
        { read: (p) => this.files.read(p), path, scope: "worktree" },
        overlay,
        0,
      );
      this.overlayEntries = overlay;
    }
    this.resolvedCache = undefined;
    // do_git_config_sequence: the command line last, once every file is read (a file git
    // cannot parse dies first); git dies on command-line config it cannot parse
    if (env && !fileOnly && this.options.commandLine !== false) {
      if (env.commandLineConfigError !== undefined) {
        throw new CommandLineConfigError(env.commandLineConfigError);
      }
      const command: ConfigEntry[] = [];
      await reader.readCommandLine(env.commandLineConfig ?? [], command);
      this.commandEntries = command;
      this.resolvedCache = undefined;
    }
    await this.noteHead(reader);
  }

  /** What HEAD named when an `onbranch:` condition was last evaluated, if one was. */
  private headSeen?: { ref: string | undefined };

  private async noteHead(reader: ChainReader): Promise<void> {
    this.headSeen = reader.branchUsed ? { ref: await reader.headRef() } : undefined;
  }

  /**
   * Re-evaluates the conditional includes that depend on the current branch
   * (`includeIf.onbranch:`) when HEAD names another branch than when they were read (git
   * evaluates them on every read of the configuration). Without such a condition nothing is
   * read.
   *
   * @returns whether the chain was read again
   */
  async refresh(): Promise<boolean> {
    if (!this.headSeen || !this.loaded) return false;
    const probe = new ChainReader(this, this.options.environment, this.options, false);
    if ((await probe.headRef()) === this.headSeen.ref) return false;
    await this.loadChain();
    return true;
  }

  /** The entries the include directives of this file bring in. */
  private async resolveOwnIncludes(reader?: ChainReader): Promise<void> {
    this.includedEntries = new Map();
    this.resolvedCache = undefined;
    if (this.options.includes === false) return;
    const r = reader ?? new ChainReader(this, this.options.environment, this.options, true);
    const source: ConfigSource = {
      read: (p) => this.files.read(p),
      path: this.configPath,
      scope: "local",
    };
    let lineEnd = 0;
    for (const line of this.lines) {
      lineEnd += physicalLines(line);
      const key = keyOfLine(line);
      if (key === undefined || !isIncludeKey(key)) continue;
      const value =
        line.kind === "entry" ? line.value : line.kind === "section" ? line.inlineValue : undefined;
      const entries: ConfigEntry[] = [];
      try {
        await r.include(key, value, source, entries, 1, false, {
          file: originName(this.configPath),
          line: lineEnd,
          valueless: writtenValueOfLine(line) === undefined,
          included: false,
        });
      } catch (error) {
        if (error instanceof ConfigParseError || error instanceof ConfigIncludeDepthError) {
          // what git's callback was given before it died (`git config --list` prints them):
          // the chain up to this line, and what its include brought in so far
          this.includedEntries.set(line, entries);
          this.resolvedCache = undefined;
          const all = this.resolved();
          this.resolvedCache = undefined;
          const own = originName(this.configPath);
          const at = all.findIndex(
            (e) => e.scope === "local" && e.origin?.file === own && e.origin.line === lineEnd,
          );
          error.entriesBefore = all.slice(0, at + 1 + entries.length).map(originEntry);
        }
        throw error;
      }
      if (entries.length > 0) this.includedEntries.set(line, entries);
    }
    if (!reader && r.branchUsed) this.headSeen = { ref: await r.headRef() };
  }

  /**
   * Every value of the chain in order (system, global, this file with its includes where
   * they stand, `config.worktree`); a later value of a key wins.
   */
  private resolved(): ConfigEntry[] {
    if (this.resolvedCache) return this.resolvedCache;
    const out: ConfigEntry[] = [...this.baseEntries];
    const emitted = new Set<string>();
    // the physical line a variable ends on: what git names as its line
    let lineEnd = 0;
    for (const line of this.lines) {
      lineEnd += physicalLines(line);
      const section = sectionOfLine(line);
      if (section !== undefined && this.removedSections.has(section)) continue;
      if (line.kind === "text" && line.topLevel) {
        const { key, value, written } = line.topLevel;
        out.push({
          key,
          value,
          origin: { file: originName(this.configPath), line: lineEnd, text: written },
          scope: "local",
        });
        continue;
      }
      const key = keyOfLine(line);
      if (key !== undefined) {
        if (this.dirtyKeys.has(key) || !this.values.has(key)) {
          if (!emitted.has(key)) {
            emitted.add(key);
            for (const value of this.values.get(key) ?? [])
              out.push({ key, value, scope: "local" });
          }
        } else {
          out.push({
            key,
            value:
              line.kind === "entry" ? line.value : (line as { inlineValue?: unknown }).inlineValue,
            origin: {
              file: originName(this.configPath),
              line: lineEnd,
              text: writtenValueOfLine(line),
            },
            scope: "local",
          });
        }
      }
      const included = this.includedEntries.get(line);
      if (included) out.push(...included);
    }
    const inLines = new Set<string>();
    for (const line of this.lines) {
      const key = keyOfLine(line);
      if (key !== undefined) inLines.add(key);
    }
    for (const [key, values] of this.values) {
      if (emitted.has(key)) continue;
      if (!this.dirtyKeys.has(key) && inLines.has(key)) continue;
      for (const value of values) out.push({ key, value });
    }
    out.push(...this.overlayEntries);
    out.push(...this.commandEntries);
    this.resolvedCache = out;
    return out;
  }

  /** The chain's values by key, built from {@link resolved} when it changes. */
  private resolvedIndex?: { of: ConfigEntry[]; byKey: Map<string, ConfigEntry[]> };

  /** Every value of `key` (canonical) in the chain's order, without a scan of the chain. */
  private entriesOf(key: string): ConfigEntry[] {
    const all = this.resolved();
    if (this.resolvedIndex?.of !== all) {
      const byKey = new Map<string, ConfigEntry[]>();
      for (const entry of all) {
        const list = byKey.get(entry.key);
        if (list) list.push(entry);
        else byKey.set(entry.key, [entry]);
      }
      this.resolvedIndex = { of: all, byKey };
    }
    return this.resolvedIndex.byKey.get(key) ?? [];
  }

  /**
   * Save configuration to file.
   *
   * Lines that were not modified are written back verbatim, so comments and
   * layout survive. If the file was never loaded, it is loaded first and the
   * pending changes are replayed on top of it, so an unloaded instance never
   * silently truncates an existing config.
   */
  async save(): Promise<void> {
    if (!this.loaded) await this.mergeIntoExistingFile();

    const content = this.serializeGitConfig();
    // never write what git (or the next load here) would refuse to read
    const check = parseConfigText(content);
    if (check.errorLine !== undefined) {
      throw new ConfigParseError(originName(this.configPath), check.errorLine);
    }
    const body = encodeGitPath(content);
    await this.files.write(this.configPath, this.bom ? withBom(body) : body);

    // Re-adopt the line structure we just wrote (keeping the in-memory values,
    // which are authoritative) so a following save() is stable.
    const parsed = check;
    this.lines = parsed.lines;
    this.trailingNewline = parsed.trailingNewline;
    this.dirtyKeys.clear();
    this.relocated.clear();
    this.removedSections.clear();
    this.plans = new Map();
    this.givenAt = new Map();
    this.loaded = true;
    await this.resolveOwnIncludes();
    this.noteChanged();
  }

  private readonly changeListeners = new Set<() => void>();

  /**
   * Tells `listener` after each write of the configuration: a {@link save}, or a write of the
   * file this configuration was not part of (`git config` editing it in place) reported
   * through {@link noteChanged}. Returns what removes the listener.
   */
  addChangeListener(listener: () => void): () => void {
    const entry = () => listener();
    this.changeListeners.add(entry);
    return () => {
      this.changeListeners.delete(entry);
    };
  }

  /** Tells the change listeners that a configuration file was written. */
  noteChanged(): void {
    for (const listener of [...this.changeListeners]) {
      try {
        listener();
      } catch {
        // a listener's failure never fails the write
      }
    }
  }

  /**
   * Get a configuration value; the last one when the key has several.
   */
  get(key: string): unknown {
    const canonical = canonicalizeKey(key);
    if (!canonical) return undefined;
    const entries = this.entriesOf(canonical);
    return entries.length > 0 ? entries[entries.length - 1].value : undefined;
  }

  /**
   * Get every value of a (possibly repeated) key, in file order.
   */
  getAll(key: string): unknown[] {
    const canonical = canonicalizeKey(key);
    if (!canonical) return [];
    return this.entriesOf(canonical).map((e) => e.value);
  }

  /**
   * Every value of a key in the chain's order, as {@link getAll}, each with the file and line
   * it was read from and its text as written: for git's
   * `fatal: bad config variable '<key>' in file '<file>' at line <n>`.
   */
  getAllWithOrigin(key: string): ConfigValueOrigin[] {
    const canonical = canonicalizeKey(key);
    if (!canonical) return [];
    return this.entriesOf(canonical).map((e) =>
      e.origin
        ? {
            value: e.value,
            text: e.origin.text,
            ...(e.origin.file !== undefined ? { file: e.origin.file } : {}),
            ...(e.origin.line !== undefined ? { line: e.origin.line } : {}),
            ...(e.scope ? { scope: e.scope } : {}),
          }
        : {
            value: e.value,
            text: e.value === true ? undefined : String(e.value),
            ...(e.scope ? { scope: e.scope } : {}),
          },
    );
  }

  /**
   * Every value of the chain in its order with its key, as `git config --list --show-origin`
   * lists them: the text as written (undefined for a variable without `=`), the file and
   * the line it was read from (the last line of a value continued with backslashes).
   *
   * @example
   * ```typescript
   * for (const { key, text, file } of config.listWithOrigin()) {
   *   console.log(`file:${file}\t${text === undefined ? key : `${key}=${text}`}`);
   * }
   * ```
   */
  listWithOrigin(): (ConfigValueOrigin & { key: string })[] {
    return this.resolved().map(originEntry);
  }

  /**
   * The value set last, in the chain's order, among `keys` (git reads `core.commentChar`
   * and `core.commentString` as one setting: the last line of either wins), with the key
   * it was set under.
   */
  getLastOf(keys: string[]): { key: string; value: unknown } | undefined {
    const wanted = new Set(keys.map((k) => canonicalizeKey(k)).filter((k) => k !== undefined));
    const all = this.resolved();
    for (let i = all.length - 1; i >= 0; i--) {
      if (wanted.has(all[i].key)) return { key: all[i].key, value: all[i].value };
    }
    return undefined;
  }

  /**
   * Every value of a key in this file only (not the global files, includes or
   * `config.worktree`), in file order: what a rewrite of the key here starts from.
   */
  getLocal(key: string): unknown[] {
    const canonical = canonicalizeKey(key);
    if (!canonical) return [];
    return [...(this.values.get(canonical) ?? [])];
  }

  /**
   * Every key that has a value and starts with `prefix`, canonical (section and name in
   * lower case), in no particular order; `listKeys("extensions.")` gives the
   * repository's extensions.
   */
  listKeys(prefix = ""): string[] {
    const keys = new Set<string>();
    for (const { key } of this.resolved()) if (key.startsWith(prefix)) keys.add(key);
    return [...keys];
  }

  /**
   * Set a configuration value, replacing all existing values of the key.
   *
   * @throws TypeError where git's `git_config_parse_key` refuses the key (git's message)
   */
  set(key: string, value: unknown): void {
    const canonical = requireCanonicalKey(key);
    requireStorableValue(key, value);
    this.spelling.set(canonical, key);
    this.noteGiven(canonical);
    this.relocateIfUnset(canonical);
    this.values.set(canonical, [value]);
    this.dirtyKeys.add(canonical);
    this.mirror(canonical);
    this.resolvedCache = undefined;
  }

  /**
   * Append a value to a key, keeping the values already set (git's
   * `config --add`).
   *
   * @throws TypeError where git's `git_config_parse_key` refuses the key (git's message)
   */
  add(key: string, value: unknown): void {
    const canonical = requireCanonicalKey(key);
    requireStorableValue(key, value);
    this.spelling.set(canonical, key);
    const plan = this.editablePlan(canonical);
    if (plan) {
      // git's `--add`: the value goes after the section's last variable, the key's other
      // lines staying as they are
      if (plan.appended.length === 0) plan.appendedAt = ++this.given;
      plan.appended.push(value);
      plan.values.push(value);
      this.dirtyKeys.add(canonical);
      this.mirror(canonical);
      this.resolvedCache = undefined;
      return;
    }
    this.noteGiven(canonical);
    this.relocateIfUnset(canonical);
    const values = this.values.get(canonical);
    if (values) values.push(value);
    else this.values.set(canonical, [value]);
    this.dirtyKeys.add(canonical);
    this.mirror(canonical);
    this.resolvedCache = undefined;
  }

  /**
   * Set every value of a key as git's `set_multivar` with a value pattern edits them: the
   * values kept stay on their lines as written, a value replaced is written on the line of
   * the one it replaces, the values gone are unset (with git's `maybe_remove_section`), and
   * values added after the others go after the section's last variable. `git remote
   * set-url <name> <new> <old>` and `set-url --delete` change a remote's URLs so. Where the
   * new values are no such edit of the old ones, they are {@link set} and {@link add}ed.
   *
   * @example
   * ```typescript
   * // [remote "o"] url = a / fetch = … / url = b
   * config.editValues("remote.o.url", ["a", "c"]); // url = b becomes url = c, in place
   * ```
   */
  editValues(key: string, newValues: unknown[]): void {
    const canonical = requireCanonicalKey(key);
    for (const value of newValues) requireStorableValue(key, value);
    const plan = this.editablePlan(canonical);
    const edited = plan && editPlan(plan, newValues);
    if (!plan || !edited) {
      if (newValues.length === 0) {
        this.unset(key);
        return;
      }
      this.set(key, newValues[0]);
      for (const value of newValues.slice(1)) this.add(key, value);
      return;
    }
    this.spelling.set(canonical, key);
    if (plan.appended.length === 0 && edited.appended.length > 0) {
      edited.appendedAt = ++this.given;
    }
    this.plans.set(canonical, edited);
    this.values.set(canonical, edited.values);
    this.dirtyKeys.add(canonical);
    this.mirror(canonical);
    this.resolvedCache = undefined;
  }

  /** The key's lines in this file (none of a removed section), in file order. */
  private linesOfKey(canonical: string): ConfigLine[] {
    if (this.removedSections.has(sectionOfKey(canonical))) return [];
    return this.lines.filter((line) => keyOfLine(line) === canonical);
  }

  /**
   * The line-by-line plan of a key that has lines in this file: its current one, or one
   * keeping every line where the key is unchanged since the load; none where its values were
   * changed otherwise (they are written as one run) or it has no line.
   */
  private editablePlan(canonical: string): ValuePlan | undefined {
    if (!this.loaded || this.relocated.has(canonical)) return undefined;
    const values = this.values.get(canonical);
    if (!values || values.length === 0) return undefined;
    const lines = this.linesOfKey(canonical);
    if (lines.length === 0) return undefined;
    if (this.dirtyKeys.has(canonical)) return this.validPlan(canonical, lines);
    if (lines.length !== values.length) return undefined;
    const plan: ValuePlan = {
      values,
      slots: lines.map((line, index) => ({ line, kind: "keep", value: values[index] })),
      appended: [],
      appendedAt: 0,
    };
    this.plans.set(canonical, plan);
    return plan;
  }

  /** The key's plan, if it still describes its values and lines. */
  private validPlan(canonical: string, lines?: ConfigLine[]): ValuePlan | undefined {
    const plan = this.plans.get(canonical);
    if (!plan || plan.values !== this.values.get(canonical) || this.relocated.has(canonical)) {
      return undefined;
    }
    const current = lines ?? this.linesOfKey(canonical);
    if (current.length !== plan.slots.length) return undefined;
    for (const [index, line] of current.entries()) {
      if (plan.slots[index]?.line !== line) return undefined;
    }
    return plan;
  }

  /** A key gets values while it has none: its new lines come after those given before. */
  private noteGiven(canonical: string): void {
    if ((this.values.get(canonical)?.length ?? 0) === 0) this.givenAt.set(canonical, ++this.given);
  }

  /** A key unset in this session gets new values: they are written at its section's end. */
  private relocateIfUnset(canonical: string): void {
    const values = this.values.get(canonical);
    if (!values || values.length > 0 || !this.dirtyKeys.has(canonical)) return;
    this.relocated.add(canonical);
    // new keys of a section are written in the order they were given values
    this.values.delete(canonical);
    this.values.set(canonical, values);
  }

  /**
   * Remove all values of a key.
   *
   * @throws TypeError where git's `git_config_parse_key` refuses the key (git's message)
   */
  unset(key: string): void {
    const canonical = requireCanonicalKey(key);
    this.values.set(canonical, []);
    this.dirtyKeys.add(canonical);
    this.mirror(canonical);
    this.resolvedCache = undefined;
  }

  /**
   * Remove a whole section, including its header line.
   *
   * @param section `section` or `section.subsection`, e.g. `remote.origin`
   */
  unsetSection(section: string): void {
    const canonical = canonicalizeSection(section);
    if (this.editsLines()) {
      // git's remove_section: from each header naming the section to the next header,
      // every line goes (comments and blank lines too)
      // (a header line goes whole when its first header names the section: the other
      // headers on it, and the variables under them, go too)
      let removing = false;
      const affected = new Set([canonical]);
      this.lines = this.lines.filter((line) => {
        if (line.kind === "section") removing = headerNames(line.text, canonical) > 0;
        if (removing) {
          const section = sectionOfLine(line);
          if (section !== undefined) affected.add(section);
          if (line.kind === "section")
            for (const prior of line.priorSections ?? []) affected.add(prior);
        }
        return !removing;
      });
      this.reparseSections([...affected]);
      return;
    }
    this.removedSections.add(canonical);
    this.resolvedCache = undefined;
    for (const key of [...this.values.keys()]) {
      if (sectionOfKey(key) === canonical) {
        this.values.delete(key);
        this.dirtyKeys.add(key);
        this.unmirror(key);
      }
    }
  }

  /**
   * Rename a section in place, as git's `git_config_rename_section` (`git remote rename`):
   * every `[remote "old"]` header becomes `[remote "new"]` where it stands, its variables
   * and comments kept as they are.
   *
   * @param oldSection `section.subsection`, e.g. `remote.origin`
   * @param newSection the new name, e.g. `remote.upstream`
   *
   * @example
   * ```typescript
   * config.renameSection("remote.origin", "remote.upstream");
   * await config.save();
   * ```
   */
  renameSection(oldSection: string, newSection: string): void {
    const from = canonicalizeSection(oldSection);
    const to = requireSectionName(newSection);
    if (from === to) return;
    this.resolvedCache = undefined;
    const renamed = (key: string) => `${to}${key.slice(from.length)}`;
    if (this.editsLines()) {
      // git's rename_section: each header naming the section (as written, case and all)
      // is rewritten where it stands; a section already named `new` stays as it is, its
      // values and the renamed ones read in file order. A variable on the header line moves
      // to a line of its own.
      let inside = false;
      this.lines = this.lines.flatMap((line): ConfigLine[] => {
        if (line.kind === "section") {
          const offset = headerNames(line.text, from);
          inside = offset > 0;
          if (!inside) return [line];
          const header: ConfigLine = {
            kind: "section",
            section: to,
            text: formatSectionHeader(to),
          };
          if (line.inlineKey === undefined) return [header];
          const rest = line.text.slice(offset);
          const key = renamed(line.inlineKey);
          return [
            header,
            {
              kind: "entry",
              section: to,
              key,
              value: line.inlineValue,
              written: line.inlineWritten,
              text: `\t${rest}`,
            },
          ];
        }
        if (inside && line.kind === "entry") {
          const moved: ConfigLine = { ...line, section: to, key: renamed(line.key) };
          this.moveIncluded(line, moved);
          return [moved];
        }
        return [line];
      });
      this.reparseSections([from, to]);
      return;
    }
    // not loaded yet: the lines are read at the save, which replays these values on them
    this.removedSections.delete(to);
    for (const key of [...this.values.keys()]) {
      if (sectionOfKey(key) !== from) continue;
      const values = this.values.get(key) ?? [];
      this.values.delete(key);
      this.unmirror(key);
      const newKey = renamed(key);
      const existing = this.values.get(newKey) ?? [];
      this.values.set(newKey, [...existing, ...values]);
      this.mirror(newKey);
      if (this.dirtyKeys.delete(key) || existing.length > 0) this.dirtyKeys.add(newKey);
    }
    if (this.removedSections.delete(from)) this.removedSections.add(to);
  }

  /**
   * Copy a section, as git's `git_config_copy_section` (`git branch -c`): after every
   * `[branch "old"]` section a `[branch "new"]` one holding a copy of its lines (variables,
   * comments and blank lines as they are), the old one kept. A section already named
   * `new` is kept too, so its variables and the copied ones add up.
   *
   * @param oldSection `section.subsection`, e.g. `branch.feat`
   * @param newSection the copy's name, e.g. `branch.feat2`
   *
   * @example
   * ```typescript
   * config.copySection("branch.feat", "branch.feat2");
   * await config.save();
   * ```
   */
  copySection(oldSection: string, newSection: string): void {
    const from = canonicalizeSection(oldSection);
    const to = requireSectionName(newSection);
    if (from === to || this.removedSections.has(from)) return;
    this.resolvedCache = undefined;
    const renamed = (key: string) => `${to}${key.slice(from.length)}`;
    if (this.editsLines()) {
      // git's copy_section: after each section whose header names `old` (as written), a
      // `[branch "new"]` header and a copy of the lines after the old header; a variable
      // written on the old header line is not copied
      const out: ConfigLine[] = [];
      let copy: ConfigLine[] | undefined;
      for (const line of this.lines) {
        if (line.kind === "section") {
          if (copy) out.push(...copy);
          copy = undefined;
          out.push(line);
          if (headerNames(line.text, from) > 0) {
            copy = [{ kind: "section", section: to, text: formatSectionHeader(to) }];
          }
          continue;
        }
        out.push(line);
        if (!copy) continue;
        copy.push(line.kind === "entry" ? { ...line, section: to, key: renamed(line.key) } : line);
      }
      if (copy) out.push(...copy);
      this.lines = out;
      this.reparseSections([to]);
      return;
    }
    // not loaded yet: the values given so far, after what `new` had
    for (const key of [...this.values.keys()]) {
      if (sectionOfKey(key) !== from) continue;
      const newKey = renamed(key);
      this.dirtyKeys.add(newKey);
      this.values.set(newKey, [
        ...(this.values.get(newKey) ?? []),
        ...(this.values.get(key) ?? []),
      ]);
      this.mirror(newKey);
    }
  }

  /**
   * Whether a section operation can work on the file's lines, as git's does on the file: the
   * file is loaded, the changes not saved yet put into its lines first (else it works on the
   * values, which the save replays on the file).
   */
  private editsLines(): boolean {
    if (!this.loaded) return false;
    if (this.dirtyKeys.size > 0 || this.removedSections.size > 0) this.applyPendingToLines();
    return true;
  }

  /**
   * Put the changes not saved yet into the lines, as {@link save} writes them, so that a
   * section operation then edits the file as git's does: git runs each `git config` on the
   * file the previous one wrote (a set that splits `[a][b]` leaves `[b]` on a line of its
   * own, which `--remove-section b` then finds; one written under `[a] [b]` leaves it where
   * `--rename-section b` does not look). The values stay as they are (they are what the
   * lines read); include directives keep what they read.
   */
  private applyPendingToLines(): void {
    const parsed = parseConfigText(this.serializeGitConfig());
    if (parsed.errorLine !== undefined) {
      throw new ConfigParseError(originName(this.configPath), parsed.errorLine);
    }
    // an include line written again as it was keeps its entries (in order, per key and value)
    const included: { key: string; value: unknown; entries: ConfigEntry[] }[] = [];
    for (const [line, entries] of this.includedEntries) {
      const key = keyOfLine(line);
      if (key !== undefined) included.push({ key, value: valueOfLine(line), entries });
    }
    this.includedEntries = new Map();
    for (const line of parsed.lines) {
      const key = keyOfLine(line);
      if (key === undefined || !isIncludeKey(key)) continue;
      const value = valueOfLine(line);
      const at = included.findIndex((entry) => entry.key === key && entry.value === value);
      if (at < 0) continue;
      this.includedEntries.set(line, included[at].entries);
      included.splice(at, 1);
    }
    this.lines = parsed.lines;
    this.trailingNewline = parsed.trailingNewline;
    this.dirtyKeys.clear();
    this.relocated.clear();
    this.removedSections.clear();
    this.plans = new Map();
    this.givenAt = new Map();
    this.resolvedCache = undefined;
  }

  /** The values of the keys of `sections`, read again from the lines (in file order). */
  private reparseSections(sections: string[]): void {
    const affected = new Set(sections);
    this.resolvedCache = undefined;
    for (const key of [...this.values.keys()]) {
      if (!affected.has(sectionOfKey(key))) continue;
      this.values.delete(key);
      this.unmirror(key);
    }
    for (const line of this.lines) {
      const key = keyOfLine(line);
      if (key === undefined || !affected.has(sectionOfKey(key))) continue;
      this.appendParsed(
        key,
        line.kind === "entry" ? line.value : (line as { inlineValue?: unknown }).inlineValue,
      );
    }
  }

  /** An include directive's entries follow its line when the line is replaced. */
  private moveIncluded(from: ConfigLine, to: ConfigLine): void {
    const entries = this.includedEntries.get(from);
    if (!entries) return;
    this.includedEntries.delete(from);
    this.includedEntries.set(to, entries);
  }

  /**
   * List the subsection names present for a section, e.g. the remote names for
   * `subsections("remote")`.
   */
  subsections(section: string): string[] {
    const prefix = `${section.toLowerCase()}.`;
    const found = new Set<string>();
    for (const { key } of this.resolved()) {
      const sectionPart = sectionOfKey(key);
      if (sectionPart.startsWith(prefix)) found.add(sectionPart.slice(prefix.length));
    }
    return [...found];
  }

  /**
   * Replace the whole in-memory state with the given config text.
   */
  private adoptText(text: string): void {
    const parsed = parseConfigText(text);
    if (parsed.errorLine !== undefined) {
      throw new ConfigParseError(originName(this.configPath), parsed.errorLine);
    }
    this.lines = parsed.lines;
    this.trailingNewline = parsed.trailingNewline;
    this.dirtyKeys.clear();
    this.relocated.clear();
    this.removedSections.clear();
    this.plans = new Map();
    this.givenAt = new Map();
    this.includedEntries = new Map();
    this.resolvedCache = undefined;

    for (const key of this.mirroredKeys) delete this[key];
    this.mirroredKeys.clear();
    this.values = new Map();

    for (const line of this.lines) {
      if (line.kind === "entry") {
        this.appendParsed(line.key, line.value);
      } else if (line.kind === "section" && line.inlineKey !== undefined) {
        this.appendParsed(line.inlineKey, line.inlineValue);
      }
    }
  }

  private appendParsed(key: string, value: unknown): void {
    const values = this.values.get(key);
    if (values) values.push(value);
    else this.values.set(key, [value]);
    this.mirror(key);
  }

  /**
   * Load the file on disk and replay the changes made before loading, so that
   * a save() on a never-loaded instance does not discard the existing config.
   */
  private async mergeIntoExistingFile(): Promise<void> {
    const pending = new Map(this.values);
    const removed = [...this.removedSections];

    await this.load();

    for (const section of removed) this.unsetSection(section);
    for (const [key, values] of pending) {
      this.values.set(key, values);
      this.dirtyKeys.add(key);
      this.mirror(key);
    }
  }

  /** Mirror a key as an own property (WorkingCopyConfig index signature). */
  private mirror(key: string): void {
    const values = this.values.get(key);
    if (!values || values.length === 0) {
      this.unmirror(key);
      return;
    }
    this[key] = values[values.length - 1];
    this.mirroredKeys.add(key);
  }

  private unmirror(key: string): void {
    if (this.mirroredKeys.delete(key)) delete this[key];
  }

  /** The plans of the keys edited line by line that still describe their values. */
  private savePlans(): Map<string, ValuePlan> {
    const plans = new Map<string, ValuePlan>();
    for (const key of this.plans.keys()) {
      if (!this.dirtyKeys.has(key)) continue;
      const plan = this.validPlan(key);
      if (plan) plans.set(key, plan);
    }
    return plans;
  }

  /** Whether a variable's line goes in a save: unset, relocated, or dropped by its plan. */
  private lineGone(line: ConfigLine, key: string, plans: Map<string, ValuePlan>): boolean {
    if (this.relocated.has(key)) return true;
    if (!this.dirtyKeys.has(key)) return false;
    if ((this.values.get(key)?.length ?? 0) === 0) return true;
    return plans.get(key)?.slots.find((slot) => slot.line === line)?.kind === "drop";
  }

  /**
   * The lines a save leaves out, as git's `config --unset-all` (one run per key, its
   * `maybe_remove_section`) leaves them out: each variable unset in this session (no
   * values left, {@link relocated}, or dropped by its plan), and the whole section around it
   * when every variable of its run of headers goes (consecutive headers of one section count
   * as one, the blank lines before the first header going with it), unless a comment stands
   * in the run, right before it, or after a header's `]`. A variable written on a header
   * line counts as one of the section's; of a line holding several headers (`[a][b]`) only
   * those of the removed run go, the rest of the line staying (`kept`, and the section its
   * last header left opens in `keptSection`).
   */
  private removedLines(plans: Map<string, ValuePlan>): {
    removed: boolean[];
    kept: Map<number, string>;
    keptSection: Map<number, string>;
  } {
    type Event =
      | { kind: "section"; section: string; part: number }
      | { kind: "entry"; section: string; gone: boolean; inline: boolean }
      | { kind: "comment" | "blank" };
    const events: { event: Event; line: number }[] = [];
    this.lines.forEach((line, index) => {
      if (line.kind === "section") {
        const sections = [...(line.priorSections ?? []), line.section];
        for (const [part, section] of sections.entries()) {
          events.push({ event: { kind: "section", section, part }, line: index });
        }
        // a comment after the header keeps the section
        if (headerHasComment(line.text)) events.push({ event: { kind: "comment" }, line: index });
        if (line.inlineKey !== undefined) {
          const gone = this.lineGone(line, line.inlineKey, plans);
          events.push({
            event: { kind: "entry", section: line.section, gone, inline: true },
            line: index,
          });
        }
      } else if (line.kind === "entry") {
        const gone = this.lineGone(line, line.key, plans);
        events.push({
          event: { kind: "entry", section: line.section, gone, inline: false },
          line: index,
        });
      } else if (line.topLevel) {
        events.push({
          event: { kind: "entry", section: "", gone: false, inline: false },
          line: index,
        });
      } else {
        const blank = line.text.trim() === "";
        events.push({ event: { kind: blank ? "blank" : "comment" }, line: index });
      }
    });

    const gone = new Set<number>();
    const done = new Set<number>();
    for (let j = 0; j < events.length; j++) {
      const at = events[j]?.event;
      if (at?.kind !== "entry" || !at.gone || done.has(j)) continue;
      const section = at.section;
      done.add(j);
      // a variable on a header line goes with the header only (else the header stays)
      if (!at.inline) gone.add(j);
      // backward: the first variable of its run, no comment before it
      let begin: number | undefined;
      let sectionSeen = false;
      let i = j;
      for (; i > 0; i--) {
        const e = events[i - 1]?.event as Event;
        if (e.kind === "comment") break;
        if (e.kind === "entry") {
          if (sectionSeen) begin = i;
          break;
        }
        if (e.kind === "section") {
          if (e.section !== section) {
            begin = i;
            break;
          }
          sectionSeen = true;
        }
      }
      if (i === 0) begin = 0;
      if (begin === undefined) continue;
      // forward: the run's other variables all go, no comment in it
      const consumed: number[] = [];
      let end = events.length;
      let keep = false;
      for (let k = j + 1; k < events.length; k++) {
        const e = events[k]?.event as Event;
        if (e.kind === "comment") {
          keep = true;
          break;
        }
        if (e.kind === "section") {
          if (e.section === section) continue;
          end = k;
          break;
        }
        if (e.kind === "entry") {
          if (e.gone && e.section === section && !done.has(k)) {
            consumed.push(k);
            continue;
          }
          keep = true;
          break;
        }
      }
      if (keep) continue;
      for (const k of consumed) done.add(k);
      for (let k = begin; k < end; k++) gone.add(k);
    }

    // a line goes when all its events go; of a header line holding several headers, the
    // leading or trailing ones the removal covered go (git removes bytes, not lines)
    const removed: boolean[] = new Array(this.lines.length).fill(false);
    const kept = new Map<number, string>();
    const keptSection = new Map<number, string>();
    const byLine = new Map<number, number[]>();
    for (const [index, { line }] of events.entries()) {
      const list = byLine.get(line);
      if (list) list.push(index);
      else byLine.set(line, [index]);
    }
    for (const [lineIndex, list] of byLine) {
      if (!list.some((k) => gone.has(k))) continue;
      if (list.every((k) => gone.has(k))) {
        removed[lineIndex] = true;
        continue;
      }
      const line = this.lines[lineIndex];
      if (line?.kind !== "section") continue;
      const parts = list.filter((k) => events[k]?.event.kind === "section");
      const goneParts = parts.map((k) => gone.has(k));
      const first = goneParts.indexOf(true);
      if (first < 0) continue;
      const spans = headerSpans(line.text);
      if (spans.length !== parts.length) continue;
      if (goneParts.slice(first).every(Boolean) && first > 0) {
        // `[a][b]` whose `[b]` goes: `[a]` stays
        kept.set(lineIndex, line.text.slice(0, spans[first - 1]?.end));
        const sections = [...(line.priorSections ?? []), line.section];
        keptSection.set(lineIndex, sections[first - 1] as string);
      } else if (first === 0) {
        const last = goneParts.indexOf(false);
        if (last > 0 && goneParts.slice(last).every((g) => !g)) {
          // `[a][b]` whose `[a]` goes: `[b]` stays, with what follows it
          kept.set(lineIndex, line.text.slice(spans[last]?.start));
        }
      }
    }
    return { removed, kept, keptSection };
  }

  /**
   * Serialize config to Git format, preserving untouched lines verbatim.
   */
  private serializeGitConfig(): string {
    const plans = this.savePlans();
    const slotOf = (key: string, line: ConfigLine) =>
      plans.get(key)?.slots.find((slot) => slot.line === line);

    // Keys that already have a line in the file (ignoring removed sections).
    const fileKeys = new Set<string>();
    for (const line of this.lines) {
      const key = keyOfLine(line);
      if (
        key !== undefined &&
        !this.relocated.has(key) &&
        !this.removedSections.has(sectionOfLine(line) ?? "")
      ) {
        fileKeys.add(key);
      }
    }

    // Values that need brand-new lines, grouped by section: those of keys without a line,
    // and the values added to a key edited line by line, in the order they were given
    const pendingBySection = new Map<string, { key: string; values: unknown[]; at: number }[]>();
    for (const [key, values] of this.values) {
      if (values.length === 0) continue;
      let pending = values;
      let at = this.givenAt.get(key) ?? 0;
      if (fileKeys.has(key)) {
        const plan = plans.get(key);
        if (!plan || plan.appended.length === 0) continue;
        pending = plan.appended;
        at = plan.appendedAt;
      }
      const section = sectionOfKey(key);
      const list = pendingBySection.get(section);
      if (list) list.push({ key, values: pending, at });
      else pendingBySection.set(section, [{ key, values: pending, at }]);
    }
    for (const list of pendingBySection.values()) list.sort((a, b) => a.at - b.at);

    // Which lines go (git's unset with `maybe_remove_section`, see removedLines)
    const { removed, kept, keptSection } = this.removedLines(plans);

    // Where to append new lines of an existing section: after its last header or variable
    // left, as git's `set_multivar` does (a comment or blank line after them stays after the
    // new ones). A section whose every line goes gets its new keys in a section of its own
    // at the end of the file, as git writes a key set after the unset emptied its section.
    // A line of a section removed by unsetSection is dropped whole (the headers before it on
    // its line too), so it opens no section and keeps no header
    const droppedLine = (line: ConfigLine) => {
      const section = sectionOfLine(line);
      return section !== undefined && this.removedSections.has(section);
    };
    for (const index of [...kept.keys()]) {
      if (droppedLine(this.lines[index] as ConfigLine)) {
        kept.delete(index);
        keptSection.delete(index);
      }
    }
    const insertionPoint = new Map<string, number>();
    // A section whose last header is one of several on a line (`[a][b]`, `[a] [b] z = 1`)
    // gets its new lines right after that header, the rest of the line after them, as git
    // copies the file up to the header's end: the header's position among the line's
    // headers. Only for a line written as it was read.
    const splitAt = new Map<string, number>();
    this.lines.forEach((line, index) => {
      if (removed[index] || droppedLine(line)) return;
      if (line.kind === "section") {
        // a header line whose inline variable changes is still split after its headers (git
        // copies the file up to the header's end whatever it then writes for the variable)
        const asRead = !kept.has(index) && !keptSection.has(index);
        if (asRead) {
          line.priorSections?.forEach((prior, at) => {
            insertionPoint.set(prior, index);
            splitAt.set(prior, at);
          });
        }
        const own = keptSection.get(index) ?? line.section;
        insertionPoint.set(own, index);
        splitAt.delete(own);
      } else if (line.kind === "entry") {
        insertionPoint.set(line.section, index);
        splitAt.delete(line.section);
      }
    });
    const pendingLines = (section: string): string[] =>
      (pendingBySection.get(section) ?? []).flatMap(({ key, values }) =>
        values.map((value) => formatEntry(nameOf(key), value)),
      );

    const out: string[] = [];
    const emittedKeys = new Set<string>();
    const filledSections = new Set<string>();
    const nameOf = (key: string) => this.spelling.get(key) ?? key;

    const emitValues = (key: string): void => {
      if (emittedKeys.has(key)) return;
      emittedKeys.add(key);
      for (const value of this.values.get(key) ?? []) out.push(formatEntry(nameOf(key), value));
    };
    // whether the last line written is one git writes anew (it ends it with a newline)
    let rewroteLast = false;
    // A header line (`text`, the line at `index` as written), split after each of its headers
    // that gets new lines there (splitAt keeps a section only while its insertion point is a
    // header of this line)
    const emitHeaderText = (text: string, index: number): void => {
      const splits = [...splitAt]
        .filter(([s2]) => insertionPoint.get(s2) === index && pendingBySection.has(s2))
        .sort((x, y) => x[1] - y[1]);
      if (splits.length === 0) {
        out.push(text);
        return;
      }
      const ends = headerEnds(text);
      let from = 0;
      for (const [s2, at] of splits) {
        out.push(text.slice(from, ends[at]));
        out.push(...pendingLines(s2));
        filledSections.add(s2);
        from = ends[at] ?? text.length;
      }
      out.push(text.slice(from));
    };

    this.lines.forEach((line, index) => {
      const section = sectionOfLine(line);
      const dropped = section !== undefined && this.removedSections.has(section);

      if (!dropped && !removed[index]) {
        const text = kept.get(index) ?? line.text;
        rewroteLast = false;
        if (line.kind === "entry") {
          const slot = slotOf(line.key, line);
          if (slot?.kind === "write") {
            out.push(formatEntry(nameOf(line.key), slot.value));
            rewroteLast = true;
          } else if (slot) {
            out.push(line.text);
          } else if (this.dirtyKeys.has(line.key)) {
            emitValues(line.key);
            rewroteLast = true;
          } else {
            out.push(line.text);
          }
        } else if (
          line.kind === "section" &&
          line.inlineKey !== undefined &&
          !keptSection.has(index) &&
          this.dirtyKeys.has(line.inlineKey)
        ) {
          // Rewrite the header without its inline variable, then re-emit it.
          const key = line.inlineKey;
          const slot = slotOf(key, line);
          if (slot?.kind === "keep") {
            emitHeaderText(text, index);
          } else {
            emitHeaderText(headerOnly(text), index);
            if (slot?.kind === "write") out.push(formatEntry(nameOf(key), slot.value));
            else if (!slot && !this.relocated.has(key)) emitValues(key);
            rewroteLast = true;
          }
        } else {
          emitHeaderText(text, index);
          rewroteLast = keptSection.has(index);
        }
      }

      for (const [section2, at] of insertionPoint) {
        if (at !== index || this.removedSections.has(section2) || splitAt.has(section2)) continue;
        const pending = pendingBySection.get(section2);
        if (!pending) continue;
        for (const { key, values } of pending) {
          for (const value of values) out.push(formatEntry(nameOf(key), value));
        }
        if (pending.length > 0) rewroteLast = true;
        filledSections.add(section2);
      }
    });
    // git keeps the newline of the line before the lines it removed at the end
    const lastIndex = this.lines.length - 1;
    const endRemoved = lastIndex >= 0 && removed[lastIndex] === true;

    // Sections that do not exist in the file yet.
    for (const [section, pending] of pendingBySection) {
      if (filledSections.has(section)) continue;
      out.push(formatSectionHeader(section));
      for (const { key, values } of pending) {
        for (const value of values) out.push(formatEntry(nameOf(key), value));
      }
    }

    if (out.length === 0) return "";
    const ends = this.trailingNewline || ((endRemoved || rewroteLast) && out.length > 0);
    return out.join("\n") + (ends ? "\n" : "");
  }
}

/* ----------------------------------------------------------------- chain */

/** Options of {@link GitWorkingCopyConfig}: the chain of files around this one. */
export interface GitConfigOptions {
  /**
   * The user's environment: the system file (`systemConfig`), the global files
   * (`$XDG_CONFIG_HOME/git/config`, `~/.gitconfig`) and `~/` in include paths. Absent (a
   * browser), only this file and what it includes are read.
   */
  environment?: GitHostEnvironment;
  /**
   * Follow `include.path` / `includeIf.*.path` (default true, as git: a relative path beside
   * the including file, `~/` and absolute paths and those climbing above the files API read
   * from the host through `environment`). `"files"` confines the includes of the repository's
   * own files (`config`, `config.worktree` and what they include) to the repository's
   * directories ({@link includeRoots}): a `~/` path, a path that resolves (its symbolic links
   * followed through the files API's `lstat` / `readlink`) outside them and a file above
   * {@link MAX_CONFINED_INCLUDE_SIZE} are skipped, and so is every include where the files API
   * cannot tell links apart; the system and global files keep git's rules. `false` follows none.
   */
  includes?: boolean | "files";
  /**
   * With `includes: "files"`, the directories (paths of the files API) an include may be read
   * from. Default: the directory of this file (the common git directory) and that of
   * {@link worktreeConfigPath} (a linked worktree's git directory) when given.
   */
  includeRoots?: string[];
  /**
   * The git directory as the host names it (an absolute path on Node), matched by
   * `includeIf.gitdir:` and used for `./` in its patterns. Default: the directory of this file.
   */
  gitDirPath?: string;
  /** `config.worktree` (default: next to this file), read when `extensions.worktreeConfig` */
  worktreeConfigPath?: string;
  /**
   * The current branch's ref (`refs/heads/main`) for `includeIf.onbranch:`. Default: `HEAD`
   * next to this file, read through its FilesApi.
   */
  readHead?: () => Promise<string | undefined>;
  /**
   * Read with no repository, as git's `read_protected_config` does (it passes no git
   * directory): `includeIf.gitdir:`, `gitdir/i:` and `onbranch:` are never true
   * (`include_by_path` and `include_by_branch` answer 0 without one), so this file's
   * directory never counts as a git directory. `includeIf.hasconfig:remote.*.url:` is
   * evaluated, as git evaluates it there: against the `remote.<name>.url` values of the
   * system and global files (their includes followed, every `hasconfig` one taken) and
   * {@link extraRemoteUrls}; a file such an include brings in may set no remote URL (git's
   * fatal "remote URLs cannot be configured in file directly or indirectly included by
   * includeIf.hasconfig:remote.*.url").
   */
  withoutGitDir?: boolean;
  /**
   * Further remote URLs `hasconfig:remote.*.url:` matches, after those of the whole sequence
   * (the command line's, with what its includes bring in, are read from the environment)
   */
  extraRemoteUrls?: string[];
  /**
   * The git version whose rules apply where config reading differs (default 2.56): a
   * `includeIf.gitdir:./…` given on the command line holds in 2.5x (git's
   * `prepare_include_condition_pattern` fails with -1, which `include_by_path` passes on as
   * true) and not in 2.43; both print `error: relative config include conditionals must come
   * from files` ({@link GitWorkingCopyConfig.loadErrors}).
   */
  compatibility?: "2.43" | "2.56";
  /**
   * Read this file alone (and what it includes): no system or global file, no
   * `config.worktree`, no command line, as `git config --file <f> --includes` reads one file.
   * The environment is still used to expand and read includes.
   */
  fileOnly?: boolean;
  /** Each of git's `error:` lines while the chain is read (see {@link GitWorkingCopyConfig.loadErrors}) */
  onError?: (line: string) => void;
  /**
   * Read the environment's command-line configuration ({@link
   * GitHostEnvironment.commandLineConfig}, `$GIT_CONFIG_COUNT` / `$GIT_CONFIG_PARAMETERS`)
   * after every file, in scope `command`, as git's `do_git_config_sequence` (default true;
   * nothing without an environment). Its `include.path` / `includeIf.*.path` are followed
   * (a relative path is git's fatal `relative config includes must come from files`), and
   * {@link GitHostEnvironment.commandLineConfigError} makes {@link GitWorkingCopyConfig.load}
   * throw {@link CommandLineConfigError}, as git dies at its first config read.
   */
  commandLine?: boolean;
}

/**
 * The command-line configuration git cannot parse (exit 128): its message is git's lines,
 * `error: <reason>` and `fatal: unable to parse command-line config`. Thrown by every config
 * read that includes the command line, as git dies at its first config read.
 */
export class CommandLineConfigError extends Error {
  readonly exitCode = 128;
  constructor(message: string) {
    super(message);
    this.name = "CommandLineConfigError";
  }
}

/**
 * An include chain deeper than git's `MAX_INCLUDE_DEPTH` (git dies, exit 128, most likely
 * on circular includes): the message is git's `include_depth_advice` with its `fatal:`.
 */
export class ConfigIncludeDepthError extends Error {
  readonly exitCode = 128;
  constructor(
    /** The include's path as git resolved it (absolute for a host file) */
    readonly path: string,
    /** The file including it, or `the command line` */
    readonly from: string,
  ) {
    super(
      `fatal: exceeded maximum include depth (${MAX_INCLUDE_DEPTH}) while including\n\t${path}\nfrom\n\t${from}\nThis might be due to circular includes.`,
    );
    this.name = "ConfigIncludeDepthError";
  }

  /** The entries read before git died (see {@link ConfigParseError.entriesBefore}) */
  entriesBefore?: (ConfigValueOrigin & { key: string })[];
}

/** Where an include directive was read from a file (for git's `bad config line` death). */
interface IncludeLine {
  /** The including file as git names it */
  file: string;
  /** Its line, as git counts them */
  line: number;
  /** The directive has no `=` (a valueless `path`) */
  valueless: boolean;
  /** The including file was itself included */
  included: boolean;
}

/** git's lines for command-line config whose include git refuses (`error:` + `fatal:`). */
const commandLineFailure = (reason: string) =>
  `error: ${reason}\nfatal: unable to parse command-line config`;

/**
 * `git config --show-origin`'s origin of a value: `file:<file>` (`file:.git/config`),
 * `command line:` for a value of the command line, empty for one set in memory.
 *
 * @example
 * ```typescript
 * for (const e of config.listWithOrigin()) console.log(`${showOrigin(e)}\t${e.key}`);
 * ```
 */
export function showOrigin(entry: { file?: string; scope?: ConfigScope }): string {
  if (entry.file !== undefined) return `file:${entry.file}`;
  return entry.scope === "command" ? "command line:" : "";
}

/** An entry of the chain as {@link GitWorkingCopyConfig.listWithOrigin} gives it. */
function originEntry(e: ConfigEntry): ConfigValueOrigin & { key: string } {
  return e.origin
    ? {
        key: e.key,
        value: e.value,
        text: e.origin.text,
        ...(e.origin.file !== undefined ? { file: e.origin.file } : {}),
        ...(e.origin.line !== undefined ? { line: e.origin.line } : {}),
        ...(e.scope ? { scope: e.scope } : {}),
      }
    : {
        key: e.key,
        value: e.value,
        text: e.value === true ? undefined : String(e.value),
        ...(e.scope ? { scope: e.scope } : {}),
      };
}

/** One value of the chain. */
interface ConfigEntry {
  key: string;
  value: unknown;
  /**
   * Where it was read (absent for a value set in memory and not saved yet); no file and line
   * for a value of the command line
   */
  origin?: { file?: string; line?: number; text: string | undefined };
  /** The scope of the file it belongs to (see {@link ConfigScope}) */
  scope?: ConfigScope;
}

/**
 * One value of a key with where it was read, as {@link GitWorkingCopyConfig.getAllWithOrigin}
 * gives it: what git names in `bad config variable '<key>' in file '<file>' at line <n>`.
 */
export interface ConfigValueOrigin {
  /** The value as {@link GitWorkingCopyConfig.get} reads it (booleans and numbers converted) */
  value: unknown;
  /**
   * The value as written, unquoted and unescaped but not converted (`yes` stays `yes`);
   * undefined for a variable written without `=` (git's NULL value: "missing value")
   */
  text: string | undefined;
  /**
   * The file, as the host or the files API names it; absent for a value set in memory and
   * for one of the command line (scope `command`, `git config --show-origin`'s
   * `command line:`; a file a command-line include brings in has its file)
   */
  file?: string;
  /** Its line in that file, from 1 */
  line?: number;
  /** The scope of that file, as `git config --show-scope` names it */
  scope?: ConfigScope;
}

/**
 * The scope of a config value (git's `config_scope_name`): the system file, the global files,
 * the repository's `config` (`local`, its includes too), `config.worktree`, the command line.
 */
export type ConfigScope = "system" | "global" | "local" | "worktree" | "command";

/** A config file and how to read it. */
interface ConfigSource {
  read(path: string): Promise<Uint8Array | undefined>;
  path: string;
  /**
   * The file as git names it, when that differs from {@link path}: a relative include is
   * named as the including file's directory plus the include's value, `..` kept
   * (`.git/../include/x`), as `handle_path_include` builds it
   */
  name?: string;
  /** Read through the host's environment (a host path), not the repository's files API */
  host?: boolean;
  /** The scope of its values (an included file's: the including file's) */
  scope?: ConfigScope;
  /**
   * The command line (git's `CONFIG_ORIGIN_CMDLINE`): no file, so a relative include from it
   * is refused and a `gitdir:./` condition never holds
   */
  commandLine?: boolean;
}

/** An included file's values have the scope of the file that includes it. */
const scopeOf = (from: ConfigSource): { scope?: ConfigScope } =>
  from.scope ? { scope: from.scope } : {};

/**
 * A file's name as git prints it in a config error: a host path as it is; a path of the
 * repository's files API (rooted at the top of the worktree, where git runs) without its
 * leading `/` (`.git/config`).
 */
const originName = (path: string, host?: boolean) => (host ? path : path.replace(/^\/+/, ""));

/** git's `MAX_INCLUDE_DEPTH`. */
const MAX_INCLUDE_DEPTH = 10;

const dirOf = (path: string) => {
  const slash = path.lastIndexOf("/");
  return slash >= 0 ? path.slice(0, slash + 1) : "";
};

/**
 * `path` with its `.` and `..` components resolved (a leading `/` kept); `escapes` when a
 * `..` climbs above its start (the root, or the start of a relative path).
 */
function resolveDots(path: string): { path: string; escapes: boolean } {
  const out: string[] = [];
  let escapes = false;
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) escapes = true;
      else out.pop();
    } else out.push(part);
  }
  return { path: `${path.startsWith("/") ? "/" : ""}${out.join("/")}`, escapes };
}

const isTrue = (value: unknown) => parseGitBool(value) === true;

/** The `includeIf` condition git matches against the configured remote URLs. */
const HASCONFIG_REMOTE_URL = "hasconfig:remote.*.url:";

/** `remote.<name>.url` (the name may be empty, as `parse_config_key` gives it). */
function isRemoteUrlKey(key: string): boolean {
  const first = key.indexOf(".");
  const last = key.lastIndexOf(".");
  return (
    first > 0 &&
    last > first &&
    key.slice(0, first).toLowerCase() === "remote" &&
    key.slice(last + 1).toLowerCase() === "url"
  );
}

/** git's `forbid_remote_url`: a remote URL in a file a `hasconfig` include brought in. */
function forbidRemoteUrl(key: string): void {
  if (isRemoteUrlKey(key)) {
    throw new Error(
      "fatal: remote URLs cannot be configured in file directly or indirectly included by includeIf.hasconfig:remote.*.url",
    );
  }
}

/** `include.path` or `includeif.<condition>.path`. */
function isIncludeKey(key: string): boolean {
  return key === "include.path" || (key.startsWith("includeif.") && key.endsWith(".path"));
}

/**
 * The largest file an include confined to the repository (`includes: "files"`) reads: our
 * hardening for servers (git has no limit), so a repository's config cannot make the server
 * read a pack file as configuration. A larger one is skipped as if missing.
 */
export const MAX_CONFINED_INCLUDE_SIZE = 1024 * 1024;

/** Most symbolic links followed while confining an include (the kernel's ELOOP limit). */
const MAX_INCLUDE_LINKS = 40;

/**
 * A file named by a served repository's own configuration (a `receive.fsck.skipList`), read as
 * `includes: "files"` reads a confined include: `value` is a host path (an absolute one,
 * mapped through the files API's root directory) or a path relative to `baseDir`; the file
 * read is where its symbolic links lead, which must lie inside one of `roots` (the
 * repository's own git directories, files API paths), and hold at most
 * {@link MAX_CONFINED_INCLUDE_SIZE} bytes. Undefined for anything else: a `~/` path, a path
 * outside the root directory or climbing out of `baseDir`, a link leading out, a larger file,
 * a files API that cannot tell links apart. Its content is never read then.
 *
 * @example
 * ```ts
 * const bytes = await readConfinedFile(configFilesApiOf(files), "SKIP", {
 *   baseDir: "srv/repo.git",
 *   roots: ["srv/repo.git"],
 * });
 * ```
 */
export async function readConfinedFile(
  files: ConfigFilesApi,
  value: string,
  options: { baseDir: string; roots: readonly string[] },
): Promise<Uint8Array | undefined> {
  if (value.startsWith("~") || !files.lstat || !files.readlink) return undefined;
  let path: string;
  if (value.startsWith("/")) {
    const root = files.rootDirectory?.replace(/\/+$/, "");
    if (root === undefined) return undefined;
    const host = resolveDots(value);
    if (host.path !== root && !host.path.startsWith(`${root}/`)) return undefined;
    path = host.path.slice(root.length + 1);
  } else {
    const base = options.baseDir.replace(/^\/+/, "").replace(/\/+$/, "");
    const joined = resolveDots(base ? `${base}/${value}` : value);
    if (joined.escapes) return undefined;
    path = joined.path;
  }
  const real = await confinedRealPath(files, path);
  if (real === undefined) return undefined;
  const roots = options.roots.map((r) => resolveDots(r).path.replace(/^\/+/, ""));
  if (!roots.some((r) => r === "" || real === r || real.startsWith(`${r}/`))) return undefined;
  const stat = await files.lstat(real).catch(() => undefined);
  if (stat?.kind !== "file" || stat.size === undefined) return undefined;
  if (stat.size > MAX_CONFINED_INCLUDE_SIZE) return undefined;
  const content = files.readPrefix
    ? await files.readPrefix(real, MAX_CONFINED_INCLUDE_SIZE + 1)
    : await files.read(real);
  return content && content.length > MAX_CONFINED_INCLUDE_SIZE ? undefined : content;
}

/**
 * `path` (in `files`) with the symbolic links on it followed through `files.lstat` /
 * `readlink`, without its leading `/`: undefined when a link climbs above the root or
 * names a host path outside `files.rootDirectory`, there are too many, or `files` cannot
 * tell links apart.
 */
async function confinedRealPath(files: ConfigFilesApi, path: string): Promise<string | undefined> {
  const absolute = path.startsWith("/");
  const pending = path.split("/").filter((p) => p !== "" && p !== ".");
  if (!files.lstat || !files.readlink) return undefined;
  const root = files.rootDirectory?.replace(/\/+$/, "");
  const out: string[] = [];
  let links = 0;
  while (pending.length > 0) {
    const part = pending.shift() as string;
    if (part === "..") {
      if (out.length === 0) return undefined;
      out.pop();
      continue;
    }
    out.push(part);
    const current = `${absolute ? "/" : ""}${out.join("/")}`;
    const stat = await files.lstat(current).catch(() => undefined);
    if (stat?.kind !== "symlink") continue;
    if (++links > MAX_INCLUDE_LINKS) return undefined;
    const raw = await files.readlink(current).catch(() => undefined);
    if (!raw) return undefined;
    const target = new TextDecoder().decode(raw);
    out.pop();
    if (target.startsWith("/")) {
      // a host path: followed only inside the root directory
      const host = resolveDots(target).path;
      if (root === undefined || (host !== root && !host.startsWith(`${root}/`))) return undefined;
      out.length = 0;
      pending.unshift(
        ...host
          .slice(root.length)
          .split("/")
          .filter((p) => p !== "" && p !== "."),
      );
    } else {
      pending.unshift(...target.split("/").filter((p) => p !== "" && p !== "."));
    }
  }
  return out.join("/");
}

/** Reads config files of the chain, following their include directives as git does. */
class ChainReader {
  private branch?: Promise<string | undefined>;
  /** The remote URLs `hasconfig:remote.*.url:` matches ({@link GitConfigOptions.withoutGitDir}) */
  private remoteUrls?: Promise<string[]>;

  constructor(
    private readonly config: GitWorkingCopyConfig,
    private readonly env: GitHostEnvironment | undefined,
    private readonly options: GitConfigOptions,
    private readonly followIncludes: boolean,
    /**
     * git's `unconditional_remote_url` pass (`populate_remote_urls`): every `hasconfig`
     * condition holds, and what it includes may set no remote URL
     */
    private readonly unconditionalRemoteUrl = false,
  ) {}

  /**
   * Appends the entries of `source` (and what it includes) to `out`; nothing when absent.
   * `forbidRemoteUrls` reads a file a `hasconfig` include brought in during the
   * unconditional pass (git's `forbid_remote_url`): nothing is kept, a remote URL is fatal.
   */
  async readFile(
    source: ConfigSource,
    out: ConfigEntry[],
    depth: number,
    forbidRemoteUrls = false,
  ): Promise<void> {
    let content: Uint8Array | undefined;
    try {
      content = await source.read(source.path);
    } catch {
      content = undefined;
    }
    if (!content) return;
    const { lines, errorLine } = parseConfigText(decodeGitPatternFile(content));
    const file = source.name ?? originName(source.path, source.host);
    if (errorLine !== undefined) {
      throw new ConfigParseError(file, errorLine, { included: depth > 0 });
    }
    let lineEnd = 0;
    for (const line of lines) {
      lineEnd += physicalLines(line);
      if (line.kind === "text" && line.topLevel) {
        const { key, value, written } = line.topLevel;
        if (forbidRemoteUrls) {
          forbidRemoteUrl(key);
          continue;
        }
        out.push({
          key,
          value,
          origin: { file, line: lineEnd, text: written },
          ...(source.scope ? { scope: source.scope } : {}),
        });
        continue;
      }
      const key = keyOfLine(line);
      if (key === undefined) continue;
      const value =
        line.kind === "entry" ? line.value : line.kind === "section" ? line.inlineValue : undefined;
      if (forbidRemoteUrls) forbidRemoteUrl(key);
      else {
        out.push({
          key,
          value,
          origin: {
            file,
            line: lineEnd,
            text: writtenValueOfLine(line),
          },
          ...(source.scope ? { scope: source.scope } : {}),
        });
      }
      if (this.followIncludes && isIncludeKey(key)) {
        await this.include(key, value, source, out, depth + 1, forbidRemoteUrls, {
          file,
          line: lineEnd,
          valueless: writtenValueOfLine(line) === undefined,
          included: depth > 0,
        });
      }
    }
  }

  /**
   * Appends the command line's entries (git's `git_config_from_parameters`) to `out`, in
   * scope `command`, each include directive followed where it stands.
   */
  async readCommandLine(
    entries: ReadonlyArray<{ key: string; value: string | undefined }>,
    out: ConfigEntry[],
  ): Promise<void> {
    const source: ConfigSource = {
      read: async () => undefined,
      path: "",
      host: true,
      scope: "command",
      commandLine: true,
    };
    for (const { key, value: text } of entries) {
      const value = convertValue(text);
      out.push({ key, value, origin: { text }, scope: "command" });
      if (this.followIncludes && isIncludeKey(key)) {
        await this.include(key, value, source, out, 1);
      }
    }
  }

  /** Follows one include directive of `from`. */
  async include(
    key: string,
    value: unknown,
    from: ConfigSource,
    out: ConfigEntry[],
    depth: number,
    forbidRemoteUrls = false,
    /** The including file's line, when the directive is read from a file */
    at?: IncludeLine,
  ): Promise<void> {
    if (typeof value !== "string" && !at?.valueless) return;
    let forbid = forbidRemoteUrls;
    if (key !== "include.path") {
      const condition = key.slice("includeif.".length, -".path".length);
      if (!(await this.conditionHolds(condition, from))) return;
      // git_config_include: in the unconditional pass, what a condition brings in may set
      // no remote URL (git swaps in forbid_remote_url for it and what it includes)
      if (this.unconditionalRemoteUrl) forbid = true;
    }
    // handle_path_include: a path without a value is config_error_nonbool, which fails the
    // including file's parse at its line
    if (at?.valueless) {
      throw new ConfigParseError(at.file, at.line, {
        messages: [`error: missing value for '${key}'`],
        included: at.included,
      });
    }
    if (typeof value !== "string") return;
    // an empty path is relative: the including file's directory as git names the file, which
    // a name without a directory leaves empty (access("") fails: nothing is included)
    if (value === "" && (!at || dirOf(at.file) === "")) return;
    const target = await this.resolvePath(value, from);
    if (!target) return;
    // a path naming a directory fails to open (git's fopen_or_warn), failing the including file
    if (at && !from.commandLine && (await this.isDirectory(target))) {
      const name = target.name ?? originName(target.path, target.host);
      throw new ConfigParseError(at.file, at.line, {
        messages: [`warning: unable to access '${name}': Is a directory`],
        included: at.included,
      });
    }
    // handle_path_include: a command-line include naming a directory fails to open (git's
    // fopen_or_warn), and so does the command line
    if (from.commandLine && target.host && this.env?.statFile) {
      const stat = await this.env.statFile(target.path).catch(() => undefined);
      if (stat?.kind === "directory") {
        throw new CommandLineConfigError(
          `warning: unable to access '${target.path}': Is a directory\nfatal: unable to parse command-line config`,
        );
      }
    }
    if (depth > MAX_INCLUDE_DEPTH) {
      // git's include_depth_advice: the path resolved, and the file including it
      throw new ConfigIncludeDepthError(
        target.name ?? originName(target.path, target.host),
        from.commandLine ? "the command line" : (from.name ?? originName(from.path, from.host)),
      );
    }
    await this.readFile(target, out, depth, forbid);
  }

  /** Whether an include's target is a directory (through its links). */
  private async isDirectory(target: ConfigSource): Promise<boolean> {
    if (target.host) {
      const stat = await this.env?.statFile?.(target.path).catch(() => undefined);
      return stat?.kind === "directory";
    }
    const files = (this.config as unknown as { files: ConfigFilesApi }).files;
    const kind = await files.kind?.(target.path).catch(() => undefined);
    return kind === "directory";
  }

  /** git's `handle_path_include`: `~/` in the home, a relative path beside `from`. */
  private async resolvePath(value: string, from: ConfigSource): Promise<ConfigSource | undefined> {
    if (this.options.includes === "files" && !from.host) return this.confinedPath(value, from);
    const env = this.env;
    if (value.startsWith("~")) {
      const expanded = expandUserPath(value, env);
      return expanded && env
        ? { read: env.readFile, path: expanded, host: true, ...scopeOf(from) }
        : undefined;
    }
    if (value.startsWith("/")) {
      return env ? { read: env.readFile, path: value, host: true, ...scopeOf(from) } : undefined;
    }
    // handle_path_include: a relative path needs a file to be relative to
    if (from.commandLine) {
      throw new CommandLineConfigError(
        commandLineFailure("relative config includes must come from files"),
      );
    }
    // beside `from`, its `.` and `..` resolved (a FilesApi does not resolve them itself);
    // named as git names it, beside the including file's name with `..` kept
    const name = `${dirOf(from.name ?? originName(from.path, from.host))}${value}`;
    const joined = resolveDots(`${dirOf(from.path)}${value}`);
    if (joined.escapes && !from.host) {
      // above the repository's files API: the host file, where its root has a host path
      // (none otherwise: a missing include is skipped); a host path stops at `/` as POSIX
      const root = (this.config as unknown as { files: { rootDirectory?: string } }).files
        .rootDirectory;
      if (!root || !env) return undefined;
      const host = resolveDots(`${root.replace(/\/+$/, "")}/${dirOf(from.path)}${value}`);
      return { read: env.readFile, path: host.path, host: true, name, ...scopeOf(from) };
    }
    return { read: from.read, path: joined.path, host: from.host, name, ...scopeOf(from) };
  }

  /**
   * An include of the repository's own files confined to its directories (`includes:
   * "files"`): the path beside `from` (or an absolute one inside the root directory), read
   * where its symbolic links lead; undefined when that is outside {@link includeRoots}, the
   * file is larger than {@link MAX_CONFINED_INCLUDE_SIZE}, or the files API cannot tell links
   * apart.
   */
  private async confinedPath(value: string, from: ConfigSource): Promise<ConfigSource | undefined> {
    const files = (this.config as unknown as { files: ConfigFilesApi }).files;
    let path: string;
    if (value.startsWith("~") || !files.lstat) return undefined;
    if (value.startsWith("/")) {
      const root = files.rootDirectory?.replace(/\/+$/, "");
      if (root === undefined) return undefined;
      const host = resolveDots(value);
      if (host.path !== root && !host.path.startsWith(`${root}/`)) return undefined;
      path = `/${host.path.slice(root.length + 1)}`;
    } else {
      const joined = resolveDots(`${dirOf(from.path)}${value}`);
      if (joined.escapes) return undefined;
      path = joined.path;
    }
    // where its symbolic links lead, which must be inside the repository's directories; the
    // file read is that one (no link left on the way to swap after the check)
    const real = await confinedRealPath(files, path);
    if (real === undefined) return undefined;
    if (!this.includeRoots().some((r) => r === "" || real === r || real.startsWith(`${r}/`))) {
      return undefined;
    }
    // the including file's spelling of the path (leading `/` or not), for its origin
    const spelled = from.path.startsWith("/") ? `/${real}` : real;
    const stat = await files.lstat(spelled).catch(() => undefined);
    // no size, no include: the cap is checked before the read and enforced by it (a file
    // grown since the lstat is read no further than one byte past the cap, then skipped)
    if (stat?.kind !== "file" || stat.size === undefined) return undefined;
    if (stat.size > MAX_CONFINED_INCLUDE_SIZE) return undefined;
    const read = async (p: string) => {
      const content = files.readPrefix
        ? await files.readPrefix(p, MAX_CONFINED_INCLUDE_SIZE + 1)
        : await files.read(p);
      return content && content.length > MAX_CONFINED_INCLUDE_SIZE ? undefined : content;
    };
    return { read, path: spelled, ...scopeOf(from) };
  }

  /** The directories confined includes may be read from, without leading or trailing `/`. */
  private includeRoots(): string[] {
    const strip = (p: string) => resolveDots(p).path.replace(/^\/+/, "");
    if (this.options.includeRoots) return this.options.includeRoots.map(strip);
    const roots = [strip(dirOf(this.configPath()))];
    if (this.options.worktreeConfigPath !== undefined) {
      roots.push(strip(dirOf(this.options.worktreeConfigPath)));
    }
    return roots;
  }

  private gitDirPath(): string {
    return (this.options.gitDirPath ?? dirOf(this.configPath())).replace(/\/+$/, "");
  }

  private configPath(): string {
    return (this.config as unknown as { configPath: string }).configPath;
  }

  /** Whether an `onbranch:` condition was evaluated (the chain then depends on HEAD). */
  branchUsed = false;

  /** What HEAD names (`refs/heads/main`; undefined when detached), read once per reader. */
  headRef(): Promise<string | undefined> {
    this.branch ??= (async () => {
      if (this.options.readHead) return this.options.readHead();
      const files = (this.config as unknown as { files: ConfigFilesApi }).files;
      const head = await files.read(`${dirOf(this.configPath())}HEAD`).catch(() => undefined);
      if (!head) return undefined;
      const text = decodeGitPath(head).trim();
      return text.startsWith("ref: ") ? text.slice(5).trim() : undefined;
    })().catch(() => undefined);
    return this.branch;
  }

  private async currentBranch(): Promise<string | undefined> {
    this.branchUsed = true;
    const ref = await this.headRef();
    return ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : undefined;
  }

  /**
   * git's `populate_remote_urls`: the `remote.<name>.url` values of the whole sequence
   * (`do_git_config_sequence`: the system and global files, the repository's file and
   * `config.worktree` unless read {@link GitConfigOptions.withoutGitDir}, the command line),
   * every include followed (`hasconfig` ones taken as true, their files forbidden to set
   * remote URLs), then {@link GitConfigOptions.extraRemoteUrls}.
   */
  private async collectRemoteUrls(): Promise<string[]> {
    const env = this.env;
    const pass = new ChainReader(this.config, env, this.options, this.followIncludes, true);
    const entries: ConfigEntry[] = [];
    const fileOnly = this.options.fileOnly === true;
    if (env && !fileOnly) {
      const hostSource = (path: string, scope: ConfigScope): ConfigSource => ({
        read: env.readFile,
        path,
        host: true,
        scope,
      });
      if (env.systemConfig) await pass.readFile(hostSource(env.systemConfig, "system"), entries, 0);
      if (env.globalConfig) {
        await pass.readFile(hostSource(env.globalConfig, "global"), entries, 0);
      } else {
        const xdg = xdgConfigPath(env, "config");
        if (xdg) await pass.readFile(hostSource(xdg, "global"), entries, 0);
        const userConfig = expandUserPath("~/.gitconfig", env);
        if (userConfig) await pass.readFile(hostSource(userConfig, "global"), entries, 0);
      }
    }
    if (this.options.withoutGitDir !== true) {
      const files = (this.config as unknown as { files: ConfigFilesApi }).files;
      const path = this.configPath();
      const read = (p: string) => files.read(p);
      await pass.readFile({ read, path, scope: "local" }, entries, 0);
      const worktreeConfig = entries
        .filter((e) => e.key.toLowerCase() === "extensions.worktreeconfig")
        .at(-1);
      if (worktreeConfig && isTrue(worktreeConfig.value)) {
        const overlay = this.options.worktreeConfigPath ?? `${dirOf(path)}config.worktree`;
        await pass.readFile({ read, path: overlay, scope: "worktree" }, entries, 0);
      }
    }
    if (env && this.options.commandLine !== false && env.commandLineConfigError === undefined) {
      await pass.readCommandLine(env.commandLineConfig ?? [], entries);
    }
    const urls: string[] = [];
    for (const entry of entries) {
      if (isRemoteUrlKey(entry.key) && typeof entry.value === "string") urls.push(entry.value);
    }
    urls.push(...(this.options.extraRemoteUrls ?? []));
    return urls;
  }

  /** git's `include_condition_is_true`. */
  private async conditionHolds(condition: string, from: ConfigSource): Promise<boolean> {
    const noGitDir = this.options.withoutGitDir === true;
    if (condition.startsWith(HASCONFIG_REMOTE_URL)) {
      if (this.unconditionalRemoteUrl) return true;
      const pattern = condition.slice(HASCONFIG_REMOTE_URL.length);
      this.remoteUrls ??= this.collectRemoteUrls();
      const urls = await this.remoteUrls;
      return urls.some((url) => wildmatch(pattern, url, { pathname: true }));
    }
    const gitdir = /^gitdir(\/i)?:/.exec(condition);
    // include_by_path and include_by_branch answer 0 without a git directory / repository
    if (noGitDir && (gitdir || condition.startsWith("onbranch:"))) return false;
    if (gitdir) {
      const icase = gitdir[1] !== undefined;
      let pattern = condition.slice(gitdir[0].length);
      const expanded = expandUserPath(pattern, this.env);
      if (expanded === undefined) return false;
      pattern = expanded;
      if (pattern.startsWith("./")) {
        // prepare_include_condition_pattern: an error, its -1 read as true by 2.5x's
        // include_condition_is_true, as false by 2.43's
        if (from.commandLine) {
          this.config.noteLoadError(
            "error: relative config include conditionals must come from files",
          );
          return this.options.compatibility !== "2.43";
        }
        // relative to the including file's directory, known only as the host names it
        const dir = from.path === this.configPath() ? `${this.gitDirPath()}/` : dirOf(from.path);
        pattern = `${dir}${pattern.slice(2)}`;
      } else if (!pattern.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(pattern)) {
        pattern = `**/${pattern}`;
      }
      if (pattern.endsWith("/")) pattern = `${pattern}**`;
      return wildmatch(pattern, this.gitDirPath(), { pathname: true, casefold: icase });
    }
    if (condition.startsWith("onbranch:")) {
      const branch = await this.currentBranch();
      if (!branch) return false;
      let pattern = condition.slice("onbranch:".length);
      if (pattern.endsWith("/")) pattern = `${pattern}**`;
      return wildmatch(pattern, branch, { pathname: true });
    }
    return false;
  }
}

/* ------------------------------------------------------------------ keys */

/**
 * Normalise a key to its canonical form: the section and name parts are
 * lower-cased, the subsection (everything between the first and the last dot) keeps its
 * case, an empty one included (`remote..url` is `[remote ""]`).
 *
 * @returns undefined when the key has no section part
 */
function canonicalizeKey(key: string): string | undefined {
  const first = key.indexOf(".");
  const last = key.lastIndexOf(".");
  if (first <= 0 || last === key.length - 1) return undefined;
  const section = key.slice(0, first).toLowerCase();
  const name = key.slice(last + 1).toLowerCase();
  if (first === last) return `${section}.${name}`;
  return `${section}.${key.slice(first + 1, last)}.${name}`;
}

/**
 * git's `git_config_parse_key`: the key's canonical form, or git's error. The section
 * (before the first dot) and the name (after the last) are letters, digits and `-`, the
 * name starting with a letter; the subsection between them may hold anything but a newline
 * (and NUL, which a C string cannot hold). What passes is what git's parser reads back.
 *
 * @throws TypeError with git's message: `key does not contain a section: <key>`,
 * `key does not contain variable name: <key>`, `invalid key: <key>`,
 * `invalid key (newline): <key>`
 */
function requireCanonicalKey(key: string): string {
  const last = key.lastIndexOf(".");
  if (last <= 0) throw new TypeError(`key does not contain a section: ${key}`);
  if (last === key.length - 1) throw new TypeError(`key does not contain variable name: ${key}`);
  let dot = false;
  for (let i = 0; i < key.length; i++) {
    const c = key[i];
    if (c === ".") dot = true;
    if (!dot || i > last) {
      if (!isAsciiKeyChar(c) || (i === last + 1 && !isAlpha(c))) {
        throw new TypeError(`invalid key: ${key}`);
      }
    } else if (c === "\n") {
      throw new TypeError(`invalid key (newline): ${key}`);
    } else if (c === "\0") {
      throw new TypeError(`invalid key: ${key}`);
    }
  }
  return canonicalizeKey(key) as string;
}

/**
 * A value git can hold: a C string ends at NUL, so a value with one would read back cut
 * short (git's parser truncates there).
 *
 * @throws TypeError `invalid value (NUL): <key>`
 */
function requireStorableValue(key: string, value: unknown): void {
  if (typeof value === "string" && value.includes("\0")) {
    throw new TypeError(`invalid value (NUL): ${key}`);
  }
}

/** `section.subsection` (or `section`) part of a canonical key. */
function sectionOfKey(key: string): string {
  return key.slice(0, key.lastIndexOf("."));
}

/** Normalise a section reference: the section name is case-insensitive. */
function canonicalizeSection(section: string): string {
  const dot = section.indexOf(".");
  if (dot < 0) return section.toLowerCase();
  return `${section.slice(0, dot).toLowerCase()}.${section.slice(dot + 1)}`;
}

/**
 * git's `section_name_is_ok` for the name a section is renamed or copied to, canonical: not
 * empty, letters, digits and `-` before the first dot. A newline (or NUL) in the
 * subsection is refused too, where git would write a header its own parser refuses.
 *
 * @throws TypeError `invalid section name: <name>`
 */
function requireSectionName(section: string): string {
  const dot = section.indexOf(".");
  const base = dot < 0 ? section : section.slice(0, dot);
  const sub = dot < 0 ? "" : section.slice(dot + 1);
  if (base === "" || [...base].some((c) => !isAsciiKeyChar(c)) || /[\n\0]/.test(sub)) {
    throw new TypeError(`invalid section name: ${section}`);
  }
  return canonicalizeSection(section);
}

/**
 * Whether a section header line has a comment after its `]` (git's parser reports it as
 * a comment, which keeps the section when its last variable is unset).
 */
function headerHasComment(text: string): boolean {
  const spans = headerSpans(text);
  const rest = text.slice(spans[spans.length - 1]?.end ?? 0).trimStart();
  return rest.startsWith("#") || rest.startsWith(";");
}

/**
 * Where each section header of a header line starts (its `[`) and ends (after its `]`):
 * `[a] [b] x = 1` has two.
 */
function headerSpans(text: string): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  let i = 0;
  for (;;) {
    while (i < text.length && isConfigSpace(text[i] as string) && text[i] !== "\n") i++;
    if (text[i] !== "[") return spans;
    const start = i;
    let quoted = false;
    for (i++; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === "\\") i++;
        else if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === "]") break;
    }
    if (i >= text.length) return spans;
    i++;
    spans.push({ start, end: i });
  }
}

/** A header line without the variable written on it (git's copy up to the variable). */
function headerOnly(text: string): string {
  const spans = headerSpans(text);
  return text.slice(0, spans[spans.length - 1]?.end ?? text.length);
}

/**
 * Where each section header at the start of `text` ends (after its `]`), for a line holding
 * several (`[a] [b "x]"] z = 1`: after `[a]`, after `[b "x]"]`); a `]` or `"` inside a quoted
 * subsection, escaped or not, ends nothing.
 */
function headerEnds(text: string): number[] {
  const ends: number[] = [];
  let i = 0;
  for (;;) {
    while (isConfigSpace(text[i])) i++;
    if (text[i] !== "[") return ends;
    let quoted = false;
    for (i++; i < text.length; i++) {
      const c = text[i];
      if (quoted && c === "\\") i++;
      else if (c === '"') quoted = !quoted;
      else if (!quoted && c === "]") break;
    }
    if (i >= text.length) return ends;
    ends.push(++i);
  }
}

/** The value of the variable a line holds (an entry's, or one on a header line). */
function valueOfLine(line: ConfigLine): unknown {
  return line.kind === "entry"
    ? line.value
    : line.kind === "section"
      ? line.inlineValue
      : undefined;
}

function keyOfLine(line: ConfigLine): string | undefined {
  if (line.kind === "entry") return line.key;
  if (line.kind === "section") return line.inlineKey;
  return undefined;
}

function sectionOfLine(line: ConfigLine): string | undefined {
  if (line.kind === "entry") return line.section;
  if (line.kind === "section") return line.section;
  return undefined;
}

/* --------------------------------------------------------------- parsing */

/** What {@link parseConfigText} gives: the logical lines, and git's error, if it has one. */
interface ParsedConfig {
  lines: ConfigLine[];
  trailingNewline: boolean;
  /**
   * The line git's `bad config line <n>` names, where git refuses the file (an unknown
   * escape, an unterminated quote, a bad header or variable name); the lines before it are
   * parsed, the rest kept as text
   */
  errorLine?: number;
}

/** One header or variable git's parser reads, and the physical lines (from 0) it spans. */
type ConfigItem =
  | { kind: "section"; section: string; start: number; end: number }
  | { kind: "entry"; name: string; written: string | undefined; start: number; end: number };

/**
 * git's `git_parse_source` over a whole file: its headers and variables, each with the
 * physical lines it spans (a value continued with a backslash at the end of a line runs on
 * to the next), and the line git's `bad config line <n>` names when git refuses the file.
 */
function scanConfig(text: string): { items: ConfigItem[]; errorLine?: number } {
  const cs = new ConfigCursor(text);
  const items: ConfigItem[] = [];
  let comment = false;
  for (;;) {
    const start = cs.physical;
    const c = cs.next();
    if (c === "\n") {
      if (cs.eof) return { items };
      comment = false;
      continue;
    }
    if (comment || isConfigSpace(c)) continue;
    if (c === "#" || c === ";") {
      comment = true;
      continue;
    }
    if (c === "[") {
      const section = readSectionHeader(cs);
      if (section === undefined || section === "") return { items, errorLine: cs.linenr };
      items.push({ kind: "section", section, start, end: cs.last });
      continue;
    }
    if (!isAlpha(c)) return { items, errorLine: cs.linenr };
    // get_value: the name, blanks, then `=` and the value or the end of the line
    let name = c.toLowerCase();
    let d = cs.next();
    while (!cs.eof && isKeyChar(d)) {
      name += d.toLowerCase();
      d = cs.next();
    }
    while (d === " " || d === "\t") d = cs.next();
    let written: string | undefined;
    if (d !== "\n") {
      if (d !== "=") return { items, errorLine: cs.linenr };
      written = readConfigValue(cs);
      if (written === undefined) return { items, errorLine: cs.linenr };
      // git hands the value on as a C string: it ends at the first NUL
      const nul = written.indexOf("\0");
      if (nul >= 0) written = written.slice(0, nul);
    }
    items.push({ kind: "entry", name, written, start, end: cs.last });
  }
}

/**
 * Parse git config text into logical lines: a physical line, or the lines a variable
 * continued with a backslash spans (joined with `\n`, so they are written back as they
 * were). Format:
 * ```ini
 * # comment
 * [section]
 *     key = value ; comment
 *     long = "first \
 *             second"
 * [section "subsection"]
 *     key = value
 * ```
 * Where git refuses the file the lines from the bad one on are kept as text (see
 * {@link ParsedConfig.errorLine}).
 */
function parseConfigText(text: string): ParsedConfig {
  const raw = text.split("\n");
  let trailingNewline = false;
  if (raw.length > 0 && raw[raw.length - 1] === "") {
    raw.pop();
    trailingNewline = true;
  }
  const { items, errorLine } = scanConfig(text);
  const lastLine = Math.max(0, raw.length - 1);

  // the items of each group of physical lines (an item's lines, and those of the items
  // that start on its last line)
  const groups: { start: number; end: number; items: ConfigItem[] }[] = [];
  for (const item of items) {
    const end = Math.min(item.end, lastLine);
    const group = groups[groups.length - 1];
    if (group && item.start <= group.end) {
      group.items.push(item);
      group.end = Math.max(group.end, end);
    } else {
      groups.push({ start: item.start, end: Math.max(end, item.start), items: [item] });
    }
  }

  const lines: ConfigLine[] = [];
  let section = "";
  let next = 0;
  for (const group of groups) {
    for (; next < group.start && next < raw.length; next++) {
      lines.push({ kind: "text", text: raw[next] });
    }
    const groupText = raw.slice(group.start, group.end + 1).join("\n");
    next = group.end + 1;
    let header: Extract<ConfigLine, { kind: "section" }> | undefined;
    let entry: Extract<ConfigItem, { kind: "entry" }> | undefined;
    const sections: string[] = [];
    for (const item of group.items) {
      if (item.kind === "section") {
        section = item.section;
        header = { kind: "section", text: groupText, section };
        if (sections.length > 0) header.priorSections = [...sections];
        sections.push(section);
        entry = undefined;
      } else {
        entry = item;
      }
    }
    if (header) {
      // git allows a variable on the same line as the section header
      if (entry) {
        header.inlineKey = `${section}.${entry.name}`;
        header.inlineValue = convertValue(entry.written);
        header.inlineWritten = entry.written;
      }
      lines.push(header);
    } else if (entry && section) {
      lines.push({
        kind: "entry",
        text: groupText,
        section,
        key: `${section}.${entry.name}`,
        value: convertValue(entry.written),
        written: entry.written,
      });
    } else if (entry) {
      // a variable before any section: kept verbatim, listed under its bare name as git does
      lines.push({
        kind: "text",
        text: groupText,
        topLevel: { key: entry.name, value: convertValue(entry.written), written: entry.written },
      });
    } else {
      lines.push({ kind: "text", text: groupText });
    }
  }
  for (; next < raw.length; next++) lines.push({ kind: "text", text: raw[next] });

  return errorLine === undefined
    ? { lines, trailingNewline }
    : { lines, trailingNewline, errorLine };
}

/** The number of physical lines a logical line spans. */
function physicalLines(line: ConfigLine): number {
  let n = 1;
  for (let i = line.text.indexOf("\n"); i >= 0; i = line.text.indexOf("\n", i + 1)) n++;
  return n;
}

/**
 * The value of a variable line as written (unquoted, unescaped, its comment dropped, not
 * converted); undefined for a line that is no variable or has no `=`.
 */
function writtenValueOfLine(line: ConfigLine): string | undefined {
  if (line.kind === "entry") return line.written;
  if (line.kind === "section") return line.inlineWritten;
  return undefined;
}

/**
 * A value as {@link GitWorkingCopyConfig.get} gives it: `true` for a variable without `=`,
 * git's boolean spellings as booleans, a lossless number conversion.
 */
function convertValue(text: string | undefined): unknown {
  if (text === undefined) return true;
  const lower = text.toLowerCase();
  if (lower === "true" || lower === "yes" || lower === "on") return true;
  if (lower === "false" || lower === "no" || lower === "off") return false;

  // Lossless only: the number must serialise back to the identical text.
  if (text !== "") {
    const num = Number(text);
    if (Number.isFinite(num) && String(num) === text) return num;
  }

  return text;
}

/* ----------------------------------------------------------- serializing */

function formatSectionHeader(section: string): string {
  const dot = section.indexOf(".");
  if (dot < 0) return `[${section}]`;
  const name = section.slice(0, dot);
  const subsection = section
    .slice(dot + 1)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"');
  return `[${name} "${subsection}"]`;
}

function formatEntry(key: string, value: unknown): string {
  const name = key.slice(key.lastIndexOf(".") + 1);
  return `\t${name} = ${serializeValue(value)}`;
}

/**
 * Serialize a value using git's own quoting rules: problematic characters are
 * always backslash-escaped, and the value is quoted when it is empty, has
 * leading/trailing whitespace, or contains a comment character.
 */
function serializeValue(value: unknown): string {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);

  const text = typeof value === "string" ? value : String(value);
  const escaped = text
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t")
    .replace(/[\b]/g, "\\b"); // a character class: /\b/ is a word boundary

  const needsQuotes =
    text === "" || /^[ \t]/.test(text) || /[ \t]$/.test(text) || /[#;]/.test(text);
  return needsQuotes ? `"${escaped}"` : escaped;
}

/**
 * Create a WorkingCopyConfig instance.
 *
 * @param files File system API
 * @param gitDir Path to .git directory
 * @param worktreeName Name of worktree (for additional worktrees), undefined for main
 */
export async function createWorkingCopyConfig(
  files: ConfigFilesApi,
  gitDir: string,
  worktreeName?: string,
  options: GitConfigOptions = {},
): Promise<GitWorkingCopyConfig> {
  const configPath = worktreeName
    ? `${gitDir}/worktrees/${worktreeName}/config`
    : `${gitDir}/config`;

  const config = new GitWorkingCopyConfig(files, configPath, options);
  await config.load();
  return config;
}

/** `body` after a UTF-8 BOM. */
function withBom(body: Uint8Array): Uint8Array {
  const out = new Uint8Array(body.length + 3);
  out.set([0xef, 0xbb, 0xbf]);
  out.set(body, 3);
  return out;
}

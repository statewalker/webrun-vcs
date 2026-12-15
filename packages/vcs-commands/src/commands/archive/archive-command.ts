/**
 * `git archive` (archive.c, builtin/archive.c): a tar or zip archive of a tree, with git's
 * `--prefix`, `--add-file`/`--add-virtual-file`, pathspecs, `--mtime`, compression levels,
 * the `export-ignore` and `export-subst` attributes, and tar filters (`tar.<format>.command`,
 * the builtin gzip of `tgz` and `tar.gz`).
 *
 * @example
 * ```typescript
 * // git archive --format=zip --prefix=project/ HEAD -- src
 * const zip = await git.archive().setFormat("zip").setPrefix("project/").setTree("HEAD")
 *   .addPath("src").call();
 * ```
 */

import type { ObjectId, TreeEntry } from "@statewalker/vcs-core";
import { createByteQueue } from "@statewalker/vcs-transport";
import {
  approxidateCareful,
  parseGitBool,
  parseGitInt,
  parseGitUlong,
} from "@statewalker/vcs-utils";
import { createDeflater } from "@statewalker/vcs-utils/compression";
import { decodeGitPath, encodeGitPath } from "@statewalker/vcs-utils/encoding";
import {
  type AttributesResolver,
  type AttributeValue,
  attributesIndexOfTree,
  type CheckoutMetadata,
  type ContentAttributesContext,
  type ConversionSettings,
  convAttrsOf,
  crlfToWorktree,
  FilterDriverError,
  type FilterDriverRegistry,
  FilterDriverRunError,
  type FilterDriverStream,
  identToWorktree,
  readConversionSettings,
  reencode,
  type Worktree,
} from "@statewalker/vcs-working-tree";
import { GitApiError, InvalidPathError } from "../../errors/index.js";
import { GitCommand } from "../../git-command.js";
import { RemoteConfigStore } from "../../remote-config/index.js";
import { cUnquote, latin1ToBytes, latin1ToPath, pathToLatin1 } from "../apply/index.js";
import { bareAttributesResolver } from "../attributes-source.js";
import { createIdAbbreviator } from "../core-config.js";
import { createDescriber } from "../git-describe.js";
import { hostEnvironmentOf } from "../git-ident.js";
import { configValue } from "../merge-config.js";
import {
  DO_MATCH_DIRECTORY,
  DO_MATCH_LEADING_PATHSPEC,
  matchPathspec,
  type PathspecItem,
  parsePathspec,
} from "../pathspec.js";
import { formatCommitPretty } from "../pretty-format.js";
import { treePathRefusal, withTreePathRefusal, worktreePathRules } from "../worktree-path-rules.js";
import {
  type ArchiveEntry,
  type ArchiveOutput,
  type ArchiveWriter,
  isDirMode,
  isGitlinkMode,
  isLinkMode,
  isRegMode,
} from "./archive-entry.js";
import { TarArchiveWriter } from "./tar-archive.js";
import { ZipArchiveWriter } from "./zip-archive.js";

/** git's builtin gzip filter (`tar.tgz.command`, `tar.tar.gz.command`). */
export const INTERNAL_GZIP_COMMAND = "git archive gzip";

/**
 * Runs a tar filter (`tar.<format>.command`, with ` -<level>` added for a compression
 * level, as git runs it through the shell): the tar archive in, the filtered bytes out.
 * Throwing is git's `'<command>' filter reported error`.
 */
export type ArchiveFilterRunner = (command: string, input: Uint8Array) => Promise<Uint8Array>;

/**
 * A tar filter run as a pipe (see {@link ArchiveCommand.setStreamFilterRunner}): the tar
 * archive's chunks in as they are written, the filtered bytes out as the command writes
 * them. Throwing (or a failing iteration) is git's `'<command>' filter reported error`.
 */
export type ArchiveStreamFilterRunner = (
  command: string,
  input: AsyncIterable<Uint8Array>,
) => AsyncIterable<Uint8Array>;

/** How many bytes {@link ArchiveCommand.callStream} holds before the writer waits. */
const STREAM_HIGH_WATER_MARK = 1 << 20;

/** An archive format git knows (`git archive --list`). */
interface Archiver {
  name: string;
  /** A tar filter's command; undefined for tar and zip */
  command?: string;
  /** git's `ARCHIVER_REMOTE`: served to `git archive --remote` (`tar.<format>.remote`) */
  remote?: boolean;
}

/** A file added with `--add-file` or `--add-virtual-file`. */
interface ExtraFile {
  /** `--add-virtual-file`'s path, or `--add-file`'s file as given */
  path: string;
  /** `--add-virtual-file`'s content; read from the worktree for `--add-file` */
  content?: Uint8Array;
  /** The last `--prefix` before it */
  base: string;
  executable?: boolean;
  /** `--add-virtual-file`: archived at its path, the prefix not applied */
  virtual: boolean;
}

const USAGE =
  "usage: git archive [<options>] <tree-ish> [<path>...]\n" +
  "   or: git archive --list\n" +
  "   or: git archive --remote <repo> [--exec <cmd>] [<options>] <tree-ish> [<path>...]\n" +
  "   or: git archive --remote <repo> [--exec <cmd>] --list";

/** git's default `core.bigFileThreshold` (512 MiB). */
const DEFAULT_BIG_FILE_THRESHOLD = 512 * 1024 * 1024;

const EXPORT_ATTRS = ["export-ignore", "export-subst"] as const;
/** The attributes convert.c's `convert_attrs` reads. */
const CONVERT_ATTRS = ["crlf", "ident", "filter", "eol", "text", "working-tree-encoding"] as const;

/**
 * `git archive <tree-ish> [<path>...]`: the archive's bytes. Messages git prints on stderr
 * (`-v`'s paths, warnings) are in {@link getMessages}; where git dies, a {@link GitApiError}
 * carries its message and exit status.
 *
 * Deflated data (zip entries, `tgz`) comes from pako's zlib port, whose bytes differ from
 * the system zlib git links: the archives match git's byte for byte except for those
 * compressed streams (`-0` zips and tar archives match whole).
 */
export class ArchiveCommand extends GitCommand<Uint8Array> {
  private tree?: string;
  private format?: string;
  private outputName?: string;
  private base = "";
  private readonly paths: string[] = [];
  private readonly extraFiles: ExtraFile[] = [];
  private mtime?: string;
  private compressionLevel = -1;
  private verbose = false;
  private worktreeAttributes = false;
  private currentDirectory = "";
  private filterRunner?: ArchiveFilterRunner;
  private streamFilterRunner?: ArchiveStreamFilterRunner;
  private bigFileThreshold?: number;
  private userUmask = 0o022;
  private localTzOffset?: (time: number) => number;
  private filterDrivers?: FilterDriverRegistry;
  private compatibility: "2.43" | "2.56" = "2.56";
  private readonly messages: string[] = [];
  /** Run by upload-archive (`write_archive`'s `remote`): `allowUnreachable` its setting */
  private uploadArchive?: { allowUnreachable: boolean };

  /** The tree-ish archived (a commit, a tag, a tree). */
  setTree(name: string): this {
    this.checkCallable();
    this.tree = name;
    return this;
  }

  /** `--format=<fmt>`: `tar`, `zip`, `tgz`, `tar.gz` or a configured tar filter. */
  setFormat(format: string): this {
    this.checkCallable();
    this.format = format;
    return this;
  }

  /**
   * `-o <file>`'s name: the format is inferred from its extension when none is set
   * (git's `archive_format_from_filename`). Nothing is written: the bytes are returned.
   */
  setOutputName(name: string): this {
    this.checkCallable();
    this.outputName = name;
    return this;
  }

  /** `--prefix=<prefix>`: the last one prefixes the tree's paths, each one the added files after it. */
  setPrefix(prefix: string): this {
    this.checkCallable();
    this.base = prefix;
    return this;
  }

  /**
   * `--add-file=<file>`: a file added under the current prefix and its base name, read as
   * git reads it: an absolute path as it stands, a relative one from the worktree's top (and
   * {@link setCurrentDirectory}), through the host environment (`GitHostEnvironment`'s
   * `realPath`/`hostFilesOf`: files outside the repository, symbolic links followed as
   * `stat` follows them), else from the worktree itself; git's `File not found` and `Not a
   * regular file` deaths. `content` gives its bytes instead.
   */
  addFile(path: string, content?: Uint8Array, options: { executable?: boolean } = {}): this {
    this.checkCallable();
    this.extraFiles.push({
      path,
      base: this.base,
      virtual: false,
      ...(content ? { content } : {}),
      ...(options.executable ? { executable: true } : {}),
    });
    return this;
  }

  /** `--add-virtual-file=<path>:<content>` (a C-quoted path allowed, as git reads it). */
  addVirtualFile(spec: string): this {
    this.checkCallable();
    // parsed over the argument's bytes, as git does (`\\303\\251` is one character)
    const raw = pathToLatin1(spec);
    let path: string;
    let rest: string;
    if (raw.startsWith('"')) {
      const unquoted = cUnquote(raw);
      if (!unquoted) throw new GitApiError(`fatal: unclosed quote: '${spec}'`);
      path = latin1ToPath(unquoted.name);
      rest = raw.slice(unquoted.end);
      if (!rest.startsWith(":")) throw new GitApiError(`fatal: missing colon: '${spec}'`);
    } else {
      const colon = raw.indexOf(":");
      if (colon < 0) throw new GitApiError(`fatal: missing colon: '${spec}'`);
      if (colon === 0) throw new GitApiError(`fatal: empty file name: '${spec}'`);
      path = latin1ToPath(raw.slice(0, colon));
      rest = raw.slice(colon);
    }
    // xstrdup: the content ends at a NUL
    const content = rest.slice(1).split("\0")[0] as string;
    this.extraFiles.push({
      path,
      base: this.base,
      content: latin1ToBytes(content),
      virtual: true,
    });
    return this;
  }

  /** A pathspec element (`git archive <tree-ish> <path>...`). */
  addPath(path: string): this {
    this.checkCallable();
    this.paths.push(path);
    return this;
  }

  /** `--mtime=<time>`: the entries' time (git's approxidate). */
  setMtime(time: string): this {
    this.checkCallable();
    this.mtime = time;
    return this;
  }

  /** `-<n>`: the compression level (zip: 0 to 9, tar filters: any). */
  setCompressionLevel(level: number): this {
    this.checkCallable();
    // git's `-<digits>`: a non-negative number
    if (!Number.isInteger(level) || level < 0) {
      throw new RangeError(`bad compression level ${level}`);
    }
    this.compressionLevel = level;
    return this;
  }

  /** `-v`: each path archived is reported in {@link getMessages}. */
  setVerbose(verbose: boolean): this {
    this.checkCallable();
    this.verbose = verbose;
    return this;
  }

  /** `--worktree-attributes`: attributes read from the worktree (and the index), not the tree. */
  setWorktreeAttributes(on: boolean): this {
    this.checkCallable();
    this.worktreeAttributes = on;
    return this;
  }

  /**
   * The directory git runs in, relative to the worktree's top (`git -C <dir> archive`):
   * only what lies below it is archived, its paths relative to it.
   */
  setCurrentDirectory(dir: string): this {
    this.checkCallable();
    const trimmed = dir.replace(/^\/+|\/+$/g, "");
    this.currentDirectory = trimmed && trimmed !== "." ? `${trimmed}/` : "";
    return this;
  }

  /** Runs the tar filters' commands (git's shell); without it only the builtin gzip works. */
  setFilterRunner(runner: ArchiveFilterRunner): this {
    this.checkCallable();
    this.filterRunner = runner;
    return this;
  }

  /**
   * Runs the tar filters' commands as pipes, the archive streamed through them (git's
   * `write_tar_filter_archive`); preferred over {@link setFilterRunner}, which is handed the
   * whole tar archive.
   */
  setStreamFilterRunner(runner: ArchiveStreamFilterRunner): this {
    this.checkCallable();
    this.streamFilterRunner = runner;
    return this;
  }

  /** The umask `tar.umask=user` stands for (default 022). */
  setUserUmask(umask: number): this {
    this.checkCallable();
    this.userUmask = umask;
    return this;
  }

  /** The local time zone (zip's DOS times): its offset east of UTC in minutes at a time. */
  setLocalTimezone(offset: (time: number) => number): this {
    this.checkCallable();
    this.localTzOffset = offset;
    return this;
  }

  /**
   * The git version whose behaviour to follow (default 2.56): 2.43 ends a tree holding a
   * path `verify_path` refuses with the `error:` line alone and exit 255, 2.5x adds
   * `fatal: failed to unpack tree object <tree>` (exit 128).
   */
  setCompatibility(version: "2.43" | "2.56"): this {
    this.checkCallable();
    this.compatibility = version;
    return this;
  }

  /**
   * What git printed on stderr (`-v`'s paths, warnings), from the `from`th message on: read
   * while {@link callStream} runs, the messages so far (upload-archive sends them on as they
   * come).
   */
  getMessages(from = 0): string[] {
    return this.messages.slice(from);
  }

  /** `git archive --list`: the formats, as git lists them. */
  listFormats(): string[] {
    this.checkTarConfig();
    if (this.compatibility === "2.43") this.archiveBigFileThreshold();
    return this.archivers().map((a) => a.name);
  }

  /**
   * Runs the command as git's upload-archive runs it for `git archive --remote` (its
   * `upload-archive--writer`): only formats served remotely (tar, zip, the tar filters with
   * `tar.<format>.remote`, by default `tgz` and `tar.gz`), and, unless `allowUnreachable`
   * (`uploadarchive.allowUnreachable`), only a tree-ish a ref names (`no such ref: <name>`).
   * See {@link runArchiveWriter}.
   */
  setUploadArchive(options: { allowUnreachable: boolean }): this {
    this.checkCallable();
    this.uploadArchive = { allowUnreachable: options.allowUnreachable };
    return this;
  }

  /**
   * The format `name`'s extension names (archive.c's `archive_format_from_filename`: the
   * archivers of this repository's configuration), or undefined.
   */
  formatFromFilename(name: string): string | undefined {
    return this.archivers().find((a) => matchExtension(name, a.name))?.name;
  }

  /**
   * The archivers in git's registration order: tar, the tar filters, zip; upload-archive's
   * only those served remotely.
   */
  private archivers(): Archiver[] {
    const filters = new Map<string, Archiver>();
    const define = (name: string, command: string | undefined, remote?: boolean) => {
      const known = filters.get(name) ?? { name };
      if (command !== undefined) known.command = command;
      if (remote !== undefined) known.remote = remote;
      filters.set(name, known);
    };
    define("tgz", INTERNAL_GZIP_COMMAND, true);
    define("tar.gz", INTERNAL_GZIP_COMMAND, true);
    for (const { key, value } of this.tarConfig()) {
      const last = key.lastIndexOf(".");
      const name = key.slice(4, last);
      if (last <= 4 || !name) continue;
      const type = key.slice(last + 1);
      if (type === "command") {
        // a key without a value: config_error_nonbool (see checkTarConfig)
        if (value !== undefined) define(name, value);
      } else if (type === "remote") {
        // git_config_bool: a key without a value is true, a bad one dies
        const remote = value === undefined ? true : parseGitBool(value);
        if (remote === undefined) {
          throw new GitApiError(`fatal: bad boolean config value '${value}' for '${key}'`);
        }
        define(name, undefined, remote);
      }
    }
    const all: Archiver[] = [
      { name: "tar", remote: true },
      ...[...filters.values()].filter((a) => a.command !== undefined),
      { name: "zip", remote: true },
    ];
    return this.uploadArchive ? all.filter((a) => a.remote) : all;
  }

  /** The `tar.*` variables in configuration order, with where each was read. */
  private tarConfig(): { key: string; value: string | undefined; file?: string; line?: number }[] {
    return RemoteConfigStore.from(this._workingCopy).entriesWithPrefix("tar.") ?? [];
  }

  /**
   * `init_tar_archiver`'s `git_config(git_tar_config)`, which every `git archive` runs
   * first (`--list` and zip included): the first variable it refuses, in configuration
   * order, dies (a `tar.<format>.command` without a value, a `tar.umask` that is no number).
   */
  private checkTarConfig(): void {
    this.tarUmask();
  }

  /** `tar.umask`, the tar config's deaths checked on the way. */
  private tarUmask(): number {
    let umask = 0o002;
    for (const { key, value, file, line } of this.tarConfig()) {
      const last = key.lastIndexOf(".");
      if (last > 4 && key.slice(last + 1) === "command" && value === undefined) {
        const fatal =
          file !== undefined && line !== undefined
            ? `fatal: bad config variable '${key}' in file '${file}' at line ${line}`
            : `fatal: unable to parse '${key}' from command-line config`;
        throw new GitApiError(`error: missing value for '${key}'\n${fatal}`);
      }
      if (key !== "tar.umask") continue;
      if (value === "user") umask = this.userUmask;
      else {
        // git_config_int: a key without a value reads as ''
        const n = parseGitInt(value ?? "");
        if (n === undefined) {
          const where = file !== undefined ? ` in file ${file}` : "";
          throw new GitApiError(
            `fatal: bad numeric config value '${value ?? ""}' for 'tar.umask'${where}: invalid unit`,
          );
        }
        umask = n;
      }
    }
    return umask;
  }

  /**
   * `core.bigFileThreshold` (git's `unsigned long`, default 512 MiB): git 2.43 reads it with
   * the core settings when it starts (every value in order, the first it refuses dying), 2.5x
   * at the first regular file it archives (the last value only).
   *
   * @internal
   */
  archiveBigFileThreshold(): number {
    if (this.bigFileThreshold !== undefined) return this.bigFileThreshold;
    const key = "core.bigfilethreshold";
    const values = RemoteConfigStore.from(this._workingCopy).valuesWithOrigin(key);
    let threshold = DEFAULT_BIG_FILE_THRESHOLD;
    const checked = this.compatibility === "2.43" ? values : values.slice(-1);
    for (const { text, file } of checked) {
      const n = parseGitUlong(text);
      if (typeof n !== "number") {
        const where = file !== undefined ? ` in file ${file}` : "";
        throw new GitApiError(
          `fatal: bad numeric config value '${text ?? ""}' for '${key}'${where}: ${n}`,
        );
      }
      threshold = n;
    }
    this.bigFileThreshold = threshold;
    return threshold;
  }

  /** The archive's bytes. */
  async call(): Promise<Uint8Array> {
    this.checkCallable();
    this.setCallable(false);
    const chunks: Uint8Array[] = [];
    await this.produce((chunk) => {
      chunks.push(chunk);
    });
    return join(chunks);
  }

  /**
   * The archive's bytes as they are written, in chunks of about 64 KiB, the same bytes
   * {@link call} returns: blobs above `core.bigFileThreshold` are streamed from the store
   * and never held whole, and a tar filter (the builtin gzip, or a command through
   * {@link setStreamFilterRunner}) filters as the archive is written. The writer waits while
   * a mebibyte is unread. Nothing runs until the iteration starts; where git dies the
   * iteration throws a {@link GitApiError} (after the bytes git would have written).
   *
   * @example
   * ```typescript
   * for await (const chunk of git.archive().setFormat("zip").setTree("HEAD").callStream()) {
   *   await sink.write(chunk);
   * }
   * ```
   */
  callStream(): AsyncIterable<Uint8Array> {
    this.checkCallable();
    this.setCallable(false);
    const queue = createByteQueue({ highWaterMark: STREAM_HIGH_WATER_MARK, coalesce: 0 });
    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      this.produce((chunk) => queue.push(chunk)).then(
        () => queue.end(),
        (error: unknown) => queue.end(error instanceof Error ? error : new Error(String(error))),
      );
    };
    return {
      [Symbol.asyncIterator]() {
        start();
        return queue.stream;
      },
    };
  }

  /** `write_archive`: the archive written to `output`. */
  private async produce(output: ArchiveOutput): Promise<void> {
    this.checkTarConfig();
    if (this.compatibility === "2.43") this.archiveBigFileThreshold();
    const extras = await this.readExtraFiles();
    let format = this.format;
    if (format === undefined && this.outputName !== undefined) {
      format = this.formatFromFilename(this.outputName);
    }
    format ??= "tar";
    if (this.tree === undefined) throw new GitApiError(USAGE, { exitCode: 129 });
    const archiver = this.archivers().find((a) => a.name === format);
    if (!archiver) throw new GitApiError(`fatal: Unknown archive format '${format}'`);
    let level = -1;
    if (this.compressionLevel !== -1) {
      const levelsOk = archiver.name !== "tar";
      const highOk = archiver.command !== undefined;
      if (levelsOk && (this.compressionLevel <= 9 || highOk)) level = this.compressionLevel;
      else {
        throw new GitApiError(
          `fatal: Argument not supported for format '${format}': -${this.compressionLevel}`,
        );
      }
    }
    await this.inOneOperation(async () => {
      const target = await this.resolveTreeish(this.tree as string);
      const filter =
        archiver.command === undefined
          ? undefined
          : this.openFilter(archiver.command, level, output);
      const settings = {
        time: target.time,
        compressionLevel: level,
        output: filter?.input ?? output,
        ...(target.commitId ? { commitId: target.commitId } : {}),
      };
      const writer: ArchiveWriter =
        archiver.name === "zip"
          ? new ZipArchiveWriter({
              ...settings,
              hexLength: this.objectFormat.hexLength,
              ...(this.localTzOffset ? { localTzOffset: this.localTzOffset } : {}),
              onWarning: (m) => this.messages.push(m),
            })
          : new TarArchiveWriter({ ...settings, umask: this.tarUmask() });
      const run = new ArchiveRun(this, target, writer, extras);
      // with --worktree-attributes a name the tree decoder refuses (`..`, `a/b`) is only met
      // here: refused as verify_path would (git archives it; such paths escape on extraction)
      await withTreePathRefusal(
        this.trees,
        [target.tree],
        worktreePathRules(this._workingCopy),
        async () => {
          await run.prepare();
          await run.writeEntries();
        },
        (refusal) =>
          refusal instanceof InvalidPathError
            ? new GitApiError(refusal.message, { exitCode: 255 })
            : refusal,
      );
      await writer.finish();
      await filter?.finish();
    });
  }

  /**
   * `write_tar_filter_archive`: the tar archive's bytes through the filter (the builtin
   * gzip, else the command, started before anything is written).
   */
  private openFilter(
    command: string,
    level: number,
    output: ArchiveOutput,
  ): { input: ArchiveOutput; finish(): Promise<void> } {
    if (command === INTERNAL_GZIP_COMMAND) {
      // zlib refuses the levels the tar filters' option parsing lets through
      if (level > 9) {
        throw new GitApiError("fatal: deflateInit2: stream consistency error (no message)");
      }
      const deflater = createDeflater({ format: "gzip", level });
      const send = async (chunks: Uint8Array[]) => {
        for (const chunk of chunks) await output(chunk);
      };
      return {
        input: (chunk) => send(deflater.push(chunk)),
        finish: () => send(deflater.finish()),
      };
    }
    const cmd = level >= 0 ? `${command} -${level}` : command;
    // an empty command: start_command finds nothing to run
    if (!cmd) throw new GitApiError("fatal: unable to start '' filter: No such file or directory");
    const failed = () => new GitApiError(`fatal: '${cmd}' filter reported error`);
    const streamRunner = this.streamFilterRunner;
    if (streamRunner) {
      const queue = createByteQueue({ highWaterMark: STREAM_HIGH_WATER_MARK, coalesce: 0 });
      let failure: GitApiError | undefined;
      const pump = (async () => {
        try {
          for await (const chunk of streamRunner(cmd, queue.stream)) await output(chunk);
        } catch {
          failure = failed();
          queue.end(failure);
        }
      })();
      return {
        input: async (chunk) => {
          if (failure) throw failure;
          try {
            await queue.push(chunk);
          } catch (error) {
            throw failure ?? error;
          }
        },
        finish: async () => {
          queue.end();
          await pump;
          if (failure) throw failure;
        },
      };
    }
    const runner = this.filterRunner;
    if (!runner) throw new GitApiError(`fatal: unable to start '${cmd}' filter`);
    const chunks: Uint8Array[] = [];
    return {
      input: (chunk) => {
        chunks.push(chunk);
      },
      finish: async () => {
        let filtered: Uint8Array;
        try {
          filtered = await runner(cmd, join(chunks));
        } catch {
          throw failed();
        }
        await output(filtered);
      },
    };
  }

  /**
   * `--add-file`'s files checked as git stats them while parsing its options (their content
   * is read when they are written).
   */
  private async readExtraFiles(): Promise<ResolvedExtra[]> {
    const out: ResolvedExtra[] = [];
    for (const extra of this.extraFiles) {
      // prefix_filename: an absolute path stays, a relative one is taken from the prefix
      const path =
        !extra.virtual && extra.path.startsWith("/")
          ? extra.path
          : `${this.currentDirectory}${extra.path}`;
      if (extra.content) {
        const content = extra.content;
        out.push({
          path,
          base: extra.base,
          read: async () => content,
          mode: extra.executable ? 0o100755 : 0o100644,
          virtual: extra.virtual,
        });
        continue;
      }
      const host = await this.hostExtraFile(path);
      if (host === "missing") throw new GitApiError(`fatal: File not found: ${path}`);
      if (host === "not-regular") throw new GitApiError(`fatal: Not a regular file: ${path}`);
      if (host) {
        out.push({ path, base: extra.base, read: host.read, mode: host.mode, virtual: false });
        continue;
      }
      const worktree = this.worktreeAccess;
      // prefix_filename: `..` resolved against the current directory, the worktree's top kept
      const resolved = normalizeWorktreePath(path);
      const entry =
        resolved === undefined
          ? undefined
          : await worktree?.getEntry(resolved).catch(() => undefined);
      if (!entry) throw new GitApiError(`fatal: File not found: ${path}`);
      if (entry.isDirectory || (entry.mode & 0o170000) !== 0o100000) {
        throw new GitApiError(`fatal: Not a regular file: ${path}`);
      }
      out.push({
        path,
        base: extra.base,
        read: async () => {
          const chunks: Uint8Array[] = [];
          for await (const c of (worktree as Worktree).readContent(resolved as string)) {
            chunks.push(c);
          }
          return join(chunks);
        },
        mode: entry.mode & 0o100 ? 0o100755 : 0o100644,
        virtual: false,
      });
    }
    return out;
  }

  /**
   * `--add-file`'s `stat` through the host environment: the path from the worktree's top
   * (a bare repository's git directory), links followed (`realPath`), the file read through
   * `hostFilesOf`; undefined when the host gives no access to its files (the worktree is
   * read instead).
   */
  private async hostExtraFile(
    path: string,
  ): Promise<
    { read: () => Promise<Uint8Array>; mode: number } | "missing" | "not-regular" | undefined
  > {
    const environment = hostEnvironmentOf(this._workingCopy);
    if (!environment?.hostFilesOf) return undefined;
    let top: string | undefined;
    if (!path.startsWith("/")) {
      top =
        this.archiveWorktree?.hostPath ??
        (this._workingCopy.config as { hostGitDir?: string } | undefined)?.hostGitDir;
      if (top === undefined) return undefined;
    }
    const hostPath = top === undefined ? path : `${top.replace(/\/+$/, "")}/${path}`;
    const real = environment.realPath
      ? await environment.realPath(hostPath).catch(() => undefined)
      : hostPath;
    if (real === undefined) return "missing";
    const location = await environment.hostFilesOf(real).catch(() => undefined);
    if (!location) return undefined;
    // stat(2): the link's target (statFile follows links; the real path has none left)
    const stats =
      (environment.statFile
        ? await environment.statFile(real).catch(() => undefined)
        : undefined) ?? (await location.files.stats(location.path).catch(() => undefined));
    if (!stats) return "missing";
    if (stats.kind !== "file") return "not-regular";
    const { files, path: inFiles } = location;
    return {
      mode: ((stats as { mode?: number }).mode ?? 0o644) & 0o100 ? 0o100755 : 0o100644,
      read: async () => {
        const chunks: Uint8Array[] = [];
        try {
          for await (const c of files.read(inFiles)) chunks.push(c);
        } catch {
          throw new GitApiError(`error: cannot read '${path}'`, { exitCode: 255 });
        }
        return join(chunks);
      },
    };
  }

  /** `parse_treeish_arg`: the tree, the commit (if any) and the archive's time. */
  private async resolveTreeish(name: string): Promise<ArchiveTarget> {
    const resolver = this.revisionResolver();
    if (this.uploadArchive && !this.uploadArchive.allowUnreachable) {
      // remotes are only allowed to fetch actual refs
      const colon = name.indexOf(":");
      const refName = colon < 0 ? name : name.slice(0, colon);
      const found = await resolver.dwimRef(refName).catch(() => []);
      if (found.length === 0) throw new GitApiError(`fatal: no such ref: ${refName}`);
    }
    const id = await resolver.resolve(name).catch(() => undefined);
    if (id === undefined) throw new GitApiError(`fatal: not a valid object name: ${name}`);
    // the ref the tree-ish names (the process filters' `ref=`)
    const colon = name.indexOf(":");
    const refName =
      this.uploadArchive && !this.uploadArchive.allowUnreachable && colon >= 0
        ? name.slice(0, colon)
        : name;
    const ref = (await resolver.dwimRef(refName).catch(() => []))[0]?.ref;
    const peeled = await resolver.peelTags(id);
    let commitId: ObjectId | undefined;
    let time: number;
    if (peeled.type === "commit") {
      commitId = peeled.id;
      const commit = await this.commits.load(commitId);
      time = commit?.committer.timestamp ?? 0;
    } else time = this.clock();
    if (this.mtime !== undefined) time = approxidateCareful(this.mtime, this.clock()).timestamp;
    const tree = await resolver.peelToType(id, "tree").catch(() => undefined);
    if (tree === undefined) throw new GitApiError(`fatal: not a tree object: ${id}`);
    if (!this.worktreeAttributes) {
      // the tree is unpacked into an index first: verify_path refuses what git refuses
      const refusal = await treePathRefusal(this.trees, tree, worktreePathRules(this._workingCopy));
      if (refusal instanceof InvalidPathError) {
        // 2.43: unpack_trees' error, then write_archive's -1 (255); 2.5x dies after it
        if (this.compatibility === "2.43") {
          throw new GitApiError(refusal.message, { exitCode: 255 });
        }
        throw new GitApiError(`${refusal.message}\nfatal: failed to unpack tree object ${tree}`, {
          exitCode: 128,
        });
      }
      if (refusal) throw refusal;
    }
    return { tree, time, ...(commitId ? { commitId } : {}), ...(ref ? { ref } : {}) };
  }

  // ---- what the run reads through the command ----

  /** @internal */
  get archiveWorktree(): Worktree | undefined {
    return "worktree" in this._workingCopy ? this.worktreeAccess : undefined;
  }

  /** @internal */
  archiveSettings() {
    return {
      base: this.base,
      paths: this.paths,
      verbose: this.verbose,
      worktreeAttributes: this.worktreeAttributes,
      currentDirectory: this.currentDirectory,
      messages: this.messages,
    };
  }

  /** @internal */
  archiveEntries(id: ObjectId): Promise<readonly TreeEntry[]> {
    return this.treeEntries(id);
  }

  /** @internal The size of a blob (`oid_object_info`), undefined when it cannot be read. */
  archiveBlobSize(id: ObjectId): Promise<number | undefined> {
    return this.blobs.size(id).catch(() => undefined);
  }

  /** @internal A blob's bytes as the store reads them (`open_istream`). */
  async archiveBlobStream(id: ObjectId): Promise<AsyncIterable<Uint8Array> | undefined> {
    return (await this.blobs.load(id).catch(() => undefined)) ?? undefined;
  }

  /** @internal */
  archiveCompatibility(): "2.43" | "2.56" {
    return this.compatibility;
  }

  /** @internal */
  async archiveBlob(id: ObjectId): Promise<Uint8Array | undefined> {
    const content = await this.blobs.load(id).catch(() => undefined);
    if (!content) return undefined;
    const chunks: Uint8Array[] = [];
    try {
      for await (const c of content) chunks.push(c);
    } catch {
      return undefined;
    }
    return join(chunks);
  }

  /**
   * The host's filter drivers (`filter=<name>`) for a repository without a worktree; a
   * worktree's content filter brings its own.
   */
  setFilterDrivers(drivers: FilterDriverRegistry): this {
    this.checkCallable();
    this.filterDrivers = drivers;
    return this;
  }

  /** @internal */
  archiveDrivers(): FilterDriverRegistry | undefined {
    return this.filterDrivers;
  }

  /** @internal */
  archiveConfigObject() {
    return this._workingCopy.config;
  }

  /** @internal */
  archiveConfig(key: string): string | undefined {
    return configValue(this._workingCopy, key);
  }

  /**
   * @internal The attributes git reads without a worktree (bare, or `GIT_ATTR_INDEX`). git
   * 2.43 reads a bare repository's in-tree files from HEAD when no attribute source is set
   * (2.5x reads none): `--worktree-attributes` in a bare repository sees them there.
   */
  archiveBareAttributes(indexTree: ObjectId | undefined): AttributesResolver {
    return bareAttributesResolver({
      workingCopy: this._workingCopy,
      trees: this.trees as never,
      blobs: this.blobs,
      revisions: () => this.revisionResolver(),
      ...(indexTree ? { indexTree } : {}),
      ...(this.compatibility === "2.43" && !("worktree" in this._workingCopy)
        ? { defaultSource: "HEAD" }
        : {}),
    });
  }

  /** @internal `%h` and friends, `%(describe)`, for `export-subst`. */
  async archiveSubstitute(format: string, commitId: ObjectId, describe: boolean): Promise<string> {
    const commit = await this.commits.load(commitId);
    if (!commit) return "";
    const abbreviator = createIdAbbreviator(this._workingCopy);
    const abbreviate = async (id: ObjectId, length?: number) => {
      if (length === 0) return id;
      const lengths = await abbreviator.lengths([id], length);
      return id.slice(0, lengths.get(id) ?? 7);
    };
    const tags = this.tagsStore;
    return formatCommitPretty(format, commit, commitId, {
      now: this.clock(),
      abbreviate: (id) => abbreviate(id),
      ...(describe
        ? {
            describe: createDescriber({
              refs: this.refsStore,
              ...(tags ? { tags } : {}),
              commits: this.commits,
              abbreviate,
            }),
          }
        : {}),
    });
  }

  /** @internal */
  get archiveTreeLookup() {
    return this.trees;
  }
}

/** An extra file ready to write. */
interface ResolvedExtra {
  path: string;
  base: string;
  /** The content, read when the file is written (`strbuf_read_file`) */
  read(): Promise<Uint8Array>;
  mode: number;
  virtual: boolean;
}

interface ArchiveTarget {
  tree: ObjectId;
  commitId?: ObjectId;
  time: number;
  /** The ref the tree-ish was named through (`dwim_ref`), for the checkout metadata */
  ref?: string;
}

/** A queued directory (archive.c's `struct directory`). */
interface Pending {
  path: string;
  id: ObjectId;
  mode: number;
  written: boolean;
}

/** git's `match_extension`: `<name>.<ext>`, the name not empty. */
function matchExtension(filename: string, ext: string): boolean {
  const prefixlen = filename.length - ext.length;
  if (prefixlen < 2 || filename[prefixlen - 1] !== ".") return false;
  return filename.slice(prefixlen) === ext;
}

function join(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0] as Uint8Array;
  if (chunks.length === 0) return new Uint8Array(0);
  let size = 0;
  for (const c of chunks) size += c.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/**
 * A worktree path with `.`, `..` and empty components resolved; undefined when it climbs
 * above the top (reached only through the host's file system, which the worktree does not
 * give: pass such files to `addFile` with their content).
 */
function normalizeWorktreePath(path: string): string | undefined {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) return undefined;
      out.pop();
    } else out.push(part);
  }
  return out.join("/");
}

/** The base name of a path (`basename`). */
function baseName(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const slash = trimmed.lastIndexOf("/");
  return slash < 0 ? trimmed : trimmed.slice(slash + 1);
}

/** The pathspec elements as git reads them from `prefix` (`PATHSPEC_PREFER_CWD`). */
function prefixedElement(elem: string, prefix: string): string {
  if (!prefix) return elem;
  if (elem.startsWith(":(")) {
    const close = elem.indexOf(")");
    if (close < 0) return elem;
    const magic = elem.slice(2, close).split(",");
    if (magic.includes("top")) return elem;
    return `${elem.slice(0, close + 1)}${prefix}${elem.slice(close + 1)}`;
  }
  if (elem.startsWith(":/")) return elem;
  if (elem.startsWith(":!") || elem.startsWith(":^")) {
    return `${elem.slice(0, 2)}${prefix}${elem.slice(2)}`;
  }
  return `${prefix}${elem}`;
}

/** One `write_archive`: the tree walked, its entries filtered and handed to the writer. */
class ArchiveRun {
  private readonly settings: ReturnType<ArchiveCommand["archiveSettings"]>;
  private pathspec: PathspecItem[] = [];
  private readonly attrCache = new Map<string, ReadonlyMap<string, AttributeValue>>();
  private bareResolver?: AttributesResolver;
  private filterContext?: ContentAttributesContext;
  private describeBudget = 1;
  private conversionSettings?: ConversionSettings;
  private readonly base: Uint8Array;
  private readonly baseText: string;

  constructor(
    private readonly cmd: ArchiveCommand,
    private readonly target: ArchiveTarget,
    private readonly writer: ArchiveWriter,
    private readonly extras: ResolvedExtra[],
  ) {
    this.settings = cmd.archiveSettings();
    this.baseText = this.settings.base;
    this.base = encodeGitPath(this.baseText);
  }

  private get worktree(): Worktree | undefined {
    return this.cmd.archiveWorktree;
  }

  /** `parse_pathspec_arg` and the attribute sources. */
  async prepare(): Promise<void> {
    const worktree = this.worktree;
    if (!this.settings.worktreeAttributes) {
      if (worktree?.contentFilter) {
        this.filterContext = {
          direction: "index",
          index: attributesIndexOfTree(this.cmd.archiveTreeLookup as never, this.target.tree),
        };
      } else this.bareResolver = this.cmd.archiveBareAttributes(this.target.tree);
    } else if (!worktree?.contentFilter) {
      this.bareResolver = this.cmd.archiveBareAttributes(undefined);
    } else this.filterContext = { direction: "checkin" };

    const prefix = this.settings.currentDirectory;
    const given = this.settings.paths;
    const elements =
      given.length > 0 ? given.map((p) => prefixedElement(p, prefix)) : prefix ? [prefix] : [];
    this.pathspec = this.parse(elements);
    for (let i = 0; i < given.length; i++) {
      const original = given[i] as string;
      if (!original) continue;
      const items = this.parse([elements[i] as string]);
      if (prefix && (await this.matchesOutside(items, prefix))) {
        throw new GitApiError(
          `fatal: pathspec '${original}' matches files outside the current directory`,
        );
      }
      if (!(await this.pathExists(items))) {
        throw new GitApiError(`fatal: pathspec '${original}' did not match any files`);
      }
    }
  }

  private parse(elements: string[]): PathspecItem[] {
    let items: PathspecItem[];
    try {
      items = parsePathspec(elements, { attr: true });
    } catch (e) {
      throw new GitApiError(`fatal: ${(e as Error).message}`);
    }
    for (const item of items) if (item.attr) item.attrLookup = (p) => this.attrCache.get(p);
    return items;
  }

  /** The attributes of `path` (a directory with `isDirectory`). */
  private async attributes(
    path: string,
    names: readonly string[],
    isDirectory = false,
  ): Promise<ReadonlyMap<string, AttributeValue>> {
    if (this.bareResolver) return this.bareResolver.get(path, names, { isDirectory });
    const filter = this.worktree?.contentFilter as
      | {
          attributes?(
            path: string,
            names: readonly string[],
            context?: ContentAttributesContext,
          ): Promise<Map<string, AttributeValue>>;
        }
      | undefined;
    if (!filter?.attributes) return new Map();
    return filter.attributes(path, names, {
      ...(this.filterContext ?? { direction: "checkin" }),
      ...(isDirectory ? { isDirectory } : {}),
    });
  }

  /** Whether `items` match the file or directory `path` (relative to the tree's top). */
  private async matches(items: PathspecItem[], path: string, isDir: boolean): Promise<boolean> {
    if (items.length === 0) return true;
    if (isDir) {
      // a directory is entered when something below it may match (its attributes aside)
      const plain = items.map((i) => (i.attr ? { ...i, attr: undefined } : i));
      return matchPathspec(plain, path, DO_MATCH_DIRECTORY | DO_MATCH_LEADING_PATHSPEC) > 0;
    }
    await this.loadAttributes(items, path);
    return matchPathspec(items, path, 0) > 0;
  }

  /** The attributes `:(attr)` elements ask of `path`, read once (git asks them as a file's). */
  private async loadAttributes(items: PathspecItem[], path: string): Promise<void> {
    if (this.attrCache.has(path)) return;
    const names = [...new Set(items.flatMap((i) => i.attr?.map((a) => a.name) ?? []))];
    if (names.length > 0) this.attrCache.set(path, await this.attributes(path, names));
  }

  /** `path_exists`' `reject_entry` walk: a file, or a directory the element itself names. */
  private async pathExists(items: PathspecItem[]): Promise<boolean> {
    const walk = async (tree: ObjectId, base: string): Promise<boolean> => {
      for (const entry of await this.cmd.archiveEntries(tree)) {
        const path = `${base}${entry.name}`;
        if (isDirMode(entry.mode)) {
          if (!(await this.matches(items, path, true))) continue;
          // match_pathspec of the directory's own name, its attributes included
          await this.loadAttributes(items, path);
          if (matchPathspec(items, path, DO_MATCH_DIRECTORY) > 0) return true;
          if (await walk(entry.id, `${path}/`)) return true;
        } else if (await this.matches(items, path, false)) return true;
      }
      return false;
    };
    return walk(this.target.tree, "");
  }

  /** `reject_outside`: a file the element matches lies outside `prefix`. */
  private async matchesOutside(items: PathspecItem[], prefix: string): Promise<boolean> {
    const walk = async (tree: ObjectId, base: string): Promise<boolean> => {
      for (const entry of await this.cmd.archiveEntries(tree)) {
        const path = `${base}${entry.name}`;
        if (isDirMode(entry.mode)) {
          if (!(await this.matches(items, path, true))) continue;
          if (await walk(entry.id, `${path}/`)) return true;
        } else if ((await this.matches(items, path, false)) && !path.startsWith(prefix)) {
          return true;
        }
      }
      return false;
    };
    return walk(this.target.tree, "");
  }

  private report(path: Uint8Array): void {
    if (this.settings.verbose) this.settings.messages.push(decodeGitPath(path));
  }

  private async emit(entry: ArchiveEntry): Promise<void> {
    const error = await this.writer.entry(entry);
    if (error) throw new GitApiError(`error: ${error}`, { exitCode: 255 });
  }

  /** `write_archive_entries`. */
  async writeEntries(): Promise<void> {
    const base = this.baseText;
    if (base.length > 0 && base.endsWith("/")) {
      let len = base.length;
      while (len > 1 && base[len - 2] === "/") len--;
      const path = this.base.subarray(0, encodeGitPath(base.slice(0, len)).length);
      this.report(path);
      await this.emit({ path, mode: 0o40777, id: this.target.tree, content: new Uint8Array(0) });
    }
    await this.walk(this.target.tree, "", []);
    const hexLength = this.target.commitId?.length ?? this.target.tree.length;
    const entries: ArchiveEntry[] = [];
    const binaries: Promise<boolean | undefined>[] = [];
    this.extras.forEach((extra, i) => {
      const id = (i + 1).toString(16).padStart(16, "0").padEnd(hexLength, "0");
      const text = extra.virtual ? extra.path : `${extra.base}${baseName(extra.path)}`;
      const path = encodeGitPath(text);
      const entry: ArchiveEntry = { path, mode: extra.mode, id, content: new Uint8Array(0) };
      // zip asks the diff driver of the path less the prefix's length (archive-zip.c)
      binaries.push(this.binaryOf(decodeGitPath(path.subarray(this.base.length))));
      entries.push(entry);
    });
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i] as ArchiveEntry;
      const binary = await binaries[i];
      if (binary !== undefined) entry.binary = binary;
      entry.content = await (this.extras[i] as ResolvedExtra).read();
      await this.emit(entry);
    }
  }

  /** `read_tree` with `queue_or_write_archive_entry`. */
  private async walk(tree: ObjectId, base: string, ancestors: Pending[]): Promise<void> {
    for (const entry of await this.cmd.archiveEntries(tree)) {
      const path = `${base}${entry.name}`;
      if (isDirMode(entry.mode)) {
        if (!(await this.matches(this.pathspec, path, true))) continue;
        // git asks for `<dir>/`: a directory
        const attrs = await this.attributes(path, EXPORT_ATTRS, true);
        if (attrs.get("export-ignore") === true) continue;
        ancestors.push({ path, id: entry.id, mode: entry.mode, written: false });
        await this.walk(entry.id, `${path}/`, ancestors);
        ancestors.pop();
        continue;
      }
      if (!(await this.matches(this.pathspec, path, false))) continue;
      // write_directory: the queued directories above it, outermost first
      for (const dir of ancestors) {
        if (dir.written) continue;
        dir.written = true;
        await this.writeEntry(dir.id, dir.path, dir.mode);
      }
      await this.writeEntry(entry.id, path, entry.mode);
    }
  }

  /** `write_archive_entry` for `path` (relative to the tree's top). */
  private async writeEntry(id: ObjectId, path: string, mode: number): Promise<void> {
    const isDir = isDirMode(mode) || isGitlinkMode(mode);
    let convert = false;
    if (!isDirMode(mode)) {
      const attrs = await this.attributes(path, EXPORT_ATTRS, isGitlinkMode(mode));
      if (attrs.get("export-ignore") === true) return;
      convert = attrs.get("export-subst") === true;
    }
    let rel = isDir ? `${path}/` : path;
    const prefix = this.settings.currentDirectory;
    if (prefix) {
      if (!rel.startsWith(prefix) || rel === prefix) return;
      rel = rel.slice(prefix.length);
    }
    const archivePath = encodeGitPath(`${this.baseText}${rel}`);
    // git converts and asks the diff driver by the path less the prefix (`path_without_prefix`
    // after the current directory's rewrite)
    const convertPath = rel;
    this.report(archivePath);
    if (isDir) {
      await this.emit({ path: archivePath, mode, id, content: new Uint8Array(0) });
      return;
    }
    // write_archive_entry: a regular blob above core.bigFileThreshold is streamed unconverted
    let size: number | undefined;
    if (isRegMode(mode) && !convert) {
      const threshold = this.cmd.archiveBigFileThreshold();
      size = await this.cmd.archiveBlobSize(id);
      if (size !== undefined && size <= threshold) size = undefined;
    }
    let entry: ArchiveEntry;
    if (size !== undefined) {
      const stream = await this.cmd.archiveBlobStream(id);
      if (!stream) throw new GitApiError(`error: cannot stream blob ${id}`, { exitCode: 255 });
      entry = {
        path: archivePath,
        mode,
        id,
        content: new Uint8Array(0),
        streamed: true,
        stream,
        size,
      };
    } else {
      let content = await this.cmd.archiveBlob(id);
      if (!content) throw new GitApiError(`error: cannot read '${id}'`, { exitCode: 255 });
      let streamed: FilterDriverStream | undefined;
      if (isRegMode(mode)) {
        // export-subst needs the whole content; anything else may take a streamed smudge
        const substitute = convert && this.target.commitId !== undefined;
        const smudged = await this.smudge(convertPath, id, content, mode, !substitute);
        if (smudged instanceof Uint8Array) content = smudged;
        else if (smudged.size !== undefined && this.streamsSmudged(smudged.size)) {
          streamed = smudged;
        } else {
          try {
            content = await collectBytes(smudged.stream);
          } catch (error) {
            throw new GitApiError(`fatal: ${(error as Error).message}`);
          }
        }
        if (substitute) content = await this.substitute(content);
      }
      entry = streamed
        ? {
            path: archivePath,
            mode,
            id,
            content: new Uint8Array(0),
            streamed: true,
            stream: this.watchSmudge(streamed.stream),
            size: streamed.size as number,
          }
        : { path: archivePath, mode, id, content };
    }
    if (this.writer instanceof ZipArchiveWriter && (isRegMode(mode) || isLinkMode(mode))) {
      const binary = await this.binaryOf(convertPath);
      if (binary !== undefined) entry.binary = binary;
    }
    this.smudgeFailure = undefined;
    const error = await this.writer.entry(entry);
    // a driver failing while its stream is written: git's death for a failed smudge
    const failure = this.smudgeFailure as Error | undefined;
    if (failure) throw new GitApiError(`fatal: ${failure.message}`);
    if (error) throw new GitApiError(`error: ${error}`, { exitCode: 255 });
  }

  /**
   * Whether a smudged file of `size` bytes is written as it streams. git holds a converted
   * file whole (`convert_to_working_tree`), so only writers whose bytes stay git's do so
   * always: tar's entry is the same streamed or not. zip writes a streamed entry with a
   * data descriptor (archive-zip.c's streamed blobs), so a smudged file streams there only
   * above `core.bigFileThreshold`, git's own rule for streaming a blob (a deliberate
   * divergence: git would hold it whole, and write no descriptor).
   */
  private streamsSmudged(size: number): boolean {
    if (!(this.writer instanceof ZipArchiveWriter)) return true;
    return size > this.cmd.archiveBigFileThreshold();
  }

  /** The error a smudge stream failed with while the current entry was written. */
  private smudgeFailure: Error | undefined;

  /** `stream`, its failure kept for {@link writeEntry} (the writers report only theirs). */
  private async *watchSmudge(stream: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
    try {
      yield* stream;
    } catch (error) {
      this.smudgeFailure =
        error instanceof Error ? error : new Error(String(error ?? "smudge failed"));
      throw error;
    }
  }

  /** archive.c's `init_checkout_metadata`: the ref, the commit (else the tree), the blob. */
  private metadata(blob: ObjectId): CheckoutMetadata {
    const treeish = this.target.commitId ?? this.target.tree;
    return { ...(this.target.ref ? { ref: this.target.ref } : {}), treeish, blob };
  }

  /** zip's `entry_is_binary`: the diff driver's `binary`, undefined to look at the content. */
  private async binaryOf(path: string): Promise<boolean | undefined> {
    if (!(this.writer instanceof ZipArchiveWriter)) return undefined;
    const value = (await this.attributes(path, ["diff"])).get("diff");
    // userdiff.c's driver_false and driver_true
    if (value === false) return true;
    if (value === true) return false;
    const name = typeof value === "string" ? value : "default";
    const setting = this.cmd.archiveConfig(`diff.${name}.binary`);
    return setting === undefined ? undefined : parseGitBool(setting);
  }

  /**
   * `convert_to_working_tree` with the archive's attributes; with `stream`, a driver that
   * streams its smudge (`FilterDriver.smudgeStream`) gives its stream.
   */
  private async smudge(
    path: string,
    id: ObjectId,
    content: Uint8Array,
    mode: number,
    stream: boolean,
  ): Promise<Uint8Array | FilterDriverStream> {
    if (this.bareResolver) {
      // no worktree: convert.c's convert_to_working_tree with the archive's attributes and
      // the host's filter drivers (`setFilterDrivers`)
      const attrs = await this.bareResolver.get(path, CONVERT_ATTRS);
      this.conversionSettings ??= readConversionSettings(this.cmd.archiveConfigObject(), "lf");
      const ca = asGitDeath(() =>
        convAttrsOf(
          new Map(attrs),
          this.conversionSettings as ConversionSettings,
          this.cmd.archiveDrivers(),
        ),
      );
      let out = content;
      if (ca.ident) out = identToWorktree(out, id);
      out = crlfToWorktree(out, ca.crlfAction, this.conversionSettings);
      if (ca.workingTreeEncoding && out.length > 0) {
        const encoded = reencode(out, ca.workingTreeEncoding, "UTF-8");
        if (encoded) out = encoded;
        else {
          this.settings.messages.push(
            `error: failed to encode '${path}' from UTF-8 to ${ca.workingTreeEncoding}`,
          );
        }
      }
      const host = ca.driver?.host;
      const smudge = host?.smudge;
      const smudgeStream = stream ? host?.smudgeStream : undefined;
      const command = ca.driver?.smudge;
      let filtered: Uint8Array | FilterDriverStream | undefined;
      // an empty command turns the direction off (git's `-c filter.<driver>.smudge=`)
      if ((smudge || smudgeStream) && command !== "") {
        const context = {
          path,
          ...(command !== undefined ? { command } : {}),
          metadata: this.metadata(id),
        };
        try {
          if (smudgeStream) {
            const streamed = await smudgeStream.call(host, out, context);
            if (streamed) {
              const name = ca.driver?.name;
              filtered = {
                ...(streamed.size !== undefined ? { size: streamed.size } : {}),
                stream: failingAs(
                  streamed.stream,
                  () => new Error(`${path}: smudge filter ${name} failed`),
                ),
              };
            }
          }
          if (!filtered && smudge) filtered = await smudge.call(host, out, context);
        } catch (error) {
          // apply_single_file_filter: the command's own lines, then its failure
          if (command !== undefined && !ca.driver?.required) {
            const own = error instanceof FilterDriverRunError ? error.lines : [];
            for (const line of [...own, `external filter '${command}' failed`]) {
              this.settings.messages.push(`error: ${line}`);
            }
          }
        }
      }
      if (filtered === undefined && ca.driver?.required) {
        throw new GitApiError(`fatal: ${path}: smudge filter ${ca.driver.name} failed`);
      }
      return filtered ?? out;
    }
    const filter = this.worktree?.contentFilter;
    if (!filter || !isRegMode(mode)) return content;
    try {
      const conversion = await filter.checkout(path, this.filterContext);
      if (!conversion) return content;
      const options = {
        onWarning: (message: string) => this.settings.messages.push(message),
        metadata: this.metadata(id),
      };
      if (stream && conversion.applyStream) return await conversion.applyStream(content, options);
      return await conversion.apply(content, options);
    } catch (error) {
      if (error instanceof FilterDriverError || isEncodingAttributeError(error)) {
        throw new GitApiError(`fatal: ${(error as Error).message}`);
      }
      throw error;
    }
  }

  /** `format_subst`: each `$Format:<fmt>$` expanded for the commit. */
  private async substitute(content: Uint8Array): Promise<Uint8Array> {
    const text = latin1(content);
    let out = "";
    let at = 0;
    for (;;) {
      const b = text.indexOf("$Format:", at);
      if (b < 0) break;
      const c = text.indexOf("$", b + 8);
      if (c < 0) break;
      out += text.slice(at, b);
      const { format, describe } = this.limitDescribe(text.slice(b + 8, c));
      const expanded = await this.cmd.archiveSubstitute(
        decodeGitPath(latin1Bytes(format)),
        this.target.commitId as ObjectId,
        describe,
      );
      out += latin1(encodeGitPath(expanded));
      at = c + 1;
    }
    out += text.slice(at);
    return latin1Bytes(out);
  }

  /**
   * `%(describe)` expands once per archive (`describe_status.max_invocations`): later ones
   * stay as written, escaped here so the formatter keeps them.
   */
  private limitDescribe(format: string): { format: string; describe: boolean } {
    let out = "";
    let describe = false;
    for (let i = 0; i < format.length; i++) {
      if (format[i] === "%" && format[i + 1] === "%") {
        out += "%%";
        i++;
        continue;
      }
      if (format.startsWith("%(describe", i)) {
        if (this.describeBudget > 0) {
          this.describeBudget--;
          describe = true;
          out += "%";
        } else out += "%%";
        continue;
      }
      out += format[i];
    }
    return { format: out, describe };
  }
}

/** All of `stream`'s bytes in one array. */
async function collectBytes(stream: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    size += chunk.length;
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** `stream`, an error while it is read turned into `failure()`. */
async function* failingAs(
  stream: AsyncIterable<Uint8Array>,
  failure: () => Error,
): AsyncGenerator<Uint8Array> {
  try {
    yield* stream;
  } catch (error) {
    throw Object.assign(failure(), { cause: error });
  }
}

/** convert.c's death for `working-tree-encoding` set or unset (no value). */
function isEncodingAttributeError(error: unknown): boolean {
  return (
    error instanceof Error && error.message === "true/false are no valid working-tree-encodings"
  );
}

/** `fn`'s result, convert.c's attribute deaths turned into git's `fatal:`. */
function asGitDeath<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (isEncodingAttributeError(error))
      throw new GitApiError(`fatal: ${(error as Error).message}`);
    throw error;
  }
}

function latin1(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000) as unknown as number[]);
  }
  return s;
}

function latin1Bytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

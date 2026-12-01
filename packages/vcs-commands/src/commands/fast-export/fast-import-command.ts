/**
 * `git fast-import` (builtin/fast-import.c): objects and refs written from a fast-import
 * stream, as git writes them.
 *
 * @example
 * ```typescript
 * // git fast-import --quiet < stream
 * const { exitCode, stderr } = await git.fastImport().setInput(stream).callOutput();
 * // git fast-import --export-marks=marks --force < stream
 * await git.fastImport().setInput(stream).setForce(true).setExportMarks("marks").setMarksFiles(files).call();
 * ```
 */

import type { ObjectId } from "@statewalker/vcs-core";
import { isSymbolicRef, isValidRefName, isValidWorktreePath } from "@statewalker/vcs-core";
import { decodeGitPath, encodeGitPath } from "@statewalker/vcs-utils/encoding";
import { cUnquote } from "../apply/latin1.js";
import { coreBool } from "../core-config.js";
import { localTimezoneOffset, parseGitDate } from "../git-date.js";
import { committerIdentOf } from "../git-ident.js";
import { PlumbingCommand, PlumbingError } from "../plumbing-command.js";
import { checkSignature, verifyCommitBytes } from "../signature-check.js";
import { SigningFailedError, signPayload } from "../signing.js";
import {
  type FastMarksFiles,
  isSignMode,
  latin1,
  latin1Bytes,
  readObjectBytes,
  type SignMode,
  signatureStartOf,
  writableSink,
} from "./fast-stream-support.js";

/**
 * fast-import's `--signed-commits`/`--signed-tags` modes (gpg-interface.c's
 * `parse_sign_mode`): those of {@link SignMode}, and the verifying ones of git 2.53+
 * (`strip-if-invalid`) and 2.54+ (`sign-if-invalid[=<keyid>]`, `abort-if-invalid`).
 */
export type FastImportSignMode =
  | SignMode
  | "strip-if-invalid"
  | "sign-if-invalid"
  | `sign-if-invalid=${string}`
  | "abort-if-invalid";

type ImportSignMode = Exclude<FastImportSignMode, `sign-if-invalid=${string}`>;

/** parse_sign_mode: the mode and the key of `sign-if-invalid=<keyid>`; undefined if unknown. */
function parseImportSignMode(value: string): { mode: ImportSignMode; keyid?: string } | undefined {
  if (value.startsWith("sign-if-invalid=")) {
    return { mode: "sign-if-invalid", keyid: value.slice("sign-if-invalid=".length) };
  }
  if (isSignMode(value)) return { mode: value };
  if (["strip-if-invalid", "sign-if-invalid", "abort-if-invalid"].includes(value)) {
    return { mode: value as ImportSignMode };
  }
  return undefined;
}

function isIfInvalid(mode: ImportSignMode): boolean {
  return mode === "strip-if-invalid" || mode === "sign-if-invalid" || mode === "abort-if-invalid";
}

/** find_commit_subject over a message alone: the first line after its first blank line. */
function subjectOfMessage(msg: string): string {
  const at = msg.indexOf("\n\n");
  if (at < 0) return "";
  let p = at + 2;
  // skip_blank_lines: a line (its newline included, or the rest) of git's isspace alone
  while (p < msg.length) {
    const nl = msg.indexOf("\n", p);
    const end = nl < 0 ? msg.length : nl + 1;
    if (!/^[ \t\n\r]*$/.test(msg.slice(p, end))) break;
    p = end;
  }
  const eol = msg.indexOf("\n", p);
  return eol < 0 ? msg.slice(p) : msg.slice(p, eol);
}

/** A command-line option whose place among the others matters (git's argv order). */
type CliOption =
  | { kind: "import-marks"; path: string; ifExists: boolean }
  | { kind: "export-marks"; path: string }
  | { kind: "relative-marks"; relative: boolean }
  | { kind: "rewrite-submodules"; from: boolean; spec: string }
  | { kind: "signed"; which: "commits" | "tags"; value: string }
  | { kind: "option"; option: string };

/** `--date-format=<fmt>` */
export type FastImportDateFormat = "raw" | "raw-permissive" | "rfc2822" | "now";

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;
const S_IFGITLINK = 0o160000;
const BRANCH_TABLE_SIZE = 1039;
const MAX_DEPTH = (1 << 13) - 1;

/**
 * A tree entry being built (fast-import.c's tree_entry): `id` undefined while dirty. A
 * removed entry stays in its tree's map as a tombstone (`mode` 0, git's `versions[1].mode`)
 * until the tree is stored, so a later set of its name revives it at its place.
 */
interface Node {
  mode: number;
  id: ObjectId | undefined;
  /** The loaded entries, by name as a binary string; undefined until read */
  entries?: Map<string, Node>;
}

interface Branch {
  name: string;
  /** The tip, or undefined for git's null oid */
  oid: ObjectId | undefined;
  root: Node;
  delete: boolean;
  /** The notes counted in the branch's tree (fast-import.c's uintmax_t num_notes) */
  numNotes: bigint;
}

interface MarkedObject {
  id: ObjectId;
  type: string;
}

/** uintmax_t's range: fast-import's note count wraps below zero */
const UINTMAX = (1n << 64n) - 1n;

/** convert_num_notes_to_fanout */
function noteFanoutOf(numNotes: bigint): number {
  let fanout = 0;
  for (let n = numNotes >> 8n; n > 0n; n >>= 8n) fanout++;
  return fanout;
}

/** fast-import.c's hc_str over the name's bytes as signed chars. */
function hcStr(name: string): number {
  let r = 0;
  for (const b of encodeGitPath(name)) {
    const c = b > 127 ? b - 256 : b;
    r = (Math.imul(r, 31) + c) >>> 0;
  }
  return r;
}

/** git's exit status when SIGPIPE killed it (as a shell reports it). */
const SIGPIPE_EXIT = 141;

/** Thrown to end the run where git dies (its message, without `fatal: `; or whole lines). */
class FastImportDeath extends Error {
  constructor(
    message: string,
    readonly lines?: string,
  ) {
    super(message);
  }
}

/**
 * Thrown when a write to the frontend (the output or `--cat-blob-fd`'s stream) is refused:
 * the closed pipe that kills git by SIGPIPE before `die_errno("write to frontend failed")`.
 */
class FrontendGone extends Error {}

/**
 * Writes the objects and refs a fast-import stream describes (`git fast-import`).
 *
 * Supported: `blob`, `commit` (`M`, `D`, `R`, `C`, `N`, `deleteall`, `ls`, `cat-blob` among its
 * changes; `from`, `merge`, `encoding`, `original-oid`, and 2.5x's `gpgsig`), `tag`,
 * `reset`, `checkpoint`, `progress`, `done`, `alias`, `get-mark`, `cat-blob`, `ls`,
 * `feature` and `option git`; marks files through {@link setMarksFiles}. Branches are
 * updated at the end (and at each `checkpoint`) in git's order, refusing to rewind one
 * unless {@link setForce} (`warning: not updating ...`, exit status 1); tags are written
 * unconditionally, every update logged as `fast-import`. Where git dies, the objects
 * written so far stay, marks are exported, and no ref moves.
 *
 * Notes (`N <dataref> <commit-ish>`, `N inline`, a null id removing the note) are laid out
 * with fast-import's fanout: one more level of two-digit directories for every factor of 256
 * notes the branch holds, the tree re-fanned when a commit crosses a level (as
 * `do_change_note_fanout`), so trees and commits are native git's.
 *
 * `rewrite-submodules-from`/`-to` ({@link addRewriteSubmodulesFrom}) rewrite every hex
 * dataref (`M`, `N`, `ls`, `cat-blob`) one of a submodule's `from` marks names to the id of
 * the same mark in its `to` marks, the files read through {@link setMarksFiles}.
 *
 * The answers to `cat-blob`, `ls` and `get-mark` go where git writes them: to
 * `--cat-blob-fd`'s descriptor, here {@link setCatBlobOutput}'s Web Stream (each answer's
 * parts awaited before the next command is read, so a frontend may read it before it
 * writes on), else to the output with the rest (`progress` lines). A write either stream
 * refuses (a frontend that cancelled its reader) is git's closed pipe: git is killed by
 * SIGPIPE, so the run ends at once with exit status 141, nothing more read, no marks
 * exported and no ref moved.
 *
 * Objects are written loose through the store, never into packs, so the pack options
 * ({@link setMaxPackSize}, {@link setDepth}, {@link setBigFileThreshold},
 * {@link setActiveBranches}, and `option git` in the stream) are checked as git checks
 * them, warnings included, and otherwise ignored; `--export-pack-edges`
 * ({@link setExportPackEdges}, or the stream's option) creates its file as git opens it
 * (`a`), which stays empty: no pack, no edges; a path that cannot be opened (a directory,
 * a missing leading directory) is git's `could not open '<path>' for writing` death.
 *
 * Not supported: the statistics report (`--stats`; ours prints none, as `--quiet`) and the
 * crash report file.
 *
 * Signature modes ({@link setSignedCommits}, {@link setSignedTags}) include git 2.53+'s
 * verifying ones: each signature is checked through the host's verifier
 * (`GitHostEnvironment.verifier`, as `verify-commit`/`verify-tag`); a bad one is stripped
 * (`strip-if-invalid`), replaced through the host's signer (`sign-if-invalid[=<keyid>]`), or
 * ends the import (`abort-if-invalid`).
 *
 * Version differences (`setCompatibility("2.43")`): no `gpgsig` commands and no signature
 * modes (`--signed-*` is `unknown option`), and git's capitalised death messages.
 */
export class FastImportCommand extends PlumbingCommand {
  private input: Uint8Array = new Uint8Array(0);
  private compatibility: "2.43" | "2.56" = "2.56";
  private marksFiles?: FastMarksFiles;

  // command-line options (undefined: not given, a stream feature may set it)
  private cliForce?: boolean;
  private cliDone?: boolean;
  private cliDateFormat?: FastImportDateFormat;
  private allowUnsafe = false;
  /**
   * The marks, signing and submodule options as given, applied in this order as git applies
   * argv (a marks path takes `--relative-marks` as it stands then; git 2.43 dies at the first
   * `--signed-*`, the options before it applied).
   */
  private readonly cliOptions: CliOption[] = [];

  // effective settings
  private force = false;
  private requireDone = false;
  private dateFormat: FastImportDateFormat = "raw";
  private importMarksFile?: { path: string; relative: boolean; ifExists: boolean };
  private importMarksFromStream = false;
  private exportMarksFile?: { path: string; relative: boolean };
  private relativeMarks = false;
  private signedTags: ImportSignMode = "verbatim";
  private signedCommits: ImportSignMode = "verbatim";
  private signedTagKeyid?: string;
  private signedCommitKeyid?: string;

  // the stream
  private pos = 0;
  private line = "";
  private unread = false;
  private eof = false;
  private seenDataCommand = false;

  // the import's state
  private readonly marks = new Map<number, MarkedObject>();
  /** `core.ignorecase`: tree paths match ignoring ASCII case */
  private ignoreCase = false;
  /** `rewrite-submodules-from`/`-to`: each submodule's marks, by name */
  private readonly subMarksFrom = new Map<string, Map<number, ObjectId>>();
  private readonly subMarksTo = new Map<string, Map<number, ObjectId>>();
  /** the ids gitlinks (and every other hex dataref) are rewritten to */
  private readonly subOidMap = new Map<ObjectId, ObjectId>();
  private readonly objectTypes = new Map<ObjectId, string>();
  private readonly branchTable: (Branch[] | undefined)[] = new Array(BRANCH_TABLE_SIZE);
  private readonly branches = new Map<string, Branch>();
  private tags: { name: string; id: ObjectId }[] = [];
  private nextMark = 0;
  private failure = false;
  private importMarksDone = false;

  private inputStream?: ReadableStream<Uint8Array>;
  private outputStream?: WritableStream<Uint8Array>;
  private catBlobStream?: WritableStream<Uint8Array>;
  /** `--cat-blob-fd`'s writer while the command runs */
  private catBlobWriter?: WritableStreamDefaultWriter<Uint8Array>;

  /** The stream (git reads it from stdin): bytes, text (UTF-8), or a Web Stream. */
  setInput(input: string | Uint8Array | ReadableStream<Uint8Array>): this {
    this.checkCallable();
    if (input instanceof ReadableStream) this.inputStream = input;
    else this.input = typeof input === "string" ? latin1Bytes(utf8Binary(input)) : input;
    return this;
  }

  /** Where the stream goes, as a Web Stream (in place of `setStdout`); not closed here. */
  setOutput(stream: WritableStream<Uint8Array>): this {
    this.checkCallable();
    this.outputStream = stream;
    return this;
  }

  /**
   * `--cat-blob-fd=<fd>`: the answers to `cat-blob`, `ls` and `get-mark` go to this stream
   * (exactly the bytes git writes to that descriptor) instead of the output; not closed
   * here. Each answer is one chunk, awaited before the next command is read.
   */
  setCatBlobOutput(stream: WritableStream<Uint8Array>): this {
    this.checkCallable();
    this.catBlobStream = stream;
    return this;
  }

  /** `--max-pack-size=<n>`: checked (and warned about) as git does; no pack is written. */
  setMaxPackSize(value: string | number): this {
    return this.addCliOption(`max-pack-size=${value}`);
  }

  /** `--depth=<n>`: checked as git does (at most 4095); objects are stored whole, loose. */
  setDepth(value: string | number): this {
    return this.addCliOption(`depth=${value}`);
  }

  /** `--big-file-threshold=<n>`: checked as git does; every blob is stored loose. */
  setBigFileThreshold(value: string | number): this {
    return this.addCliOption(`big-file-threshold=${value}`);
  }

  /** `--active-branches=<n>`: checked as git does; ours keeps every branch in memory. */
  setActiveBranches(value: string | number): this {
    return this.addCliOption(`active-branches=${value}`);
  }

  /**
   * `--export-pack-edges=<file>`: the file is created (through {@link setMarksFiles}, as
   * git opens it to append: no leading directories) and stays empty, since no pack is
   * written; one that cannot be opened dies as git's `xfopen`.
   */
  setExportPackEdges(path: string): this {
    return this.addCliOption(`export-pack-edges=${path}`);
  }

  private addCliOption(option: string): this {
    this.checkCallable();
    this.cliOptions.push({ kind: "option", option });
    return this;
  }

  /** The input stream's reader while it is read as the commands need it (git's stdin) */
  private reader?: ReadableStreamDefaultReader<Uint8Array>;

  /** Pulls the next chunk of a streamed input; false at its end (or for bytes given whole). */
  private async pull(): Promise<boolean> {
    if (!this.reader) return false;
    const { done, value } = await this.reader.read();
    if (done) {
      this.reader.releaseLock();
      this.reader = undefined;
      return false;
    }
    const rest = this.input.subarray(this.pos);
    const joined = new Uint8Array(rest.length + value.length);
    joined.set(rest, 0);
    joined.set(value, rest.length);
    this.input = joined;
    this.pos = 0;
    return true;
  }

  override async call() {
    if (this.inputStream) {
      this.reader = this.inputStream.getReader();
      this.input = new Uint8Array(0);
    }
    try {
      this.catBlobWriter = this.catBlobStream?.getWriter();
      if (!this.outputStream) return await super.call();
      const { sink, release } = writableSink(this.outputStream);
      this.setStdout(sink);
      try {
        return await super.call();
      } finally {
        release();
      }
    } finally {
      this.catBlobWriter?.releaseLock();
      this.catBlobWriter = undefined;
      // git stops reading at `done` or a death: the rest of the stream stays the caller's
      this.reader?.releaseLock();
      this.reader = undefined;
    }
  }

  /** `--force`: branches may be rewound. */
  setForce(force: boolean): this {
    this.checkCallable();
    this.cliForce = force;
    return this;
  }

  /** `--done`: the stream must end with a `done` command. */
  setDone(done: boolean): this {
    this.checkCallable();
    this.cliDone = done;
    return this;
  }

  /** `--date-format=<fmt>` (default `raw`). */
  setDateFormat(format: FastImportDateFormat): this {
    this.checkCallable();
    this.cliDateFormat = format;
    return this;
  }

  /** `--import-marks=<file>` (or `--import-marks-if-exists=<file>` with `ifExists`). */
  setImportMarks(path: string, options: { ifExists?: boolean } = {}): this {
    this.checkCallable();
    this.cliOptions.push({ kind: "import-marks", path, ifExists: options.ifExists === true });
    return this;
  }

  /** `--export-marks=<file>` */
  setExportMarks(path: string): this {
    this.checkCallable();
    this.cliOptions.push({ kind: "export-marks", path });
    return this;
  }

  /** `--[no-]relative-marks` */
  setRelativeMarks(relative: boolean): this {
    this.checkCallable();
    this.cliOptions.push({ kind: "relative-marks", relative });
    return this;
  }

  /** Where marks files are read and written. */
  setMarksFiles(files: FastMarksFiles): this {
    this.checkCallable();
    this.marksFiles = files;
    return this;
  }

  /** `--allow-unsafe-features`: the stream may name marks files. */
  setAllowUnsafeFeatures(allow: boolean): this {
    this.checkCallable();
    this.allowUnsafe = allow;
    return this;
  }

  /**
   * `--rewrite-submodules-from=<name>:<file>`: the marks file the submodule `<name>` was
   * exported with; with the `to` file of the same name, every hex dataref (gitlinks first of
   * all) that one of its ids names is rewritten to the id of the same mark in the `to` file.
   */
  addRewriteSubmodulesFrom(spec: string): this {
    this.checkCallable();
    this.cliOptions.push({ kind: "rewrite-submodules", from: true, spec });
    return this;
  }

  /** `--rewrite-submodules-to=<name>:<file>`: the marks file the submodule was imported with. */
  addRewriteSubmodulesTo(spec: string): this {
    this.checkCallable();
    this.cliOptions.push({ kind: "rewrite-submodules", from: false, spec });
    return this;
  }

  /**
   * `--signed-tags=<mode>` (git 2.50+, default `verbatim`). The verifying modes check each
   * tag's signature through the host's verifier: a bad one is stripped, replaced through the
   * host's signer (the configured key, or `sign-if-invalid=<keyid>`'s), or ends the import.
   */
  setSignedTags(mode: FastImportSignMode): this {
    this.checkCallable();
    this.cliOptions.push({ kind: "signed", which: "tags", value: mode });
    return this;
  }

  /**
   * `--signed-commits=<mode>` (git 2.50+, default `verbatim`). The verifying modes check each
   * commit's signature as `verify-commit` does: a bad one (or a commit with signatures of
   * another hash only) is stripped with git's warning, replaced through the host's signer,
   * or ends the import.
   */
  setSignedCommits(mode: FastImportSignMode): this {
    this.checkCallable();
    this.cliOptions.push({ kind: "signed", which: "commits", value: mode });
    return this;
  }

  /** The git version whose behaviour is followed (default 2.56). */
  setCompatibility(version: "2.43" | "2.56"): this {
    this.checkCallable();
    this.compatibility = version;
    return this;
  }

  // ---------------------------------------------------------------------------------------

  private die(message: string, message243?: string): never {
    throw new FastImportDeath(
      this.compatibility === "2.43" ? (message243 ?? capitalized243(message)) : message,
    );
  }

  private get objects() {
    const objects = this.workingCopy.history?.objects;
    if (!objects) throw new Error("fast-import needs the object store (history.objects)");
    return objects;
  }

  protected async run(): Promise<number> {
    this.ignoreCase = coreBool(this.workingCopy, "ignorecase", false);
    try {
      while (await this.readNextCommand()) {
        const cmd = this.line;
        if (cmd === "blob") await this.parseNewBlob();
        else if (cmd.startsWith("commit ")) await this.parseNewCommit(cmd.slice(7));
        else if (cmd.startsWith("tag ")) await this.parseNewTag(cmd.slice(4));
        else if (cmd.startsWith("reset ")) await this.parseResetBranch(cmd.slice(6));
        else if (cmd.startsWith("ls ")) await this.parseLs(cmd.slice(3), undefined);
        else if (cmd.startsWith("cat-blob ")) await this.parseCatBlob(cmd.slice(9));
        else if (cmd.startsWith("get-mark ")) await this.parseGetMark(cmd.slice(9));
        else if (cmd === "checkpoint") {
          await this.skipOptionalLf();
          await this.checkpoint();
        } else if (cmd === "done") break;
        else if (cmd === "alias") await this.parseAlias();
        else if (cmd.startsWith("progress ")) {
          await this.toFrontend(() => this.write(latin1Bytes(`${cmd}\n`)));
          await this.skipOptionalLf();
        } else if (cmd.startsWith("feature ")) await this.parseFeature(cmd.slice(8));
        else if (cmd.startsWith("option git ")) await this.parseOption(cmd.slice(11));
        else if (cmd.startsWith("option ")) {
          // non-git options are ignored
        } else this.die(`unsupported command: ${cmd}`);
      }
      if (!this.seenDataCommand) await this.parseArgv();
      if (this.requireDone && this.eof) this.die("stream ends early");
    } catch (e) {
      // killed by SIGPIPE (common-main.c restores its default): no marks, no ref, no output
      if (e instanceof FrontendGone) return SIGPIPE_EXIT;
      if (!(e instanceof FastImportDeath)) throw e;
      // die_nicely: the objects stay, the marks are dumped, no ref moves
      await this.dumpMarks().catch(() => undefined);
      throw new PlumbingError(e.lines ?? `fatal: ${e.message}`);
    }
    await this.dumpBranches();
    await this.dumpTags();
    await this.dumpMarks();
    return this.failure ? 1 : 0;
  }

  // ---------------------------------------------------------------- stream reading

  /** strbuf_getline_lf: the next line without its newline; undefined at the end. */
  private async readLine(): Promise<string | undefined> {
    while (this.input.indexOf(10, this.pos) < 0 && (await this.pull())) {
      // a line arrives in pieces
    }
    if (this.pos >= this.input.length) return undefined;
    let end = this.input.indexOf(10, this.pos);
    if (end < 0) end = this.input.length;
    const line = latin1(this.input.subarray(this.pos, end));
    this.pos = end + 1;
    return line;
  }

  /** read_next_command: false at the end of the stream. */
  private async readNextCommand(): Promise<boolean> {
    if (this.eof) {
      this.unread = false;
      this.line = "";
      return false;
    }
    for (;;) {
      if (this.unread) this.unread = false;
      else {
        const line = await this.readLine();
        if (line === undefined) {
          this.eof = true;
          this.line = "";
          return false;
        }
        this.line = line;
        if (!this.seenDataCommand && !line.startsWith("feature ") && !line.startsWith("option ")) {
          await this.parseArgv();
        }
      }
      if (this.line.startsWith("#")) continue;
      return true;
    }
  }

  /** git's fgetc/ungetc: waits for the next byte, consumed only when it is a newline. */
  private async skipOptionalLf(): Promise<void> {
    if (this.pos >= this.input.length) await this.pull();
    if (this.input[this.pos] === 10) this.pos++;
  }

  /** parse_data: the bytes of a `data` command, as a binary string. */
  private async parseData(): Promise<string> {
    const cmd = this.line;
    if (!cmd.startsWith("data ")) this.die(`expected 'data n' command, found: ${cmd}`);
    let data = cmd.slice(5);
    let out: string;
    if (data.startsWith("<<")) {
      data = data.slice(2);
      const parts: string[] = [];
      for (;;) {
        const line = await this.readLine();
        if (line === undefined) this.die(`EOF in data (terminator '${data}' not found)`);
        if (line === data) break;
        parts.push(`${line}\n`);
      }
      out = parts.join("");
    } else {
      const length = Number(/^\s*\+?(\d*)/.exec(data)?.[1] || "0");
      while (this.input.length - this.pos < length && (await this.pull())) {
        // the data arrives in pieces
      }
      const available = this.input.length - this.pos;
      if (available < length) {
        this.pos = this.input.length;
        this.die(`EOF in data (${length - available} bytes remaining)`);
      }
      out = latin1(this.input.subarray(this.pos, this.pos + length));
      this.pos += length;
    }
    await this.skipOptionalLf();
    return out;
  }

  private parseMark(): Promise<void> | void {
    if (this.line.startsWith("mark :")) {
      this.nextMark = Number(/^\d*/.exec(this.line.slice(6))?.[0] || "0");
      return this.readNextCommand().then(() => undefined);
    }
    this.nextMark = 0;
  }

  private async parseOriginalIdentifier(): Promise<void> {
    if (this.line.startsWith("original-oid ")) await this.readNextCommand();
  }

  // ---------------------------------------------------------------- options and features

  /** parse_argv: the command line's options win over the stream's features. */
  private async parseArgv(): Promise<void> {
    if (this.cliForce !== undefined) this.force = this.cliForce;
    if (this.cliDone !== undefined) this.requireDone = this.cliDone;
    if (this.cliDateFormat !== undefined) this.dateFormat = this.cliDateFormat;
    for (const option of this.cliOptions) {
      if (option.kind === "relative-marks") this.relativeMarks = option.relative;
      else if (option.kind === "export-marks") {
        this.exportMarksFile = { path: option.path, relative: this.relativeMarks };
      } else if (option.kind === "import-marks") {
        if (this.importMarksFile && !this.importMarksFromStream) await this.readMarks();
        this.importMarksFile = {
          path: option.path,
          relative: this.relativeMarks,
          ifExists: option.ifExists,
        };
        this.importMarksFromStream = false;
      } else if (option.kind === "option") {
        await this.parseOption(option.option, true);
      } else if (option.kind === "rewrite-submodules") {
        await this.optionRewriteSubmodules(
          option.spec,
          option.from ? this.subMarksFrom : this.subMarksTo,
        );
      } else {
        const flag = `--signed-${option.which}=${option.value}`;
        // git 2.43 has no --signed-commits or --signed-tags
        if (this.compatibility === "2.43")
          this.die(`unknown option ${flag}`, `unknown option ${flag}`);
        this.optionSigned(option.which, option.value);
      }
    }
    this.seenDataCommand = true;
    if (this.importMarksFile) await this.readMarks();
    this.buildMarkMap();
  }

  /**
   * option_signed_commits / option_signed_tags: parse_sign_mode, which leaves the key as it
   * was unless `sign-if-invalid=<keyid>` names one; an unknown mode is a usage error.
   */
  private optionSigned(which: "commits" | "tags", value: string): void {
    const parsed = parseImportSignMode(value);
    // usagef: no crash report, no marks
    if (!parsed) throw new PlumbingError(`usage: unknown --signed-${which} mode '${value}'`, 129);
    const { mode, keyid } = parsed as { mode: ImportSignMode; keyid?: string };
    if (which === "commits") {
      this.signedCommits = mode;
      if (keyid !== undefined) this.signedCommitKeyid = keyid;
    } else {
      this.signedTags = mode;
      if (keyid !== undefined) this.signedTagKeyid = keyid;
    }
  }

  /** ulong_arg: strtoul's number (base 0), refused when negative or followed by anything. */
  private ulongArg(option: string, arg: string): number {
    const m = /^\s*\+?(0[xX][0-9a-fA-F]+|0[0-7]*|[1-9][0-9]*)/.exec(arg);
    if (arg.includes("-") || !m || m[0].length !== arg.length) {
      this.die(`${option}: argument must be a non-negative integer`);
    }
    return strtoulValue((m as RegExpExecArray)[1] as string);
  }

  private checkUnsafe(feature: string, kind: "feature" | "option" = "feature"): void {
    if (!this.allowUnsafe) {
      this.die(`${kind} '${feature}' forbidden in input without --allow-unsafe-features`);
    }
  }

  private async parseFeature(feature: string): Promise<void> {
    if (this.seenDataCommand) this.die(`got feature command '${feature}' after data command`);
    const value = (prefix: string) =>
      feature.startsWith(prefix) ? feature.slice(prefix.length) : undefined;
    const dateFormat = value("date-format=");
    const importMarks = value("import-marks=");
    const importMarksIfExists = value("import-marks-if-exists=");
    const exportMarks = value("export-marks=");
    const rewriteTo = value("rewrite-submodules-to=");
    const rewriteFrom = value("rewrite-submodules-from=");
    if (dateFormat !== undefined) {
      this.dateFormat = parseDateFormat(dateFormat, (m) => this.die(m));
    } else if (importMarks !== undefined) {
      this.checkUnsafe("import-marks");
      this.optionImportMarks(importMarks, false);
    } else if (importMarksIfExists !== undefined) {
      this.checkUnsafe("import-marks-if-exists");
      this.optionImportMarks(importMarksIfExists, true);
    } else if (exportMarks !== undefined) {
      this.checkUnsafe(feature);
      this.exportMarksFile = { path: exportMarks, relative: this.relativeMarks };
    } else if (rewriteTo !== undefined) {
      // git 2.43 let a stream name these files without --allow-unsafe-features; ours refuses
      // under 2.43 compatibility too (a deliberate divergence: a stream never reads a file
      // the caller did not allow)
      this.checkUnsafe("rewrite-submodules-to");
      await this.optionRewriteSubmodules(rewriteTo, this.subMarksTo);
    } else if (rewriteFrom !== undefined) {
      this.checkUnsafe("rewrite-submodules-from");
      await this.optionRewriteSubmodules(rewriteFrom, this.subMarksFrom);
    } else if (feature === "relative-marks") this.relativeMarks = true;
    else if (feature === "no-relative-marks") this.relativeMarks = false;
    else if (feature === "done") this.requireDone = true;
    else if (feature === "force") this.force = true;
    else if (["alias", "get-mark", "cat-blob", "notes", "ls"].includes(feature)) {
      // supported
    } else {
      this.die(
        `this version of fast-import does not support feature ${feature}.`,
        `This version of fast-import does not support feature ${feature}.`,
      );
    }
  }

  private optionImportMarks(path: string, ifExists: boolean): void {
    if (this.importMarksFile) this.die("only one import-marks command allowed per stream");
    this.importMarksFile = { path, relative: this.relativeMarks, ifExists };
    this.importMarksFromStream = true;
  }

  /** parse_one_option, for the stream's `option git` (or the command line's, `fromCli`). */
  private async parseOption(option: string, fromCli = false): Promise<void> {
    if (this.seenDataCommand) this.die(`got option command '${option}' after data command`);
    const value = (prefix: string) =>
      option.startsWith(prefix) ? option.slice(prefix.length) : undefined;
    const depth = value("depth=");
    const activeBranches = value("active-branches=");
    if (depth !== undefined) {
      if (this.ulongArg("--depth", depth) > MAX_DEPTH)
        this.die(`--depth cannot exceed ${MAX_DEPTH}`);
      return;
    }
    if (activeBranches !== undefined) {
      this.ulongArg("--active-branches", activeBranches);
      return;
    }
    for (const name of ["max-pack-size", "big-file-threshold"]) {
      const v = value(`${name}=`);
      if (v === undefined) continue;
      const parsed = parseGitUlong(v);
      if (parsed === undefined) {
        // git 2.43 took a bad value for an unknown option
        if (this.compatibility === "2.43") {
          this.die(
            "",
            fromCli
              ? `unknown option --${option}`
              : `This version of fast-import does not support option: ${option}`,
          );
        }
        this.die(`--${name}: argument must be a non-negative integer`);
      }
      if (name === "max-pack-size" && (parsed as number) < 8192) {
        this.warn(`warning: max-pack-size is now in bytes, assuming --max-pack-size=${parsed}m`);
      } else if (name === "max-pack-size" && (parsed as number) < 1024 * 1024) {
        this.warn("warning: minimum max-pack-size is 1 MiB");
      }
      return;
    }
    if (option === "stats" || option === "quiet" || option === "allow-unsafe-features") {
      return;
    }
    if (option.startsWith("export-pack-edges=")) {
      // git 2.43 let a stream name this file without --allow-unsafe-features
      if (!fromCli && this.compatibility !== "2.43") {
        this.checkUnsafe("export-pack-edges", "option");
      }
      await this.openPackEdges(option.slice("export-pack-edges=".length));
      return;
    }
    const mode = option.startsWith("signed-commits=")
      ? "commits"
      : option.startsWith("signed-tags=")
        ? "tags"
        : undefined;
    if (mode && this.compatibility !== "2.43") {
      this.optionSigned(mode, option.slice(option.indexOf("=") + 1));
      return;
    }
    this.die(
      `this version of fast-import does not support option: ${option}`,
      `This version of fast-import does not support option: ${option}`,
    );
  }

  /**
   * option_export_pack_edges: git opens the file to append (`xfopen(fn, "a")`) and writes a
   * line per pack it closes; ours writes no pack, so the file is only created.
   */
  private async openPackEdges(path: string): Promise<void> {
    const files = this.marksFilesOrDie();
    if (files.openToAppend) {
      const error = await files.openToAppend(path);
      if (error !== undefined) {
        const message = `could not open '${path}' for writing: ${error}`;
        this.die(message, message);
      }
    } else if ((await files.read(path)) === undefined) {
      await files.write(path, new Uint8Array(0));
    }
  }

  // ---------------------------------------------------------------- marks

  private marksFilesOrDie(): FastMarksFiles {
    if (!this.marksFiles) throw new Error("fast-import marks files need setMarksFiles");
    return this.marksFiles;
  }

  private async readMarks(): Promise<void> {
    const file = this.importMarksFile;
    if (!file) return;
    const bytes = await this.marksFilesOrDie().read(file.path, { relative: file.relative });
    if (bytes === undefined) {
      if (file.ifExists) {
        this.importMarksDone = true;
        return;
      }
      this.die(`cannot read '${file.path}': No such file or directory`);
    }
    for (const [mark, id] of this.readMarkFile(bytes as Uint8Array)) {
      let type = this.objectTypes.get(id);
      if (!type) {
        type = await this.odbType(id);
        if (!type) this.die(`object not found: ${id}`);
        this.objectTypes.set(id, type as string);
      }
      this.marks.set(mark, { id, type: type as string });
    }
    this.importMarksDone = true;
  }

  /** read_mark_file: each `:<mark> <id>` line in order (an id of either hash). */
  private *readMarkFile(bytes: Uint8Array): Generator<[number, ObjectId]> {
    const text = latin1(bytes);
    let at = 0;
    while (at < text.length) {
      const nl = text.indexOf("\n", at);
      // fgets: the line keeps its newline while git has not cut it
      const raw = nl < 0 ? text.slice(at) : text.slice(at, nl + 1);
      at = nl < 0 ? text.length : nl + 1;
      if (raw[0] !== ":" || nl < 0) this.die(`corrupt mark line: ${raw}`);
      const line = raw.slice(0, -1);
      const m = /^:(\d+) /.exec(line);
      const hex = m ? hexIdAt(line, m[0].length) : undefined;
      if (!m || Number(m[1]) === 0 || !hex) this.die(`corrupt mark line: ${line}`);
      yield [Number((m as RegExpExecArray)[1]), (hex as string).toLowerCase()];
    }
  }

  /** option_rewrite_submodules: `<name>:<file>`, the file read now. */
  private async optionRewriteSubmodules(
    arg: string,
    list: Map<string, Map<number, ObjectId>>,
  ): Promise<void> {
    const colon = arg.indexOf(":");
    if (colon < 0) this.die("expected format name:filename for submodule rewrite option");
    const name = arg.slice(0, colon);
    const file = arg.slice(colon + 1);
    const bytes = await this.marksFilesOrDie().read(file, { relative: false });
    if (bytes === undefined) this.die(`cannot read '${file}': No such file or directory`);
    const marks = new Map<number, ObjectId>();
    for (const [mark, id] of this.readMarkFile(bytes as Uint8Array)) marks.set(mark, id);
    list.set(name, marks);
  }

  /** build_mark_map: each `from` id to the id of its mark in the submodule's `to` file. */
  private buildMarkMap(): void {
    this.subOidMap.clear();
    const names = [...this.subMarksFrom.keys()].sort(compareBinary);
    for (const name of names) {
      const to = this.subMarksTo.get(name);
      if (!to) this.die(`missing to marks for submodule '${name}'`);
      const from = this.subMarksFrom.get(name) as Map<number, ObjectId>;
      for (const mark of [...from.keys()].sort((a, b) => a - b)) {
        const toId = (to as Map<number, ObjectId>).get(mark);
        if (toId === undefined)
          this.die(`mark :${mark} not declared`, `mark :${mark} not declared`);
        const fromId = from.get(mark) as ObjectId;
        if (!this.subOidMap.has(fromId)) this.subOidMap.set(fromId, toId as ObjectId);
      }
    }
  }

  /**
   * parse_mapped_oid_hex: an id of either hash at the start of `text` (SHA-256's tried
   * first), through the submodule rewrite map; one of another hash than the repository's
   * that nothing maps is no id.
   */
  private parseMappedOidHex(text: string): { id: ObjectId; rest: string } | undefined {
    const hex = hexIdAt(text, 0);
    if (!hex) return undefined;
    const rest = text.slice(hex.length);
    const mapped = this.subOidMap.get(hex.toLowerCase());
    if (mapped !== undefined) return { id: mapped, rest };
    if (hex.length !== this.objectFormat.hexLength) return undefined;
    return { id: hex.toLowerCase(), rest };
  }

  private async dumpMarks(): Promise<void> {
    const file = this.exportMarksFile;
    if (!file || (this.importMarksFile && !this.importMarksDone)) return;
    const sorted = [...this.marks.entries()].sort(([a], [b]) => a - b);
    const text = sorted.map(([mark, o]) => `:${mark} ${o.id}\n`).join("");
    await this.marksFilesOrDie().write(file.path, latin1Bytes(text), {
      relative: file.relative,
    });
  }

  private findMark(mark: number): MarkedObject {
    const found = this.marks.get(mark);
    if (!found) this.die(`mark :${mark} not declared`, `mark :${mark} not declared`);
    return found as MarkedObject;
  }

  private insertMark(mark: number, object: MarkedObject): void {
    if (mark) this.marks.set(mark, object);
  }

  /** parse_mark_ref: `:<n>` at the start of `text`, and what follows it. */
  private parseMarkRef(text: string): { mark: number; rest: string } {
    const m = /^:(\d*)/.exec(text) as RegExpExecArray;
    if (!m[1]) this.die(`no value after ':' in mark: ${this.line}`);
    return { mark: Number(m[1]), rest: text.slice(m[0].length) };
  }

  private parseMarkRefEol(text: string): number {
    const { mark, rest } = this.parseMarkRef(text);
    if (rest !== "") this.die(`garbage after mark: ${this.line}`);
    return mark;
  }

  private parseMarkRefSpace(text: string): { mark: number; rest: string } {
    const { mark, rest } = this.parseMarkRef(text);
    if (!rest.startsWith(" ")) this.die(`missing space after mark: ${this.line}`);
    return { mark, rest: rest.slice(1) };
  }

  // ---------------------------------------------------------------- objects

  private async odbType(id: ObjectId): Promise<string | undefined> {
    const header = await this.objects.header?.(id).catch(() => undefined);
    if (header) return header.type;
    return (await readObjectBytes(this.objects, id))?.type;
  }

  private async typeOf(id: ObjectId): Promise<string | undefined> {
    return this.objectTypes.get(id) ?? (await this.odbType(id));
  }

  private async storeObject(type: string, data: string, mark: number): Promise<ObjectId> {
    const bytes = latin1Bytes(data);
    const id = await this.objects.put(type as "blob", bytes.length, [bytes]);
    this.objectTypes.set(id, type);
    this.insertMark(mark, { id, type });
    return id;
  }

  private async parseNewBlob(): Promise<void> {
    await this.readNextCommand();
    await this.parseMark();
    await this.parseOriginalIdentifier();
    const data = await this.parseData();
    await this.storeObject("blob", data, this.nextMark);
  }

  /** The tree of a commit (peeling tags), undefined when it is not one. */
  private async commitTree(id: ObjectId): Promise<ObjectId | undefined> {
    let current = id;
    for (let depth = 0; depth < 64; depth++) {
      const raw = await readObjectBytes(this.objects, current);
      if (!raw) return undefined;
      const text = latin1(raw.bytes);
      if (raw.type === "commit") {
        const m = /^tree ([0-9a-f]+)\n/.exec(text);
        return m ? (m[1] as string) : undefined;
      }
      if (raw.type !== "tag") return undefined;
      current = text.slice(7, text.indexOf("\n"));
    }
    return undefined;
  }

  private async peelToCommit(id: ObjectId): Promise<ObjectId | undefined> {
    let current = id;
    for (let depth = 0; depth < 64; depth++) {
      const raw = await readObjectBytes(this.objects, current);
      if (!raw) return undefined;
      if (raw.type === "commit") return current;
      if (raw.type !== "tag") return undefined;
      const text = latin1(raw.bytes);
      current = text.slice(7, text.indexOf("\n"));
    }
    return undefined;
  }

  /** repo_get_oid, as fast-import resolves `from` and `merge` names. */
  private async getOid(name: string): Promise<ObjectId | undefined> {
    const hex = this.objectFormat.hexLength;
    if (name.length === hex && /^[0-9a-fA-F]+$/.test(name)) return name.toLowerCase();
    return this.revisionResolver()
      .resolve(decodeGitPath(latin1Bytes(name)))
      .catch(() => undefined);
  }

  // ---------------------------------------------------------------- idents

  private parseIdent(text: string): string {
    // ensure there is a space delimiter even if there is no name
    const buf = text.startsWith("<") ? ` ${text}` : text;
    const lt = buf.search(/[<>]/);
    if (lt < 0 || buf[lt] !== "<") this.die(`missing < in ident string: ${buf}`);
    if (lt !== 0 && buf[lt - 1] !== " ") {
      this.die(`missing space before < in ident string: ${buf}`);
    }
    const rest = buf.slice(lt + 1);
    const gt = rest.search(/[<>]/);
    if (gt < 0 || rest[gt] !== ">") this.die(`missing > in ident string: ${buf}`);
    const after = lt + 1 + gt + 1;
    if (buf[after] !== " ") this.die(`missing space after > in ident string: ${buf}`);
    const head = buf.slice(0, after + 1);
    const when = buf.slice(after + 1);
    switch (this.dateFormat) {
      case "raw":
      case "raw-permissive": {
        if (!validRawDate(when, this.dateFormat === "raw")) {
          this.die(`invalid raw date "${when}" in ident: ${buf}`);
        }
        return head + when;
      }
      case "rfc2822": {
        const parsed = parseGitDate(when);
        if (!parsed) this.die(`invalid rfc2822 date "${when}" in ident: ${buf}`);
        const { timestamp, tzOffset } = parsed as { timestamp: number; tzOffset: string };
        return `${head}${timestamp} ${tzOffset}`;
      }
      default: {
        if (when !== "now") this.die(`date in ident must be 'now': ${buf}`);
        const now = Math.floor(Date.now() / 1000);
        return `${head}${now} ${localTimezoneOffset(now)}`;
      }
    }
  }

  // ---------------------------------------------------------------- branches and trees

  private lookupBranch(name: string): Branch | undefined {
    return this.branches.get(name);
  }

  private newBranch(name: string): Branch {
    if (this.branches.has(name)) this.die(`invalid attempt to create duplicate branch: ${name}`);
    if (!isValidRefName(decodeGitPath(latin1Bytes(name)), { allowOneLevel: true })) {
      this.die(
        `branch name doesn't conform to Git standards: ${name}`,
        `Branch name doesn't conform to GIT standards: ${name}`,
      );
    }
    const b: Branch = {
      name,
      oid: undefined,
      root: { mode: S_IFDIR, id: undefined, entries: new Map() },
      delete: false,
      numNotes: 0n,
    };
    const hc = hcStr(decodeGitPath(latin1Bytes(name))) % BRANCH_TABLE_SIZE;
    const bucket = this.branchTable[hc] ?? [];
    bucket.unshift(b);
    this.branchTable[hc] = bucket;
    this.branches.set(name, b);
    return b;
  }

  private async loadTree(node: Node): Promise<Map<string, Node>> {
    if (node.entries) return node.entries;
    const entries = new Map<string, Node>();
    if (node.id !== undefined) {
      const raw = await readObjectBytes(this.objects, node.id);
      if (!raw) this.die(`can't load tree ${node.id}`);
      if (raw?.type !== "tree") this.die(`can't load tree ${node.id}`);
      parseRawTree(raw?.bytes as Uint8Array, this.objectFormat.rawLength, entries);
    }
    node.entries = entries;
    return entries;
  }

  /**
   * The entry a tree walk takes for `name`: under `core.ignorecase` the first one whose name
   * matches ignoring ASCII case (fast-import.c's `fspathncmp`), the name it was stored under
   * kept.
   */
  private findEntry(entries: Map<string, Node>, name: string): [string, Node] | undefined {
    const exact = entries.get(name);
    if (!this.ignoreCase) return exact ? [name, exact] : undefined;
    const folded = asciiLower(name);
    for (const entry of entries) if (asciiLower(entry[0]) === folded) return entry;
    return undefined;
  }

  /** tree_content_set */
  private async treeSet(
    root: Node,
    path: string,
    id: ObjectId | undefined,
    mode: number,
    subtree?: Map<string, Node>,
  ): Promise<boolean> {
    const slash = path.indexOf("/");
    const name = slash < 0 ? path : path.slice(0, slash);
    if (!name) this.die("empty path component found in input");
    if (!isDir(root.mode)) this.die("non-directories cannot have subtrees");
    const entries = await this.loadTree(root);
    let e = this.findEntry(entries, name)?.[1];
    if (e) {
      if (slash < 0) {
        if (!isDir(mode) && e.mode === mode && e.id === id) return false;
        e.mode = mode;
        e.id = id;
        if (subtree) e.entries = subtree;
        else delete e.entries;
        root.id = undefined;
        return true;
      }
      if (!isDir(e.mode)) {
        e.entries = new Map();
        e.mode = S_IFDIR;
      }
      if (await this.treeSet(e, path.slice(slash + 1), id, mode, subtree)) {
        root.id = undefined;
        return true;
      }
      return false;
    }
    e = { mode: S_IFDIR, id: undefined, entries: new Map() };
    entries.set(name, e);
    if (slash < 0) {
      e.mode = mode;
      e.id = id;
      if (subtree) e.entries = subtree;
      else delete e.entries;
    } else {
      await this.treeSet(e, path.slice(slash + 1), id, mode, subtree);
    }
    root.id = undefined;
    return true;
  }

  /**
   * tree_content_remove: the removed entry (a tombstone's own copy, of mode 0, when the name
   * was already removed), or true when only something changed. The entry stays as a
   * tombstone until the tree is stored.
   */
  private async treeRemove(
    root: Node,
    path: string,
    allowRoot: boolean,
  ): Promise<Node | true | undefined> {
    const entries = await this.loadTree(root);
    if (!path && allowRoot) {
      const removed: Node = { mode: root.mode, id: root.id, entries: new Map(entries) };
      root.entries = new Map();
      root.id = undefined;
      return removed;
    }
    const slash = path.indexOf("/");
    const name = slash < 0 ? path : path.slice(0, slash);
    const e = this.findEntry(entries, name)?.[1];
    if (!e || (name === "" && slash >= 0)) return undefined;
    if (slash >= 0 && !isDir(e.mode)) return true;
    if (slash < 0 || !isDir(e.mode)) {
      const leaf: Node = { mode: e.mode, id: e.id };
      if (e.entries) leaf.entries = e.entries;
      killEntry(e);
      root.id = undefined;
      return leaf;
    }
    const removed = await this.treeRemove(e, path.slice(slash + 1), false);
    if (removed === undefined) return undefined;
    for (const child of e.entries?.values() ?? []) {
      if (child.mode) {
        root.id = undefined;
        return removed;
      }
    }
    killEntry(e);
    root.id = undefined;
    return removed;
  }

  /** tree_content_get */
  private async treeGet(root: Node, path: string, allowRoot: boolean): Promise<Node | undefined> {
    if (!path && allowRoot) return cloneNode(root);
    const slash = path.indexOf("/");
    const name = slash < 0 ? path : path.slice(0, slash);
    if (!name) {
      // tree_content_get: an empty first component is the root, whatever follows it
      if (!allowRoot) this.die("empty path component found in input");
      return cloneNode(root);
    }
    const entries = await this.loadTree(root);
    const e = this.findEntry(entries, name)?.[1];
    if (!e) return undefined;
    if (slash < 0) return cloneNode(e);
    if (!isDir(e.mode)) return undefined;
    return this.treeGet(e, path.slice(slash + 1), false);
  }

  /** store_tree: writes every dirty tree, giving each its id. */
  private async storeTree(node: Node): Promise<ObjectId> {
    if (node.id !== undefined) return node.id;
    const entries = await this.loadTree(node);
    for (const e of entries.values())
      if (isDir(e.mode) && e.id === undefined) await this.storeTree(e);
    // mktree sorts the entries in place; store_tree then drops the tombstones
    const sorted = [...entries.entries()]
      .filter(([, e]) => e.mode)
      .sort(([a, x], [b, y]) =>
        compareBinary(isDir(x.mode) ? `${a}/` : a, isDir(y.mode) ? `${b}/` : b),
      );
    let data = "";
    for (const [name, e] of sorted) {
      data += `${e.mode.toString(8)} ${name}\0${hexToBinary(e.id as string)}`;
    }
    node.id = await this.storeObject("tree", data, 0);
    entries.clear();
    for (const [name, e] of sorted) entries.set(name, e);
    return node.id;
  }

  // ---------------------------------------------------------------- paths

  /** parse_path: a quoted or plain path, and what follows it */
  private parsePath(
    text: string,
    last: boolean,
    field: string,
    strict = false,
  ): { path: string; rest: string } {
    // git 2.43 took a path whose unquoting failed as written (its `ls` alone refused it),
    // and one that unquoted only up to a NUL
    if (this.compatibility === "2.43" && text.startsWith('"')) {
      const unq = cUnquote(text, 0);
      if (!unq && strict)
        this.die(`invalid ${field}: ${this.line}`, `Invalid ${field}: ${this.line}`);
      if (unq) {
        const nul = unq.name.indexOf("\0");
        return { path: nul < 0 ? unq.name : unq.name.slice(0, nul), rest: text.slice(unq.end) };
      }
    } else if (text.startsWith('"')) {
      const unq = cUnquote(text, 0);
      if (!unq) this.die(`invalid ${field}: ${this.line}`, `Invalid ${field}: ${this.line}`);
      const { name, end } = unq as { name: string; end: number };
      if (name.includes("\0")) this.die(`NUL in ${field}: ${this.line}`);
      return { path: name, rest: text.slice(end) };
    }
    if (last) return { path: text, rest: "" };
    const space = text.indexOf(" ");
    return space < 0
      ? { path: text, rest: "" }
      : { path: text.slice(0, space), rest: text.slice(space) };
  }

  private parsePathEol(text: string, field: string, strict = false): string {
    const { path, rest } = this.parsePath(text, true, field, strict);
    if (rest !== "") {
      this.die(`garbage after ${field}: ${this.line}`, `Garbage after ${field} in: ${this.line}`);
    }
    return path;
  }

  private verifyPath(path: string, mode: number): void {
    // git 2.43 checked no path (t9300's "invalid file path" cases are 2.44+)
    if (this.compatibility === "2.43") return;
    const ok = isValidWorktreePath(decodeGitPath(latin1Bytes(path)), mode, {
      protectHFS: false,
      protectNTFS: coreBool(this.workingCopy, "protectNTFS", true),
    });
    if (!ok) this.die(`invalid path '${path}'`, `Invalid path: ${path}`);
  }

  // ---------------------------------------------------------------- commits

  private async fileChangeM(text: string, b: Branch): Promise<void> {
    const m = /^([0-7]+) /.exec(text);
    if (!m || !/^[0-7]/.test(text)) this.die(`corrupt mode: ${this.line}`);
    let mode = Number.parseInt((m as RegExpExecArray)[1] as string, 8) & 0xffff;
    let p = text.slice((m as RegExpExecArray)[0].length);
    switch (mode) {
      case 0o644:
      case 0o755:
        mode |= S_IFREG;
        break;
      case S_IFREG | 0o644:
      case S_IFREG | 0o755:
      case S_IFLNK:
      case S_IFDIR:
      case S_IFGITLINK:
        break;
      default:
        this.die(`corrupt mode: ${this.line}`);
    }
    let id: ObjectId | undefined;
    let knownType: string | undefined;
    let inline = false;
    if (p.startsWith(":")) {
      const { mark, rest } = this.parseMarkRefSpace(p);
      const oe = this.findMark(mark);
      id = oe.id;
      knownType = oe.type;
      p = rest;
    } else if (p.startsWith("inline ")) {
      inline = true;
      p = p.slice(7);
    } else {
      const parsed = this.parseMappedOidHex(p);
      if (!parsed) this.die(`invalid dataref: ${this.line}`);
      ({ id, rest: p } = parsed as { id: ObjectId; rest: string });
      knownType = this.objectTypes.get(id);
      if (p[0] !== " ") this.die(`missing space after SHA1: ${this.line}`);
      p = p.slice(1);
    }
    const path = this.parsePathEol(p, "path");

    // git does not track empty, non-toplevel directories
    if (isDir(mode) && id === this.objectFormat.emptyTreeId && path) {
      await this.treeRemove(b.root, path, false);
      return;
    }
    if (mode === S_IFGITLINK) {
      if (inline) this.die(`Git links cannot be specified 'inline': ${this.line}`);
      if (knownType !== undefined && knownType !== "commit") {
        this.die(`not a commit (actually a ${knownType}): ${this.line}`);
      }
    } else if (inline) {
      if (isDir(mode)) this.die(`directories cannot be specified 'inline': ${this.line}`);
      while (await this.readNextCommand()) {
        if (this.line.startsWith("cat-blob ")) await this.parseCatBlob(this.line.slice(9));
        else {
          const data = await this.parseData();
          id = await this.storeObject("blob", data, 0);
          break;
        }
      }
    } else {
      const expected = isDir(mode) ? "tree" : "blob";
      const type = knownType ?? (await this.odbType(id as string));
      if (type === undefined) {
        this.die(
          `${expected} not found: ${this.line}`,
          `${capitalized243(expected)} not found: ${this.line}`,
        );
      }
      if (type !== expected) this.die(`not a ${expected} (actually a ${type}): ${this.line}`);
    }
    if (!path) {
      if (!isDir(mode)) this.die("root cannot be a non-directory");
      b.root = { mode, id };
      return;
    }
    this.verifyPath(path, mode);
    await this.treeSet(b.root, path, id, mode);
  }

  private async fileChangeCR(text: string, b: Branch, rename: boolean): Promise<void> {
    const src = this.parsePath(text, false, "source");
    if (!src.rest.startsWith(" ")) {
      this.die(
        `missing space after source: ${this.line}`,
        `Missing space after source: ${this.line}`,
      );
    }
    // git 2.43 wanted something after the space (an empty dest was `""`)
    if (this.compatibility === "2.43" && src.rest.length === 1) {
      this.die(`missing dest: ${this.line}`, `Missing dest: ${this.line}`);
    }
    const dest = this.parsePathEol(src.rest.slice(1), "dest");
    const leaf = rename
      ? await this.treeRemove(b.root, src.path, true)
      : await this.treeGet(b.root, src.path, true);
    if (leaf === undefined || leaf === true || !leaf.mode) {
      this.die(`path ${src.path} not in branch`);
    }
    const node = leaf as Node;
    if (!dest) {
      if (!isDir(node.mode)) this.die("root cannot be a non-directory");
      b.root = { mode: node.mode, id: node.id, ...(node.entries ? { entries: node.entries } : {}) };
      return;
    }
    this.verifyPath(dest, node.mode);
    await this.treeSet(b.root, dest, node.id, node.mode, node.entries);
  }

  // ---------------------------------------------------------------- notes

  /** construct_path_with_fanout: `fanout` levels of two hex digits, then the rest */
  private notePath(hex: string, fanout: number): string {
    if (fanout >= this.objectFormat.rawLength) this.die(`too large fanout (${fanout})`);
    let path = "";
    let at = 0;
    for (let i = 0; i < fanout; i++, at += 2) path += `${hex.slice(at, at + 2)}/`;
    return path + hex.slice(at);
  }

  /**
   * change_note_fanout: moves every note (a path of exactly one id's hex digits, in
   * components of even length) of the tree to its place under `fanout`, and gives the
   * number of notes; 0xff only counts them.
   */
  private changeNoteFanout(root: Node, fanout: number): Promise<bigint> {
    return this.doChangeNoteFanout(root, root, "", "", fanout);
  }

  private async doChangeNoteFanout(
    origRoot: Node,
    root: Node,
    hexPrefix: string,
    fullPath: string,
    fanout: number,
  ): Promise<bigint> {
    const hexsz = this.objectFormat.hexLength;
    let count = 0n;
    // entries by index, as git's loop: those added on the way (moved notes) are visited, a
    // tombstone revived by a move is not; when the tree is replaced (killed, or revived as a
    // new tree) the loop goes on at the next index of what `root` holds then
    let entries = await this.loadTree(root);
    let iterator = entries.entries();
    for (let i = 0; ; i++) {
      if (root.entries !== entries) {
        if (!root.entries) break;
        entries = root.entries;
        iterator = entries.entries();
        for (let skip = 0; skip < i; skip++) iterator.next();
      }
      const next = iterator.next();
      if (next.done) break;
      const [name, e] = next.value;
      const hex = hexPrefix + name;
      if (!e.mode || hex.length > hexsz || name.length % 2) continue;
      const path = fullPath ? `${fullPath}/${name}` : name;
      if (hex.length === hexsz && /^[0-9a-fA-F]+$/.test(hex)) {
        if (fanout === 0xff) {
          count++;
          continue;
        }
        const realPath = this.notePath(hex, fanout);
        if (path === realPath) {
          count++;
          continue;
        }
        const leaf = await this.treeRemove(origRoot, path, false);
        if (leaf === undefined || leaf === true) this.die(`failed to remove path ${path}`);
        const moved = leaf as Node;
        await this.treeSet(origRoot, realPath, moved.id, moved.mode, moved.entries);
      } else if (isDir(e.mode)) {
        count += await this.doChangeNoteFanout(origRoot, e, hex, path, fanout);
      }
    }
    return count;
  }

  /** note_change_n: `N <dataref> <commit-ish>` (or `N inline <commit-ish>` and its data). */
  private async noteChangeN(text: string, b: Branch, fanout: { value: number }): Promise<void> {
    // a notes ref loaded from a commit has not been counted yet
    if (b.numNotes === 0n && fanout.value === 0) {
      b.numNotes = await this.changeNoteFanout(b.root, 0xff);
      fanout.value = noteFanoutOf(b.numNotes);
    }
    let p = text;
    let id: ObjectId | undefined;
    let knownType: string | undefined;
    let inline = false;
    if (p.startsWith(":")) {
      const { mark, rest } = this.parseMarkRefSpace(p);
      const oe = this.findMark(mark);
      id = oe.id;
      knownType = oe.type;
      p = rest;
    } else if (p.startsWith("inline ")) {
      inline = true;
      p = p.slice(7);
    } else {
      const parsed = this.parseMappedOidHex(p);
      if (!parsed) this.die(`invalid dataref: ${this.line}`);
      ({ id, rest: p } = parsed as { id: ObjectId; rest: string });
      knownType = this.objectTypes.get(id);
      if (p[0] !== " ") this.die(`missing space after SHA1: ${this.line}`);
      p = p.slice(1);
    }

    let commit: ObjectId;
    const s = this.lookupBranch(p);
    if (s) {
      if (s.oid === undefined) this.die("can't add a note on empty branch.");
      commit = s.oid as string;
    } else if (p.startsWith(":")) {
      const mark = this.parseMarkRefEol(p);
      const oe = this.findMark(mark);
      if (oe.type !== "commit")
        this.die(`mark :${mark} not a commit`, `Mark :${mark} not a commit`);
      commit = oe.id;
    } else {
      const named = await this.getOid(p);
      if (named === undefined) this.die(`invalid ref name or SHA1 expression: ${p}`);
      const peeled = await this.peelToCommit(named as string);
      if (!peeled) this.die(`not a valid commit: ${p}`);
      commit = peeled as string;
    }

    const isNull = id !== undefined && /^0+$/.test(id);
    if (inline) {
      await this.readNextCommand();
      id = await this.storeObject("blob", await this.parseData(), 0);
    } else if (knownType !== undefined) {
      if (knownType !== "blob") this.die(`not a blob (actually a ${knownType}): ${this.line}`);
    } else if (!isNull) {
      const type = await this.odbType(id as string);
      if (type === undefined) this.die(`blob not found: ${this.line}`);
      if (type !== "blob") this.die(`not a blob (actually a ${type}): ${this.line}`);
    }

    if (await this.treeRemove(b.root, this.notePath(commit, fanout.value), false)) {
      b.numNotes = (b.numNotes - 1n) & UINTMAX;
    }
    if (isNull) return;
    b.numNotes = (b.numNotes + 1n) & UINTMAX;
    const path = this.notePath(commit, noteFanoutOf(b.numNotes));
    await this.treeSet(b.root, path, id, S_IFREG | 0o644);
  }

  private async parseObjectish(b: Branch, objectish: string): Promise<void> {
    const s = this.lookupBranch(objectish);
    if (s === b) this.die(`can't create a branch from itself: ${b.name}`);
    if (s) {
      b.oid = s.oid;
      b.root = { mode: S_IFDIR, id: s.oid ? await this.storeTree(s.root) : undefined };
      if (!s.oid) b.root.entries = new Map();
    } else if (objectish.startsWith(":")) {
      const mark = this.parseMarkRefEol(objectish);
      const oe = this.findMark(mark);
      if (oe.type !== "commit")
        this.die(`mark :${mark} not a commit`, `Mark :${mark} not a commit`);
      if (b.oid !== oe.id) {
        b.oid = oe.id;
        await this.setRootFromCommit(b);
      }
    } else {
      const id = await this.getOid(objectish);
      if (id === undefined) {
        this.die(`invalid ref name or SHA1 expression: ${objectish}`);
      }
      b.oid = /^0+$/.test(id as string) ? undefined : id;
      if (b.oid === undefined) {
        b.root = { mode: S_IFDIR, id: undefined, entries: new Map() };
        b.delete = true;
      } else {
        const peeled = await this.peelToCommit(b.oid);
        if (!peeled) this.die(`not a valid commit: ${b.oid}`);
        b.oid = peeled;
        await this.setRootFromCommit(b);
      }
    }
    await this.readNextCommand();
  }

  private async setRootFromCommit(b: Branch): Promise<void> {
    const tree = await this.commitTree(b.oid as string);
    if (!tree) this.die(`not a valid commit: ${b.oid}`);
    b.root = { mode: S_IFDIR, id: tree };
  }

  private async parseMerge(): Promise<ObjectId[]> {
    const list: ObjectId[] = [];
    while (this.line.startsWith("merge ")) {
      const from = this.line.slice(6);
      const s = this.lookupBranch(from);
      let id: ObjectId;
      if (s) id = s.oid ?? this.objectFormat.nullId;
      else if (from.startsWith(":")) {
        const mark = this.parseMarkRefEol(from);
        const oe = this.findMark(mark);
        if (oe.type !== "commit")
          this.die(`mark :${mark} not a commit`, `Mark :${mark} not a commit`);
        id = oe.id;
      } else {
        const named = await this.getOid(from);
        if (named === undefined) this.die(`invalid ref name or SHA1 expression: ${from}`);
        const peeled = await this.peelToCommit(named as string);
        if (!peeled) this.die(`not a valid commit: ${from}`);
        id = peeled as string;
      }
      list.push(id);
      await this.readNextCommand();
    }
    return list;
  }

  private async parseSignature(v: string): Promise<{ hash: string; data: string }> {
    const space = v.indexOf(" ");
    if (space < 0) {
      this.die(
        `expected gpgsig format: 'gpgsig <hash-algo> <signature-format>', got 'gpgsig ${v}'`,
      );
    }
    const hash = v.slice(0, space);
    const format = v.slice(space + 1);
    if (hash !== "sha1" && hash !== "sha256") {
      this.die(`unknown git hash algorithm in gpgsig: '${hash}'`);
    }
    if (!["openpgp", "x509", "ssh", "unknown"].includes(format)) {
      this.die(`invalid signature format in gpgsig: '${format}'`);
    }
    if (format === "unknown") this.warn("warning: 'unknown' signature format in gpgsig");
    await this.readNextCommand();
    return { hash, data: await this.parseData() };
  }

  private async parseNewCommit(arg: string): Promise<void> {
    const b = this.lookupBranch(arg) ?? this.newBranch(arg);
    await this.readNextCommand();
    await this.parseMark();
    const mark = this.nextMark;
    await this.parseOriginalIdentifier();
    let author: string | undefined;
    let committer: string | undefined;
    if (this.line.startsWith("author ")) {
      author = this.parseIdent(this.line.slice(7));
      await this.readNextCommand();
    }
    if (this.line.startsWith("committer ")) {
      committer = this.parseIdent(this.line.slice(10));
      await this.readNextCommand();
    }
    if (committer === undefined) this.die("expected committer but didn't get one");

    const signatures: { sha1?: string; sha256?: string } = {};
    while (this.compatibility !== "2.43" && this.line.startsWith("gpgsig ")) {
      const v = this.line.slice(7);
      switch (this.signedCommits) {
        case "abort":
          this.die("encountered signed commit; use --signed-commits=<mode> to handle it");
          break;
        case "warn-strip":
        case "strip":
          if (this.signedCommits === "warn-strip") {
            this.warn("warning: stripping a commit signature");
          }
          await this.readNextCommand();
          await this.parseData();
          break;
        default: {
          if (this.signedCommits === "warn-verbatim" || this.signedCommits === "warn") {
            this.warn("warning: importing a commit signature verbatim");
          }
          const sig = await this.parseSignature(v);
          const key = sig.hash === "sha1" ? "sha1" : "sha256";
          if (signatures[key] !== undefined) {
            this.warn(
              `warning: multiple ${key === "sha1" ? "SHA-1" : "SHA-256"} signatures found, ignoring additional signature`,
            );
          } else signatures[key] = sig.data;
        }
      }
      await this.readNextCommand();
    }
    let encoding: string | undefined;
    if (this.line.startsWith("encoding ")) {
      encoding = this.line.slice(9);
      await this.readNextCommand();
    }
    const msg = await this.parseData();
    await this.readNextCommand();
    if (this.line.startsWith("from ")) await this.parseObjectish(b, this.line.slice(5));
    const merges = await this.parseMerge();

    const fanout = { value: noteFanoutOf(b.numNotes) };
    while (this.line.length > 0) {
      const cmd = this.line;
      if (cmd.startsWith("M ")) await this.fileChangeM(cmd.slice(2), b);
      else if (cmd.startsWith("D ")) {
        await this.treeRemove(b.root, this.parsePathEol(cmd.slice(2), "path"), true);
      } else if (cmd.startsWith("R ")) await this.fileChangeCR(cmd.slice(2), b, true);
      else if (cmd.startsWith("C ")) await this.fileChangeCR(cmd.slice(2), b, false);
      else if (cmd.startsWith("N ")) await this.noteChangeN(cmd.slice(2), b, fanout);
      else if (cmd === "deleteall") {
        b.root = { mode: S_IFDIR, id: undefined, entries: new Map() };
        b.numNotes = 0n;
      } else if (cmd.startsWith("ls ")) await this.parseLs(cmd.slice(3), b);
      else if (cmd.startsWith("cat-blob ")) await this.parseCatBlob(cmd.slice(9));
      else {
        this.unread = true;
        break;
      }
      if (!(await this.readNextCommand())) break;
    }
    const newFanout = noteFanoutOf(b.numNotes);
    if (newFanout !== fanout.value) b.numNotes = await this.changeNoteFanout(b.root, newFanout);

    const tree = await this.storeTree(b.root);
    let data = `tree ${tree}\n`;
    if (b.oid !== undefined) data += `parent ${b.oid}\n`;
    for (const m of merges) data += `parent ${m}\n`;
    data += `author ${author ?? committer}\ncommitter ${committer}\n`;
    if (encoding !== undefined) data += `encoding ${encoding}\n`;
    const finalized = (header: string, sigs: typeof signatures) => {
      let out = header;
      for (const [name, sig] of [
        ["gpgsig", sigs.sha1],
        ["gpgsig-sha256", sigs.sha256],
      ] as const) {
        if (sig === undefined) continue;
        out += `${name} ${sig.split("\n").join("\n ")}\n`;
      }
      return `${out}\n${msg}`;
    };
    if (
      isIfInvalid(this.signedCommits) &&
      (signatures.sha1 !== undefined || signatures.sha256 !== undefined)
    ) {
      data = await this.handleSignatureIfInvalid(data, finalized(data, signatures), msg);
    } else data = finalized(data, signatures);
    b.oid = await this.storeObject("commit", data, mark);
    b.delete = false;
  }

  // ---------------------------------------------------------------- tags and resets

  private async parseNewTag(arg: string): Promise<void> {
    const entry = { name: arg, id: "" };
    this.tags.push(entry);
    await this.readNextCommand();
    await this.parseMark();
    const mark = this.nextMark;
    if (!this.line.startsWith("from ")) {
      this.die(
        `expected 'from' command, got '${this.line}'`,
        `Expected from command, got ${this.line}`,
      );
    }
    const from = this.line.slice(5);
    let id: ObjectId;
    let type: string;
    const s = this.lookupBranch(from);
    if (s) {
      if (s.oid === undefined) this.die("can't tag an empty branch.");
      id = s.oid as string;
      type = "commit";
    } else if (from.startsWith(":")) {
      const oe = this.findMark(this.parseMarkRefEol(from));
      id = oe.id;
      type = oe.type;
    } else {
      const named = await this.getOid(from);
      if (named === undefined) this.die(`invalid ref name or SHA1 expression: ${from}`);
      id = named as string;
      const t = await this.typeOf(id);
      if (!t) this.die(`not a valid object: ${from}`);
      type = t as string;
    }
    await this.readNextCommand();
    await this.parseOriginalIdentifier();
    let tagger: string | undefined;
    if (this.line.startsWith("tagger ")) {
      tagger = this.parseIdent(this.line.slice(7));
      await this.readNextCommand();
    }
    let msg = await this.parseData();
    let data = `object ${id}\ntype ${type}\ntag ${arg}\n`;
    if (tagger !== undefined) data += `tagger ${tagger}\n`;
    if (this.compatibility !== "2.43") {
      const sigAt = signatureStartOf(msg, "2.56");
      if (sigAt < msg.length) {
        switch (this.signedTags) {
          case "warn-verbatim":
          case "warn":
            this.warn(`warning: importing a tag signature verbatim for tag '${arg}'`);
            break;
          case "verbatim":
          case "ignore":
            break;
          case "warn-strip":
            this.warn(`warning: stripping a tag signature for tag '${arg}'`);
            msg = msg.slice(0, sigAt);
            break;
          case "strip":
            msg = msg.slice(0, sigAt);
            break;
          case "strip-if-invalid":
          case "sign-if-invalid":
          case "abort-if-invalid":
            msg = await this.handleTagSignatureIfInvalid(data, msg, sigAt);
            break;
          default:
            this.die("encountered signed tag; use --signed-tags=<mode> to handle it");
        }
      }
    }
    data += `\n${msg}`;
    entry.id = await this.storeObject("tag", data, mark);
  }

  /** The lines a check printed (git's check_signature errors) go to stderr. */
  private printCheckMessages(messages: readonly string[]): void {
    for (const line of messages) this.warn(line);
  }

  /** sign_buffer with `keyid` (else the configured key); git's death with `failure`. */
  private async signOrDie(payload: Uint8Array, keyid: string | undefined, failure: string) {
    const cwd = await this.hostWorkingDir().catch(() => undefined);
    try {
      return latin1(
        await signPayload(this.workingCopy, keyid ?? "", payload, {
          committer: committerIdentOf(this.workingCopy),
          ...(cwd !== undefined ? { cwd } : {}),
          tail: [`fatal: ${failure}`],
        }),
      );
    } catch (e) {
      if (e instanceof SigningFailedError) throw new FastImportDeath(failure, e.message);
      throw e;
    }
  }

  /**
   * handle_signature_if_invalid: the commit with its signatures checked as
   * `verify_commit_buffer` checks it; kept when good, else stripped (with git's warning),
   * re-signed, or the import ends. Gives the commit's bytes (as a binary string).
   */
  private async handleSignatureIfInvalid(
    header: string,
    signed: string,
    msg: string,
  ): Promise<string> {
    const cwd = await this.hostWorkingDir().catch(() => undefined);
    const check = await verifyCommitBytes(this.workingCopy, latin1Bytes(signed), {
      objectFormat: this.objectFormat,
      ...(cwd !== undefined ? { cwd } : {}),
    });
    this.printCheckMessages(check.messages);
    if (!check.failed) return signed;
    const mode = this.signedCommits;
    if (mode === "abort-if-invalid") this.die("aborting due to invalid signature");
    const signer = check.signer ?? "unknown";
    const subject = subjectOfMessage(msg);
    const verb = mode === "strip-if-invalid" ? "stripping" : "replacing";
    const what =
      subject.length > 100
        ? ` '${subject.slice(0, 100)}...'`
        : subject.length > 0
          ? ` '${subject}'`
          : "";
    // warning()'s vreportf shows control characters but tab and newline as `?`
    this.warn(
      `warning: ${verb} invalid signature for commit${what}\n  allegedly by ${signer}`.replace(
        // biome-ignore lint/suspicious/noControlCharactersInRegex: git's iscntrl
        /[\x00-\x08\x0b-\x1f\x7f]/g,
        "?",
      ),
    );
    let out = header;
    if (mode === "sign-if-invalid") {
      if (this.workingCopy.history?.objects?.compat) {
        this.die("signing commits in interoperability mode is unsupported");
      }
      // the commit is signed only in the other hash's header: verify_commit_buffer gives no
      // payload (git 2.56.1 crashes on it); refuse rather than sign an empty buffer
      if (check.payload === undefined) {
        const first = msg.slice(0, msg.includes("\n") ? msg.indexOf("\n") : msg.length);
        const name =
          first.length > 100 ? ` '${first.slice(0, 100)}...'` : first ? ` '${first}'` : "";
        const other = this.objectFormat.signatureHeader === "gpgsig" ? "gpgsig-sha256" : "gpgsig";
        this.die(`cannot sign commit${name}: its only signature is in the ${other} header`);
      }
      const signature = await this.signOrDie(
        check.payload as Uint8Array,
        this.signedCommitKeyid,
        "failed to sign commit object",
      );
      // add_header_signature: every line with its newline, after a space
      const lines = signature.split("\n");
      if (lines[lines.length - 1] === "") lines.pop();
      const ends = signature.endsWith("\n") ? "\n" : "";
      out += `${this.objectFormat.signatureHeader} ${lines.join("\n ")}${ends}`;
    }
    return `${out}\n${msg}`;
  }

  /**
   * handle_tag_signature_if_invalid: the signature ending a tag's message checked over the
   * tag before it; kept when good, else dropped, replaced, or the import ends. Gives the
   * message.
   */
  private async handleTagSignatureIfInvalid(
    header: string,
    msg: string,
    sigAt: number,
  ): Promise<string> {
    const payload = latin1Bytes(`${header}\n${msg.slice(0, sigAt)}`);
    const cwd = await this.hostWorkingDir().catch(() => undefined);
    const check = await checkSignature(this.workingCopy, payload, latin1Bytes(msg.slice(sigAt)), {
      payloadType: "tag",
      ...(cwd !== undefined ? { cwd } : {}),
    });
    this.printCheckMessages(check.messages);
    if (!check.failed) return msg;
    if (this.signedTags === "abort-if-invalid") this.die("aborting due to invalid signature");
    const stripped = msg.slice(0, sigAt);
    if (this.signedTags !== "sign-if-invalid") return stripped;
    return (
      stripped + (await this.signOrDie(payload, this.signedTagKeyid, "failed to sign tag object"))
    );
  }

  private async parseResetBranch(arg: string): Promise<void> {
    let b = this.lookupBranch(arg);
    if (b) {
      b.oid = undefined;
      b.root = { mode: S_IFDIR, id: undefined, entries: new Map() };
    } else b = this.newBranch(arg);
    await this.readNextCommand();
    if (this.line.startsWith("from ")) await this.parseObjectish(b, this.line.slice(5));
    if (b.delete && b.name.startsWith("refs/tags/")) {
      const tagName = b.name.slice(10);
      const at = this.tags.findIndex((t) => t.name === tagName);
      if (at >= 0) this.tags.splice(at, 1);
    }
    if (this.line.length > 0) this.unread = true;
  }

  // ---------------------------------------------------------------- queries

  /**
   * cat_blob_write: one answer, to `--cat-blob-fd`'s stream when set, else to the output.
   * Each part is a chunk of its own (git's single `writev` is split by a pipe anyway), so a
   * blob is never copied to join it with its header.
   */
  private async catBlobWrite(...parts: (string | Uint8Array)[]): Promise<void> {
    for (const part of parts) {
      const bytes = typeof part === "string" ? latin1Bytes(part) : part;
      const writer = this.catBlobWriter;
      await this.toFrontend(() => (writer ? writer.write(bytes) : this.write(bytes)));
    }
  }

  /** A write to the frontend; a refused one is the closed pipe ({@link FrontendGone}). */
  private async toFrontend(write: () => Promise<void>): Promise<void> {
    try {
      await write();
    } catch {
      throw new FrontendGone();
    }
  }

  private async parseGetMark(p: string): Promise<void> {
    if (!p.startsWith(":")) this.die(`not a mark: ${p}`);
    const oe = this.findMark(this.parseMarkRefEol(p));
    await this.catBlobWrite(`${oe.id}\n`);
  }

  private async parseCatBlob(p: string): Promise<void> {
    let id: ObjectId;
    if (p.startsWith(":")) id = this.findMark(this.parseMarkRefEol(p)).id;
    else {
      const parsed = this.parseMappedOidHex(p);
      if (!parsed) this.die(`invalid dataref: ${this.line}`);
      const { id: named, rest } = parsed as { id: ObjectId; rest: string };
      if (rest !== "") this.die(`garbage after SHA1: ${this.line}`);
      id = named;
    }
    const raw = await readObjectBytes(this.objects, id);
    if (!raw) {
      await this.catBlobWrite(`${id} missing\n`);
      return;
    }
    if (raw.type !== "blob") this.die(`object ${id} is a ${raw.type} but a blob was expected.`);
    await this.catBlobWrite(`${id} blob ${raw.bytes.length}\n`, raw.bytes, "\n");
  }

  private async parseLs(p: string, b: Branch | undefined): Promise<void> {
    let root: Node;
    let rest = p;
    if (p.startsWith('"')) {
      if (!b) this.die(`not in a commit: ${this.line}`);
      root = (b as Branch).root;
    } else {
      let id: ObjectId;
      if (p.startsWith(":")) {
        const { mark, rest: r } = this.parseMarkRefSpace(p);
        id = this.findMark(mark).id;
        rest = r;
      } else {
        const parsed = this.parseMappedOidHex(p);
        if (!parsed) this.die(`invalid dataref: ${this.line}`);
        ({ id, rest } = parsed as { id: ObjectId; rest: string });
        if (rest[0] !== " ") this.die(`missing space after tree-ish: ${this.line}`);
        rest = rest.slice(1);
      }
      // dereference: commits to their trees, tags to what they tag
      for (let depth = 0; depth < 64; depth++) {
        const raw = await readObjectBytes(this.objects, id);
        if (!raw) this.die(`can't load object ${id}`);
        const t = (raw as { type: string }).type;
        if (t === "tree") break;
        const text = latin1((raw as { bytes: Uint8Array }).bytes);
        if (t === "commit") id = text.slice(5, text.indexOf("\n"));
        else if (t === "tag") id = text.slice(7, text.indexOf("\n"));
        else this.die(`not a tree-ish: ${this.line}`);
      }
      root = { mode: S_IFDIR, id };
    }
    const path = this.parsePathEol(rest, "path", true);
    const leaf = await this.treeGet(root, path, true);
    const quoted = quotePathBinary(path);
    if (!leaf?.mode) {
      await this.catBlobWrite(`missing ${quoted}\n`);
      return;
    }
    if (isDir(leaf.mode)) await this.storeTree(leaf);
    const type = leaf.mode === S_IFGITLINK ? "commit" : isDir(leaf.mode) ? "tree" : "blob";
    await this.catBlobWrite(
      `${leaf.mode.toString(8).padStart(6, "0")} ${type} ${leaf.id}\t${quoted}\n`,
    );
  }

  private async parseAlias(): Promise<void> {
    await this.skipOptionalLf();
    await this.readNextCommand();
    await this.parseMark();
    const mark = this.nextMark;
    if (!mark) this.die(`expected 'mark' command, got ${this.line}`);
    if (!this.line.startsWith("to ")) this.die(`expected 'to' command, got ${this.line}`);
    const b: Branch = {
      name: "",
      oid: undefined,
      root: { mode: S_IFDIR, id: undefined },
      delete: false,
      numNotes: 0n,
    };
    await this.parseObjectish(b, this.line.slice(3));
    if (b.oid) this.insertMark(mark, { id: b.oid, type: "commit" });
  }

  // ---------------------------------------------------------------- ref updates

  private async checkpoint(): Promise<void> {
    await this.dumpBranches();
    await this.dumpTags();
    await this.dumpMarks();
  }

  private async dumpBranches(): Promise<void> {
    for (const bucket of this.branchTable) {
      for (const b of bucket ?? []) if (await this.updateBranch(b)) this.failure = true;
    }
  }

  private refName(name: string): string {
    return decodeGitPath(latin1Bytes(name));
  }

  /** update_branch: true on a failure */
  private async updateBranch(b: Branch): Promise<boolean> {
    const name = this.refName(b.name);
    // git 2.5x drops a replace ref that would name itself (2.43 wrote it)
    if (
      this.compatibility !== "2.43" &&
      name.startsWith("refs/replace/") &&
      name.slice(13) === b.oid
    ) {
      await this.refsStore.delete(name).catch(() => false);
      return false;
    }
    if (b.oid === undefined) {
      if (b.delete) await this.refsStore.delete(name).catch(() => false);
      return false;
    }
    const old = (await this.refsStore.resolve(name).catch(() => undefined))?.objectId;
    if (!this.force && old !== undefined) {
      const oldCommit = await this.peelToCommit(old);
      const newCommit = await this.peelToCommit(b.oid);
      if (!oldCommit || !newCommit) {
        const branch = this.compatibility === "2.43" ? "Branch" : "branch";
        this.warn(`error: ${branch} ${b.name} is missing commits.`);
        return true;
      }
      if (!(await this.commits.isAncestor(oldCommit, newCommit))) {
        const not = this.compatibility === "2.43" ? "Not" : "not";
        this.warn(`warning: ${not} updating ${b.name} (new tip ${b.oid} does not contain ${old})`);
        return true;
      }
    }
    // a ref transaction without REF_NO_DEREF: a symbolic ref (`commit HEAD`) moves its target
    await this.refsStore.set(await this.symrefTarget(name), b.oid, this.reflogLine("fast-import"));
    return false;
  }

  /** The ref a name ends at through symbolic refs (what a dereferencing update writes). */
  private async symrefTarget(name: string): Promise<string> {
    let current = name;
    for (let depth = 0; depth < 5; depth++) {
      const ref = await this.refsStore.get(current).catch(() => undefined);
      if (!ref || !isSymbolicRef(ref)) break;
      current = ref.target;
    }
    return current;
  }

  private async dumpTags(): Promise<void> {
    for (const t of this.tags) {
      const name = await this.symrefTarget(`refs/tags/${this.refName(t.name)}`);
      await this.refsStore.set(name, t.id, this.reflogLine("fast-import"));
    }
  }
}

/** A tree entry turned into a tombstone (tree_content_remove's del_entry). */
function killEntry(e: Node): void {
  e.mode = 0;
  e.id = undefined;
  delete e.entries;
}

function isDir(mode: number): boolean {
  return (mode & S_IFMT) === S_IFDIR;
}

function cloneNode(node: Node): Node {
  const copy: Node = { mode: node.mode, id: node.id };
  if (node.entries && node.id === undefined) {
    copy.entries = new Map([...node.entries].map(([k, v]) => [k, cloneNode(v)]));
  }
  return copy;
}

/** git 2.43's wording: most of fast-import's messages started with a capital letter. */
function capitalized243(message: string): string {
  if (
    /^(mark :|feature '|option '|corrupt mark line|object not found|cannot read|stream ends early|unknown --date-format|EOF in)/.test(
      message,
    )
  ) {
    return message;
  }
  return message.charAt(0).toUpperCase() + message.slice(1);
}

/** A JavaScript string's UTF-8 bytes as a binary string. */
function utf8Binary(text: string): string {
  return latin1(new TextEncoder().encode(text));
}

/** get_oid_hex_any: the hex digits of an id of either hash at `at` (SHA-256's tried first). */
function hexIdAt(text: string, at: number): string | undefined {
  for (const length of [64, 40]) {
    const hex = text.slice(at, at + length);
    if (hex.length === length && /^[0-9a-fA-F]+$/.test(hex)) return hex;
  }
  return undefined;
}

/** git_parse_ulong: a number (base 0) with an optional k, m or g; undefined if refused. */
function parseGitUlong(value: string): number | undefined {
  if (!value || value.includes("-")) return undefined;
  const m = /^\s*\+?(0[xX][0-9a-fA-F]+|0[0-7]*|[1-9][0-9]*)(.*)$/.exec(value);
  if (!m) return undefined;
  const unit = (m[2] as string).toLowerCase();
  const factor =
    unit === "" ? 1 : unit === "k" ? 1024 : unit === "m" ? 1 << 20 : unit === "g" ? 1 << 30 : 0;
  if (!factor) return undefined;
  const parsed = strtoulValue(m[1] as string) * factor;
  // git_parse_unsigned refuses what overflows an unsigned 64-bit value (ERANGE)
  return parsed > 2 ** 64 - 1 ? undefined : parsed;
}

/** strtoul's digits with base 0: hex after 0x, octal after 0, else decimal */
function strtoulValue(digits: string): number {
  if (/^0[xX]/.test(digits)) return Number.parseInt(digits.slice(2), 16);
  if (digits.length > 1 && digits.startsWith("0")) return Number.parseInt(digits.slice(1), 8);
  return Number(digits);
}

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function compareBinary(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hexToBinary(hex: string): string {
  let out = "";
  for (let i = 0; i < hex.length; i += 2) {
    out += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16));
  }
  return out;
}

function parseRawTree(bytes: Uint8Array, rawLength: number, into: Map<string, Node>): void {
  let at = 0;
  while (at < bytes.length) {
    const space = bytes.indexOf(32, at);
    const nul = bytes.indexOf(0, space);
    if (space < 0 || nul < 0) break;
    const mode = Number.parseInt(latin1(bytes.subarray(at, space)), 8);
    const name = latin1(bytes.subarray(space + 1, nul));
    let id = "";
    for (const b of bytes.subarray(nul + 1, nul + 1 + rawLength)) {
      id += b.toString(16).padStart(2, "0");
    }
    into.set(name, { mode: canonMode(mode), id });
    at = nul + 1 + rawLength;
  }
}

/** canon_mode */
function canonMode(mode: number): number {
  if ((mode & S_IFMT) === S_IFREG) return S_IFREG | (mode & 0o111 ? 0o755 : 0o644);
  if ((mode & S_IFMT) === S_IFLNK) return S_IFLNK;
  if ((mode & S_IFMT) === S_IFDIR) return S_IFDIR;
  return S_IFGITLINK;
}

/** validate_raw_date */
function validRawDate(text: string, strict: boolean): boolean {
  const m = /^[ \t\n\v\f\r]*[+-]?\d+ ([+-])(\d+)$/.exec(text);
  if (!m) return false;
  return !(strict && Number(m[2]) > 1400);
}

function parseDateFormat(format: string, die: (message: string) => never): FastImportDateFormat {
  if (format === "raw" || format === "raw-permissive" || format === "rfc2822" || format === "now") {
    return format;
  }
  return die(`unknown --date-format argument ${format}`);
}

/** quote_c_style of a binary-string path, quoted only when it must be. */
function quotePathBinary(path: string): string {
  let needs = false;
  let body = "";
  for (let i = 0; i < path.length; i++) {
    const c = path.charCodeAt(i);
    const esc: Record<number, string> = {
      7: "a",
      8: "b",
      9: "t",
      10: "n",
      11: "v",
      12: "f",
      13: "r",
      34: '"',
      92: "\\",
    };
    if (esc[c] !== undefined) {
      needs = true;
      body += `\\${esc[c]}`;
    } else if (c < 0x20 || c >= 0x7f) {
      needs = true;
      body += `\\${(c >> 6) & 3}${(c >> 3) & 7}${c & 7}`;
    } else body += path[i];
  }
  return needs ? `"${body}"` : path;
}

/**
 * `git verify-commit` (builtin/verify-commit.c) and `git verify-tag` (builtin/verify-tag.c,
 * tag.c's `gpg_verify_tag`): each object's signature checked through the host's verifier
 * (see {@link checkSignature}), what git prints gathered as its stdout and stderr.
 *
 * @example
 * ```typescript
 * const { exitCode, stderr } = await git.verifyCommit().addCommit("HEAD").call();
 * // stderr: "gpg: Signature made ...\ngpg: Good signature from ..."
 * const raw = await git.verifyTag().addTag("v1").setRaw(true).call();
 * // raw.stderr: "[GNUPG:] NEWSIG\n[GNUPG:] GOODSIG ..."
 * ```
 *
 * @module
 */
import type { ObjectId } from "@statewalker/vcs-core";
import { encodeGitPath } from "@statewalker/vcs-utils";

import { GitApiError, RefNotFoundError } from "../errors/index.js";
import { RefFormat, RefListingCommand, refKindOf } from "./ref-filter/index.js";
import { type SignatureCheck, verifyCommitBytes, verifyTagBytes } from "./signature-check.js";

/** What `git verify-commit` / `git verify-tag` printed and its exit status. */
export interface VerifyResult {
  /** 0 when every object had a signature good enough, else 1 */
  readonly exitCode: 0 | 1;
  /** git's stdout: with `-v`, each payload (a tag without signature: the whole tag) */
  readonly stdout: Uint8Array;
  /** git's stderr: errors, then each check's output (`--raw`: gpg's status lines) */
  readonly stderr: string;
  /** Each object named, in order, with its check when one was made */
  readonly checks: readonly { name: string; id?: ObjectId; check?: SignatureCheck }[];
}

/** One object's verification as the command's loop runs it. */
interface VerifyOutput {
  /** stdout as written to the file descriptor, in order */
  out: Uint8Array[];
  /** stdio's buffer: what `fputs`/`fwrite` wrote and stdout has not got yet */
  stdio: Uint8Array[];
  err: string[];
  checks: { name: string; id?: ObjectId; check?: SignatureCheck }[];
}

/** glibc's stdout buffer over a pipe (its st_blksize) */
const STDIO_BUFFER = 4096;

/**
 * A write through stdio (`fputs`, `fwrite`, `putchar`): held in the buffer, which reaches
 * stdout in whole buffers as it fills and the rest at exit, after any `write_in_full` made in
 * between (git writes a tag without signature that way).
 */
function writeStdio(output: VerifyOutput, bytes: Uint8Array): void {
  output.stdio.push(bytes);
  const size = output.stdio.reduce((n, b) => n + b.length, 0);
  if (size < STDIO_BUFFER) return;
  const all = concatBytes(output.stdio);
  const cut = size - (size % STDIO_BUFFER);
  output.out.push(all.subarray(0, cut));
  output.stdio = cut < size ? [all.subarray(cut)] : [];
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(chunks.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of chunks) {
    bytes.set(b, at);
    at += b.length;
  }
  return bytes;
}

const TYPE_NAMES = new Set(["commit", "tree", "blob", "tag"]);

abstract class VerifyCommandBase extends RefListingCommand<VerifyResult> {
  protected readonly names: string[] = [];
  protected verbose = false;
  protected raw = false;
  /** GPG_VERIFY_OMIT_STATUS: nothing of a check printed (verify-tag `--format`) */
  protected omitStatus = false;

  /** `-v` / `--verbose`: the object's contents on stdout. */
  setVerbose(verbose: boolean): this {
    this.checkCallable();
    this.verbose = verbose;
    return this;
  }

  /** `--raw`: gpg's status lines instead of its human-readable output. */
  setRaw(raw: boolean): this {
    this.checkCallable();
    this.raw = raw;
    return this;
  }

  /** The object's type and bytes as stored (undefined when absent). */
  protected async readObject(
    id: ObjectId,
  ): Promise<{ type: string; bytes: Uint8Array } | undefined> {
    const objects = this.workingCopy.history?.objects;
    if (!objects) return undefined;
    const obj = await objects.get(id).catch(() => undefined);
    if (!obj) return undefined;
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const c of obj.content) {
      chunks.push(c);
      size += c.length;
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) {
      bytes.set(c, at);
      at += c.length;
    }
    return { type: obj.type, bytes };
  }

  /** `repo_get_oid`: the object a name gives, undefined when it names none. */
  protected async lookup(name: string): Promise<ObjectId | undefined> {
    try {
      return await this.resolveRevision(name);
    } catch (error) {
      if (error instanceof RefNotFoundError) return undefined;
      throw error;
    }
  }

  /** gpg-interface.c's `print_signature_buffer` */
  protected print(check: SignatureCheck, output: VerifyOutput): void {
    if (this.omitStatus) return;
    if (this.verbose && check.payload) writeStdio(output, check.payload);
    const text = this.raw ? check.status : check.output;
    if (text) output.err.push(text);
  }

  protected abstract verifyOne(name: string, output: VerifyOutput): Promise<boolean>;

  async call(): Promise<VerifyResult> {
    this.checkCallable();
    this.setCallable(false);
    if (this.names.length === 0) {
      throw new GitApiError(this.usage(), { exitCode: 129 });
    }
    const output: VerifyOutput = { out: [], stdio: [], err: [], checks: [] };
    await this.prepare();
    let failed = false;
    for (const name of this.names) {
      if (!(await this.verifyOne(name, output))) failed = true;
    }
    // stdio's buffer flushed at exit
    const stdout = concatBytes([...output.out, ...output.stdio]);
    return {
      exitCode: failed ? 1 : 0,
      stdout,
      stderr: output.err.join(""),
      checks: output.checks,
    };
  }

  protected abstract usage(): string;

  /** What runs once before the objects are checked (the format verified). */
  protected async prepare(): Promise<void> {}

  /** The check's own lines (git's `error()`/`warning()` on the way), with newlines. */
  protected messages(check: SignatureCheck, output: VerifyOutput): void {
    for (const line of check.messages) output.err.push(`${line}\n`);
  }
}

/**
 * `git verify-commit [-v | --verbose] [--raw] <commit>...`: each commit's `gpgsig` checked.
 * A name that names nothing is `error: commit '<name>' not found.`, one of another type
 * `error: <name>: cannot verify a non-commit object of type <type>.`; an unsigned commit
 * fails silently. Exit 1 when any fails.
 */
export class VerifyCommitCommand extends VerifyCommandBase {
  /** A commit to verify (any revision). */
  addCommit(name: string): this {
    this.checkCallable();
    this.names.push(name);
    return this;
  }

  protected usage(): string {
    return "usage: git verify-commit [-v | --verbose] [--raw] <commit>...";
  }

  protected async verifyOne(name: string, output: VerifyOutput): Promise<boolean> {
    const id = await this.lookup(name);
    if (id === undefined) {
      output.err.push(`error: commit '${name}' not found.\n`);
      output.checks.push({ name });
      return false;
    }
    const object = await this.readObject(id);
    if (!object) {
      output.err.push(`error: ${name}: unable to read file.\n`);
      output.checks.push({ name, id });
      return false;
    }
    if (object.type !== "commit") {
      output.err.push(
        `error: ${name}: cannot verify a non-commit object of type ${object.type}.\n`,
      );
      output.checks.push({ name, id });
      return false;
    }
    const cwd = await this.hostWorkingDir();
    const check = await verifyCommitBytes(this.workingCopy, object.bytes, {
      objectFormat: this.objectFormat,
      ...(cwd !== undefined ? { cwd } : {}),
    });
    this.messages(check, output);
    this.print(check, output);
    output.checks.push({ name, id, check });
    return !check.failed;
  }
}

/**
 * `git verify-tag [-v | --verbose] [--raw] <tag>...`: each tag's appended signature
 * checked. A name that names nothing is `error: tag '<name>' not found.`, one of another
 * type `error: <name>: cannot verify a non-tag object of type <type>.`, a tag without a
 * signature `error: no signature found` (`-v` prints the tag first). Exit 1 when any fails.
 */
export class VerifyTagCommand extends VerifyCommandBase {
  private format?: string;
  private refFormat?: RefFormat;

  /** A tag to verify (any revision naming a tag object). */
  addTag(name: string): this {
    this.checkCallable();
    this.names.push(name);
    return this;
  }

  /**
   * `--format=<format>`: each tag whose signature is good printed through the ref-filter
   * format (`%(refname)` is the name as given), and nothing of the checks themselves, not
   * even with `-v` or `--raw` (git's GPG_VERIFY_OMIT_STATUS); a tag without signature still
   * goes to stdout under `-v`.
   */
  setFormat(format: string | undefined): this {
    this.checkCallable();
    this.format = format;
    return this;
  }

  /** verify_ref_format, before any tag is read. */
  protected override async prepare(): Promise<void> {
    if (this.format === undefined) return;
    this.refFormat = new RefFormat(this.format, this.formatSource());
    this.omitStatus = true;
  }

  /** pretty_print_ref: the tag as a ref named `name`, the expanded format and a newline. */
  private async prettyPrint(name: string, id: ObjectId, output: VerifyOutput): Promise<void> {
    const format = this.refFormat;
    if (!format) return;
    const line = await format.format({
      refname: name,
      objectId: id,
      flags: { symref: false, packed: false },
      kind: refKindOf(name),
    });
    for (const message of format.messages.splice(0)) output.err.push(`${message}\n`);
    writeStdio(output, encodeGitPath(`${line}\n`));
  }

  protected usage(): string {
    return "usage: git verify-tag [-v | --verbose] [--format=<format>] [--raw] <tag>...";
  }

  protected async verifyOne(name: string, output: VerifyOutput): Promise<boolean> {
    const id = await this.lookup(name);
    if (id === undefined) {
      output.err.push(`error: tag '${name}' not found.\n`);
      output.checks.push({ name });
      return false;
    }
    const object = await this.readObject(id);
    if (!object || object.type !== "tag") {
      const type = object?.type && TYPE_NAMES.has(object.type) ? object.type : "(null)";
      output.err.push(`error: ${name}: cannot verify a non-tag object of type ${type}.\n`);
      output.checks.push({ name, id });
      return false;
    }
    const cwd = await this.hostWorkingDir();
    const check = await verifyTagBytes(this.workingCopy, object.bytes, {
      ...(cwd !== undefined ? { cwd } : {}),
    });
    if (!check) {
      if (this.verbose) output.out.push(object.bytes);
      output.err.push("error: no signature found\n");
      output.checks.push({ name, id });
      return false;
    }
    this.messages(check, output);
    this.print(check, output);
    output.checks.push({ name, id, check });
    if (check.failed) return false;
    await this.prettyPrint(name, id, output);
    return true;
  }
}

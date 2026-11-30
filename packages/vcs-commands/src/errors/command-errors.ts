import { GitApiError } from "./git-api-error.js";

/**
 * Thrown when a required command argument is missing.
 */
export class MissingArgumentError extends GitApiError {
  readonly argumentName: string;

  constructor(argumentName: string, message?: string) {
    super(message ?? `Missing required argument: ${argumentName}`, { exitCode: 129 });
    this.name = "MissingArgumentError";
    this.argumentName = argumentName;
  }
}

/**
 * Thrown when a command argument has an invalid value.
 */
export class InvalidArgumentError extends GitApiError {
  readonly argumentName: string;
  readonly value: unknown;

  constructor(argumentName: string, value: unknown, message?: string) {
    super(message ?? `Invalid value for ${argumentName}: ${value}`);
    this.name = "InvalidArgumentError";
    this.argumentName = argumentName;
    this.value = value;
  }
}

/**
 * Thrown when incompatible command options are used together.
 */
export class IncompatibleOptionsError extends GitApiError {
  readonly options: string[];

  constructor(options: string[], message?: string) {
    super(message ?? `Cannot combine options: ${options.join(", ")}`);
    this.name = "IncompatibleOptionsError";
    this.options = options;
  }
}

/**
 * Thrown when git would refuse a reset (`--merge`, `--keep`, a soft or keep reset in the
 * middle of a merge) before anything is changed: git's message, and the paths it names.
 */
export class ResetRefusedError extends GitApiError {
  readonly paths: string[];

  constructor(message: string, paths: string[] = []) {
    super(message);
    this.name = "ResetRefusedError";
    this.paths = paths;
  }
}

/**
 * Thrown by `rm` when a path matched only entries outside the sparse checkout (git's
 * `advise_on_updating_sparse_paths`, exit status 1): its message is git's advice; the other
 * paths were removed all the same (`result`), unless nothing else matched.
 */
export class RmFailedError<R = unknown> extends GitApiError {
  constructor(
    message: string,
    /** The patterns that matched only entries outside the sparse checkout */
    readonly sparsePaths: readonly string[],
    /** What was removed, when the index was written all the same */
    readonly result?: R,
  ) {
    super(message, { defaultExitCode: 1 });
    this.name = "RmFailedError";
  }
}

/**
 * Thrown by `mv` when git dies (`fatal:` lines, a check failing before anything moved, or a
 * rename failing partway) or exits with status 1 after its sparse-checkout advice: the
 * message is git's stderr, `result` what was done before (when anything was).
 */
export class MvFailedError<R = unknown> extends GitApiError {
  constructor(
    message: string,
    /** What was moved and printed before the failure */
    readonly result?: R,
  ) {
    super(message, { defaultExitCode: 1 });
    this.name = "MvFailedError";
  }
}

/**
 * Thrown by `read-tree` when git refuses (`error:`/`fatal:` lines, exit status 128): an
 * option combination it dies on, or unpack-trees refusing an entry before anything changed.
 */
export class ReadTreeFailedError extends GitApiError {
  constructor(
    message: string,
    /** The paths unpack-trees refused */
    readonly paths: readonly string[] = [],
  ) {
    // read-tree returns 128 when unpack_trees fails, whatever its message
    super(message, { exitCode: 128 });
    this.name = "ReadTreeFailedError";
  }
}

/**
 * Thrown when a feature is not yet implemented.
 */
export class NotImplementedError extends GitApiError {
  readonly feature: string;

  constructor(feature: string, message?: string) {
    super(message ?? `${feature} is not yet implemented`);
    this.name = "NotImplementedError";
    this.feature = feature;
  }
}

/**
 * Thrown when a required store or service is not available.
 */
export class StoreNotAvailableError extends GitApiError {
  readonly storeName: string;

  constructor(storeName: string, message?: string) {
    super(message ?? `${storeName} is not available`);
    this.name = "StoreNotAvailableError";
    this.storeName = storeName;
  }
}

/**
 * Thrown where git dies on loading its configuration, before a command runs (an unknown
 * `core.disambiguate`): git's `error:` and `fatal:` lines as the message.
 */
export class InvalidConfigError extends GitApiError {
  /** The variable git refused */
  readonly key: string;

  constructor(key: string, message: string) {
    super(message);
    this.name = "InvalidConfigError";
    this.key = key;
  }
}

/**
 * A hook refused the operation (githooks(5)): `pre-commit`, `commit-msg`, `pre-merge-commit`,
 * `pre-rebase`, `pre-push`, `applypatch-msg`, `pre-applypatch` and the receive side's hooks
 * exit non-zero to stop it. `message` is what git prints of its own (often nothing: the hook
 * explains itself, in `output`); `output` is everything the hooks wrote, with git's hints.
 */
export class HookFailedError extends GitApiError {
  constructor(
    /** The hook that refused */
    readonly hook: string,
    /** Its exit code */
    readonly hookExitCode: number,
    message: string,
    /** What the hooks of the command wrote up to the refusal (git relays it on stderr) */
    readonly output: string,
    exitCode = 1,
  ) {
    super(message, { exitCode });
    this.name = "HookFailedError";
  }
}

/**
 * Thrown where `git describe` or `git name-rev` dies: the message is git's stderr (its
 * `fatal:` line last), {@link stdout} what it printed before.
 *
 * @example
 * ```typescript
 * try {
 *   await git.describe().setExactMatch(true).callText();
 * } catch (e) {
 *   if (e instanceof DescribeError) console.error(e.message); // fatal: no tag exactly matches '...'
 * }
 * ```
 */
export class DescribeError extends GitApiError {
  /** What git printed on stdout before it died */
  readonly stdout: string;
  /**
   * A death saying nothing describes the commit (no names, no tag can describe it, no
   * exact match, name-rev's `cannot describe`), not a failure of the command itself
   */
  readonly undescribable: boolean;

  constructor(
    message: string,
    stdout = "",
    exitCode?: number,
    options: { undescribable?: boolean } = {},
  ) {
    super(message, exitCode !== undefined ? { exitCode } : undefined);
    this.name = "DescribeError";
    this.stdout = stdout;
    this.undescribable = options.undescribable ?? false;
  }
}

/**
 * Thrown by `mktag` when git dies (exit status 128): the input fails the strict fsck check
 * (its `error: tag input does not pass fsck: ...` lines first), the tagged object is
 * missing or of another type, or the tag cannot be written. The message is git's stderr.
 */
export class MktagFailedError extends GitApiError {
  constructor(message: string) {
    super(message, { exitCode: 128 });
    this.name = "MktagFailedError";
  }
}

/**
 * Thrown by `update-index` where git dies (exit status 128), before the index is written:
 * a path it cannot add or remove (`Unable to process path <path>`), an entry it cannot mark,
 * a malformed `--index-info` line. The message is git's stderr, `output` what it printed on
 * stdout before (`--verbose`'s report).
 */
export class UpdateIndexFailedError extends GitApiError {
  constructor(
    message: string,
    /** What git printed on stdout before dying */
    readonly output = "",
  ) {
    super(message, { exitCode: 128 });
    this.name = "UpdateIndexFailedError";
  }
}

/**
 * Thrown by `checkout-index` where git dies (exit status 128): options it refuses together
 * (`--stage=all` with `--no-temp`, `--all` with paths), a badly quoted `--stdin` line, a file
 * standing where a directory must be created without `-f`. The message is git's stderr.
 */
export class CheckoutIndexFailedError extends GitApiError {
  constructor(
    message: string,
    /** What git printed on stdout before dying */
    readonly output = "",
  ) {
    super(message, { exitCode: 128 });
    this.name = "CheckoutIndexFailedError";
  }
}

/**
 * A command reading an index file git cannot read (read-cache.c do_read_index dies: `fatal:
 * <path>: index file smaller than expected`, `fatal: index file corrupt` after its `error:`
 * line): git's stderr lines as the message, exit 128.
 */
export class IndexUnreadableError extends GitApiError {
  constructor(lines: readonly string[], options?: { cause?: unknown }) {
    super(lines.join("\n"), { exitCode: 128, ...(options?.cause ? { cause: options.cause } : {}) });
    this.name = "IndexUnreadableError";
  }
}

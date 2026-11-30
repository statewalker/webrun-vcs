/**
 * git's `ext::<command>` transport (builtin/remote-ext.c): the remote is a command the host
 * runs, its stdin and stdout carrying git's pack protocol, as transport-helper's `connect`
 * takes over a helper's stdio. The command line is never handed to a shell: it is split and
 * expanded here as remote-ext does, and the host runs `argv` (`execvp` semantics) and returns
 * its stdio as a byte stream (a `MessagePort` whose other end carries it, or a `Duplex`).
 *
 * @example
 * ```ts
 * const transports = createDefaultTransports({
 *   // a Node host: spawn(argv[0], argv.slice(1), { env: { ...process.env, ...env } }),
 *   // its stdin/stdout served over one end of a MessageChannel, the other end returned
 *   extExec: ({ argv, env }) => runAsPort(argv, env),
 * });
 * // git clone "ext::ssh -p 2222 host %S repo.git" (protocol.ext.allow must allow it)
 * ```
 */

import { duplexOfStream } from "../adapters/messageport/index.js";
import type { ByteStream } from "../api/duplex.js";
import { encodePacket, TransportError } from "../protocol/index.js";
import type { GitService, GitTransportConnector } from "./connector.js";

/** What an `ext::` command line expands to for one service. */
export interface ExtInvocation {
  /** The program and its arguments, as remote-ext hands them to `execvp` */
  argv: string[];
  /**
   * The repository `%G` names: a git:// request line for it is written first (remote-ext's
   * `send_git_request`), with `vhost` (`%V`) as its `host=`
   */
  gitRequest?: { repository: string; vhost?: string };
}

/** A command the host runs for an `ext::` remote. */
export interface ExtCommand {
  /** The program (`argv[0]`, looked up in `PATH` as `execvp` does) and its arguments */
  argv: string[];
  /**
   * Variables remote-ext sets for it: `GIT_EXT_SERVICE` (`git-upload-pack`,
   * `git-receive-pack`, `git-upload-archive`) and `GIT_EXT_SERVICE_NOPREFIX` (without `git-`),
   * plus `GIT_DIR` as git's `get_helper` exports it to the helper (`.git` from a worktree's
   * top, `.` when bare, else absolute; absent outside a repository)
   */
  env: Record<string, string>;
  /**
   * The host directory to run it in, as git's remote-ext helper runs in git's working
   * directory (the worktree top, the git directory when bare); absent: the host's own (where
   * a `git clone` ran, or outside a repository)
   */
  cwd?: string;
}

/** Options of {@link createExtConnector}. */
export interface ExtConnectorOptions {
  /**
   * Runs `command` and returns its stdin/stdout as a byte stream; its stderr is the host's
   * (git's child inherits git's). A command that cannot start rejects, its error's message
   * being git's line (`error: cannot run <program>: No such file or directory`).
   */
  exec(command: ExtCommand): Promise<ByteStream>;
}

/**
 * transport-helper's warning when `--upload-pack`/`--receive-pack` (or
 * `remote.<name>.uploadpack`/`receivepack`) names a program: remote-ext has no `option`
 * capability, so the service's own name runs.
 */
export const SERVICE_PATH_WARNING =
  "warning: setting remote service path not supported by protocol";

/** The lines git adds when the helper's stream ends before the remote spoke. */
const COULD_NOT_READ =
  "fatal: Could not read from remote repository.\n\n" +
  "Please make sure you have the correct access rights\nand the repository exists.";

/**
 * Splits and expands an `ext::` command line as remote-ext's `parse_argv`/`strip_escapes`:
 * arguments end at an unescaped space (two spaces make an empty argument); `%S` is the
 * service, `%s` the service without `git-`, `% ` a space, `%%` a percent sign; an argument
 * starting with `%G` names the repository of a git:// request (not passed to the command) and
 * one starting with `%V` its virtual host. Nothing else is special (no quotes, no backslashes).
 *
 * @example
 * ```ts
 * parseExtCommand("sh -c %S% .", "git-upload-pack");
 * // { argv: ["sh", "-c", "git-upload-pack ."] }
 * parseExtCommand("fake-daemon %G/two.git %Vhost", "git-upload-pack");
 * // { argv: ["fake-daemon"], gitRequest: { repository: "/two.git", vhost: "host" } }
 * ```
 *
 * @throws TransportError git's `fatal: Bad remote-ext placeholder '%<c>'.` or
 *   `fatal: remote-ext command has incomplete placeholder`
 */
export function parseExtCommand(command: string, service: string): ExtInvocation {
  const noPrefix = service.startsWith("git-") ? service.slice(4) : service;
  const argv: string[] = [];
  let repository: string | undefined;
  let vhost: string | undefined;
  let at = 0;
  while (at < command.length) {
    // the argument's extent, and its placeholders checked (strip_escapes' first scan)
    let end = at;
    let escaped = false;
    let special: "G" | "V" | undefined;
    while (end < command.length && (escaped || command[end] !== " ")) {
      const c = command[end] as string;
      if (escaped) {
        if (c === "G" || c === "V") {
          if (end - at !== 1)
            throw new TransportError(`fatal: Bad remote-ext placeholder '%${c}'.`);
          special = c;
        } else if (c !== " " && c !== "%" && c !== "s" && c !== "S") {
          throw new TransportError(`fatal: Bad remote-ext placeholder '%${c}'.`);
        }
        escaped = false;
      } else escaped = c === "%";
      end++;
    }
    if (escaped && end === command.length) {
      throw new TransportError("fatal: remote-ext command has incomplete placeholder");
    }
    // the substitution (special arguments skip their first two bytes)
    let value = "";
    escaped = false;
    for (let i = special ? at + 2 : at; i < end; i++) {
      const c = command[i] as string;
      if (escaped) {
        if (c === " " || c === "%") value += c;
        else if (c === "s") value += noPrefix;
        else if (c === "S") value += service;
        escaped = false;
      } else if (c === "%") escaped = true;
      else value += c;
    }
    if (special === "G") repository = value;
    else if (special === "V") vhost = value;
    else argv.push(value);
    at = end < command.length ? end + 1 : end;
  }
  return {
    argv,
    ...(repository !== undefined
      ? { gitRequest: { repository, ...(vhost !== undefined ? { vhost } : {}) } }
      : {}),
  };
}

/**
 * The git:// request remote-ext writes for `%G` (`send_git_request`): one packet
 * `<service> <repository>\0`, with `host=<vhost>\0` after it for `%V`; never a protocol
 * version (an `ext::` remote speaks v0 unless the command itself asks for more).
 */
export function extGitRequest(
  service: GitService,
  request: NonNullable<ExtInvocation["gitRequest"]>,
): Uint8Array {
  const vhost = request.vhost !== undefined ? `host=${request.vhost}\0` : "";
  return encodePacket(`${service} ${request.repository}\0${vhost}`);
}

/**
 * `ext::<command>` remotes: each session runs the expanded command through `exec` (with
 * `GIT_EXT_SERVICE` and `GIT_EXT_SERVICE_NOPREFIX`), writes `%G`'s request line, and lets the
 * remote speak first. git asks the helper for the service's name, never the program
 * `--upload-pack` names (a program other than the service's name is told to
 * `request.onWarning` as {@link SERVICE_PATH_WARNING}), and sends no `GIT_PROTOCOL`, so the session is protocol v0 unless the
 * command's peer offers more. `protocol.ext.allow` (default `never`) is checked before any
 * connector is asked.
 *
 * @throws TransportError git's lines (the service-path warning first when it applies): a bad placeholder, or a command `exec` could not start
 *   (`fatal: Can't run specified command`), each followed by git's "Could not read from
 *   remote repository" (the helper dies after accepting `connect`)
 */
export function createExtConnector(options: ExtConnectorOptions): GitTransportConnector {
  return {
    name: "ext",
    schemes: ["ext"],
    async connect(request) {
      const command = request.url.address ?? "";
      const service = request.service;
      // transport-helper's process_connect_service: a program other than the service's own
      // name is asked of the helper as `option servpath`, which remote-ext does not take. git
      // warns before the helper parses or runs the command, so a failure below still starts
      // with the warning: it leads the error's lines, else it goes to `onWarning`
      const warn = request.program !== undefined && request.program !== service;
      const lead = warn ? `${SERVICE_PATH_WARNING}\n` : "";
      let invocation: ExtInvocation;
      try {
        invocation = parseExtCommand(command, service);
      } catch (error) {
        throw new TransportError(`${lead}${(error as Error).message}\n${COULD_NOT_READ}`);
      }
      const local = request.localRepository;
      const env: Record<string, string> = {
        // transport-helper's get_helper: the helper runs with GIT_DIR in git's directory
        ...(local?.gitDir !== undefined ? { GIT_DIR: local.gitDir } : {}),
        GIT_EXT_SERVICE: service,
        GIT_EXT_SERVICE_NOPREFIX: service.startsWith("git-") ? service.slice(4) : service,
      };
      let stream: ByteStream;
      try {
        stream = await options.exec({
          argv: invocation.argv,
          env,
          ...(local?.cwd !== undefined ? { cwd: local.cwd } : {}),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new TransportError(
          `${lead}${message ? `${message}\n` : ""}fatal: Can't run specified command\n${COULD_NOT_READ}`,
        );
      }
      if (warn) request.onWarning?.(SERVICE_PATH_WARNING);
      const duplex = duplexOfStream(stream);
      if (invocation.gitRequest) {
        try {
          await duplex.write(extGitRequest(service, invocation.gitRequest));
        } catch (error) {
          await duplex.close?.();
          throw error;
        }
      }
      return { kind: "native", duplex, handshake: "implicit" };
    },
  };
}

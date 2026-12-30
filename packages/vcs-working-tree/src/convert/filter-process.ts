/**
 * git's long-running filter protocol (`filter.<driver>.process`, convert.c's
 * `apply_multi_file_filter` over sub-process.c): the configured command is started once and
 * kept while a command runs, talked to in pkt-lines over its stdin and stdout through the
 * host's hook runner (`HookRunner.start`), as git talks to its child.
 *
 * The exchange, as gitattributes(5) documents it:
 *
 * ```
 * git> git-filter-client / version=2 / 0000
 * filter> git-filter-server / version=2 / 0000
 * git> capability=clean / capability=smudge / capability=delay / 0000
 * filter> capability=clean / capability=smudge / 0000
 * git> command=smudge / pathname=a.r / ref=... / treeish=... / blob=... / 0000
 * git> <content in packets of at most 65516 bytes> / 0000
 * filter> status=success / 0000
 * filter> <content> / 0000
 * filter> 0000 (or status=... / 0000)
 * ```
 *
 * When the command ends git closes the filter's stdin (and stdout) and waits for it to exit.
 */
import { encodeGitPath } from "@statewalker/vcs-utils/encoding";
import type { CheckoutMetadata } from "./filter-driver.js";
import { FilterDriverError } from "./filter-driver.js";
import type { HookProcess } from "./host-environment.js";

/** pkt-line's `LARGE_PACKET_MAX`: a packet's length field included */
const LARGE_PACKET_MAX = 65520;
/** pkt-line's `LARGE_PACKET_DATA_MAX`: the most content one packet carries */
const LARGE_PACKET_DATA_MAX = LARGE_PACKET_MAX - 4;

const CAP_CLEAN = 1;
const CAP_SMUDGE = 2;
const CAP_DELAY = 4;
/** What git asks for, in its order (convert.c's `start_multi_file_filter_fn`) */
const CAPABILITIES: readonly [string, number][] = [
  ["clean", CAP_CLEAN],
  ["smudge", CAP_SMUDGE],
  ["delay", CAP_DELAY],
];

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * git died talking to the filter (`packet_read_line`'s "the remote end hung up
 * unexpectedly", a malformed packet, an unsupported capability): the command dies with this
 * `fatal:` message.
 */
export class FilterProcessDiedError extends FilterDriverError {
  constructor(message: string) {
    super(message);
    this.name = "FilterProcessDiedError";
  }
}

/** Starts a filter process: the hook runner's interactive start, or undefined when it cannot. */
export type FilterProcessStarter = (
  command: string,
  onStderr: (chunk: Uint8Array) => void,
) => Promise<HookProcess | undefined>;

/** A packet as pkt-line's reader gives it. */
type Packet = { kind: "data"; bytes: Uint8Array } | { kind: "flush" } | { kind: "eof" };

/** Reads pkt-lines from a process's stdout as it writes them. */
class PacketReader {
  private pending = new Uint8Array(0);
  private done = false;
  private readonly iterator: AsyncIterator<Uint8Array>;

  constructor(stdout: AsyncIterable<Uint8Array>) {
    this.iterator = stdout[Symbol.asyncIterator]();
  }

  private async fill(n: number): Promise<boolean> {
    while (this.pending.length < n) {
      if (this.done) return false;
      let next: IteratorResult<Uint8Array>;
      try {
        next = await this.iterator.next();
      } catch {
        next = { done: true, value: undefined };
      }
      if (next.done) {
        this.done = true;
        return false;
      }
      const joined = new Uint8Array(this.pending.length + next.value.length);
      joined.set(this.pending);
      joined.set(next.value, this.pending.length);
      this.pending = joined;
    }
    return true;
  }

  /**
   * pkt-line's `packet_read` with `PACKET_READ_GENTLE_ON_EOF`: a data packet, a flush (or a
   * delimiter), or the end of the stream (a stream ending inside a packet included); a
   * malformed length is git's death.
   */
  async read(): Promise<Packet> {
    if (!(await this.fill(4))) return { kind: "eof" };
    const head = decoder.decode(this.pending.subarray(0, 4));
    if (!/^[0-9a-fA-F]{4}$/.test(head)) {
      throw new FilterProcessDiedError(`protocol error: bad line length character: ${head}`);
    }
    const len = Number.parseInt(head, 16);
    if (len === 0 || len === 1 || len === 2) {
      this.pending = this.pending.subarray(4);
      return { kind: "flush" };
    }
    if (len < 4 || len > LARGE_PACKET_MAX) {
      throw new FilterProcessDiedError(`protocol error: bad line length ${len}`);
    }
    if (!(await this.fill(len))) return { kind: "eof" };
    const bytes = this.pending.slice(4, len);
    this.pending = this.pending.subarray(len);
    return { kind: "data", bytes };
  }

  /** `packet_read_line_gently`: a line without its newline, null at a flush, "eof" at the end. */
  async readLineGently(): Promise<string | null | "eof"> {
    const packet = await this.read();
    if (packet.kind === "eof") return "eof";
    if (packet.kind === "flush") return null;
    let { bytes } = packet;
    if (bytes.length > 0 && bytes[bytes.length - 1] === 0x0a) bytes = bytes.subarray(0, -1);
    return decoder.decode(bytes);
  }

  /** `packet_read_line`: as {@link readLineGently}, dying at the end of the stream. */
  async readLine(): Promise<string | null> {
    const line = await this.readLineGently();
    if (line === "eof") throw new FilterProcessDiedError("the remote end hung up unexpectedly");
    return line;
  }
}

/** One pkt-line holding `text`. */
function packet(text: string | Uint8Array): Uint8Array {
  const bytes = typeof text === "string" ? encoder.encode(text) : text;
  const out = new Uint8Array(bytes.length + 4);
  out.set(encoder.encode((bytes.length + 4).toString(16).padStart(4, "0")));
  out.set(bytes, 4);
  return out;
}

const FLUSH = encoder.encode("0000");

/** A filter process started for one command (git's `struct cmd2process`). */
interface FilterProcess {
  command: string;
  process: HookProcess;
  reader: PacketReader;
  capabilities: number;
  /** The process's stderr not yet handed on: an unfinished line */
  stderr: string;
  /** Decodes its stderr across chunks (a character split between two stays whole) */
  stderrDecoder: TextDecoder;
  /** Where its stderr lines go */
  warn: (line: string) => void;
}

/** What one file's filtering is told. */
export interface FilterProcessRequest {
  command: string;
  direction: "clean" | "smudge";
  /** The path as git names it to the filter (`pathname=`) */
  path: string;
  content: Uint8Array;
  metadata?: CheckoutMetadata;
  /** Receives git's error lines and the filter's stderr, line by line */
  warn: (line: string) => void;
}

/**
 * The long-running filter processes of a content filter, started on first use and kept
 * while held ({@link hold}): git's `subprocess_map`, alive for its process's lifetime.
 */
export class FilterProcessPool {
  private readonly processes = new Map<string, FilterProcess>();
  /** The last file given to each command: one at a time, as git's single thread talks to it */
  private readonly turns = new Map<string, Promise<unknown>>();
  private holds = 0;

  /** @param starter What starts a process now (none: a process cannot start) */
  constructor(private readonly starter: () => FilterProcessStarter | undefined) {}

  /**
   * Keeps the processes started from now on running until the returned function is called
   * (once per hold); when the last hold goes, each is shut down as git does at its exit:
   * stdin and stdout closed, then its exit awaited.
   */
  hold(): () => Promise<void> {
    this.holds++;
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      if (--this.holds === 0) await this.stopAll();
    };
  }

  /** Whether a hold is in place. */
  get held(): boolean {
    return this.holds > 0;
  }

  /** Shuts every process down (sub-process.c's `subprocess_exit_handler`). */
  async stopAll(): Promise<void> {
    await Promise.all(this.turns.values());
    const all = [...this.processes.values()];
    this.processes.clear();
    for (const entry of all) {
      await entry.process.closeStdin().catch(() => {});
      entry.process.closeStdout();
      await this.finish(entry);
    }
  }

  /**
   * Waits for the process to exit (run-command.c's `finish_command`), handing on what is
   * left of its stderr, then `wait_or_whine`'s line for a process a signal killed (but
   * SIGINT, SIGQUIT and SIGPIPE): the exit code 128 plus the signal, as runners report it.
   */
  private async finish(entry: FilterProcess, before: readonly string[] = []): Promise<void> {
    const outcome = await entry.process.wait().catch(() => undefined);
    entry.stderr += entry.stderrDecoder.decode();
    if (entry.stderr) {
      entry.warn(entry.stderr);
      entry.stderr = "";
    }
    // git's own lines, printed once what the process wrote before it died is out
    for (const line of before) entry.warn(line);
    const signal = outcome ? outcome.exitCode - 128 : 0;
    if (signal > 0 && signal < 64 && signal !== 2 && signal !== 3 && signal !== 13) {
      entry.warn(`error: ${entry.command} died of signal ${signal}`);
    }
  }

  /**
   * sub-process.c's `subprocess_stop`: the process killed and waited for, then forgotten;
   * `before` are the lines git printed just before stopping it.
   */
  private async stop(entry: FilterProcess, before: readonly string[] = []): Promise<void> {
    if (this.processes.get(entry.command) === entry) this.processes.delete(entry.command);
    if (entry.process.kill) entry.process.kill();
    else {
      await entry.process.closeStdin().catch(() => {});
      entry.process.closeStdout();
    }
    await this.finish(entry, before);
  }

  /**
   * Filters one file through the process of `request.command` (started if needed): the
   * filter's content, or undefined when the filter did not filter it (it could not start,
   * lacks the capability, answered `error` or `abort`, or failed; git's `return 0`).
   *
   * @throws FilterProcessDiedError where git dies talking to the filter
   */
  async apply(request: FilterProcessRequest): Promise<Uint8Array | undefined> {
    const { command } = request;
    // the process is looked up at the file's turn: the file before may have started or lost it
    const run = (this.turns.get(command) ?? Promise.resolve()).then(async () => {
      const entry = this.processes.get(command) ?? (await this.startProcess(command, request.warn));
      return entry && this.exchange(entry, request);
    });
    const turn: Promise<unknown> = run
      .catch(() => {})
      .finally(() => {
        if (this.turns.get(command) === turn) this.turns.delete(command);
      });
    this.turns.set(command, turn);
    return run;
  }

  /** sub-process.c's `subprocess_start` and convert.c's handshake. */
  private async startProcess(
    command: string,
    warn: (line: string) => void,
  ): Promise<FilterProcess | undefined> {
    const starter = this.starter();
    let process: HookProcess | undefined;
    const holder: { entry?: FilterProcess } = {};
    const onStderr = (chunk: Uint8Array) => {
      const entry = holder.entry;
      if (!entry) return;
      entry.stderr += entry.stderrDecoder.decode(chunk, { stream: true });
      const lines = entry.stderr.split("\n");
      entry.stderr = lines.pop() ?? "";
      for (const line of lines) entry.warn(line);
    };
    try {
      process = starter ? await starter(command, onStderr) : undefined;
    } catch {
      process = undefined;
    }
    if (!process) {
      warn(`error: cannot fork to run subprocess '${command}'`);
      return undefined;
    }
    const entry: FilterProcess = {
      command,
      process,
      reader: new PacketReader(process.stdout),
      capabilities: 0,
      stderr: "",
      stderrDecoder: new TextDecoder(),
      warn,
    };
    holder.entry = entry;
    let failure: string | undefined;
    try {
      failure = await this.handshake(entry);
    } catch (error) {
      // git died: the process is shut down with the others at the end (its exit handler)
      this.processes.set(command, entry);
      throw error;
    }
    if (failure !== undefined) {
      await this.stop(entry, [
        `error: ${failure}`,
        `error: initialization for subprocess '${command}' failed`,
      ]);
      return undefined;
    }
    this.processes.set(command, entry);
    return entry;
  }

  private async write(entry: FilterProcess, data: Uint8Array): Promise<boolean> {
    try {
      await entry.process.write(data);
      return true;
    } catch {
      return false;
    }
  }

  /** sub-process.c's `handshake_version` and `handshake_capabilities`: an error, if any. */
  private async handshake(entry: FilterProcess): Promise<string | undefined> {
    const { reader } = entry;
    if (!(await this.write(entry, packet("git-filter-client\n")))) {
      return "Could not write client identification";
    }
    if (!(await this.write(entry, packet("version=2\n")))) {
      return "Could not write requested version";
    }
    if (!(await this.write(entry, FLUSH))) return "Could not write flush packet";

    let line = await reader.readLine();
    if (line === null || !line.startsWith("git-filter") || line.slice(10) !== "-server") {
      return `Unexpected line '${line ?? "<flush packet>"}', expected git-filter-server`;
    }
    line = await reader.readLine();
    const version = line?.startsWith("version=") ? strtolI(line.slice(8)) : undefined;
    if (line === null || version === undefined) {
      return `Unexpected line '${line ?? "<flush packet>"}', expected version`;
    }
    line = await reader.readLine();
    if (line !== null) return `Unexpected line '${line}', expected flush`;
    if (version !== 2) return `Version ${version} not supported`;

    for (const [name] of CAPABILITIES) {
      if (!(await this.write(entry, packet(`capability=${name}\n`)))) {
        return "Could not write requested capability";
      }
    }
    if (!(await this.write(entry, FLUSH))) return "Could not write flush packet";
    for (;;) {
      const capability = await reader.readLine();
      if (capability === null) break;
      if (!capability.startsWith("capability=")) continue;
      const name = capability.slice("capability=".length);
      const known = CAPABILITIES.find(([n]) => n === name);
      if (!known) {
        throw new FilterProcessDiedError(
          `subprocess '${entry.command}' requested unsupported capability '${name}'`,
        );
      }
      entry.capabilities |= known[1];
    }
    return undefined;
  }

  /** convert.c's `apply_multi_file_filter` once the process runs. */
  private async exchange(
    entry: FilterProcess,
    request: FilterProcessRequest,
  ): Promise<Uint8Array | undefined> {
    const wanted = request.direction === "clean" ? CAP_CLEAN : CAP_SMUDGE;
    // a process stopped meanwhile (a failure of the file before) is started again
    if (this.processes.get(entry.command) !== entry) {
      const fresh = await this.startProcess(entry.command, request.warn);
      if (!fresh) return undefined;
      return this.exchange(fresh, request);
    }
    entry.warn = request.warn;
    if (!(entry.capabilities & wanted)) return undefined;

    const status = { value: "" };
    const filtered = await this.transfer(entry, request, status);
    if (filtered === "path-too-long") {
      request.warn("error: path name too long for external filter");
      await this.failed(entry, status.value, wanted);
      return undefined;
    }
    if (filtered === undefined) {
      await this.failed(entry, status.value, wanted);
      return undefined;
    }
    return filtered;
  }

  /** The request written and the answer read; undefined when either failed. */
  private async transfer(
    entry: FilterProcess,
    request: FilterProcessRequest,
    status: { value: string },
  ): Promise<Uint8Array | undefined | "path-too-long"> {
    const { reader } = entry;
    if (!(await this.write(entry, packet(`command=${request.direction}\n`)))) return undefined;
    const path = encodeGitPath(request.path);
    if (path.length > LARGE_PACKET_DATA_MAX - "pathname=\n".length) return "path-too-long";
    const pathLine = new Uint8Array(path.length + 10);
    pathLine.set(encoder.encode("pathname="));
    pathLine.set(path, 9);
    pathLine[pathLine.length - 1] = 0x0a;
    if (!(await this.write(entry, packet(pathLine)))) return undefined;
    const meta = request.metadata;
    if (meta?.ref && !(await this.write(entry, packet(`ref=${meta.ref}\n`)))) return undefined;
    if (meta?.treeish && !isNullId(meta.treeish)) {
      if (!(await this.write(entry, packet(`treeish=${meta.treeish}\n`)))) return undefined;
    }
    if (meta?.blob && !isNullId(meta.blob)) {
      if (!(await this.write(entry, packet(`blob=${meta.blob}\n`)))) return undefined;
    }
    if (!(await this.write(entry, FLUSH))) return undefined;
    const { content } = request;
    for (let at = 0; at < content.length; at += LARGE_PACKET_DATA_MAX) {
      const chunk = content.subarray(at, Math.min(content.length, at + LARGE_PACKET_DATA_MAX));
      if (!(await this.write(entry, packet(chunk)))) return undefined;
    }
    if (!(await this.write(entry, FLUSH))) return undefined;

    if (!(await readStatus(reader, status))) return undefined;
    if (status.value !== "success") return undefined;
    // read_packetized_to_strbuf: the content up to a flush
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const p = await reader.read();
      if (p.kind === "eof") return undefined;
      if (p.kind === "flush") break;
      chunks.push(p.bytes);
      size += p.bytes.length;
    }
    // a second status list: an empty one keeps "success"
    if (!(await readStatus(reader, status))) return undefined;
    if (status.value !== "success") return undefined;
    const out = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  }

  /** convert.c's `handle_filter_error`. */
  private async failed(entry: FilterProcess, status: string, wanted: number): Promise<void> {
    if (status === "error") return;
    if (status === "abort") {
      // a permanent problem: nothing more is filtered in that direction by this process
      entry.capabilities &= ~wanted;
      return;
    }
    // something went wrong with the protocol: the process is stopped, started anew if
    // another file needs it
    await this.stop(entry, [`error: external filter '${entry.command}' failed`]);
  }
}

/**
 * sub-process.c's `subprocess_read_status`: the lines up to a flush, the last `status=`
 * winning; false at the end of the stream.
 */
async function readStatus(reader: PacketReader, status: { value: string }): Promise<boolean> {
  for (;;) {
    const line = await reader.readLineGently();
    if (line === "eof") return false;
    if (line === null) return true;
    const eq = line.indexOf("=");
    if (eq > 0 && line.slice(0, eq) === "status") status.value = line.slice(eq + 1);
  }
}

/** git's `strtol_i` in base 10: the whole text a number that fits an int. */
function strtolI(text: string): number | undefined {
  if (!/^\s*[-+]?\d+$/.test(text)) return undefined;
  const value = Number.parseInt(text, 10);
  return value >= -2147483648 && value <= 2147483647 ? value : undefined;
}

const isNullId = (id: string) => /^0+$/.test(id);

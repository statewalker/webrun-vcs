/**
 * git's `demultiplex_sideband` (sideband.c): what a git client writes to its stderr for the
 * side-band packets it reads. Band 1 is the payload (the caller's), band 2 the server's
 * messages, written line by line as `remote: <line>` with git's clear-to-end-of-line suffix
 * (eight spaces when stderr is no terminal, which is always the case here), a line split
 * across packets held until its end; band 3 the server's error, written as `remote: <message>`;
 * a flush ends the stream and writes out a line still held, with a newline.
 *
 * git 2.5x masks control characters in the messages (`strbuf_add_sanitized`: `^G` for BEL,
 * `^?` for DEL, ANSI color sequences kept by default, `sideband.allowControlCharacters`
 * changing what is kept); git 2.43 writes them as they come. A NUL ends a band-2 packet's
 * text, as git reads it as a C string, and ends a sanitized band-3 message.
 *
 * @example
 * ```ts
 * const relay = new SidebandRelay("fetch-pack");
 * relay.demultiplex({ type: "data", data: packetPayload }); // "progress"
 * relay.demultiplex({ type: "flush" }); // "flush"
 * stderr.write(relay.take());
 * ```
 */

/** Which git's relay to follow: 2.43 writes control characters raw, 2.5x masks them. */
export type SidebandRelayCompatibility = "2.43" | "2.56";

/** Options of {@link SidebandRelay}. */
export interface SidebandRelayOptions {
  /** git's version to follow (default 2.56) */
  compatibility?: SidebandRelayCompatibility;
  /**
   * `sideband.allowControlCharacters` (git 2.5x): a boolean, or git's comma-separated
   * `color`, `cursor`, `erase`, `true`, `false`; unset keeps ANSI color sequences only
   */
  allowControlCharacters?: string | boolean;
}

/** A packet as read: data (with its band byte first), or one of the special packets. */
export type SidebandPacket =
  | { type: "data"; data: Uint8Array }
  | { type: "flush" | "delim" | "response-end" }
  /** the end of the stream (git's `PACKET_READ_EOF`) */
  | undefined;

/**
 * What a packet was (git's `enum sideband_type`, plus band 2): `primary` is band 1, whose
 * payload is {@link SidebandRelay.payload}; `progress` band 2; `flush` the end of the stream;
 * `remote-error` band 3; `protocol-error` a packet git refuses (a bad band, no band, the end of
 * the stream inside it).
 */
export type SidebandKind = "primary" | "progress" | "flush" | "remote-error" | "protocol-error";

const DISPLAY_PREFIX = "remote: ";
/** git's suffix when stderr is no terminal */
const DUMB_SUFFIX = "        ";

const ALLOW_NONE = 0;
const ALLOW_COLOR = 1 << 0;
const ALLOW_CURSOR = 1 << 1;
const ALLOW_ERASE = 1 << 2;
const ALLOW_ALL = 1 << 3;

const latin1 = (text: string): number[] => Array.from(text, (c) => c.charCodeAt(0));

/** git's `git_parse_maybe_bool` of a `sideband.allowControlCharacters` value: 1, 0 or -1. */
function maybeBool(value: string): number {
  const lower = value.toLowerCase();
  if (value === "" || lower === "false" || lower === "no" || lower === "off") return 0;
  if (lower === "true" || lower === "yes" || lower === "on") return 1;
  // git_parse_int: a number with an optional k/m/g unit
  const n = /^[+-]?(\d+)[kmg]?$/i.exec(value);
  if (n) return Number(n[1]) !== 0 ? 1 : 0;
  return -1;
}

/**
 * git's `sideband_allow_control_characters_config`: the bits a value allows, and the warnings
 * git gives for words it does not know.
 */
export function parseAllowControlCharacters(value: string | boolean | undefined): {
  allowed: number;
  warnings: string[];
} {
  if (value === undefined) return { allowed: ALLOW_COLOR, warnings: [] };
  if (typeof value === "boolean") return { allowed: value ? ALLOW_ALL : ALLOW_NONE, warnings: [] };
  const b = maybeBool(value);
  if (b === 0) return { allowed: ALLOW_NONE, warnings: [] };
  if (b === 1) return { allowed: ALLOW_ALL, warnings: [] };
  let allowed = ALLOW_NONE;
  const warnings: string[] = [];
  let rest = value;
  const word = (prefix: string): boolean => {
    if (!rest.startsWith(prefix)) return false;
    const after = rest.slice(prefix.length);
    if (after !== "" && after[0] !== ",") return false;
    rest = after.slice(after === "" ? 0 : 1);
    return true;
  };
  while (rest !== "") {
    if (word("color")) allowed |= ALLOW_COLOR;
    else if (word("cursor")) allowed |= ALLOW_CURSOR;
    else if (word("erase")) allowed |= ALLOW_ERASE;
    else if (word("true")) allowed = ALLOW_ALL;
    else if (word("false")) allowed = ALLOW_NONE;
    else {
      // git warns and loops on the same text forever; one warning ends it here
      warnings.push(`warning: unrecognized value for 'sideband.allowcontrolcharacters': '${rest}'`);
      break;
    }
  }
  return { allowed, warnings };
}

/** Relays side-band packets as a git client writes them to stderr (see the module). */
export class SidebandRelay {
  private readonly me: string;
  private readonly sanitize: boolean;
  private readonly allowed: number;
  /** git's `scratch`: a line held across packets */
  private scratch: number[] = [];
  private written: number[] = [];
  private primary: Uint8Array = new Uint8Array(0);

  /** `me` names the client in git's protocol errors (`fetch-pack`, `archive`, `send-pack`). */
  constructor(me: string, options: SidebandRelayOptions = {}) {
    this.me = me;
    this.sanitize = (options.compatibility ?? "2.56") !== "2.43";
    this.allowed = parseAllowControlCharacters(options.allowControlCharacters).allowed;
  }

  /** The band-1 payload of the last packet {@link demultiplex} called `primary`. */
  get payload(): Uint8Array {
    return this.primary;
  }

  /** Whether a line is held (git's non-empty `scratch`). */
  get holding(): boolean {
    return this.scratch.length > 0;
  }

  /** What was written to stderr since the last call, as bytes. */
  take(): Uint8Array {
    const out = Uint8Array.from(this.written);
    this.written = [];
    return out;
  }

  /** {@link take} as text: bytes that are no UTF-8 replaced. */
  takeText(): string {
    return new TextDecoder().decode(this.take());
  }

  /** git's `demultiplex_sideband` with `die_on_error` off: what the packet was. */
  demultiplex(packet: SidebandPacket): SidebandKind {
    if (packet === undefined) {
      this.addText(
        `${this.scratch.length ? "\n" : ""}${this.me}: unexpected disconnect while reading sideband packet`,
      );
      return this.cleanup("protocol-error");
    }
    if (packet.type !== "data") return this.cleanup("flush");
    const data = packet.data;
    if (data.length === 0) {
      this.addText(
        `${this.scratch.length ? "\n" : ""}${this.me}: protocol error: missing sideband designator`,
      );
      return this.cleanup("protocol-error");
    }
    const band = data[0] as number;
    // git reads the rest as a C string: a NUL ends it
    let end = data.indexOf(0, 1);
    if (end < 0) end = data.length;
    const text = data.subarray(1, end);
    switch (band) {
      case 1:
        this.primary = data.subarray(1);
        return "primary";
      case 2:
        this.progress(text);
        return "progress";
      case 3: {
        // the whole payload: only the sanitizing path stops at a NUL (band 2 is a C string)
        const message = data.subarray(1);
        this.addText(`${this.scratch.length ? "\n" : ""}${DISPLAY_PREFIX}`);
        this.colorize(message, 0, message.length);
        return this.cleanup("remote-error");
      }
      default:
        this.addText(
          `${this.scratch.length ? "\n" : ""}${this.me}: protocol error: bad band #${band}`,
        );
        return this.cleanup("protocol-error");
    }
  }

  /** Band 2: each line ended by CR or LF written with its prefix and suffix. */
  private progress(b: Uint8Array): void {
    let at = 0;
    for (;;) {
      let brk = -1;
      for (let i = at; i < b.length; i++) {
        if (b[i] === 0x0a || b[i] === 0x0d) {
          brk = i;
          break;
        }
      }
      if (brk < 0) break;
      const linelen = brk - at;
      // a line begun in an earlier packet ends here: clear what it left on the screen
      if (this.scratch.length && !linelen) this.addText(DUMB_SUFFIX);
      if (!this.scratch.length) this.addText(DISPLAY_PREFIX);
      // no suffix for a line break alone (the end of a progress line)
      if (linelen > 0) {
        this.colorize(b, at, brk);
        this.addText(DUMB_SUFFIX);
      }
      this.scratch.push(b[brk] as number);
      this.write();
      at = brk + 1;
    }
    if (at < b.length) {
      if (!this.scratch.length) this.addText(DISPLAY_PREFIX);
      this.colorize(b, at, b.length);
    }
  }

  /** git's `maybe_colorize_sideband` without colors (stderr is no terminal). */
  private colorize(src: Uint8Array, from: number, to: number): void {
    if (!this.sanitize || this.allowed & ALLOW_ALL) {
      for (let i = from; i < to; i++) this.scratch.push(src[i] as number);
      return;
    }
    // strbuf_add_sanitized
    for (let i = from; i < to && src[i] !== 0; i++) {
      const c = src[i] as number;
      if (!(c < 0x20 || c === 0x7f) || c === 0x09 || c === 0x0a) {
        this.scratch.push(c);
        continue;
      }
      const skip = this.allowed !== ALLOW_NONE ? this.ansiSequence(src, i, to) : 0;
      if (skip) {
        i += skip;
        continue;
      }
      this.scratch.push(0x5e, c === 0x7f ? 0x3f : 0x40 + c);
    }
  }

  /** git's `handle_ansi_sequence`: the length less one of an allowed sequence at `i`, or 0. */
  private ansiSequence(src: Uint8Array, start: number, to: number): number {
    const n = to - start;
    if (n < 3 || src[start] !== 0x1b || src[start + 1] !== 0x5b) return 0;
    for (let i = 2; i < n; i++) {
      const c = String.fromCharCode(src[start + i] as number);
      if (
        (this.allowed & ALLOW_COLOR && c === "m") ||
        (this.allowed & ALLOW_CURSOR && "ABCDEFGHf".includes(c)) ||
        (this.allowed & ALLOW_ERASE && "JKMPX".includes(c))
      ) {
        for (let k = 0; k <= i; k++) this.scratch.push(src[start + k] as number);
        return i;
      }
      if (!/[0-9;]/.test(c)) break;
    }
    return 0;
  }

  /** git's `cleanup:` label: a held line written with a newline. */
  private cleanup(kind: SidebandKind): SidebandKind {
    if (this.scratch.length) {
      this.scratch.push(0x0a);
      this.write();
    }
    this.scratch = [];
    return kind;
  }

  private addText(text: string): void {
    for (const c of latin1(text)) this.scratch.push(c);
  }

  private write(): void {
    for (const c of this.scratch) this.written.push(c);
    this.scratch = [];
  }
}

const REMOTE_STDERR = Symbol.for("@statewalker/vcs-transport:remote-stderr");

/**
 * Records on a failure what the side-band relay had written by then (the server's `remote:`
 * lines, a band-3 `remote: <message>` last), so a caller can print it before the error as git
 * does. Only the first note counts; nothing is recorded for empty text or a non-object.
 */
export function noteRemoteStderr(error: unknown, text: string | undefined): void {
  if (!text || typeof error !== "object" || error === null) return;
  const holder = error as { [REMOTE_STDERR]?: string };
  if (holder[REMOTE_STDERR] === undefined) holder[REMOTE_STDERR] = text;
}

/**
 * What a fetch or push that threw `error` had relayed of the server's side-band messages, as
 * git writes them to stderr (`FetchResult.remoteStderr` of a run that ended in a band-3
 * error, say); undefined when there was none.
 *
 * @example
 * ```ts
 * try { await git.fetch().call(); } catch (e) { stderr.write(remoteStderrOf(e) ?? ""); throw e; }
 * ```
 */
export function remoteStderrOf(error: unknown): string | undefined {
  // the error itself, or one it wraps (`cause`): commands rethrow transport errors wrapped
  for (let e = error, depth = 0; typeof e === "object" && e !== null && depth < 8; depth++) {
    const text = (e as { [REMOTE_STDERR]?: string })[REMOTE_STDERR];
    if (text !== undefined) return text;
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

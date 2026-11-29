/**
 * git's credential helpers (credential.c): `credential.helper` programs asked for HTTP
 * credentials with the key=value text protocol, run through the host's hook runner.
 *
 * ```ts
 * // what `git -c credential.helper=store fetch` asks after a 401
 * const helper = credentialHelperOf(workingCopy);
 * await git.fetch().setCredentialHelper(helper).call();
 * ```
 *
 * A {@link GitCredential} is git's `struct credential`; {@link CredentialHelpers} runs
 * `credential_fill`, `credential_approve` and `credential_reject` over one, and
 * {@link createConfigCredentialHelper} adapts them to the transports' `HttpCredentialHelper`
 * as http.c drives its `http_auth`. Nothing runs without a hook runner.
 */

import type {
  CredentialRequest,
  Credentials,
  HttpCredentialHelper,
} from "@statewalker/vcs-transport";
import { isUrlNormalizeError, normalizeUrl, urlMatchedEntries } from "@statewalker/vcs-utils";
import { parseGitBool } from "@statewalker/vcs-utils/encoding";
import type { WorkingCopy } from "@statewalker/vcs-working-tree";
import { InvalidConfigError } from "../errors/index.js";
import { RemoteConfigStore } from "../remote-config/index.js";
import { HookSession, hookRunnerOf } from "./git-hooks.js";

/** The git version whose credential protocol is spoken (2.46 added capabilities). */
export type CredentialCompatibility = "2.43" | "2.56";

/** One of git's credential capabilities (`struct credential_capability`). */
interface CredentialCapability {
  requestInitial: boolean;
  requestHelper: boolean;
  response: boolean;
}

/** The step a credential is read or written for (`enum credential_op_type`). */
export type CredentialOp = "initial" | "helper" | "response";

/**
 * git's `struct credential`: what is known about one remote's credentials, as handed to and
 * read from the helpers.
 */
export interface GitCredential {
  protocol?: string;
  host?: string;
  path?: string;
  username?: string;
  password?: string;
  /** 2.46+: the ready credential of {@link authtype} */
  credential?: string;
  authtype?: string;
  ephemeral: boolean;
  oauthRefreshToken?: string;
  /** Seconds since the epoch; undefined is git's TIME_MAX */
  passwordExpiryUtc?: number;
  /** The `WWW-Authenticate` challenges (`wwwauth[]`) */
  wwwauth: string[];
  /** `state[]` a helper gave, sent back on the next step */
  stateHeaders: string[];
  stateHeadersToSend: string[];
  multistage: boolean;
  quit: boolean;
  approved: boolean;
  configured: boolean;
  useHttpPath: boolean;
  usernameFromProto: boolean;
  sanitizePrompt: boolean;
  protectProtocol: boolean;
  /** `credential.helper` values in config order, after resets */
  helpers: string[];
  capaAuthtype: CredentialCapability;
  capaState: CredentialCapability;
}

/** git's `CREDENTIAL_INIT`. */
export function newCredential(): GitCredential {
  return {
    ephemeral: false,
    wwwauth: [],
    stateHeaders: [],
    stateHeadersToSend: [],
    multistage: false,
    quit: false,
    approved: false,
    configured: false,
    useHttpPath: false,
    usernameFromProto: false,
    sanitizePrompt: true,
    protectProtocol: true,
    helpers: [],
    capaAuthtype: { requestInitial: false, requestHelper: false, response: false },
    capaState: { requestInitial: false, requestHelper: false, response: false },
  };
}

/** A death of git's credential code (`die()`): its `fatal:` line. */
export class CredentialError extends Error {
  constructor(message: string) {
    super(`fatal: ${message}`);
    this.name = "CredentialError";
  }
}

function setCapability(capa: CredentialCapability, op: CredentialOp): void {
  if (op === "initial") capa.requestInitial = true;
  else if (op === "helper") capa.requestHelper = true;
  else capa.response = true;
}

/** `credential_set_all_capabilities` */
export function setAllCapabilities(c: GitCredential, op: CredentialOp): void {
  setCapability(c.capaAuthtype, op);
  setCapability(c.capaState, op);
}

function hasCapability(capa: CredentialCapability, op: CredentialOp): boolean {
  if (op === "helper") return capa.requestInitial;
  if (op === "response") return capa.requestInitial && capa.requestHelper;
  return false;
}

function clearSecrets(c: GitCredential): void {
  delete c.password;
  delete c.credential;
}

/** `credential_next_state`: the `state[]` a helper gave become the ones sent next. */
export function nextState(c: GitCredential): void {
  c.stateHeadersToSend = c.stateHeaders;
  c.stateHeaders = [];
}

/** git_config_bool without a key to die for: a bad value reads as false here. */
function bool(value: string): boolean {
  return parseGitBool(value) ?? false;
}

/**
 * `credential_read`: applies the key=value lines of `text` up to an empty line (or its end)
 * to `c`. A line without `=` stops the reading with git's warning (false is returned); keys
 * git does not know are ignored. Under 2.43 the keys 2.46 added are unknown too.
 */
export function readCredential(
  c: GitCredential,
  text: string,
  op: CredentialOp,
  compatibility: CredentialCompatibility = "2.56",
  warn: (line: string) => void = () => {},
): boolean {
  const modern = compatibility !== "2.43";
  const lines = text.split("\n");
  // strbuf_getline: a final line without its newline still counts, an empty tail does not
  if (lines[lines.length - 1] === "") lines.pop();
  for (const raw of lines) {
    // strbuf_getline drops a CR before the LF
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === "") break;
    const eq = line.indexOf("=");
    if (eq < 0) {
      warn(`warning: invalid credential line: ${line}\n`);
      return false;
    }
    const key = line.slice(0, eq);
    const value = line.slice(eq + 1);
    switch (key) {
      case "username":
        c.username = value;
        c.usernameFromProto = true;
        break;
      case "password":
        c.password = value;
        break;
      case "protocol":
        c.protocol = value;
        break;
      case "host":
        c.host = value;
        break;
      case "path":
        c.path = value;
        break;
      case "wwwauth[]":
        c.wwwauth.push(value);
        break;
      case "password_expiry_utc": {
        const expiry = parseTimestamp(value);
        c.passwordExpiryUtc = expiry === 0 || expiry === undefined ? undefined : expiry;
        break;
      }
      case "oauth_refresh_token":
        c.oauthRefreshToken = value;
        break;
      case "url":
        credentialFromUrl(c, value, warn);
        break;
      case "quit":
        c.quit = bool(value);
        break;
      default:
        if (!modern) break;
        switch (key) {
          case "credential":
            c.credential = value;
            break;
          case "ephemeral":
            c.ephemeral = bool(value);
            break;
          case "state[]":
            c.stateHeaders.push(value);
            break;
          case "capability[]":
            if (value === "authtype") setCapability(c.capaAuthtype, op);
            else if (value === "state") setCapability(c.capaState, op);
            break;
          case "continue":
            c.multistage = bool(value);
            break;
          case "authtype":
            c.authtype = value;
            break;
        }
    }
  }
  return true;
}

/** parse_timestamp (strtoumax, base 10): leading digits; undefined (ERANGE) when too large. */
function parseTimestamp(value: string): number | undefined {
  const m = /^\s*\+?(\d*)/.exec(value);
  const digits = m?.[1] ?? "";
  if (digits === "") return 0;
  const n = Number(digits);
  return Number.isSafeInteger(n) ? n : undefined;
}

/**
 * `credential_write`: the lines git hands a helper (`helper`: `get`) or hands back
 * (`response`: `store`, `erase`, and `git credential`'s output).
 *
 * @throws CredentialError for a value holding a newline (or, 2.46+, a carriage return under
 *   `credential.protectProtocol`)
 */
export function writeCredential(
  c: GitCredential,
  op: CredentialOp,
  compatibility: CredentialCompatibility = "2.56",
): string {
  const modern = compatibility !== "2.43";
  let out = "";
  const item = (key: string, value: string | undefined) => {
    if (value === undefined) return;
    if (value.includes("\n"))
      throw new CredentialError(`credential value for ${key} contains newline`);
    if (modern && c.protectProtocol && value.includes("\r")) {
      throw new CredentialError(
        `credential value for ${key} contains carriage return\nIf this is intended, set \`credential.protectProtocol=false\``,
      );
    }
    out += `${key}=${value}\n`;
  };
  const authtype = modern && hasCapability(c.capaAuthtype, op);
  const state = modern && hasCapability(c.capaState, op);
  if (authtype) item("capability[]", "authtype");
  if (state) item("capability[]", "state");
  if (authtype) {
    item("authtype", c.authtype);
    item("credential", c.credential);
    if (c.ephemeral) item("ephemeral", "1");
  }
  item("protocol", c.protocol ?? "");
  item("host", c.host ?? "");
  item("path", c.path);
  item("username", c.username);
  item("password", c.password);
  item("oauth_refresh_token", c.oauthRefreshToken);
  if (c.passwordExpiryUtc !== undefined) item("password_expiry_utc", String(c.passwordExpiryUtc));
  for (const header of c.wwwauth) item("wwwauth[]", header);
  if (state) {
    if (c.multistage) item("continue", "1");
    for (const header of c.stateHeadersToSend) item("state[]", header);
  }
  return out;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** url_decode_mem: `%XX` escapes decoded (no `+`), bytes read as UTF-8. */
function urlDecode(text: string): string {
  const bytes = encoder.encode(text);
  const out: number[] = [];
  const hex = (b: number | undefined) => {
    if (b === undefined) return -1;
    if (b >= 0x30 && b <= 0x39) return b - 0x30;
    if (b >= 0x41 && b <= 0x46) return b - 0x37;
    if (b >= 0x61 && b <= 0x66) return b - 0x57;
    return -1;
  };
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] as number;
    if (b === 0x25 && bytes.length - i >= 3) {
      const hi = hex(bytes[i + 1]);
      const lo = hex(bytes[i + 2]);
      // hex2chr: a value of 0 (`%00`) is not taken either
      const val = hi < 0 || lo < 0 ? -1 : (hi << 4) | lo;
      if (val > 0) {
        out.push(val);
        i += 2;
        continue;
      }
    }
    out.push(b);
  }
  return decoder.decode(new Uint8Array(out));
}

/**
 * `credential_from_url_1`: `c` cleared, then filled from `url` (`proto://[user[:pass]@]host/path`,
 * slashes around the path trimmed). A partial URL may lack any part.
 *
 * @returns git's warning when the URL cannot be used (no scheme, a newline in a part)
 */
function credentialFromUrlGently(
  c: GitCredential,
  url: string,
  allowPartial: boolean,
): string | undefined {
  Object.assign(c, newCredential());
  // credential_clear: every field, secrets and their metadata included
  for (const key of [
    "protocol",
    "host",
    "path",
    "username",
    "password",
    "credential",
    "authtype",
    "oauthRefreshToken",
    "passwordExpiryUtc",
  ] as const) {
    delete c[key];
  }
  const protoEnd = url.indexOf("://");
  if (!allowPartial && protoEnd <= 0) return `warning: url has no scheme: ${url}\n`;
  const cp = protoEnd >= 0 ? protoEnd + 3 : 0;
  const rest = url.slice(cp);
  const atRel = rest.indexOf("@");
  const colonRel = rest.indexOf(":");
  let slashRel = rest.search(/[/?#]/);
  if (slashRel < 0) slashRel = rest.length;
  let hostRel: number;
  if (atRel < 0 || slashRel <= atRel) hostRel = 0;
  else if (colonRel < 0 || atRel <= colonRel) {
    c.username = urlDecode(rest.slice(0, atRel));
    if (c.username) c.usernameFromProto = true;
    hostRel = atRel + 1;
  } else {
    c.username = urlDecode(rest.slice(0, colonRel));
    if (c.username) c.usernameFromProto = true;
    c.password = urlDecode(rest.slice(colonRel + 1, atRel));
    hostRel = atRel + 1;
  }
  if (protoEnd > 0) c.protocol = url.slice(0, protoEnd);
  if (!allowPartial || slashRel - hostRel > 0) c.host = urlDecode(rest.slice(hostRel, slashRel));
  let p = slashRel;
  while (rest[p] === "/") p++;
  if (p < rest.length) {
    let path = urlDecode(rest.slice(p));
    let end = path.length;
    while (end > 1 && path[end - 1] === "/") end--;
    path = path.slice(0, end);
    c.path = path;
  }
  for (const key of ["username", "password", "protocol", "host", "path"] as const) {
    if (c[key]?.includes("\n"))
      return `warning: url contains a newline in its ${key} component: ${url}\n`;
  }
  return undefined;
}

/**
 * `credential_from_url`: `c` from a full URL.
 *
 * @throws CredentialError when git dies on it (`credential url cannot be parsed: <url>`),
 *   after handing its warning to `warn`
 */
export function credentialFromUrl(
  c: GitCredential,
  url: string,
  warn: (line: string) => void = () => {},
): void {
  const warning = credentialFromUrlGently(c, url, false);
  if (warning !== undefined) {
    warn(warning);
    throw new CredentialError(`credential url cannot be parsed: ${url}`);
  }
}

/**
 * The remote as git's prompt names it (`Username for '<this>': `): `credential_format`
 * (2.46+'s `credential.sanitizePrompt`, on by default) or `credential_describe`.
 */
export function describeCredential(
  c: GitCredential,
  compatibility: CredentialCompatibility = "2.56",
): string {
  if (compatibility !== "2.43" && c.sanitizePrompt) return credentialFormat(c, compatibility);
  if (c.protocol === undefined) return "";
  let out = `${c.protocol}://`;
  if (c.username) out += `${c.username}@`;
  if (c.host !== undefined) out += c.host;
  if (c.path !== undefined) out += `/${c.path}`;
  return out;
}

/** `credential_match` (without the secrets) */
function credentialMatch(want: GitCredential, have: GitCredential): boolean {
  const check = (key: "protocol" | "host" | "path" | "username") =>
    want[key] === undefined || (have[key] !== undefined && want[key] === have[key]);
  return check("protocol") && check("host") && check("path") && check("username");
}

const URL_UNSAFE_CHARS = " <>\"%{}|\\^`:?#[]@!$&'()*+,;=";

/** strbuf_add_percentencode over the UTF-8 bytes of `text`. */
function percentEncode(text: string, flags: { slash?: boolean; hostAndPort?: boolean }): string {
  let out = "";
  for (const ch of encoder.encode(text)) {
    const c = String.fromCharCode(ch);
    const encode =
      ch <= 0x1f ||
      ch >= 0x7f ||
      (c === "/" && flags.slash === true) ||
      (flags.hostAndPort
        ? !/[A-Za-z0-9]/.test(c) && !"-.:[]".includes(c)
        : URL_UNSAFE_CHARS.includes(c));
    out += encode ? `%${ch.toString(16).toUpperCase().padStart(2, "0")}` : c;
  }
  return out;
}

/** `credential_format`: the URL the configuration is matched against. */
function credentialFormat(c: GitCredential, compatibility: CredentialCompatibility): string {
  if (c.protocol === undefined) return "";
  let out = `${c.protocol}://`;
  if (c.username) out += `${percentEncode(c.username, { slash: true })}@`;
  if (c.host !== undefined) {
    out += compatibility === "2.43" ? c.host : percentEncode(c.host, { hostAndPort: true });
  }
  if (c.path !== undefined) out += `/${percentEncode(c.path, {})}`;
  return out;
}

/** The `credential.*` entries matching a URL `url_normalize` refuses (see `applyConfig`). */
function* unnormalizedMatches(
  entries: readonly CredentialConfigEntry[],
  fallbackMatch: (configUrl: string) => boolean,
): Generator<{ name: string; entry: CredentialConfigEntry }> {
  for (const entry of entries) {
    if (!entry.key.startsWith("credential.")) continue;
    const rest = entry.key.slice(11);
    const dot = rest.lastIndexOf(".");
    if (dot < 0) {
      yield { name: rest, entry };
      continue;
    }
    const configUrl = rest.slice(0, dot);
    if (!isUrlNormalizeError(normalizeUrl(configUrl, { allowGlobs: true }))) continue;
    if (fallbackMatch(configUrl)) yield { name: rest.slice(dot + 1), entry };
  }
}

/** A configuration entry as {@link CredentialHelpers} reads it: canonical key, raw value. */
export interface CredentialConfigEntry {
  key: string;
  value: string | undefined;
}

/** What a helper did (see {@link CredentialHelpersOptions.run}). */
export interface CredentialHelperRun {
  exitCode: number;
  stdout: Uint8Array;
  stderr: Uint8Array;
}

/** How {@link CredentialHelpers} reaches the configuration and the helpers. */
export interface CredentialHelpersOptions {
  /** The configuration's `credential.*` entries, in config order */
  entries(): readonly CredentialConfigEntry[];
  /**
   * Runs `command` (the helper and its operation) through the shell with `stdin`; undefined
   * when nothing can run a program (no hook runner): no helper is asked
   */
  run(command: string, stdin: string): Promise<CredentialHelperRun | undefined>;
  /** What git writes to stderr meanwhile: helpers' stderr and git's warnings, in order */
  onStderr?(text: string): void;
  /** The protocol's version (default `2.56`) */
  compatibility?: CredentialCompatibility;
  /** The clock, in milliseconds (default `Date.now`) */
  now?(): number;
}

/**
 * credential.c's helper sequence over a {@link GitCredential}: `credential_fill`,
 * `credential_approve`, `credential_reject`.
 *
 * @example
 * ```ts
 * const c = newCredential();
 * credentialFromUrl(c, "https://example.com/repo.git");
 * if (await helpers.fill(c, true)) use(c.username, c.password);
 * ```
 */
export class CredentialHelpers {
  private readonly compatibility: CredentialCompatibility;

  constructor(private readonly options: CredentialHelpersOptions) {
    this.compatibility = options.compatibility ?? "2.56";
  }

  private stderr(text: string): void {
    if (text) this.options.onStderr?.(text);
  }

  private nowSeconds(): number {
    return Math.floor((this.options.now ?? Date.now)() / 1000);
  }

  /**
   * `credential_apply_config`: the helpers, `credential.username` and `useHttpPath` of every
   * `credential.*` / `credential.<url>.*` entry matching `c`, in config order; once per
   * credential. The path is dropped for http(s) unless `useHttpPath`.
   *
   * @throws CredentialError without a host or a protocol
   * @throws InvalidConfigError for a valueless entry (`config_error_nonbool`)
   */
  applyConfig(c: GitCredential): void {
    if (c.host === undefined) {
      throw new CredentialError("refusing to work with credential missing host field");
    }
    if (c.protocol === undefined) {
      throw new CredentialError("refusing to work with credential missing protocol field");
    }
    if (c.configured) return;
    const normalized = normalizeUrl(credentialFormat(c, this.compatibility));
    const entries = this.options.entries();
    // match_partial_url: a subsection url_normalize refuses, matched as a partial credential
    const fallbackMatch = (configUrl: string): boolean => {
      const want = newCredential();
      const warning = credentialFromUrlGently(want, configUrl, true);
      if (warning !== undefined) {
        this.stderr(warning);
        this.stderr(`warning: skipping credential lookup for key: credential.${configUrl}\n`);
        return false;
      }
      return credentialMatch(want, c);
    };
    const matched = isUrlNormalizeError(normalized)
      ? // a URL git cannot normalize matches no normalized subsection (match_urls compares
        // its empty scheme), only the plain keys and the partial ones
        unnormalizedMatches(entries, fallbackMatch)
      : urlMatchedEntries(entries, "credential", normalized, undefined, {
          selectAll: true,
          fallbackMatch,
        });
    for (const { name, entry } of matched) {
      const value = entry.value;
      const key = `credential.${name}`;
      if (value === undefined) {
        throw new InvalidConfigError(key, `error: missing value for '${entry.key}'`);
      }
      if (name === "helper") {
        if (value) c.helpers.push(value);
        else c.helpers = [];
      } else if (name === "username") {
        if (!c.usernameFromProto) c.username = value;
      } else if (name === "usehttppath") c.useHttpPath = bool(value);
      else if (this.compatibility !== "2.43") {
        if (name === "sanitizeprompt") c.sanitizePrompt = bool(value);
        else if (name === "protectprotocol") c.protectProtocol = bool(value);
      }
    }
    c.configured = true;
    if (!c.useHttpPath && (c.protocol === "http" || c.protocol === "https")) delete c.path;
  }

  /** `credential_do` + `run_credential_helper` */
  private async runHelper(c: GitCredential, helper: string, operation: string): Promise<void> {
    const program = helper.startsWith("!")
      ? helper.slice(1)
      : helper.startsWith("/")
        ? helper
        : `git credential-${helper}`;
    const wantOutput = operation === "get";
    const stdin = writeCredential(c, wantOutput ? "helper" : "response", this.compatibility);
    const run = await this.options.run(`${program} ${operation}`, stdin);
    if (!run) return;
    // git reads the helper's stdout as it writes its stderr; ours come back after it exited
    this.stderr(decoder.decode(run.stderr));
    if (wantOutput) {
      readCredential(c, decoder.decode(run.stdout), "helper", this.compatibility, (line) =>
        this.stderr(line),
      );
    }
  }

  /** A username and a password, or (2.46+) a `credential`: nothing more to ask for. */
  private full(c: GitCredential): boolean {
    return (
      (c.username !== undefined && c.password !== undefined) ||
      (this.compatibility !== "2.43" && c.credential !== undefined)
    );
  }

  /**
   * `credential_fill` up to the prompt: asks the helpers in order until one completes the
   * credential (a username and a password, 2.46+ also a `credential`).
   *
   * @param allCapabilities the caller takes every capability (http.c: true; 2.46+ only)
   * @returns whether the credential is complete (false: git would prompt)
   * @throws CredentialError when a helper said `quit` (`credential helper '<h>' told us to quit`)
   */
  async fill(c: GitCredential, allCapabilities = false): Promise<boolean> {
    if (this.full(c)) return true;
    const modern = this.compatibility !== "2.43";
    if (modern) {
      nextState(c);
      c.multistage = false;
    }
    this.applyConfig(c);
    if (modern && allCapabilities) setAllCapabilities(c, "initial");
    // the list as it stands after each helper (a `url=` answer clears it, as git's loop sees)
    for (let i = 0; i < c.helpers.length; i++) {
      const helper = c.helpers[i] as string;
      await this.runHelper(c, helper, "get");
      if (c.passwordExpiryUtc !== undefined && c.passwordExpiryUtc < this.nowSeconds()) {
        if (modern) clearSecrets(c);
        else delete c.password;
        c.passwordExpiryUtc = undefined;
      }
      if (this.full(c)) {
        if (modern) c.wwwauth = [];
        return true;
      }
      if (c.quit) throw new CredentialError(`credential helper '${helper}' told us to quit`);
    }
    return false;
  }

  /** `credential_approve`: a complete, unexpired credential stored to every helper (`store`). */
  async approve(c: GitCredential): Promise<void> {
    if (c.approved) return;
    if (!this.full(c)) return;
    if (c.passwordExpiryUtc !== undefined && c.passwordExpiryUtc < this.nowSeconds()) return;
    if (this.compatibility !== "2.43") nextState(c);
    this.applyConfig(c);
    for (let i = 0; i < c.helpers.length; i++)
      await this.runHelper(c, c.helpers[i] as string, "store");
    c.approved = true;
  }

  /** `credential_reject`: the credential erased from every helper (`erase`), then forgotten. */
  async reject(c: GitCredential): Promise<void> {
    if (this.compatibility !== "2.43") nextState(c);
    this.applyConfig(c);
    for (let i = 0; i < c.helpers.length; i++)
      await this.runHelper(c, c.helpers[i] as string, "erase");
    clearSecrets(c);
    delete c.username;
    delete c.oauthRefreshToken;
    c.passwordExpiryUtc = undefined;
    c.approved = false;
  }
}

/** Options of {@link createConfigCredentialHelper}. */
export type ConfigCredentialHelperOptions = CredentialHelpersOptions;

/**
 * An `HttpCredentialHelper` speaking git's helper protocol (`credential.helper`), as http.c
 * drives its `http_auth`: a 401 starts a credential from the request's URL (its user, its
 * `WWW-Authenticate` challenges) and fills it through the helpers (every capability, 2.46+);
 * `approve` stores it, `reject` erases it, both with what the helpers said during the fill.
 */
export function createConfigCredentialHelper(
  options: ConfigCredentialHelperOptions,
): HttpCredentialHelper {
  const helpers = new CredentialHelpers(options);
  const modern = (options.compatibility ?? "2.56") !== "2.43";
  /** The credential of each base URL, as the last fill left it */
  const states = new Map<string, GitCredential>();
  const fresh = (request: CredentialRequest): GitCredential => {
    const c = newCredential();
    credentialFromUrl(c, request.url);
    if (request.username !== undefined && c.username === undefined) {
      c.username = request.username;
      if (request.username) c.usernameFromProto = true;
    }
    c.wwwauth = [...request.wwwAuthenticate];
    return c;
  };
  const withSecrets = (c: GitCredential, credentials: Credentials): GitCredential => {
    if (credentials.username !== undefined) c.username = credentials.username;
    if (credentials.password !== undefined) c.password = credentials.password;
    if (credentials.token !== undefined && c.password === undefined) {
      c.password = credentials.token;
      c.username ??= "x-access-token";
    }
    if (modern && credentials.authtype !== undefined) c.authtype = credentials.authtype;
    if (modern && credentials.credential !== undefined) c.credential = credentials.credential;
    return c;
  };
  return {
    async fill(request) {
      const c = fresh(request);
      states.set(request.url, c);
      if (!(await helpers.fill(c, true))) return undefined;
      return {
        ...(c.username !== undefined ? { username: c.username } : {}),
        ...(c.password !== undefined ? { password: c.password } : {}),
        ...(modern && c.authtype !== undefined && c.credential !== undefined
          ? { authtype: c.authtype, credential: c.credential }
          : {}),
      };
    },
    async approve(credentials, request) {
      const c = states.get(request.url) ?? withSecrets(fresh(request), credentials);
      // http.c's fwrite_wwwauth keeps the challenges of the last response only: the one that
      // succeeded carries none
      c.wwwauth = [];
      await helpers.approve(c);
    },
    async reject(credentials, request) {
      const c = states.get(request.url) ?? withSecrets(fresh(request), credentials);
      states.delete(request.url);
      // the challenges of the 401 that refused the credentials
      c.wwwauth = [...request.wwwAuthenticate];
      await helpers.reject(c);
    },
  };
}

/** Options of {@link credentialHelpersOf} and {@link credentialHelperOf}. */
export interface CredentialHelperOfOptions {
  /** The session the helpers run in (default: a new one over the working copy) */
  hooks?: HookSession;
  /** Where helpers' stderr and git's warnings go (default: the session's hook output) */
  onStderr?(text: string): void;
  /** The clock, in milliseconds (default `Date.now`) */
  now?(): number;
}

/**
 * How {@link CredentialHelpers} reach a repository: its configuration's `credential.*`
 * entries (command line included), its helpers run through the host's hook runner in the
 * worktree's top (no runner: none runs), the protocol of the runner's compatibility.
 */
export function credentialHelpersOptionsOf(
  workingCopy: WorkingCopy,
  options: CredentialHelperOfOptions = {},
): CredentialHelpersOptions {
  const hooks = options.hooks ?? new HookSession(workingCopy);
  return {
    entries: () => RemoteConfigStore.from(workingCopy).entriesWithPrefix("credential.") ?? [],
    run: (command, stdin) => hooks.runCredentialHelper(command, stdin),
    onStderr: options.onStderr ?? ((text) => hooks.append(text)),
    compatibility: hookRunnerOf(workingCopy)?.compatibility ?? "2.56",
    ...(options.now ? { now: options.now } : {}),
  };
}

/** git's credential.c over a repository (see {@link credentialHelpersOptionsOf}). */
export function credentialHelpersOf(
  workingCopy: WorkingCopy,
  options: CredentialHelperOfOptions = {},
): CredentialHelpers {
  return new CredentialHelpers(credentialHelpersOptionsOf(workingCopy, options));
}

/**
 * The credential helper git builds from a repository's configuration (`credential.helper`,
 * `credential.<url>.*`, command line included): see {@link credentialHelpersOptionsOf} and
 * {@link createConfigCredentialHelper}.
 *
 * @example
 * ```ts
 * await git.push().setCredentialHelper(credentialHelperOf(workingCopy)).call();
 * ```
 */
export function credentialHelperOf(
  workingCopy: WorkingCopy,
  options: CredentialHelperOfOptions = {},
): HttpCredentialHelper {
  return createConfigCredentialHelper(credentialHelpersOptionsOf(workingCopy, options));
}

/**
 * Whether the configuration names any credential helper (`credential.helper` or
 * `credential.<url>.helper`, empty resets included).
 */
export function configuresCredentialHelper(workingCopy: WorkingCopy): boolean {
  const entries = RemoteConfigStore.from(workingCopy).entriesWithPrefix("credential.") ?? [];
  return entries.some((e) => e.key === "credential.helper" || e.key.endsWith(".helper"));
}

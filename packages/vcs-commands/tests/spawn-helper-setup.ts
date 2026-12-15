/**
 * Runs the test files' synchronous child processes (`execFileSync`, `spawnSync`, `execSync`)
 * through a small helper process (`spawn-helper.mjs`), because forking from a vitest worker is
 * slow (statewalker/webrun-vcs#880): on Linux, Node forks to spawn, and a fork copies the page
 * tables of the whole process, about 10 ms for a worker of several hundred MB against 3 ms from
 * the helper. The native-git twins spawn git tens of thousands of times; over the slowest tenth
 * of the files, about two thirds of the time went into synchronous child processes.
 *
 * Nothing about a call changes but who forks: the helper runs it with Node's own `spawnSync`,
 * the worker's cwd and environment sent with it, and the result comes back as `spawnSync`
 * returns it; `execFileSync`/`execSync` are rebuilt on it as Node builds them (stderr inherited
 * when no `stdio` is given, the same errors). A call the helper cannot reproduce exactly (an
 * inherited stdin, file descriptors or streams in `stdio`, `uid`/`gid`, `detached`, `argv0`, a
 * non-string `cwd`, a NUL or lone surrogate in a string, an environment name holding `=`, an
 * unknown `killSignal`) runs as before, as does a call the helper refuses before starting it, and
 * so does everything once the helper has gone or when it is unavailable
 * (Windows, no `mkfifo`) or `VCS_TEST_SPAWN_HELPER=0`. Asynchronous `spawn`/`execFile` are left
 * alone. Inherited stdout/stderr are piped and written to the worker's own after the call.
 */
import childProcess, { type SpawnSyncOptions, type SpawnSyncReturns } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";

type Options = SpawnSyncOptions & Record<string, unknown>;
type Result = SpawnSyncReturns<Buffer | string>;

const original = {
  spawnSync: childProcess.spawnSync,
  execFileSync: childProcess.execFileSync,
  execSync: childProcess.execSync,
};

interface Channel {
  requests: number;
  responses: number;
  /** Which helper runs the calls */
  kind: "python" | "node";
  /** Set once the helper is gone: every later call runs as before */
  dead?: boolean;
}

const KEY = Symbol.for("vcs-commands.spawn-helper");
/** The originals, set once the helper is installed (spawn-helper.test.ts compares with them). */
export const SPAWN_HELPER_ORIGINALS = Symbol.for("vcs-commands.spawn-helper.originals");
const state = globalThis as unknown as Record<symbol, unknown>;

if (!state[KEY] && process.env.VCS_TEST_SPAWN_HELPER !== "0" && process.platform !== "win32") {
  state[KEY] = true;
  // Python's helper first (it spawns with vfork), Node's when python3 does not run.
  const choice = process.env.VCS_TEST_SPAWN_HELPER;
  const channel =
    (choice !== "node" ? await startHelper("python") : null) ??
    (choice !== "python" ? await startHelper("node") : null);
  if (channel) {
    install(channel);
    state[SPAWN_HELPER_ORIGINALS] = original;
  }
}

async function startHelper(kind: "python" | "node"): Promise<Channel | null> {
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), "spawn-helper-"));
    const requestsPath = join(dir, "requests");
    const responsesPath = join(dir, "responses");
    original.execFileSync("mkfifo", [requestsPath, responsesPath], { stdio: "ignore" });
    // Read and write: opening never blocks, and the helper sees the end of its input only when
    // this process is gone.
    const requests = openSync(requestsPath, "r+");
    const [program, script] =
      kind === "python"
        ? ["python3", ["-S", join(import.meta.dirname, "spawn-helper.py")]]
        : [process.execPath, [join(import.meta.dirname, "spawn-helper.mjs")]];
    const helper = childProcess.spawn(
      program as string,
      [...(script as string[]), requestsPath, responsesPath],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    helper.unref();
    const ready = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 10_000);
      helper.stdout?.once("data", () => {
        clearTimeout(timer);
        resolve(true);
      });
      helper.once("error", () => {
        clearTimeout(timer);
        resolve(false);
      });
      helper.once("exit", () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
    (helper.stdout as unknown as { unref?: () => void })?.unref?.();
    if (!ready) {
      helper.kill();
      return null;
    }
    // The helper opens its end for writing right after saying it is ready.
    const responses = openSync(responsesPath, "r");
    // Both ends are open: the names are no longer needed.
    rmSync(dir, { recursive: true, force: true });
    return { requests, responses, kind };
  } catch {
    if (dir) rmSync(dir, { recursive: true, force: true });
    return null;
  }
}

function readExactly(fd: number, length: number): Buffer {
  const buffer = Buffer.allocUnsafe(length);
  let at = 0;
  while (at < length) {
    const n = readSync(fd, buffer, at, length - at, null);
    if (n === 0) throw new Error("spawn helper exited");
    at += n;
  }
  return buffer;
}

function writeAll(fd: number, buffer: Buffer): void {
  let at = 0;
  while (at < buffer.length) at += writeSync(fd, buffer, at, buffer.length - at);
}

type StdioEntry = "pipe" | "ignore" | "inherit" | "overlapped" | null | undefined;

/** The stdio as three plain names, or null when the helper cannot reproduce it. */
function plainStdio(stdio: unknown): StdioEntry[] | null {
  if (stdio === undefined) return ["pipe", "pipe", "pipe"];
  if (typeof stdio === "string") {
    if (stdio !== "pipe" && stdio !== "ignore" && stdio !== "inherit") return null;
    return [stdio, stdio, stdio];
  }
  if (!Array.isArray(stdio) || stdio.length > 3) return null;
  const entries: StdioEntry[] = [];
  for (let i = 0; i < 3; i++) {
    const entry = stdio[i] ?? "pipe";
    if (entry !== "pipe" && entry !== "ignore" && entry !== "inherit") return null;
    entries.push(entry);
  }
  return entries;
}

const UNSUPPORTED = ["uid", "gid", "detached", "argv0", "serialization"];

/**
 * Strings the helper passes on byte for byte as Node does: no NUL (Node refuses it, Python
 * raises), no lone surrogate (Node encodes it as U+FFFD, Python's surrogateescape as a raw byte).
 */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const plainString = (value: unknown): boolean =>
  typeof value === "string" && !value.includes("\0") && !LONE_SURROGATE.test(value);

function plainCall(file: string, args: readonly string[], options: Options): boolean {
  if (!plainString(file) || !args.every(plainString)) return false;
  if (options.cwd !== undefined && !plainString(options.cwd)) return false;
  if (options.env !== undefined) {
    if (options.env === null || typeof options.env !== "object") return false;
    for (const [key, value] of Object.entries(options.env)) {
      if (!plainString(key) || key.includes("=") || key === "") return false;
      if (value !== undefined && typeof value !== "number" && !plainString(value)) return false;
    }
  }
  const signal = options.killSignal;
  if (
    signal !== undefined &&
    typeof signal !== "number" &&
    !(String(signal) in osConstants.signals)
  )
    return false;
  return true;
}

function install(channel: Channel): void {
  /** Node's spawnSync, through the helper; undefined when the helper cannot run it as is. */
  function remoteSpawnSync(
    file: string,
    args: readonly string[],
    options: Options,
  ): Result | undefined {
    if (channel.dead) return undefined;
    const stdio = plainStdio(options.stdio);
    if (!stdio || stdio[0] === "inherit") return undefined;
    // Node's spawnSync puts one maxBuffer on every piped stream, so the Node helper cannot leave an
    // inherited one unlimited and still kill the child when another passes the limit
    if (channel.kind === "node" && stdio.includes("inherit")) return undefined;
    if (UNSUPPORTED.some((k) => options[k] !== undefined)) return undefined;
    if (!plainCall(file, args, options)) return undefined;
    const input = options.input;
    let inputBytes: Buffer | null = null;
    if (input !== undefined && input !== null) {
      if (typeof input === "string") inputBytes = Buffer.from(input, "utf8");
      else if (ArrayBuffer.isView(input))
        inputBytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
      else return undefined;
    }
    const forwarded: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(options)) {
      if (key === "input" || key === "encoding" || key === "stdio" || key === "env") continue;
      if (value !== undefined) forwarded[key] = value;
    }
    forwarded.cwd = options.cwd ?? process.cwd();
    forwarded.env = options.env ?? process.env;
    // an inherited stream is piped here and relayed by the caller; Node puts no maxBuffer on it
    forwarded.stdio = stdio.map((s) => (s === "inherit" ? "pipe" : s));
    forwarded.inherited = stdio.map((s) => s === "inherit");
    const header = Buffer.from(
      JSON.stringify({
        file,
        args,
        options: forwarded,
        inputLength: inputBytes ? inputBytes.length : -1,
      }),
    );
    const size = Buffer.alloc(4);
    size.writeUInt32LE(header.length, 0);
    let reply: {
      pid: number;
      status: number | null;
      signal: NodeJS.Signals | null;
      error: Record<string, unknown> | null;
      output: boolean;
      stdoutLength: number;
      stderrLength: number;
      /** The helper could not even start the call (nothing ran): run it as before */
      refused?: string;
    };
    try {
      writeAll(channel.requests, size);
      writeAll(channel.requests, header);
      if (inputBytes) writeAll(channel.requests, inputBytes);
      reply = JSON.parse(
        readExactly(channel.responses, readExactly(channel.responses, 4).readUInt32LE(0)).toString(
          "utf8",
        ),
      );
    } catch (error) {
      // The helper is gone: nothing more is sent to it (a full request FIFO would block), and
      // every later call runs as before. Whether this one ran is unknown, so it fails.
      channel.dead = true;
      for (const fd of [channel.requests, channel.responses])
        try {
          closeSync(fd);
        } catch {
          // already closed
        }
      throw error;
    }
    if (reply.refused !== undefined) return undefined;
    let stdout: Buffer | null =
      reply.stdoutLength >= 0 ? readExactly(channel.responses, reply.stdoutLength) : null;
    let stderr: Buffer | null =
      reply.stderrLength >= 0 ? readExactly(channel.responses, reply.stderrLength) : null;
    if (stdio[1] === "inherit") {
      if (stdout?.length) process.stdout.write(stdout);
      stdout = null;
    }
    if (stdio[2] === "inherit") {
      if (stderr?.length) process.stderr.write(stderr);
      stderr = null;
    }
    const encoding = options.encoding;
    const decode = (b: Buffer | null) =>
      b && encoding && encoding !== "buffer" ? b.toString(encoding as BufferEncoding) : b;
    const output = reply.output ? [null, decode(stdout), decode(stderr)] : null;
    const result = {
      pid: reply.pid,
      output,
      stdout: output?.[1],
      stderr: output?.[2],
      status: reply.status,
      signal: reply.signal,
    } as unknown as Result & { error?: Error };
    if (reply.error) {
      const error = new Error(String(reply.error.message)) as Error & Record<string, unknown>;
      for (const key of ["errno", "code", "syscall", "path", "spawnargs"])
        if (reply.error[key] !== undefined) error[key] = reply.error[key];
      result.error = error;
    }
    return result;
  }

  // Node's argument shuffling: (file, options) or (file, args, options).
  const split = (args: unknown, options: unknown): [string[], Options] =>
    Array.isArray(args)
      ? [args.map(String), { ...((options as Options) ?? {}) }]
      : args === undefined || args === null
        ? [[], { ...((options as Options) ?? {}) }]
        : [[], { ...(args as Options) }];

  // Node's checkExecSyncError.
  function checkExecSyncError(ret: Result & { error?: Error }, command: string): Error | undefined {
    if (ret.error) return Object.assign(ret.error, ret);
    if (ret.status !== 0) {
      let message = `Command failed: ${command}`;
      if (ret.stderr && ret.stderr.length > 0) message += `\n${ret.stderr.toString()}`;
      return Object.assign(new Error(message), ret);
    }
    return undefined;
  }

  const spawnSync = (file: string, args?: unknown, options?: unknown) => {
    const [argv, opts] = split(args, options);
    return (
      remoteSpawnSync(file, argv, opts) ??
      (original.spawnSync as (...a: unknown[]) => Result)(file, args, options)
    );
  };

  const execFileSync = (file: string, args?: unknown, options?: unknown) => {
    const [argv, opts] = split(args, options);
    // Node's execFileSync: stderr goes to the parent's unless stdio is given.
    const inheritStderr = !opts.stdio;
    const ret = remoteSpawnSync(file, argv, opts);
    if (!ret) return (original.execFileSync as (...a: unknown[]) => unknown)(file, args, options);
    if (inheritStderr && ret.stderr) process.stderr.write(ret.stderr);
    const error = checkExecSyncError(ret, [file, ...argv].join(" "));
    if (error) throw error;
    return ret.stdout;
  };

  const execSync = (command: string, options?: unknown) => {
    const opts = { ...((options as Options) ?? {}) };
    const inheritStderr = !opts.stdio;
    // Node's normalizeExecArgs: the command through a shell.
    const shell = typeof opts.shell === "string" ? opts.shell : true;
    const ret = remoteSpawnSync(command, [], { ...opts, shell });
    if (!ret) return (original.execSync as (...a: unknown[]) => unknown)(command, options);
    if (inheritStderr && ret.stderr) process.stderr.write(ret.stderr);
    const error = checkExecSyncError(ret, command);
    if (error) throw error;
    return ret.stdout;
  };

  const target = childProcess as unknown as Record<string, unknown>;
  target.spawnSync = spawnSync;
  target.execFileSync = execFileSync;
  target.execSync = execSync;
  syncBuiltinESMExports();
}

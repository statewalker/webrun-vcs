// The spawn helper of spawn-helper-setup.ts: a small Node process that runs the synchronous
// child processes of a vitest worker (statewalker/webrun-vcs#880). On Linux, Node forks to spawn,
// and a fork copies the page tables of the whole process: from a vitest worker of several
// hundred MB a `git --version` costs about 10 ms, from this process about 3 ms. The native-git
// twins spawn git tens of thousands of times, so most of their time went into those forks.
//
// It reads requests from one FIFO and answers on another, one at a time, and runs each with
// Node's own `spawnSync`, so the child sees exactly what it would have seen from the worker
// (the worker sends its cwd and environment with every request). It exits when the worker's
// end of the request FIFO closes (the worker exited).
//
// Request:  u32 LE header length, header JSON { file, args, options, inputLength }, input bytes.
// Response: u32 LE header length, header JSON { pid, status, signal, error, output, stdoutLength,
//           stderrLength } (-1: no such stream), stdout bytes, stderr bytes.
import { spawnSync } from "node:child_process";
import { openSync, readSync, writeSync } from "node:fs";
import { constants as osConstants } from "node:os";

const [requests, responses] = process.argv.slice(2);
const input = openSync(requests, "r");
process.stdout.write("ready\n");
const output = openSync(responses, "w");

function readExactly(length) {
  const buffer = Buffer.allocUnsafe(length);
  let at = 0;
  while (at < length) {
    const n = readSync(input, buffer, at, length - at, null);
    if (n === 0) return null;
    at += n;
  }
  return buffer;
}

function writeAll(buffer) {
  let at = 0;
  while (at < buffer.length) at += writeSync(output, buffer, at, buffer.length - at);
}

for (;;) {
  const size = readExactly(4);
  if (!size) process.exit(0);
  const header = JSON.parse(readExactly(size.readUInt32LE(0)).toString("utf8"));
  const options = { ...header.options };
  if (header.inputLength >= 0) options.input = readExactly(header.inputLength) ?? Buffer.alloc(0);
  // inherited streams (piped for the caller to relay) have no maxBuffer in Node: run without the
  // limit and apply it to the other streams afterwards (no kill there, unlike Node)
  const inherited = options.inherited ?? [];
  delete options.inherited;
  const limit = options.maxBuffer === undefined ? 1024 * 1024 : (options.maxBuffer ?? Infinity);
  const relaxed = inherited.some(Boolean);
  if (relaxed) options.maxBuffer = Infinity;
  let run;
  try {
    run = spawnSync(header.file, header.args, options);
    if (relaxed && !run.error) {
      const over = [run.stdout, run.stderr].some(
        (s, i) => s && !inherited[i + 1] && s.length > limit,
      );
      if (over) {
        const path = options.shell
          ? typeof options.shell === "string"
            ? options.shell
            : "/bin/sh"
          : header.file;
        run.error = Object.assign(new Error(`spawnSync ${path} ENOBUFS`), {
          code: "ENOBUFS",
          errno: -osConstants.errno.ENOBUFS,
          syscall: `spawnSync ${path}`,
          path,
          spawnargs: run.error?.spawnargs ?? header.args,
        });
      }
    }
  } catch (e) {
    // Node refused the arguments before starting anything: the worker runs the call itself
    const reply = Buffer.from(
      JSON.stringify({ refused: String(e), output: false, stdoutLength: -1, stderrLength: -1 }),
    );
    const length = Buffer.alloc(4);
    length.writeUInt32LE(reply.length, 0);
    writeAll(length);
    writeAll(reply);
    continue;
  }
  const stdout = run.stdout ?? null;
  const stderr = run.stderr ?? null;
  const error = run.error
    ? {
        message: run.error.message,
        code: run.error.code,
        errno: run.error.errno,
        syscall: run.error.syscall,
        path: run.error.path,
        spawnargs: run.error.spawnargs,
      }
    : null;
  const reply = Buffer.from(
    JSON.stringify({
      pid: run.pid,
      status: run.status,
      signal: run.signal,
      error,
      output: Boolean(run.output),
      stdoutLength: stdout ? stdout.length : -1,
      stderrLength: stderr ? stderr.length : -1,
    }),
  );
  const length = Buffer.alloc(4);
  length.writeUInt32LE(reply.length, 0);
  writeAll(length);
  writeAll(reply);
  if (stdout) writeAll(stdout);
  if (stderr) writeAll(stderr);
}

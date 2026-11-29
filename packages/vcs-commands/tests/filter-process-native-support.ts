/**
 * What the long-running filter (`filter.<driver>.process`) twins share: git's
 * `test-tool rot13-filter` (t/helper/test-rot13-filter.c) as a Node script, run by native git
 * and by ours alike, and t0021's log comparisons (`test_cmp_count`,
 * `test_cmp_exclude_clean`). Delayed checkout (`--always-delay`, the delay table,
 * `list_available_blobs`) is left out, as ours does not delay checkouts yet.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";

/** The Node source of `test-tool rot13-filter --log=<path> <capabilities>`. */
export const ROT13_FILTER_TOOL = String.raw`
const fs = require("node:fs");
const args = process.argv.slice(2);
let logPath;
const caps = [];
for (const a of args) {
  if (a.startsWith("--log=")) logPath = a.slice(6);
  else caps.push(a);
}
if (!logPath || caps.length === 0) {
  process.stderr.write("usage: test-tool rot13-filter --log=<path> <capabilities>\n");
  process.exit(129);
}
const hasClean = caps.includes("clean");
const hasSmudge = caps.includes("smudge");
// the log is written as it goes (git's FILE is flushed at exit, which every path here reaches)
const log = (text) => fs.appendFileSync(logPath, text);
function die(msg) {
  process.stderr.write("fatal: " + msg + "\n");
  process.exit(128);
}
let pending = Buffer.alloc(0);
let eof = false;
function fill(n) {
  while (pending.length < n) {
    if (eof) return false;
    const buf = Buffer.alloc(65536);
    let got = 0;
    try { got = fs.readSync(0, buf, 0, buf.length, null); } catch (e) {
      if (e.code === "EAGAIN") continue;
      got = 0;
    }
    if (got === 0) { eof = true; return false; }
    pending = Buffer.concat([pending, buf.subarray(0, got)]);
  }
  return true;
}
// packet_read: { data } | "flush" | "eof"
function readPkt() {
  if (!fill(4)) return "eof";
  const len = parseInt(pending.subarray(0, 4).toString("latin1"), 16);
  if (len === 0) { pending = pending.subarray(4); return "flush"; }
  if (!fill(len)) return "eof";
  const data = pending.subarray(4, len);
  pending = pending.subarray(len);
  return { data };
}
function lineOf(p) {
  let s = p.data.toString("latin1");
  if (s.endsWith("\n")) s = s.slice(0, -1);
  return s;
}
// packet_read_line: dies at the end of the input, null at a flush
function readLine() {
  const p = readPkt();
  if (p === "eof") die("the remote end hung up unexpectedly");
  if (p === "flush") return null;
  return lineOf(p);
}
function writeAll(buf) {
  let at = 0;
  while (at < buf.length) {
    try { at += fs.writeSync(1, buf, at, buf.length - at); } catch (e) {
      if (e.code === "EAGAIN") continue;
      throw e;
    }
  }
}
function pkt(text) {
  const data = Buffer.isBuffer(text) ? text : Buffer.from(text, "latin1");
  const head = Buffer.from((data.length + 4).toString(16).padStart(4, "0"), "latin1");
  writeAll(Buffer.concat([head, data]));
}
const flush = () => writeAll(Buffer.from("0000"));
function getValue(buf, key) {
  if (buf === null || buf === undefined || !buf.startsWith(key + "=") || buf.length === key.length + 1)
    die("expected key '" + key + "', got '" + (buf === null || buf === undefined ? "(null)" : buf) + "'");
  return buf.slice(key.length + 1);
}
// packet_key_val_read: null at the end of the input
function keyVal(key) {
  const p = readPkt();
  if (p === "eof") return null;
  return getValue(p === "flush" ? null : lineOf(p), key);
}
function rot13(buf) {
  const out = Buffer.from(buf);
  for (let i = 0; i < out.length; i++) {
    const c = out[i];
    if (c >= 65 && c <= 90) out[i] = c < 78 ? c + 13 : c - 13;
    else if (c >= 97 && c <= 122) out[i] = c < 110 ? c + 13 : c - 13;
  }
  return out;
}

log("START\n");
let l = readLine();
if (l !== "git-filter-client") die("bad initialize: '" + (l === null ? "(null)" : l) + "'");
l = readLine();
if (l !== "version=2") die("bad version: '" + (l === null ? "(null)" : l) + "'");
l = readLine();
if (l !== null) die("bad version end: '" + l + "'");
pkt("git-filter-server");
pkt("version=2");
flush();
const remote = new Set();
for (;;) {
  const c = readLine();
  if (c === null) break;
  remote.add(getValue(c, "capability"));
}
for (const c of ["clean", "smudge", "delay"])
  if (!remote.has(c)) die("required '" + c + "' capability not available from remote");
for (const c of caps) {
  if (!remote.has(c)) die("our capability '" + c + "' is not available from remote");
  pkt("capability=" + c + "\n");
}
flush();
log("init handshake complete\n");

for (;;) {
  const command = keyVal("command");
  if (command === null) { log("STOP\n"); break; }
  log("IN: " + command);
  const pathname = keyVal("pathname");
  if (pathname === null) die("unexpected EOF while expecting pathname");
  log(" " + pathname);
  for (;;) {
    const b = readLine();
    if (b === null) break;
    if (b.startsWith("ref=") || b.startsWith("treeish=") || b.startsWith("blob=")) log(" " + b);
    else die("Unknown message '" + b + "'");
  }
  const parts = [];
  for (;;) {
    const p = readPkt();
    if (p === "eof" || p === "flush") break;
    parts.push(Buffer.from(p.data));
  }
  const input = Buffer.concat(parts);
  log(" " + input.length + " [OK] -- ");
  let output;
  if (pathname === "error.r" || pathname === "abort.r") output = Buffer.alloc(0);
  else if (command === "clean" && hasClean) output = rot13(input);
  else if (command === "smudge" && hasSmudge) output = rot13(input);
  else die("bad command '" + command + "'");
  if (pathname === "error.r") {
    log("[ERROR]\n");
    pkt("status=error");
    flush();
  } else if (pathname === "abort.r") {
    log("[ABORT]\n");
    pkt("status=abort");
    flush();
  } else {
    pkt("status=success");
    flush();
    if (pathname === command + "-write-fail.r") {
      log("[WRITE FAIL]\n");
      die(command + " write error");
    }
    log("OUT: " + output.length + " ");
    let n = 0;
    for (let at = 0; at < output.length; at += 65516) {
      pkt(output.subarray(at, at + 65516));
      n++;
    }
    flush();
    log(".".repeat(n) + " [OK]\n");
    flush();
  }
}
`;

/** Writes the tool to `dir` and returns the command line running it. */
export function writeRot13Filter(dir: string): string {
  const path = join(dir, "rot13-filter.js");
  writeFileSync(path, ROT13_FILTER_TOOL);
  return `${JSON.stringify(process.execPath)} ${JSON.stringify(path)}`;
}

/**
 * t0021's `test_cmp_count`: the lines sorted and counted, the count of every `IN:` line
 * dropped (git may clean a file more than once).
 */
export function countedLog(log: string): string {
  const counts = new Map<string, number>();
  for (const line of log.split("\n").filter((l) => l !== "")) {
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([line, n]) => (line.startsWith("IN: ") ? `x ${line}` : `${n} ${line}`))
    .join("\n");
}

/** t0021's `test_cmp_exclude_clean`: every `IN: clean` line dropped, the rest as written. */
export function logWithoutClean(log: string): string {
  return log
    .split("\n")
    .filter((line) => !line.includes("IN: clean"))
    .join("\n");
}

/**
 * JGit's `SideBandInputStreamTest` and `SideBandOutputStreamTest`
 * (org.eclipse.jgit.test/tst/org/eclipse/jgit/transport) ported against native git's side-band
 * framing.
 *
 * Input: each JGit case's band sequence (progress split by CR, LF, CRLF, across packets,
 * interleaved with band-1 data, a partial line at the flush) is served by an `ext::` script to
 * native `git archive --remote`, whose client relays it through sideband.c's
 * `demultiplex_sideband` (`recv_sideband`, the function fetch-pack and send-pack use too).
 * Native stderr, stdout and exit status decide: ours relays the same packets through
 * `SidebandRelay` and through `requestRemoteArchive`. A few cases beyond JGit's cover git's
 * other branches (band 3, a bad band, an empty packet, the end of the stream, control
 * characters, which git 2.5x masks and 2.43 writes raw).
 *
 * Native-generated: the band-2 messages native `upload-pack` (`git fetch --progress`) and
 * native `receive-pack` (a pre-receive hook's output, control characters included) send are
 * captured by a `tee` in the `ext::` command, and the `remote: ` lines native git printed are
 * compared with ours relaying the captured packets.
 *
 * Output: `SideBandOutputStream` frames as sideband.c's `send_sideband` (at most `packet_max`
 * bytes per packet, header included); git has no output stream object, so JGit's constructor
 * checks are not portable.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Duplex } from "../../src/api/duplex.js";
import { requestRemoteArchive } from "../../src/operations/upload-archive.js";
import {
  SIDEBAND_HDR_SIZE,
  SIDEBAND_MAX_BUF,
  SIDEBAND_SMALL_BUF,
  SideBandOutputStream,
} from "../../src/protocol/sideband.js";
import { type SidebandPacket, SidebandRelay } from "../../src/protocol/sideband-relay.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "../temp-dir-support.js";
import { gitAvailable, makeTmpDir } from "./helpers.js";

const describeGit = gitAvailable() && process.platform !== "win32" ? describe : describe.skip;

const GIT_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: "/nonexistent",
  LANG: "C",
  LC_ALL: "C",
  GIT_AUTHOR_NAME: "Sideband",
  GIT_AUTHOR_EMAIL: "sideband@example.com",
  GIT_COMMITTER_NAME: "Sideband",
  GIT_COMMITTER_EMAIL: "sideband@example.com",
  GIT_AUTHOR_DATE: "1112911993 +0000",
  GIT_COMMITTER_DATE: "1112911993 +0000",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  ...(process.env.GIT_EXEC_PATH ? { GIT_EXEC_PATH: process.env.GIT_EXEC_PATH } : {}),
};

/** A side-band packet: band and payload (latin-1), or a raw packet text. */
type Pkt = [band: number, payload: string] | { raw: string };

/** JGit's `packet(data)`: band 2. */
const p = (data: string): Pkt => [2, data];
/** JGit's `"0006\001a"`: band 1. */
const d = (data: string): Pkt => [1, data];

function encode(pkt: Pkt): Buffer {
  if (!Array.isArray(pkt)) return Buffer.from(pkt.raw, "latin1");
  const body = Buffer.concat([Buffer.from([pkt[0]]), Buffer.from(pkt[1], "latin1")]);
  return Buffer.concat([Buffer.from((body.length + 4).toString(16).padStart(4, "0")), body]);
}

/** JGit's `init(packets)`: the packets, then a flush. */
const FLUSH: Pkt = { raw: "0000" };

/** SideBandInputStreamTest's cases: each JGit `init(...)`, ending with its flush. */
const INPUT_CASES: Record<string, Pkt[]> = {
  progressSingleCR: [p("message\r"), FLUSH],
  progressSingleLF: [p("message\n"), FLUSH],
  progressSingleCRLF: [p("message\r\n"), FLUSH],
  progressMultiCR: [p("message   0%\rmessage 100%\r"), FLUSH],
  progressMultiLF: [p("message   0%\nmessage 100%\n"), FLUSH],
  progressMultiCRLF: [p("message   0%\r\nmessage 100%\r\n"), FLUSH],
  progressPartial: [p("message"), FLUSH],
  progressPartialTwoCR: [p("message"), p("message\r"), FLUSH],
  progressPartialTwoLF: [p("message"), p("message\n"), FLUSH],
  progressPartialTwoCRLF: [p("message"), p("message\r\n"), FLUSH],
  progressPartialThreeCR: [p("message"), p("message"), p("message\r"), FLUSH],
  progressPartialThreeLF: [p("message"), p("message"), p("message\n"), FLUSH],
  progressPartialThreeCRLF: [p("message"), p("message"), p("message\r\n"), FLUSH],
  progressPartialCR: [p("message   0%\rmessage 100%"), FLUSH],
  progressPartialLF: [p("message   0%\nmessage 100%"), FLUSH],
  progressPartialCRLF: [p("message   0%\r\nmessage 100%"), FLUSH],
  progressPartialSplitCR: [p("message"), d("a"), p("   0%\rmessa"), p("ge 100%"), FLUSH],
  progressPartialSplitLF: [p("message"), d("a"), p("   0%\nmessa"), p("ge 100%"), FLUSH],
  progressPartialSplitCRLF: [p("message"), d("a"), p("   0%\r\nmessa"), p("ge 100%"), FLUSH],
  progressInterleaved: [
    p("message   0%\r"),
    d("a"),
    p("message  10%"),
    d("b"),
    p("\rmessage 100%\n"),
    FLUSH,
  ],
  progressInterleavedPartial: [
    p("message   0%\r"),
    d("a"),
    p("message  10%"),
    d("b"),
    p("\rmessage 100%"),
    FLUSH,
  ],
};

/** demultiplex_sideband's other branches (not JGit cases). */
const GIT_CASES: Record<string, Pkt[]> = {
  "a line break alone after a held line": [p("abc"), p("\n"), p("\r"), FLUSH],
  "empty lines": [p("\n\n\r\n"), FLUSH],
  "band 3 after a held line ends the stream": [p("held"), [3, "boom"], p("after\n"), FLUSH],
  "band 3 alone": [[3, "remote failure"], FLUSH],
  "a bad band after a held line": [p("held"), [5, "x"], FLUSH],
  "an empty packet": [p("held"), { raw: "0004" }, FLUSH],
  "the end of the stream with a held line": [p("held")],
  "a NUL ends a packet's text": [p("before\u0000after\n"), FLUSH],
  "a NUL in band 3": [p("held"), [3, "a\u0000b"], FLUSH],
  "control characters": [p("x\u001b[31mred\u001b[m\u0007bell\u007fdel\tab\u001b[2Jclear\n"), FLUSH],
  "an unfinished escape sequence": [p("\u001b["), p("\u001b[12"), p("\u001b[1;2Xz\n"), FLUSH],
  "high bytes": [p("café ÿ\n"), FLUSH],
};

interface Outcome {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Native git's version as major + minor / 100. */
function nativeVersion(): number {
  const m = /(\d+)\.(\d+)/.exec(execFileSync("git", ["--version"], { encoding: "utf8" }));
  return m ? Number(m[1]) + Number(m[2]) / 100 : 0;
}

/** The packets after an ACK and a flush, as git's upload-archive answers. */
const archiveAnswer = (pkts: Pkt[]) =>
  Buffer.concat([Buffer.from("0007ACK0000"), ...pkts.map(encode)]);

/** Our relay of `pkts`: band 1 to stdout, the rest to stderr, until git's loop ends. */
function relayPackets(pkts: Pkt[], compatibility: "2.43" | "2.56"): Outcome {
  const relay = new SidebandRelay("archive", { compatibility });
  let stdout = "";
  let stderr = "";
  const packets: SidebandPacket[] = pkts.map((pkt) => {
    if (Array.isArray(pkt)) return { type: "data", data: encode(pkt).subarray(4) };
    return pkt.raw === "0000"
      ? { type: "flush" }
      : { type: "data", data: Buffer.from(pkt.raw, "latin1").subarray(4) };
  });
  for (const packet of [...packets, undefined]) {
    const kind = relay.demultiplex(packet);
    stderr += Buffer.from(relay.take()).toString("latin1");
    if (kind === "primary") stdout += Buffer.from(relay.payload).toString("latin1");
    else if (kind !== "progress") return { exitCode: kind === "flush" ? 0 : 1, stdout, stderr };
  }
  throw new Error("unreachable");
}

/** A duplex answering with `bytes` (one chunk), taking whatever is written. */
function answering(bytes: Buffer): Duplex {
  return {
    async *[Symbol.asyncIterator]() {
      yield new Uint8Array(bytes);
    },
    write: () => {},
  };
}

/** sideband.c's `send_sideband`: `data` in packets of at most `packetMax` bytes. */
function sendSideband(band: number, data: Uint8Array, packetMax: number): Uint8Array {
  const out: number[] = [];
  for (let at = 0; at < data.length; ) {
    const n = Math.min(data.length - at, packetMax - 5);
    for (const c of (n + 5).toString(16).padStart(4, "0")) out.push(c.charCodeAt(0));
    out.push(band);
    for (let i = 0; i < n; i++) out.push(data[at + i] as number);
    at += n;
  }
  return Uint8Array.from(out);
}

const bytes = (text: string) => new TextEncoder().encode(text);

/** SideBandOutputStreamTest's cases: our stream's packets against `send_sideband`'s. */
const OUTPUT_CASES: Record<string, () => { ours: Uint8Array; git: Uint8Array }> = {
  testWrite_CH_DATA: () => written(1, SIDEBAND_SMALL_BUF, (s) => s.write(bytes("abc")), "abc"),
  testWrite_CH_PROGRESS: () => written(2, SIDEBAND_SMALL_BUF, (s) => s.write(bytes("abc")), "abc"),
  testWrite_CH_ERROR: () => written(3, SIDEBAND_SMALL_BUF, (s) => s.write(bytes("abc")), "abc"),
  testWrite_Small: () =>
    written(
      1,
      SIDEBAND_SMALL_BUF,
      (s) => {
        for (const c of bytes("abc")) s.writeByte(c);
      },
      "abc",
    ),
  testWrite_SmallBlocks1: () =>
    written(
      1,
      6,
      (s) => {
        for (const c of bytes("abc")) s.writeByte(c);
      },
      "abc",
    ),
  testWrite_SmallBlocks2: () => written(1, 6, (s) => s.write(bytes("abc")), "abc"),
  testWrite_SmallBlocks3: () =>
    written(
      1,
      7,
      (s) => {
        s.writeByte(0x61);
        s.write(bytes("bc"));
      },
      "abc",
    ),
  testWrite_Large: () => {
    const buf = Uint8Array.from(
      { length: SIDEBAND_MAX_BUF - SIDEBAND_HDR_SIZE },
      (_, i) => i & 255,
    );
    const stream = new SideBandOutputStream({ channel: 1, maxBuf: SIDEBAND_MAX_BUF });
    stream.write(buf);
    stream.flush();
    return { ours: join8(stream.getOutput()), git: sendSideband(1, buf, SIDEBAND_MAX_BUF) };
  },
  testFlush: () => written(1, SIDEBAND_SMALL_BUF, () => {}, ""),
};

const NOT_PORTABLE: Record<string, string> = {
  testConstructor_RejectsBadChannel:
    "git has no side-band stream object: send_sideband takes any band and writes it",
  testConstructor_RejectsBadBufferSize:
    "git has no side-band stream object: its callers pass LARGE_PACKET_MAX or DEFAULT_PACKET_MAX",
};

function join8(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function written(
  channel: number,
  maxBuf: number,
  write: (s: SideBandOutputStream) => void,
  data: string,
): { ours: Uint8Array; git: Uint8Array } {
  const stream = new SideBandOutputStream({ channel, maxBuf });
  write(stream);
  stream.flush();
  return { ours: join8(stream.getOutput()), git: sendSideband(channel, bytes(data), maxBuf) };
}

describe("JGit SideBandInputStreamTest and SideBandOutputStreamTest: every method is ported or listed", () => {
  it("covers the classes", () => {
    expect(Object.keys(INPUT_CASES).length).toBe(21);
    expect(Object.keys(OUTPUT_CASES).length + Object.keys(NOT_PORTABLE).length).toBe(11);
  });
});

describe("JGit SideBandOutputStreamTest as sideband.c's send_sideband", () => {
  for (const [method, run] of Object.entries(OUTPUT_CASES)) {
    it(`JGit SideBandOutputStreamTest#${method}`, () => {
      const { ours, git } = run();
      expect(Buffer.from(ours).equals(Buffer.from(git))).toBe(true);
    });
  }
});

describeGit("side-band relays against native git", () => {
  let root = "";
  let compatibility: "2.43" | "2.56" = "2.56";
  let n = 0;
  beforeAll(() => {
    root = makeTmpDir("jgit-sideband-");
    compatibility = nativeVersion() >= 2.45 ? "2.56" : "2.43";
    execFileSync("git", ["init", "-q", join(root, "client")], { env: GIT_ENV });
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  /** Native `git archive --remote=ext::<script>` reading `answer`. */
  function nativeArchive(answer: Buffer, config: string[] = []): Outcome {
    const dir = join(root, `a${n++}`);
    mkdirSync(dir);
    writeFileSync(join(dir, "answer"), answer);
    const script = join(dir, "serve.sh");
    // the answer, then the end of the stream (an answer without its flush ends there), then
    // the request drained so the client never writes into a closed pipe
    writeFileSync(script, `#!/bin/sh\ncat '${dir}/answer'\nexec 1>&-\ncat >/dev/null\n`);
    chmodSync(script, 0o755);
    const r = spawnSync(
      "git",
      [
        "-c",
        "protocol.ext.allow=always",
        ...config.flatMap((c) => ["-c", c]),
        "archive",
        `--remote=ext::${script}`,
        "HEAD",
      ],
      { cwd: join(root, "client"), env: GIT_ENV, timeout: 30_000 },
    );
    return {
      exitCode: r.status ?? -1,
      stdout: r.stdout.toString("latin1"),
      stderr: r.stderr.toString("latin1"),
    };
  }

  const cases = [
    ...Object.entries(INPUT_CASES).map(
      ([m, pkts]) => [`JGit SideBandInputStreamTest#${m}`, pkts] as const,
    ),
    ...Object.entries(GIT_CASES).map(([m, pkts]) => [`sideband.c: ${m}`, pkts] as const),
  ];
  for (const [name, pkts] of cases) {
    it(name, async () => {
      const answer = archiveAnswer(pkts);
      const native = nativeArchive(answer);
      expect(relayPackets(pkts, compatibility), "SidebandRelay").toEqual(native);
      const archive = await requestRemoteArchive(answering(answer), ["HEAD"], { compatibility });
      expect(
        {
          exitCode: archive.exitCode,
          stdout: Buffer.from(archive.archive).toString("latin1"),
          stderr: archive.stderr,
        },
        "requestRemoteArchive",
      ).toEqual({
        ...native,
        stderr: new TextDecoder().decode(Buffer.from(native.stderr, "latin1")),
      });
    });
  }

  // sideband.allowControlCharacters (2.5x; 2.43 reads no such key and writes them raw). An
  // unknown word is left out: git 2.55's parser warns without moving past it, forever
  for (const value of [
    "true",
    "false",
    "1k",
    "0m",
    "color,erase",
    "cursor",
    "color,cursor,erase",
  ]) {
    it(`sideband.c: sideband.allowControlCharacters=${value}`, () => {
      const pkts: Pkt[] = [
        p("a\u001b[31mred\u001b[m b\u001b[2J c\u001b[3A d\u0007\n"),
        [3, "e\u0007\u0000f"],
      ];
      const native = nativeArchive(archiveAnswer(pkts), [
        `sideband.allowControlCharacters=${value}`,
      ]);
      const relay = new SidebandRelay("archive", {
        compatibility,
        ...(compatibility === "2.43" ? {} : { allowControlCharacters: value }),
      });
      let stderr = "";
      for (const packet of [
        { type: "data", data: encode(pkts[0] as Pkt).subarray(4) },
        { type: "data", data: encode(pkts[1] as Pkt).subarray(4) },
      ] as SidebandPacket[]) {
        relay.demultiplex(packet);
        stderr += Buffer.from(relay.take()).toString("latin1");
      }
      expect(stderr).toBe(native.stderr);
    });
  }

  /** Packets of a captured stream, from `start`. */
  function packetsOf(bytes: Buffer, start = 0): { packets: SidebandPacket[]; text: string[] } {
    const packets: SidebandPacket[] = [];
    const text: string[] = [];
    for (let at = start; at + 4 <= bytes.length; ) {
      const len = Number.parseInt(bytes.subarray(at, at + 4).toString("latin1"), 16);
      if (len < 4) {
        packets.push({ type: "flush" });
        text.push("");
        at += 4;
        continue;
      }
      const data = bytes.subarray(at + 4, at + len);
      packets.push({ type: "data", data });
      text.push(data.toString("latin1"));
      at += len;
    }
    return { packets, text };
  }

  /** The `remote: ` segments (each ended by CR or LF) of a stderr. */
  const remoteSegments = (stderr: string) =>
    (stderr.match(/[^\r\n]*[\r\n]/g) ?? []).filter((s) => s.startsWith("remote: "));

  /** Ours relaying the side-band packets after the response's first flush-ended part. */
  function relayCaptured(packets: SidebandPacket[], from: number, me: string): string {
    const relay = new SidebandRelay(me, { compatibility });
    let stderr = "";
    for (const packet of packets.slice(from)) {
      const kind = relay.demultiplex(packet);
      stderr += Buffer.from(relay.take()).toString("latin1");
      if (kind !== "primary" && kind !== "progress") break;
    }
    return stderr;
  }

  it("native upload-pack's progress (git fetch --progress)", () => {
    const repo = join(root, "served");
    execFileSync("git", ["init", "-q", "-b", "main", repo], { env: GIT_ENV });
    for (let i = 0; i < 40; i++)
      writeFileSync(join(repo, `f${i}.txt`), `${"x".repeat(i * 97)}\n${i}\n`);
    execFileSync("git", ["add", "."], { cwd: repo, env: GIT_ENV });
    execFileSync("git", ["commit", "-qm", "c"], { cwd: repo, env: GIT_ENV });
    const capture = join(root, "upload-pack.out");
    const script = join(root, "upload-pack.sh");
    writeFileSync(script, `#!/bin/sh\ngit upload-pack '${repo}' | tee '${capture}'\n`);
    chmodSync(script, 0o755);
    const client = join(root, "fetching");
    execFileSync("git", ["init", "-q", client], { env: GIT_ENV });
    const r = spawnSync(
      "git",
      ["-c", "protocol.ext.allow=always", "fetch", "--progress", `ext::${script}`, "main"],
      { cwd: client, env: GIT_ENV, timeout: 60_000 },
    );
    expect(r.status, r.stderr.toString()).toBe(0);
    const { packets, text } = packetsOf(readFileSync(capture));
    // the advertisement, then `NAK`, then the side-band
    const nak = text.findIndex((t) => t === "NAK\n");
    expect(nak).toBeGreaterThan(0);
    const ours = remoteSegments(relayCaptured(packets, nak + 1, "fetch-pack"));
    expect(ours.length).toBeGreaterThan(0);
    expect(ours).toEqual(remoteSegments(r.stderr.toString("latin1")));
  });

  it("native receive-pack's hook output (git push), control characters included", () => {
    const bare = join(root, "bare.git");
    execFileSync("git", ["init", "-q", "--bare", bare], { env: GIT_ENV });
    const hook = join(bare, "hooks", "pre-receive");
    writeFileSync(
      hook,
      "#!/bin/sh\nprintf 'counting   0%%\\rcounting 100%%\\n'\nprintf 'bell\\007 esc\\033[1mbold\\033[m del\\177\\n'\nprintf 'partial'\n",
    );
    chmodSync(hook, 0o755);
    const capture = join(root, "receive-pack.out");
    const script = join(root, "receive-pack.sh");
    writeFileSync(script, `#!/bin/sh\ngit receive-pack '${bare}' | tee '${capture}'\n`);
    chmodSync(script, 0o755);
    const work = join(root, "pushing");
    execFileSync("git", ["init", "-q", "-b", "main", work], { env: GIT_ENV });
    writeFileSync(join(work, "a.txt"), "a\n");
    execFileSync("git", ["add", "."], { cwd: work, env: GIT_ENV });
    execFileSync("git", ["commit", "-qm", "c"], { cwd: work, env: GIT_ENV });
    const r = spawnSync(
      "git",
      ["-c", "protocol.ext.allow=always", "push", `ext::${script}`, "main"],
      { cwd: work, env: GIT_ENV, timeout: 60_000 },
    );
    expect(r.status, r.stderr.toString()).toBe(0);
    const { packets, text } = packetsOf(readFileSync(capture));
    // the advertisement ends with the first flush; the side-band answer follows
    const first = text.indexOf("");
    const ours = remoteSegments(relayCaptured(packets, first + 1, "send-pack"));
    expect(ours.length).toBeGreaterThan(0);
    expect(ours).toEqual(remoteSegments(r.stderr.toString("latin1")));
  });
});

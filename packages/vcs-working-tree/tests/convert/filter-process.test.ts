/**
 * The long-running filter protocol (`filter.<driver>.process`) against a filter simulated in
 * memory: the handshake, a file's exchange and the outcomes convert.c tells apart (success,
 * `error`, `abort`, a capability missing, a protocol failure restarting the process, an
 * empty second status list), and the processes' lifetime under holds. The native twins
 * (vcs-commands `filter-process-native.test.ts`) compare the same against git.
 */
import { describe, expect, it } from "vitest";

import {
  FilterProcessDiedError,
  FilterProcessPool,
  type FilterProcessStarter,
} from "../../src/convert/filter-process.js";
import type { HookOutcome, HookProcess } from "../../src/convert/host-environment.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

const pkt = (text: string | Uint8Array): Uint8Array => {
  const data = typeof text === "string" ? enc.encode(text) : text;
  const out = new Uint8Array(data.length + 4);
  out.set(enc.encode((data.length + 4).toString(16).padStart(4, "0")));
  out.set(data, 4);
  return out;
};
const FLUSH = enc.encode("0000");

interface FakeFile {
  command: string;
  pathname: string;
  meta: string[];
  content: string;
}

/** What the simulated filter answers for one file: lines and content packets, in order. */
type Answer = (file: FakeFile) => (string | Uint8Array | "flush")[];

interface FakeOptions {
  /** The capabilities it announces (default clean and smudge) */
  capabilities?: string[];
  /** Its first answer line (default `git-filter-server`) */
  welcome?: string;
  answer?: Answer;
}

/** A filter process simulated in memory, its log kept as rot13-filter's. */
function fakeFilter(options: FakeOptions = {}) {
  const log: string[] = [];
  let starts = 0;
  const start: FilterProcessStarter = async () => {
    starts++;
    log.push("START");
    const out: Uint8Array[] = [];
    let wake: (() => void) | undefined;
    let closed = false;
    let exited = false;
    let resolveExit: (o: HookOutcome) => void = () => {};
    const exit = new Promise<HookOutcome>((r) => {
      resolveExit = r;
    });
    const send = (data: Uint8Array) => {
      out.push(data);
      wake?.();
    };
    const finish = (code: number) => {
      if (exited) return;
      exited = true;
      closed = true;
      wake?.();
      resolveExit({ exitCode: code, stdout: new Uint8Array(), stderr: new Uint8Array() });
    };
    // the input parsed as it comes: one packet at a time
    let pending = new Uint8Array(0);
    const packets: (string | null)[] = [];
    let state = "hello";
    let file: FakeFile | undefined;
    const handle = () => {
      for (;;) {
        if (pending.length < 4) return;
        const len = Number.parseInt(dec.decode(pending.subarray(0, 4)), 16);
        if (len === 0) {
          pending = pending.subarray(4);
          packets.push(null);
        } else {
          if (pending.length < len) return;
          packets.push(dec.decode(pending.subarray(4, len)));
          pending = pending.subarray(len);
        }
        step();
      }
    };
    const step = () => {
      const p = packets.shift() as string | null;
      if (state === "hello") {
        if (p === null) {
          send(pkt(`${options.welcome ?? "git-filter-server"}\n`));
          send(pkt("version=2\n"));
          send(FLUSH);
          state = "caps";
        }
      } else if (state === "caps") {
        if (p === null) {
          for (const c of options.capabilities ?? ["clean", "smudge"])
            send(pkt(`capability=${c}\n`));
          send(FLUSH);
          log.push("init handshake complete");
          state = "command";
        }
      } else if (state === "command") {
        if (p === null) return;
        file = { command: p.trim().slice(8), pathname: "", meta: [], content: "" };
        state = "headers";
      } else if (state === "headers") {
        const f = file as FakeFile;
        if (p === null) state = "content";
        else if (p.startsWith("pathname=")) f.pathname = p.trim().slice(9);
        else f.meta.push(p.trim());
      } else if (state === "content") {
        const f = file as FakeFile;
        if (p !== null) {
          f.content += p;
          return;
        }
        log.push(`IN: ${f.command} ${f.pathname}${f.meta.map((m) => ` ${m}`).join("")}`);
        state = "command";
        const answer =
          options.answer ??
          ((x: FakeFile) => [
            "status=success\n",
            "flush",
            x.content.toUpperCase(),
            "flush",
            "flush",
          ]);
        for (const part of answer(f)) {
          if (part === "flush") send(FLUSH);
          else if (part === "die") finish(128);
          else send(pkt(part));
        }
      }
    };
    const process: HookProcess = {
      write: async (data) => {
        if (exited) throw new Error("closed");
        const joined = new Uint8Array(pending.length + data.length);
        joined.set(pending);
        joined.set(data, pending.length);
        pending = joined;
        handle();
      },
      closeStdin: async () => {
        log.push("STOP");
        finish(0);
      },
      stdout: {
        async *[Symbol.asyncIterator]() {
          for (;;) {
            const next = out.shift();
            if (next) {
              yield next;
              continue;
            }
            if (closed) return;
            await new Promise<void>((r) => {
              wake = r;
            });
            wake = undefined;
          }
        },
      },
      closeStdout: () => {},
      wait: () => exit,
      kill: () => finish(143),
    };
    return process;
  };
  return { start, log, starts: () => starts };
}

const content = (text: string) => enc.encode(text);

function request(
  direction: "clean" | "smudge",
  path: string,
  text: string,
  warnings: string[] = [],
  metadata?: { ref?: string; treeish?: string; blob?: string },
) {
  return {
    command: "fake-filter",
    direction,
    path,
    content: content(text),
    ...(metadata ? { metadata } : {}),
    warn: (line: string) => warnings.push(line),
  };
}

describe("FilterProcessPool", () => {
  it("starts the process once while held and filters every file through it", async () => {
    const fake = fakeFilter();
    const pool = new FilterProcessPool(() => fake.start);
    const release = pool.hold();
    const a = await pool.apply(request("clean", "a.r", "abc"));
    const b = await pool.apply(
      request("smudge", "b.r", "xyz", [], {
        ref: "refs/heads/main",
        treeish: "1".repeat(40),
        blob: "2".repeat(40),
      }),
    );
    expect(dec.decode(a)).toBe("ABC");
    expect(dec.decode(b)).toBe("XYZ");
    await release();
    expect(fake.log).toEqual([
      "START",
      "init handshake complete",
      "IN: clean a.r",
      `IN: smudge b.r ref=refs/heads/main treeish=${"1".repeat(40)} blob=${"2".repeat(40)}`,
      "STOP",
    ]);
  });

  it("filters files given at once one after the other, restarting a process that died", async () => {
    const fake = fakeFilter({
      answer: (f) =>
        f.pathname === "die.r" ? ["die"] : ["status=success\n", "flush", "ok", "flush", "flush"],
    });
    const pool = new FilterProcessPool(() => fake.start);
    const release = pool.hold();
    const paths = ["a.r", "b.r", "die.r", "c.r", "d.r"];
    const results = await Promise.all(paths.map((p) => pool.apply(request("smudge", p, "x"))));
    await release();
    expect(results.map((r) => r && dec.decode(r))).toEqual(["ok", "ok", undefined, "ok", "ok"]);
    expect(fake.starts()).toBe(2);
    expect(fake.log.filter((l) => l.startsWith("IN"))).toEqual(paths.map((p) => `IN: smudge ${p}`));
  });

  it("splits content into packets of at most 65516 bytes", async () => {
    let packets = 0;
    const fake = fakeFilter({
      answer: (f) => {
        packets = Math.ceil(f.content.length / 65516);
        return ["status=success\n", "flush", "ok", "flush", "flush"];
      },
    });
    const pool = new FilterProcessPool(() => fake.start);
    const release = pool.hold();
    await pool.apply(request("clean", "big.r", "x".repeat(65516 * 2 + 1)));
    await release();
    expect(packets).toBe(3);
  });

  it("keeps the process after `error`, drops the capability after `abort`", async () => {
    const fake = fakeFilter({
      answer: (f) =>
        f.pathname === "error.r"
          ? ["status=error\n", "flush"]
          : f.pathname === "abort.r"
            ? ["status=abort\n", "flush"]
            : ["status=success\n", "flush", f.content, "flush", "flush"],
    });
    const pool = new FilterProcessPool(() => fake.start);
    const release = pool.hold();
    const warnings: string[] = [];
    expect(await pool.apply(request("smudge", "error.r", "e", warnings))).toBeUndefined();
    expect(dec.decode(await pool.apply(request("smudge", "ok.r", "k", warnings)))).toBe("k");
    expect(await pool.apply(request("smudge", "abort.r", "a", warnings))).toBeUndefined();
    // aborted: smudge is not asked again, clean still is
    expect(await pool.apply(request("smudge", "later.r", "l", warnings))).toBeUndefined();
    expect(dec.decode(await pool.apply(request("clean", "c.r", "c", warnings)))).toBe("c");
    await release();
    expect(warnings).toEqual([]);
    expect(fake.starts()).toBe(1);
    expect(fake.log.filter((l) => l.startsWith("IN:"))).toEqual([
      "IN: smudge error.r",
      "IN: smudge ok.r",
      "IN: smudge abort.r",
      "IN: clean c.r",
    ]);
  });

  it("filters nothing in a direction the process did not announce", async () => {
    const fake = fakeFilter({ capabilities: ["clean"] });
    const pool = new FilterProcessPool(() => fake.start);
    const release = pool.hold();
    expect(await pool.apply(request("smudge", "a.r", "a"))).toBeUndefined();
    await release();
    expect(fake.log).toEqual(["START", "init handshake complete", "STOP"]);
  });

  it("keeps `success` through an empty second status list, takes a later status", async () => {
    const fake = fakeFilter({
      answer: (f) =>
        f.pathname === "late-error.r"
          ? ["status=success\n", "flush", "partial", "flush", "status=error\n", "flush"]
          : ["status=success\n", "flush", "done", "flush", "flush"],
    });
    const pool = new FilterProcessPool(() => fake.start);
    const release = pool.hold();
    expect(dec.decode(await pool.apply(request("clean", "a.r", "a")))).toBe("done");
    expect(await pool.apply(request("clean", "late-error.r", "b"))).toBeUndefined();
    await release();
    expect(fake.starts()).toBe(1);
  });

  it("stops a process that broke the protocol and starts it again for the next file", async () => {
    const fake = fakeFilter({
      answer: (f) =>
        f.pathname === "fail.r"
          ? ["status=success\n", "flush", "die"]
          : ["status=success\n", "flush", f.content, "flush", "flush"],
    });
    const pool = new FilterProcessPool(() => fake.start);
    const release = pool.hold();
    const warnings: string[] = [];
    expect(await pool.apply(request("smudge", "fail.r", "f", warnings))).toBeUndefined();
    expect(dec.decode(await pool.apply(request("smudge", "next.r", "n", warnings)))).toBe("n");
    await release();
    expect(warnings).toEqual(["error: external filter 'fake-filter' failed"]);
    expect(fake.starts()).toBe(2);
  });

  it("reports a failed handshake as git does, and does not keep the process", async () => {
    const fake = fakeFilter({ welcome: "git-filter-client" });
    const pool = new FilterProcessPool(() => fake.start);
    const release = pool.hold();
    const warnings: string[] = [];
    expect(await pool.apply(request("clean", "a.r", "a", warnings))).toBeUndefined();
    expect(await pool.apply(request("clean", "b.r", "b", warnings))).toBeUndefined();
    await release();
    const lines = [
      "error: Unexpected line 'git-filter-client', expected git-filter-server",
      "error: initialization for subprocess 'fake-filter' failed",
      "error: fake-filter died of signal 15",
    ];
    expect(warnings).toEqual([...lines, ...lines]);
    expect(fake.starts()).toBe(2);
  });

  it("dies on a capability git does not know", async () => {
    const fake = fakeFilter({ capabilities: ["clean", "teleport"] });
    const pool = new FilterProcessPool(() => fake.start);
    const release = pool.hold();
    await expect(pool.apply(request("clean", "a.r", "a"))).rejects.toThrow(
      new FilterProcessDiedError(
        "subprocess 'fake-filter' requested unsupported capability 'teleport'",
      ),
    );
    await release();
    expect(fake.log.at(-1)).toBe("STOP");
  });

  it("cannot start without a starter", async () => {
    const pool = new FilterProcessPool(() => undefined);
    const warnings: string[] = [];
    expect(await pool.apply(request("clean", "a.r", "a", warnings))).toBeUndefined();
    expect(warnings).toEqual(["error: cannot fork to run subprocess 'fake-filter'"]);
  });
});

/**
 * The spawn helper (spawn-helper-setup.ts, a setup file of this package's vitest config) runs
 * synchronous child processes as Node does: each call here is made through the patched
 * functions and through the originals, and the results must match.
 */
import childProcess from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const patched = childProcess;
const original = (globalThis as unknown as Record<symbol, typeof childProcess | undefined>)[
  Symbol.for("vcs-commands.spawn-helper.originals")
];

function plain(r: ReturnType<typeof childProcess.spawnSync>) {
  return {
    status: r.status,
    signal: r.signal,
    stdout: r.stdout?.toString(),
    stderr: r.stderr?.toString(),
    output: r.output?.map((o) => (o == null ? o : o.toString())),
    error: r.error && { code: (r.error as NodeJS.ErrnoException).code },
  };
}

const describeHelper = original ? describe : describe.skip;

describeHelper("spawn helper", () => {
  const original = (globalThis as unknown as Record<symbol, typeof childProcess>)[
    Symbol.for("vcs-commands.spawn-helper.originals")
  ];
  const dir = mkdtempSync(join(tmpdir(), "spawn-helper-test-"));

  it("is installed (Linux and macOS)", () => {
    if (process.platform === "win32" || process.env.VCS_TEST_SPAWN_HELPER === "0") return;
    expect(original).toBeDefined();
    expect(patched.spawnSync).not.toBe(original?.spawnSync);
  });

  const cases: [string, string, string[], childProcess.SpawnSyncOptions][] = [
    ["stdout and stderr", "sh", ["-c", "echo out; echo err >&2; exit 3"], {}],
    ["input and encoding", "sh", ["-c", "cat; pwd"], { input: "in\n", cwd: dir, encoding: "utf8" }],
    ["environment", "sh", ["-c", 'echo "$X"'], { env: { X: "y", PATH: process.env.PATH } }],
    [
      "ignored streams",
      "sh",
      ["-c", "echo out; echo err >&2"],
      { stdio: ["ignore", "ignore", "pipe"] },
    ],
    ["a missing program", "no-such-program-here", [], {}],
    ["a shell command", "echo $((1 + 2))", [], { shell: true }],
    ["a timeout", "sleep", ["5"], { timeout: 200 }],
    ["bytes in, bytes out", "cat", [], { input: Buffer.from([0, 255, 10]) }],
    ["a child killed by a signal", "sh", ["-c", "kill -9 $$"], {}],
    ["a program that is no executable", "/etc/hostname", [], {}],
    ["a missing directory", "true", [], { cwd: join(dir, "missing") }],
    // Node kills a child once a stream reads past maxBuffer; a child that exits first races with
    // that kill (its status or SIGTERM), so these children keep running after their output
    ["output past maxBuffer", "sh", ["-c", "printf 0123456789abcdef; sleep 5"], { maxBuffer: 10 }],
    [
      "stderr past maxBuffer, killSignal",
      "sh",
      ["-c", "printf 0123456789abcdef >&2; sleep 5"],
      { maxBuffer: 10, killSignal: "SIGKILL" },
    ],
    ["a shell given by name", "echo $0", [], { shell: "/bin/sh" }],
  ];

  for (const [label, file, args, options] of cases) {
    it(`spawnSync: ${label}`, () => {
      expect(plain(patched.spawnSync(file, args, options))).toEqual(
        plain(original.spawnSync(file, args, options)),
      );
    });
  }

  it("execFileSync returns stdout and throws as Node does", () => {
    expect(patched.execFileSync("sh", ["-c", "printf abc"], { encoding: "utf8" })).toBe("abc");
    const thrown = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        const err = e as Error & { status: number; stderr: Buffer; code?: string };
        return {
          message: err.message,
          status: err.status,
          stderr: String(err.stderr),
          code: err.code,
        };
      }
      return null;
    };
    const failing = ["sh", ["-c", "echo nope >&2; exit 2"], { stdio: "pipe" }] as const;
    expect(thrown(() => patched.execFileSync(...failing))).toEqual(
      thrown(() => original.execFileSync(...failing)),
    );
    expect(thrown(() => patched.execFileSync("no-such-program-here"))).toEqual(
      thrown(() => original.execFileSync("no-such-program-here")),
    );
  });

  it("execSync runs through a shell", () => {
    writeFileSync(join(dir, "f"), "x");
    expect(patched.execSync("ls", { cwd: dir }).toString()).toBe(
      original.execSync("ls", { cwd: dir }).toString(),
    );
  });
});

describeHelper("spawn helper, calls it cannot run as Node does", () => {
  const original = (globalThis as unknown as Record<symbol, typeof childProcess>)[
    Symbol.for("vcs-commands.spawn-helper.originals")
  ];
  const outcome = (f: () => unknown) => {
    try {
      const r = f() as { status?: number; stdout?: unknown };
      return {
        ok: true,
        value: r && typeof r === "object" && "status" in r ? r.status : String(r),
      };
    } catch (e) {
      return { ok: false, value: (e as NodeJS.ErrnoException).code ?? String(e) };
    }
  };

  it("runs them as Node does, and keeps working after them", () => {
    const calls: [string, () => unknown, () => unknown][] = [
      [
        "a NUL in an argument",
        () => patched.spawnSync("echo", ["a\0b"]),
        () => original.spawnSync("echo", ["a\0b"]),
      ],
      [
        "an unknown kill signal",
        () => patched.spawnSync("true", [], { killSignal: "SIGNOPE" as NodeJS.Signals }),
        () => original.spawnSync("true", [], { killSignal: "SIGNOPE" as NodeJS.Signals }),
      ],
      [
        "a name with = in the environment",
        () => patched.spawnSync("true", [], { env: { "A=B": "c", PATH: process.env.PATH } }),
        () => original.spawnSync("true", [], { env: { "A=B": "c", PATH: process.env.PATH } }),
      ],
    ];
    for (const [label, ours, node] of calls) expect(outcome(ours), label).toEqual(outcome(node));
    // a lone surrogate reaches the child as Node encodes it
    expect(patched.execFileSync("printf", ["%s", "\udc80"]).toString("hex")).toBe(
      original.execFileSync("printf", ["%s", "\udc80"]).toString("hex"),
    );
    for (let i = 0; i < 50; i++) expect(patched.spawnSync("true").status).toBe(0);
  });

  it("takes (file, undefined, options) as Node does", () => {
    const dir = mkdtempSync(join(tmpdir(), "spawn-helper-args-"));
    expect(patched.execFileSync("pwd", undefined, { cwd: dir, encoding: "utf8" })).toBe(
      original.execFileSync("pwd", undefined, { cwd: dir, encoding: "utf8" }),
    );
    expect(
      patched.spawnSync("pwd", null as unknown as string[], { cwd: dir }).stdout.toString(),
    ).toBe(`${dir}\n`);
  });
});

// Review of #938: the cases Node's loop covers beyond its pipes (statewalker/webrun-vcs#928)
describeHelper("spawn helper, as Node's loop", () => {
  const original = (globalThis as unknown as Record<symbol, typeof childProcess>)[
    Symbol.for("vcs-commands.spawn-helper.originals")
  ];
  const same = (options: childProcess.SpawnSyncOptions, file: string, args: string[]) =>
    expect(plain(patched.spawnSync(file, args, options))).toEqual(
      plain(original.spawnSync(file, args, options)),
    );

  it("times out a child with no pipes, or one that closed its own", () => {
    const start = Date.now();
    same({ stdio: "ignore", timeout: 300 }, "sleep", ["3"]);
    same({ timeout: 300 }, "sh", ["-c", "exec >&- 2>&-; sleep 3"]);
    // both children were killed at the timeout, neither ran its 3 s (two runs each)
    expect(Date.now() - start).toBeLessThan(5000);
  });

  it("reports EPIPE when the child does not read all of its input", () => {
    const input = Buffer.alloc(5 * 1024 * 1024, 97);
    same({ input }, "head", ["-c", "1"]);
    same({ input }, "sh", ["-c", "exit 0"]);
  });

  it("puts no maxBuffer on an inherited stream", () => {
    same({ stdio: ["pipe", "inherit", "pipe"], maxBuffer: 100 }, "sh", [
      "-c",
      "printf '%2000s' ''; echo done >&2",
    ]);
    same({ stdio: ["pipe", "pipe", "inherit"], maxBuffer: 100 }, "sh", [
      "-c",
      "printf '%200s\\n' '' >&2; echo done",
    ]);
  });

  it("kills the child once a piped stream passes maxBuffer beside an inherited one", () => {
    const options: childProcess.SpawnSyncOptions = {
      stdio: ["pipe", "pipe", "inherit"],
      maxBuffer: 100,
      timeout: 20000,
    };
    const args = ["-c", "yes | head -c 300000; sleep 5"];
    const start = Date.now();
    const outcome = (r: ReturnType<typeof childProcess.spawnSync>) => ({
      status: r.status,
      signal: r.signal,
      error: (r.error as NodeJS.ErrnoException | undefined)?.code,
      cut: (r.stdout?.length ?? 0) < 300000,
    });
    expect(outcome(patched.spawnSync("sh", args, options))).toEqual(
      outcome(original.spawnSync("sh", args, options)),
    );
    // both children were killed at the overflow, neither slept its 5 s
    expect(Date.now() - start).toBeLessThan(8000);
  });
});

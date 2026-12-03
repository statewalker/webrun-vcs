/**
 * The tag backfill round's request, against native git (statewalker/webrun-vcs#786).
 * builtin/fetch.c's `backfill_tags` sets `TRANS_OPT_FOLLOWTAGS` to NULL before its second
 * fetch, so that round asks for no `include-tag` (git 2.43 and 2.5x alike), on every path:
 * a reopened v0 connection (git://, `ext::`), stateless smart HTTP v0, protocol v2. And when
 * the v0 connection is reopened, fetch-pack's `filter_refs` matches the sought tags by name
 * against the new advertisement: a tag that moved in between is wanted at its new id.
 *
 * The server is native `git upload-pack` behind a wrapper that keeps `include-tag` in its
 * advertisement but takes it out of the client's request (so the first pack leaves the tag
 * objects out and a backfill round follows), logging every request line. Over smart HTTP the
 * same rewrite sits in front of native http-backend. Compared: the backfill request's want
 * lines (capabilities included, `agent=`/`session-id=` left out) and arguments, refs,
 * FETCH_HEAD, the display lines and the connections served.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { createDefaultTransports, type Duplex, type ExtCommand } from "@statewalker/vcs-transport";
import { createNodeGitHostEnvironment } from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { serveOnLoopback } from "./http-loopback-support.js";
import { openOurs } from "./merge-native-helpers.js";
import {
  childProcessPort,
  gitAsync,
  openTcpSocket,
  startTcpServer,
} from "./native-connect-support.js";
import { nativeGitAvailable, nativeGitHttpBackend } from "./native-git-http-backend.js";
import { gitOut } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

/** The native git's version, as our compatibility */
const compatibility: "2.43" | "2.56" = (() => {
  if (!nativeGitAvailable()) return "2.56";
  const m = /git version (\d+)\.(\d+)/.exec(gitOut("/", "/", ["--version"]));
  return m && (Number(m[1]) > 2 || Number(m[2]) >= 50) ? "2.56" : "2.43";
})();

/**
 * The client's pkt-lines rewritten: `include-tag` taken out of a v0 first want line's
 * capabilities, a v2 `include-tag` argument dropped. Returns the rewritten bytes and the
 * lines as the client sent them (`0000`, `0001` for a flush and a delimiter).
 */
function rewritePkts(input: Buffer): { out: Buffer; lines: string[]; rest: Buffer } {
  const parts: Buffer[] = [];
  const lines: string[] = [];
  let at = 0;
  while (input.length - at >= 4) {
    const len = Number.parseInt(input.subarray(at, at + 4).toString("latin1"), 16);
    if (len < 4) {
      lines.push(len === 0 ? "0000" : len === 1 ? "0001" : "0002");
      parts.push(input.subarray(at, at + 4));
      at += 4;
      continue;
    }
    if (input.length - at < len) break;
    const text = input.subarray(at + 4, at + len).toString("latin1");
    lines.push(text.replace(/\n$/, ""));
    at += len;
    if (text.replace(/\n$/, "") === "include-tag") continue;
    if (/^want [0-9a-f]+ /.test(text)) {
      const kept = text
        .replace(/\n$/, "")
        .split(" ")
        .filter((t) => t !== "include-tag")
        .join(" ");
      const bytes = Buffer.from(`${kept}\n`, "latin1");
      parts.push(Buffer.from((bytes.length + 4).toString(16).padStart(4, "0"), "latin1"), bytes);
      continue;
    }
    parts.push(input.subarray(at - len, at));
  }
  return { out: Buffer.concat(parts), lines, rest: input.subarray(at) };
}

/**
 * native `git upload-pack <dir>` (with `uploadpack.packObjectsHook=<hook>` when given), the
 * client's requests rewritten as {@link rewritePkts} does and logged after a `connect` line
 */
const WRAPPER = `
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
const [log, dir, hook] = process.argv.slice(2);
appendFileSync(log, "connect\\n");
const args = hook ? ["-c", "uploadpack.packObjectsHook=" + hook] : [];
const child = spawn("git", [...args, "upload-pack", dir], { stdio: ["pipe", "inherit", "inherit"] });
child.stdin.on("error", () => {});
${rewritePkts.toString()}
let buf = Buffer.alloc(0);
process.stdin.on("data", (data) => {
  const r = rewritePkts(Buffer.concat([buf, data]));
  buf = r.rest;
  for (const line of r.lines) appendFileSync(log, "> " + line + "\\n");
  if (r.out.length) child.stdin.write(r.out);
});
process.stdin.on("end", () => child.stdin.end());
child.on("exit", (code) => process.exit(code ?? 1));
`;

let root: string;
let counter = 0;
let tick = 1112911993;

const env = (extra: Record<string, string> = {}) => ({
  GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
  ...extra,
});
const git = (cwd: string, ...args: string[]) => gitOut(root, cwd, args, env());
function ticked(cwd: string, ...args: string[]) {
  tick += 60;
  const date = `${tick} -0700`;
  return gitOut(root, cwd, args, env({ GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }));
}

/**
 * `<name>/up-n.git` and `<name>/up-o.git` (one per side): `old`, then `c1` (an annotated tag
 * `at`, a lightweight `lt`) and `c2` on main; `newtag` holds another annotated tag of `c1`
 * that no ref names. `<name>/n` and `<name>/o` are empty repositories on `version`.
 */
function fixture(name: string, version: 0 | 2) {
  const dir = join(root, name);
  const work = join(dir, "work");
  mkdirSync(work, { recursive: true });
  git(work, "init", "-q", "-b", "main");
  ticked(work, "commit", "-q", "--allow-empty", "-m", "old");
  ticked(work, "commit", "-q", "--allow-empty", "-m", "c1");
  ticked(work, "tag", "-a", "-m", "at", "at");
  ticked(work, "tag", "-a", "-m", "moved", "at2");
  git(work, "tag", "lt");
  ticked(work, "commit", "-q", "--allow-empty", "-m", "c2");
  const newTag = git(work, "rev-parse", "at2").trim();
  const ups = { n: join(dir, "up-n.git"), o: join(dir, "up-o.git") };
  for (const up of Object.values(ups)) {
    git(dir, "clone", "-q", "--bare", work, up);
    git(up, "update-ref", "-d", "refs/tags/at2");
    writeFileSync(join(up, "newtag"), `${newTag}\n`);
  }
  for (const side of ["n", "o"]) {
    git(dir, "init", "-q", "-b", "main", side);
    git(join(dir, side), "config", "protocol.version", String(version));
  }
  return { dir, ups, newTag };
}

const refsOf = (dir: string) => git(dir, "for-each-ref", "--format=%(refname) %(objectname)");
const fetchHead = (dir: string) => {
  const path = join(dir, ".git/FETCH_HEAD");
  return existsSync(path) ? readFileSync(path, "utf8") : null;
};
const logLines = (log: string) =>
  existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
const connections = (log: string) => logLines(log).filter((l) => l === "connect").length;

/**
 * The fetch requests of a log (a connection, an HTTP request, or a v2 command starts one),
 * each as its want lines and arguments: `have`, `done` and the v2 capability lines left
 * out, `agent=`/`session-id=` taken out of a v0 first want line
 */
function fetchRequests(log: string): string[][] {
  const groups: string[][] = [];
  let current: string[] = [];
  for (const line of logLines(log)) {
    if (line === "connect" || line === "request" || line.startsWith("> command=")) {
      current = [];
      groups.push(current);
      if (!line.startsWith("> command=")) continue;
    }
    current.push(line.slice(2));
  }
  return groups
    .filter((g) => g.some((l) => l.startsWith("want ")))
    .map((g) =>
      g
        .filter(
          (l) =>
            !/^(have |done$|agent=|session-id=|object-format=|server-option=|000[012]$)/.test(l),
        )
        .map((l) =>
          l
            .split(" ")
            .filter((t) => !/^(agent|session-id)=/.test(t))
            .join(" "),
        ),
    );
}
/** The display lines git prints (no progress, no `From` line: the URLs differ by side) */
const displayOf = (lines: readonly string[]) =>
  lines.filter((l) => l !== "" && !/^(remote: |Unpacking|Receiving|Resolving|From )/.test(l));

/** Spawns the wrapper (an `ext::` command), its stdio as a `MessagePort`. */
async function extExec({ argv, env: extra }: ExtCommand): Promise<MessagePort> {
  const [program = "", ...args] = argv;
  const child = spawn(program, args, { env: { ...process.env, ...env(), ...extra } });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", () => resolve());
    child.once("error", reject);
  });
  child.stderr.resume();
  return childProcessPort(child);
}

/**
 * A git:// server: each connection's request line read (its `version=2` given to upload-pack
 * as `GIT_PROTOCOL`), then the wrapper spawned over the request's path
 */
async function startGitServer(wrapper: string, log: string, hook?: string) {
  return startTcpServer(async (duplex: Duplex) => {
    const it = duplex[Symbol.asyncIterator]();
    let buf = new Uint8Array(0);
    const append = (chunk: Uint8Array) => {
      const next = new Uint8Array(buf.length + chunk.length);
      next.set(buf);
      next.set(chunk, buf.length);
      buf = next;
    };
    let len = -1;
    while (len < 0 || buf.length < len) {
      const r = await it.next();
      if (r.done) return;
      append(r.value);
      if (len < 0 && buf.length >= 4)
        len = parseInt(new TextDecoder().decode(buf.subarray(0, 4)), 16);
    }
    const request = new TextDecoder().decode(buf.subarray(4, len));
    const path = request.slice(request.indexOf(" ") + 1, request.indexOf("\0"));
    const extra = request.split("\0").find((p) => p.startsWith("version="));
    const child = spawn("node", [wrapper, log, path, ...(hook ? [hook] : [])], {
      env: { ...process.env, ...env(), ...(extra ? { GIT_PROTOCOL: extra } : {}) },
    });
    child.stdin.on("error", () => {});
    child.stderr.resume();
    child.stdin.write(buf.subarray(len));
    const input = (async () => {
      for (;;) {
        const r = await it.next();
        if (r.done) break;
        child.stdin.write(r.value);
      }
      child.stdin.end();
    })();
    // the client may go first: its end abandons the stream
    input.catch(() => {});
    for await (const chunk of child.stdout) await duplex.write(new Uint8Array(chunk as Buffer));
    await Promise.race([input, new Promise((r) => setTimeout(r, 100))]);
  });
}

/**
 * Native http-backend over the repositories under `dir`, behind a loopback port: each
 * upload-pack POST logged (after a `request` line) and rewritten as {@link rewritePkts}
 */
async function startHttpServer(dir: string, log: string) {
  const backend = nativeGitHttpBackend(dir, root, { GIT_CONFIG_GLOBAL: join(root, "gitconfig") });
  const http = await serveOnLoopback(async (request) => {
    if (request.method !== "POST" || !request.url.endsWith("/git-upload-pack")) {
      return backend.fetch(request);
    }
    let body = Buffer.from(await request.arrayBuffer());
    const headers = new Headers(request.headers);
    if (headers.get("content-encoding") === "gzip") body = gunzipSync(body);
    headers.delete("content-encoding");
    headers.delete("content-length");
    const r = rewritePkts(body);
    writeFileSync(log, `${["request", ...r.lines.map((l) => `> ${l}`)].join("\n")}\n`, {
      flag: "a",
    });
    return backend.fetch(
      new Request(request.url, { method: "POST", headers, body: new Uint8Array(r.out) }),
    );
  });
  return {
    url: (side: "n" | "o") => `${http.baseUrl}/up-${side}.git`,
    close: async () => {
      await http.close();
      backend.close();
    },
  };
}

describeGit("the tag backfill round's request, as native git (statewalker/webrun-vcs#786)", () => {
  let wrapper: string;
  let hook: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "tag-backfill-request-"));
    writeFileSync(
      join(root, "gitconfig"),
      '[protocol "ext"]\n\tallow = always\n[init]\n\tdefaultBranch = main\n',
    );
    wrapper = join(root, "strip-include-tag.mjs");
    writeFileSync(wrapper, WRAPPER);
    // after the first pack, `refs/tags/at` moves to the tag object `newtag` names
    hook = join(root, "move-tag.sh");
    writeFileSync(
      hook,
      [
        "#!/bin/sh",
        '"$@"',
        "s=$?",
        "if [ ! -f moved ]; then touch moved; git update-ref refs/tags/at $(cat newtag); fi",
        "exit $s",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  async function twins(
    transport: "ext" | "git" | "http",
    version: 0 | 2,
    options: { moveTag?: boolean } = {},
  ) {
    const { dir, ups, newTag } = fixture(`f${counter++}`, version);
    const logs = { n: join(dir, "native.log"), o: join(dir, "ours.log") };
    const hookArg = options.moveTag ? hook : undefined;
    const git2 =
      transport === "git"
        ? {
            n: await startGitServer(wrapper, logs.n, hookArg),
            o: await startGitServer(wrapper, logs.o, hookArg),
          }
        : undefined;
    const http =
      transport === "http"
        ? { n: await startHttpServer(dir, logs.n), o: await startHttpServer(dir, logs.o) }
        : undefined;
    const urlOf = (side: "n" | "o") =>
      git2
        ? `git://127.0.0.1:${git2[side].port}${ups[side]}`
        : http
          ? http[side].url(side)
          : `ext::node ${wrapper} ${logs[side]} ${ups[side]}${hookArg ? ` ${hookArg}` : ""}`;
    const n = join(dir, "n");
    const o = join(dir, "o");
    git(n, "remote", "add", "origin", urlOf("n"));
    git(o, "remote", "add", "origin", urlOf("o"));
    try {
      const native = await gitAsync(root, n, ["fetch", "origin"], env());
      const ours = await openOurs(
        root,
        createNodeGitHostEnvironment({
          env: { ...process.env, ...env() } as Record<string, string>,
        }),
        undefined,
        `${dir.slice(root.length + 1)}/o`,
      );
      let display: string[] = [];
      let exitCode = 0;
      try {
        const result = await ours
          .fetch()
          .setCompatibility(compatibility)
          .setRemote("origin")
          .setTransports(createDefaultTransports({ extExec, openSocket: openTcpSocket }))
          .call();
        display = result.display ?? [];
      } catch (error) {
        const failure = error as { exitCode?: unknown; lines?: string[]; message: string };
        if (typeof failure.exitCode !== "number") throw error;
        exitCode = failure.exitCode;
        display = failure.lines ?? failure.message.split("\n");
      }
      // the URLs differ by log path or port
      const normal = (text: string | null, side: "n" | "o") => {
        const url = urlOf(side);
        return (
          text
            ?.split(url)
            .join("<url>")
            .split(url.replace(/\.git$/, ""))
            .join("<url>") ?? null
        );
      };
      return {
        native,
        exitCode,
        display,
        n,
        o,
        newTag,
        logs,
        normal,
      };
    } finally {
      await git2?.n.close();
      await git2?.o.close();
      await http?.n.close();
      await http?.o.close();
    }
  }

  const paths: Array<{ transport: "ext" | "git" | "http"; version: 0 | 2 }> = [
    { transport: "ext", version: 0 },
    { transport: "git", version: 0 },
    { transport: "git", version: 2 },
    { transport: "http", version: 0 },
    { transport: "http", version: 2 },
  ];
  for (const { transport, version } of paths) {
    it(`fetch over ${transport}:// (protocol v${version}): the backfill round asks for no include-tag`, async () => {
      const t = await twins(transport, version);
      expect(t.native.status, t.native.stderr).toBe(0);
      expect(t.exitCode).toBe(0);
      expect(refsOf(t.o)).toBe(refsOf(t.n));
      expect(refsOf(t.o)).toContain("refs/tags/at ");
      expect(t.normal(fetchHead(t.o), "o")).toBe(t.normal(fetchHead(t.n), "n"));
      expect(displayOf(t.display)).toEqual(displayOf(t.native.stderr.split("\n")));
      const nativeRequests = fetchRequests(t.logs.n);
      const ourRequests = fetchRequests(t.logs.o);
      // the first round asks for include-tag, the backfill round does not
      expect(nativeRequests[0]?.join("\n")).toContain("include-tag");
      const nativeBackfill = nativeRequests.at(-1) ?? [];
      expect(nativeBackfill.join("\n")).not.toContain("include-tag");
      expect(ourRequests.at(-1)).toEqual(nativeBackfill);
      expect(connections(t.logs.o)).toBe(connections(t.logs.n));
      // as many requests and `done` lines (a stateless no-done exchange ends at `ready`)
      expect(ourRequests.length).toBe(nativeRequests.length);
      const dones = (log: string) => logLines(log).filter((l) => l === "> done").length;
      expect(dones(t.logs.o)).toBe(dones(t.logs.n));
    });
  }

  // find_common's no_done: a stateless exchange whose answer says `ready` takes the pack
  // that follows it, without a request ending in `done`
  it("fetch over http:// (protocol v0) on top of a common commit: no-done ends at ready", async () => {
    const { dir, ups } = fixture(`f${counter++}`, 0);
    const logs = { n: join(dir, "native.log"), o: join(dir, "ours.log") };
    const http = { n: await startHttpServer(dir, logs.n), o: await startHttpServer(dir, logs.o) };
    try {
      // a history long enough for more than one batch of haves (find_common flushes at 16)
      const work = join(dir, "work");
      for (let i = 0; i < 40; i++) ticked(work, "commit", "-q", "--allow-empty", "-m", `h${i}`);
      for (const up of Object.values(ups)) git(up, "fetch", "-q", work, "main:main");
      for (const side of ["n", "o"] as const) {
        git(join(dir, side), "remote", "add", "origin", http[side].url(side));
      }
      const ours = await openOurs(
        root,
        createNodeGitHostEnvironment({
          env: { ...process.env, ...env() } as Record<string, string>,
        }),
        undefined,
        `${dir.slice(root.length + 1)}/o`,
      );
      const fetchOurs = () =>
        ours
          .fetch()
          .setCompatibility(compatibility)
          .setRemote("origin")
          .setTransports(createDefaultTransports({ extExec, openSocket: openTcpSocket }))
          .call();
      expect((await gitAsync(root, join(dir, "n"), ["fetch", "origin"], env())).status).toBe(0);
      await fetchOurs();
      // a new commit on main upstream (the same in both), then a second fetch
      ticked(work, "commit", "-q", "--allow-empty", "-m", "c3");
      for (const up of Object.values(ups)) git(up, "fetch", "-q", work, "main:main");
      for (const log of Object.values(logs)) writeFileSync(log, "");
      const native = await gitAsync(root, join(dir, "n"), ["fetch", "origin"], env());
      expect(native.status, native.stderr).toBe(0);
      await fetchOurs();
      expect(refsOf(join(dir, "o"))).toBe(refsOf(join(dir, "n")));
      const requests = (log: string) => logLines(log).filter((l) => l === "request").length;
      const dones = (log: string) => logLines(log).filter((l) => l === "> done").length;
      expect(fetchRequests(logs.n)[0]?.[0]).toContain(" no-done");
      expect(dones(logs.n)).toBe(0);
      expect(dones(logs.o)).toBe(dones(logs.n));
      expect(requests(logs.o)).toBe(requests(logs.n));
      expect(fetchRequests(logs.o)).toEqual(fetchRequests(logs.n));
    } finally {
      await http.n.close();
      await http.o.close();
    }
  });

  for (const transport of ["ext", "git"] as const) {
    it(`fetch over ${transport}:// (protocol v0): a tag moved between the connections is wanted at its new id`, async () => {
      const t = await twins(transport, 0, { moveTag: true });
      const nativeBackfill = fetchRequests(t.logs.n).at(-1) ?? [];
      expect(nativeBackfill[0]).toMatch(new RegExp(`^want ${t.newTag} `));
      expect(fetchRequests(t.logs.o).at(-1)).toEqual(nativeBackfill);
      expect(t.exitCode).toBe(t.native.status);
      expect(refsOf(t.o)).toBe(refsOf(t.n));
      expect(t.normal(fetchHead(t.o), "o")).toBe(t.normal(fetchHead(t.n), "n"));
      expect(displayOf(t.display).map((l) => t.normal(l, "o"))).toEqual(
        displayOf(t.native.stderr.split("\n")).map((l) => t.normal(l, "n")),
      );
    });
  }
});

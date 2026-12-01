/**
 * A tag backfill over a stateful protocol v0 connection, against native git
 * (statewalker/webrun-vcs#732). builtin/fetch.c's `backfill_tags` fetches the annotated tags
 * whose tag objects did not come with the first pack over a new connection: a builtin
 * transport (git://) is reopened (transport.c's `fetch_refs_via_pack` closed it), a helper
 * (`ext::`) is `cannot_reuse` and a `--shallow-since` fetch forces a secondary transport.
 *
 * The server is native `git upload-pack` behind a wrapper that strips `include-tag` from its
 * advertisement (so the first pack leaves the tag objects out) and logs each connection.
 * Native git and ours fetch from it over `ext::` and over git:// (a test server spawning the
 * wrapper per connection); compared: refs, FETCH_HEAD, the display lines and the number of
 * connections upload-pack served.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultTransports, type Duplex, type ExtCommand } from "@statewalker/vcs-transport";
import { createNodeGitHostEnvironment } from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { FetchResult } from "../src/index.js";
import { openOurs } from "./merge-native-helpers.js";
import {
  childProcessPort,
  gitAsync,
  openTcpSocket,
  startTcpServer,
} from "./native-connect-support.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { gitOut } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

/** The native git's version, as our compatibility */
const compatibility: "2.43" | "2.56" = (() => {
  if (!nativeGitAvailable()) return "2.56";
  const m = /git version (\d+)\.(\d+)/.exec(gitOut("/", "/", ["--version"]));
  return m && (Number(m[1]) > 2 || Number(m[2]) >= 50) ? "2.56" : "2.43";
})();

/** native `git upload-pack <dir>`, `include-tag` taken out of its advertisement, logged */
const WRAPPER = `
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
const [log, dir] = process.argv.slice(2);
appendFileSync(log, "connect\\n");
const child = spawn("git", ["upload-pack", dir], { stdio: ["pipe", "pipe", "inherit"] });
process.stdin.pipe(child.stdin);
child.stdin.on("error", () => {});
let first = true;
let buf = Buffer.alloc(0);
child.stdout.on("data", (data) => {
  if (!first) return void process.stdout.write(data);
  buf = Buffer.concat([buf, data]);
  if (buf.length < 4) return;
  const len = parseInt(buf.subarray(0, 4).toString(), 16);
  if (buf.length < len) return;
  first = false;
  const line = buf.subarray(4, len).toString("latin1");
  const nul = line.indexOf("\\0");
  const caps = line.slice(nul + 1).replace(/\\n$/, "").split(" ").filter((c) => c !== "include-tag");
  const out = Buffer.from(line.slice(0, nul + 1) + caps.join(" ") + "\\n", "latin1");
  process.stdout.write((out.length + 4).toString(16).padStart(4, "0"));
  process.stdout.write(out);
  process.stdout.write(buf.subarray(len));
});
child.stdout.on("end", () => process.stdout.end());
child.on("exit", (code) => { process.exitCode = code ?? 1; });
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
 * `<name>/up.git`: `old`, then `c1` (an annotated tag `at`, a lightweight `lt`) and `c2` on
 * main; `<name>/n` and `<name>/o`, empty repositories with protocol v0.
 */
function fixture(name: string): { dir: string; up: string; since: number } {
  const dir = join(root, name);
  const work = join(dir, "work");
  mkdirSync(work, { recursive: true });
  git(work, "init", "-q", "-b", "main");
  ticked(work, "commit", "-q", "--allow-empty", "-m", "old");
  tick += 100000;
  const since = tick;
  ticked(work, "commit", "-q", "--allow-empty", "-m", "c1");
  ticked(work, "tag", "-a", "-m", "at", "at");
  git(work, "tag", "lt");
  ticked(work, "commit", "-q", "--allow-empty", "-m", "c2");
  const up = join(dir, "up.git");
  git(dir, "clone", "-q", "--bare", work, up);
  for (const side of ["n", "o"]) {
    git(dir, "init", "-q", "-b", "main", side);
    git(join(dir, side), "config", "protocol.version", "0");
  }
  return { dir, up, since };
}

const refsOf = (dir: string) => git(dir, "for-each-ref", "--format=%(refname) %(objectname)");
const fetchHead = (dir: string) => {
  const path = join(dir, ".git/FETCH_HEAD");
  return existsSync(path) ? readFileSync(path, "utf8") : null;
};
const connections = (log: string) =>
  existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0;
/** The display lines git prints (no progress, no `From` line: the URLs differ by side) */
const displayOf = (lines: readonly string[]) =>
  lines.filter((l) => l !== "" && !/^(remote: |Unpacking|Receiving|Resolving|From )/.test(l));

/** Spawns the wrapper over `dir`, logging to `log`, its stdio as a `MessagePort`. */
function extExec() {
  return async ({ argv, env: extra }: ExtCommand): Promise<MessagePort> => {
    const [program = "", ...args] = argv;
    const child = spawn(program, args, { env: { ...process.env, ...env(), ...extra } });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", reject);
    });
    child.stderr.resume();
    return childProcessPort(child);
  };
}

/**
 * A git:// server: each connection's request line read, then the wrapper spawned over
 * `<dir>` (the request's path) and the rest of the connection piped through it.
 */
async function startGitServer(wrapper: string, log: string) {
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
    const child = spawn("node", [wrapper, log, path], { env: { ...process.env, ...env() } });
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
    for await (const chunk of child.stdout) await duplex.write(new Uint8Array(chunk as Buffer));
    await Promise.race([input, new Promise((r) => setTimeout(r, 100))]);
  });
}

describeGit("a v0 tag backfill connects again, as native git (statewalker/webrun-vcs#732)", () => {
  let wrapper: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "tag-backfill-reconnect-"));
    writeFileSync(
      join(root, "gitconfig"),
      '[protocol "ext"]\n\tallow = always\n[init]\n\tdefaultBranch = main\n',
    );
    wrapper = join(root, "strip-include-tag.mjs");
    writeFileSync(wrapper, WRAPPER);
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  for (const transport of ["ext", "git"] as const) {
    for (const mode of ["plain", "--shallow-since", "--dry-run"] as const) {
      const shallowSince = mode === "--shallow-since";
      const dryRun = mode === "--dry-run";
      it(`fetch over ${transport}://${mode === "plain" ? "" : ` with ${mode}`}: the annotated tag comes over a second connection`, async () => {
        const { dir, up, since } = fixture(`f${counter++}`);
        const nLog = join(dir, "native.log");
        const oLog = join(dir, "ours.log");
        const server =
          transport === "git"
            ? { n: await startGitServer(wrapper, nLog), o: await startGitServer(wrapper, oLog) }
            : undefined;
        try {
          const urlOf = (side: "n" | "o") =>
            server
              ? `git://127.0.0.1:${server[side].port}${up}`
              : `ext::node ${wrapper} ${side === "n" ? nLog : oLog} ${up}`;
          const args = [
            "fetch",
            ...(shallowSince ? [`--shallow-since=${since}`] : []),
            ...(dryRun ? ["--dry-run"] : []),
          ];
          const n = join(dir, "n");
          const o = join(dir, "o");
          git(n, "remote", "add", "origin", urlOf("n"));
          git(o, "remote", "add", "origin", urlOf("o"));
          const native = await gitAsync(root, n, [...args, "origin"], env());
          expect(native.status, native.stderr).toBe(0);

          const ours = await openOurs(
            root,
            createNodeGitHostEnvironment({
              env: { ...process.env, ...env() } as Record<string, string>,
            }),
            undefined,
            `${dir.slice(root.length + 1)}/o`,
          );
          const fetch = ours
            .fetch()
            .setCompatibility(compatibility)
            .setRemote("origin")
            .setTransports(
              createDefaultTransports({ extExec: extExec(), openSocket: openTcpSocket }),
            );
          if (shallowSince) fetch.setShallowSince(new Date(since * 1000));
          if (dryRun) fetch.setDryRun(true);
          const result: FetchResult = await fetch.call();

          expect(refsOf(o)).toBe(refsOf(n));
          // the native side's URL differs by its log path or port
          const normal = (text: string | null, side: "n" | "o") => {
            const own = side === "n" ? nLog : oLog;
            const port = server ? `:${server[side].port}/` : undefined;
            let out = text?.split(own).join("<log>") ?? null;
            if (port) out = out?.split(port).join(":<port>/") ?? null;
            return out;
          };
          expect(normal(fetchHead(o), "o")).toBe(normal(fetchHead(n), "n"));
          expect(displayOf(result.display ?? [])).toEqual(displayOf(native.stderr.split("\n")));
          // a dry run fetches the tag objects too, and writes nothing
          if (dryRun) expect(refsOf(o)).toBe("");
          else expect(refsOf(o)).toContain("refs/tags/at ");
          expect(connections(nLog)).toBe(2);
          expect(connections(oLog)).toBe(connections(nLog));
          if (shallowSince) {
            expect(readFileSync(join(o, ".git/shallow"), "utf8")).toBe(
              readFileSync(join(n, ".git/shallow"), "utf8"),
            );
          }
        } finally {
          await server?.n.close();
          await server?.o.close();
        }
      });
    }
  }
});

/**
 * receive-pack's v0 capability line (receive-pack.c `show_ref`) against native
 * `git receive-pack`: `report-status report-status-v2 delete-refs side-band-64k quiet`, then
 * `atomic`, `ofs-delta`, `push-cert=<nonce>`, `push-options`, `session-id=<sid>`,
 * `object-format=<hash>` and `agent=` (always, a SHA-1 repository's too). The first pkt-line
 * of ours, over git:// (`serveGitConnection`), smart HTTP (`createServedFetchHandler`) and the
 * local transport (`withLocalReceivePack`), equals native receive-pack's with the agent, the
 * nonce and the session id normalised, for SHA-1 and SHA-256 repositories, empty or not,
 * under `receive.advertiseAtomic=false`, `receive.advertisePushOptions`,
 * `receive.certNonceSeed` and `transfer.advertiseSID`.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createBasePathResolver,
  createServedFetchHandler,
  type Duplex,
  serveGitConnection,
} from "@statewalker/vcs-transport";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openLocalRemote, withLocalReceivePack } from "../src/commands/local-transport.js";
import { type Git, servedRepositoryOf } from "../src/index.js";
import { openOurs } from "./merge-native-helpers.js";
import { openTcpSocket, startTcpServer } from "./native-connect-support.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { gitOut, testEnv } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

let root: string;
let host: Git;
let server: { port: number; close(): Promise<void> } | undefined;
let counter = 0;
const git = (cwd: string, ...args: string[]) => gitOut(root, cwd, args);

/** The values that differ by run and by implementation, named. */
const normalized = (line: string) =>
  line
    .replace(/agent=[^ \n]+/, "agent=<agent>")
    .replace(/push-cert=[^ \n]+/, "push-cert=<nonce>")
    .replace(/session-id=[^ \n]+/, "session-id=<sid>");

/** The first pkt-line's payload of `bytes`. */
function firstPkt(bytes: Uint8Array): string {
  const text = new TextDecoder("latin1").decode(bytes);
  const length = Number.parseInt(text.slice(0, 4), 16);
  return text.slice(4, length);
}

/** Native receive-pack's first line for the repository at `dir`. */
function nativeLine(dir: string): string {
  const r = spawnSync("git", ["receive-pack", dir], { input: "0000", env: testEnv(root) });
  return firstPkt(new Uint8Array(r.stdout));
}

/** Our git:// receive-pack's first line for `/<name>` (a v0 request). */
async function duplexLine(name: string): Promise<string> {
  const duplex: Duplex = await openTcpSocket("127.0.0.1", server?.port ?? 0);
  const head = `git-receive-pack /${name}\0host=127.0.0.1\0`;
  await duplex.write(
    new TextEncoder().encode(`${(head.length + 4).toString(16).padStart(4, "0")}${head}`),
  );
  const chunks: number[] = [];
  for await (const chunk of duplex) {
    chunks.push(...chunk);
    if (new TextDecoder("latin1").decode(new Uint8Array(chunks)).endsWith("0000")) break;
  }
  await duplex.write(new TextEncoder().encode("0000"));
  await duplex.end?.();
  await duplex.close?.();
  return firstPkt(new Uint8Array(chunks));
}

/** Our smart-HTTP `info/refs` first ref line for `/<name>`. */
async function httpLine(name: string): Promise<string> {
  const handler = createServedFetchHandler({ resolveRepository: resolver() });
  const response = await handler(
    new Request(`http://127.0.0.1/${name}/info/refs?service=git-receive-pack`),
  );
  const bytes = new Uint8Array(await response.arrayBuffer());
  // past `# service=git-receive-pack` and its flush
  const text = new TextDecoder("latin1").decode(bytes);
  const at = text.indexOf("0000") + 4;
  return firstPkt(bytes.subarray(at));
}

/** Our local transport's line for `<name>`, rebuilt from the capabilities read. */
async function localLine(name: string): Promise<string> {
  const remote = await openLocalRemote(host.workingCopy, `../${name}`);
  return withLocalReceivePack(remote, async (connection) => {
    const caps = [...connection.capabilities].map(([k, v]) => (v === "" ? k : `${k}=${v}`));
    const ref = connection.advertisedRefs[0];
    return `${ref ? `${ref.oid} ${ref.name}` : ""}\0${caps.join(" ")}\n`;
  });
}

function resolver() {
  return createBasePathResolver({
    files: createNodeFilesApi({ rootDir: root }),
    exportAll: true,
    openRepository: async (gitDir) => {
      const opened = await openLocalRemote(host.workingCopy, `..${gitDir}`).catch(() => undefined);
      return opened ? servedRepositoryOf(opened) : undefined;
    },
  });
}

describeGit("receive-pack's v0 capability line", () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "receive-pack-caps-"));
    mkdirSync(join(root, "host"));
    git(join(root, "host"), "init", "-q");
    host = await openOurs(
      root,
      createNodeGitHostEnvironment({ env: testEnv(root) }),
      undefined,
      "host",
    );
    server = await startTcpServer(async (duplex) => {
      await serveGitConnection({ duplex, resolveRepository: resolver(), enableReceivePack: true });
    });
  });

  afterAll(async () => {
    await server?.close();
    await removeTempDir(root);
  }, CLEANUP_TIMEOUT);

  const settings: { label: string; config: [string, string][] }[] = [
    { label: "defaults", config: [] },
    { label: "receive.advertiseAtomic=false", config: [["receive.advertiseAtomic", "false"]] },
    {
      label: "receive.advertisePushOptions",
      config: [["receive.advertisePushOptions", "true"]],
    },
    { label: "receive.certNonceSeed", config: [["receive.certNonceSeed", "seed"]] },
    { label: "transfer.advertiseSID", config: [["transfer.advertiseSID", "true"]] },
    {
      label: "all of them",
      config: [
        ["receive.advertiseAtomic", "false"],
        ["receive.advertisePushOptions", "true"],
        ["receive.certNonceSeed", "seed"],
        ["transfer.advertiseSID", "true"],
      ],
    },
  ];

  for (const format of ["sha1", "sha256"] as const) {
    for (const empty of [false, true]) {
      for (const s of settings) {
        it(`receive-pack advertisement (${format}${empty ? ", empty" : ""}, ${s.label})`, async () => {
          const name = `r${counter++}.git`;
          const dir = join(root, name);
          git(root, "init", "-q", "--bare", `--object-format=${format}`, dir);
          if (!empty) {
            const work = join(root, `w${counter++}`);
            git(root, "init", "-q", `--object-format=${format}`, work);
            git(work, "commit", "-q", "--allow-empty", "-m", "c");
            git(work, "push", "-q", dir, "HEAD:refs/heads/main");
          }
          for (const [key, value] of s.config) git(dir, "config", key, value);
          // http-backend serves receive-pack to anonymous clients only under http.receivepack
          git(dir, "config", "http.receivepack", "true");
          const native = normalized(nativeLine(dir));
          expect(native).toContain("object-format=");
          expect(normalized(await duplexLine(name)), "git://").toBe(native);
          expect(normalized(await httpLine(name)), "smart HTTP").toBe(native);
          expect(normalized(await localLine(name)), "local").toBe(
            // the local connection leaves `capabilities^{}` out of its refs
            empty ? native.replace(/^[0-9a-f]+ capabilities\^\{\}/, "") : native,
          );
        }, 60_000);
      }
    }
  }
});

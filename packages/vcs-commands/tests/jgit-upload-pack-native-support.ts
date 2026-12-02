/**
 * Support for the native twins of JGit's `UploadPackTest` (statewalker/webrun-vcs#713): JGit's
 * `TestRepository` rebuilt over native git's plumbing, and one raw upload-pack exchange sent to
 * native `git daemon --inetd` and to our git:// server (`servedRepositoryOf`), the answers
 * normalized for comparison (agent values, progress text, packs as the objects they hold).
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createBasePathResolver,
  type Duplex,
  serveGitConnection,
} from "@statewalker/vcs-transport";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
} from "@statewalker/vcs-utils-node/files";

import { openLocalRemote } from "../src/commands/local-transport.js";
import { servedRepositoryOf } from "../src/index.js";
import { openOurs } from "./merge-native-helpers.js";
import {
  childDuplex,
  daemonArgs,
  openTcpSocket,
  startTcpServer,
} from "./native-connect-support.js";
import { nativeAtLeast } from "./plumbing-native-support.js";
import { gitOut, testEnv } from "./status-native-support.js";

/** The empty tree's id (SHA-1). */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/**
 * JGit's `TestRepository` over a native repository: objects written with git's plumbing, every
 * commit dated a minute after the previous one of this builder (as JGit's mock clock ticks),
 * so two builders over two repositories make the same ids for the same commits.
 */
export class NativeBuilder {
  private tick = 0;
  constructor(
    readonly home: string,
    readonly dir: string,
  ) {
    // JGit's `commit()` without a tree inserts the empty tree: so do these commits
    this.git(["mktree"], "");
  }

  git(args: string[], input?: string, extra: Record<string, string> = {}): string {
    if (input === undefined) return gitOut(this.home, this.dir, args, extra).trim();
    const r = spawnSyncGit(this.home, this.dir, args, input, extra);
    return r.trim();
  }

  blob(content: string): string {
    return this.git(["hash-object", "-w", "--stdin"], content);
  }

  /** A tree of `[name, id]` (blobs) or `[name, id, "tree"]` entries. */
  tree(...entries: Array<[string, string] | [string, string, "tree"]>): string {
    const lines = entries.map(([name, id, kind]) =>
      kind === "tree" ? `040000 tree ${id}\t${name}` : `100644 blob ${id}\t${name}`,
    );
    return this.git(["mktree"], lines.length ? `${lines.join("\n")}\n` : "");
  }

  commit(
    options: { tree?: string; parents?: string[]; message?: string; time?: number } = {},
  ): string {
    const time = options.time ?? 1250379778 + 60 * this.tick++;
    const date = `@${time} +0000`;
    const args = ["commit-tree", options.tree ?? EMPTY_TREE];
    for (const p of options.parents ?? []) args.push("-p", p);
    return this.git(args, `${options.message ?? ""}\n`, {
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    });
  }

  /** `update-ref`: a bare name is a branch. */
  update(ref: string, id: string): void {
    const name = ref.startsWith("refs/") || ref === "HEAD" ? ref : `refs/heads/${ref}`;
    this.git(["update-ref", name, id]);
  }

  /** An annotated tag object named `name` of `target` (no ref). */
  tag(name: string, target: string): string {
    const type = this.git(["cat-file", "-t", target]);
    const body = `object ${target}\ntype ${type}\ntag ${name}\ntagger Interop Tester <interop@example.com> 1250379778 +0000\n\n${name}\n`;
    return this.git(["mktag"], body);
  }

  config(key: string, value: string): void {
    this.git(["config", key, value]);
  }
}

function spawnSyncGit(
  home: string,
  cwd: string,
  args: string[],
  input: string,
  extra: Record<string, string>,
): string {
  return execFileSync("git", args, {
    cwd,
    input,
    env: testEnv(home, extra),
    stdio: ["pipe", "pipe", "pipe"],
  }).toString("latin1");
}

/** One pkt-line of a request: a text line as given (with or without its `\n`), `0000` or `0001`. */
export function pktOf(line: string): string {
  if (line === "0000" || line === "0001" || line === "0002") return line;
  return `${(line.length + 4).toString(16).padStart(4, "0")}${line}`;
}

/** The request bytes of `lines` (each a text line, `0000` a flush, `0001` a delimiter). */
export function requestOf(lines: string[]): string {
  return lines.map(pktOf).join("");
}

/** The twin servers over `srv` (every repository below it served by its name). */
export interface Twins {
  root: string;
  srv: string;
  /** A fresh, empty repository below `srv` and its builder. */
  repo(name: string): NativeBuilder;
  /** A scratch repository outside `srv` (JGit's client repository). */
  client(name: string): NativeBuilder;
  /** The normalized answers of native git and of ours to one request. */
  exchange(repo: NativeBuilder, version: 0 | 1 | 2, lines: string[]): Promise<Answers>;
  /** Our git:// server's URL of `repo` (for native clients). */
  url(repo: NativeBuilder): string;
  close(): Promise<void>;
}

export interface Answers {
  native: string[];
  ours: string[];
  /** Whether each side sent side-band progress (band 2), left out of the lines */
  nativeProgress: boolean;
  oursProgress: boolean;
}

export async function startTwins(root: string): Promise<Twins> {
  const srv = join(root, "srv");
  mkdirSync(srv);
  gitOut(root, root, ["init", "-q", "-b", "master", join(srv, "host")]);
  const compatibility = nativeAtLeast(2, 45) ? "2.56" : "2.43";
  const host = await openOurs(
    srv,
    createNodeGitHostEnvironment({ env: testEnv(root) }),
    undefined,
    "host",
  );
  const resolveRepository = createBasePathResolver({
    files: createNodeFilesApi({ rootDir: srv }),
    exportAll: true,
    openRepository: async (gitDir) => {
      const opened = await openLocalRemote(host.workingCopy, `..${gitDir}`).catch(() => undefined);
      return opened ? servedRepositoryOf(opened, { host: { compatibility } }) : undefined;
    },
  });
  const ours = await startTcpServer(async (duplex) => {
    await serveGitConnection({ duplex, resolveRepository });
  });
  let counter = 0;
  const scratch = mkdtempSync(join(root, "scratch-"));

  const exchange = async (repo: NativeBuilder, version: 0 | 1 | 2, lines: string[]) => {
    const path = `/${repo.dir.slice(srv.length + 1)}`;
    const request = requestOf(lines);
    const native = await raw(
      childDuplex(spawn("git", daemonArgs(srv, false), { env: testEnv(root) })),
      path,
      version,
      request,
    );
    const mine = await raw(await openTcpSocket("127.0.0.1", ours.port), path, version, request);
    const theirs = normalize(native, version, repo.dir, scratch, root, counter++);
    const ourLines = normalize(mine, version, repo.dir, scratch, root, counter++);
    return {
      native: theirs.lines,
      ours: ourLines.lines,
      nativeProgress: theirs.progress,
      oursProgress: ourLines.progress,
    };
  };

  return {
    root,
    srv,
    repo(name) {
      const dir = join(srv, name);
      gitOut(root, root, ["init", "-q", "-b", "master", dir]);
      return new NativeBuilder(root, dir);
    },
    client(name) {
      const dir = join(root, `client-${name}-${counter++}`);
      gitOut(root, root, ["init", "-q", "-b", "master", dir]);
      return new NativeBuilder(root, dir);
    },
    exchange,
    url: (repo) => `git://127.0.0.1:${ours.port}/${repo.dir.slice(srv.length + 1)}`,
    close: ours.close,
  };
}

/**
 * One git:// connection: the request header, the advertisement read up to its first flush,
 * then `request` written and the input ended; returns everything read after the header.
 */
async function raw(
  duplex: Duplex,
  path: string,
  version: 0 | 1 | 2,
  request: string,
): Promise<Uint8Array> {
  const extra = version ? `\0version=${version}\0` : "";
  const head = `git-upload-pack ${path}\0host=localhost\0${extra}`;
  await duplex.write(new TextEncoder().encode(pktOf(head)));
  const chunks: number[] = [];
  let sentAt = -1;
  const iterator = duplex[Symbol.asyncIterator]();
  const latin1 = new TextDecoder("latin1");
  while (true) {
    const next = await Promise.race([
      iterator.next(),
      new Promise<IteratorResult<Uint8Array>>((resolve) =>
        setTimeout(() => resolve({ value: undefined, done: true }), 10_000),
      ),
    ]);
    if (next.done) break;
    chunks.push(...next.value);
    if (sentAt < 0) {
      const end = advertisementEnd(new Uint8Array(chunks), latin1);
      if (end >= 0) {
        sentAt = end;
        await duplex.write(new TextEncoder().encode(request));
        await duplex.end?.();
      }
    }
  }
  await duplex.close?.().catch(() => {});
  return new Uint8Array(chunks);
}

/** Where the advertisement's first flush ends, or -1 while it has not come. */
function advertisementEnd(bytes: Uint8Array, latin1: TextDecoder): number {
  let at = 0;
  while (at + 4 <= bytes.length) {
    const len = Number.parseInt(latin1.decode(bytes.subarray(at, at + 4)), 16);
    if (Number.isNaN(len)) return -1;
    if (len === 0) return at + 4;
    if (len < 4) {
      at += 4;
      continue;
    }
    if (at + len > bytes.length) return -1;
    at += len;
  }
  return -1;
}

/** Bytes shown escaped in a line: controls but tab and newline, and every byte above 0x7e. */
const shown = (text: string) =>
  [...text]
    .map((c) => {
      const code = c.charCodeAt(0);
      const plain = code === 9 || code === 10 || (code >= 0x20 && code < 0x7f);
      return plain ? c : `\\x${code.toString(16).padStart(2, "0")}`;
    })
    .join("");

/**
 * The answer as lines: pkt-lines as text (`0000`, `0001`), `agent=` and `session-id=` values
 * replaced, side-band progress left out (only whether any came is told), every pack as `pack: <n> objects`
 * plus the objects it holds (`object <id>`, sorted, a thin pack's bases listed as `base <id>`)
 * and its delta kinds.
 */
function normalize(
  bytes: Uint8Array,
  version: 0 | 1 | 2,
  repoDir: string,
  scratch: string,
  home: string,
  n: number,
): { lines: string[]; progress: boolean } {
  const latin1 = new TextDecoder("latin1");
  const out: string[] = [];
  let at = 0;
  let inPack = false;
  let pack: number[] = [];
  let sawProgress = false;
  const flushPack = () => {
    if (pack.length) out.push(...describePack(new Uint8Array(pack), repoDir, scratch, home, n));
    pack = [];
  };
  while (at + 4 <= bytes.length) {
    const head = latin1.decode(bytes.subarray(at, at + 4));
    if (head === "PACK") {
      // a raw pack (v0 without side-band) runs to the end
      pack.push(...bytes.subarray(at));
      at = bytes.length;
      break;
    }
    const len = Number.parseInt(head, 16);
    if (Number.isNaN(len)) {
      out.push(`<garbage ${shown(latin1.decode(bytes.subarray(at)))}>`);
      at = bytes.length;
      break;
    }
    if (len < 4) {
      if (inPack) {
        flushPack();
        inPack = version !== 2 && len !== 0 ? inPack : false;
      }
      out.push(len === 0 ? "0000" : len === 1 ? "0001" : "0002");
      at += 4;
      continue;
    }
    const payload = bytes.subarray(at + 4, at + len);
    at += len;
    const band = payload[0];
    if (band === 2) {
      // progress is pack-objects' own text, wherever it comes (git's relay_pack_data writes a
      // lazily started `packfile` line after it): only whether there was any is kept
      sawProgress = true;
      continue;
    }
    const packData = version === 2 ? inPack : band === 1 || band === 2 || band === 3;
    if (packData && (band === 1 || band === 2 || band === 3)) {
      if (band === 1) pack.push(...payload.subarray(1));
      else out.push(`band3 ${shown(latin1.decode(payload.subarray(1)))}`);
      inPack = true;
      continue;
    }
    let text = latin1.decode(payload).replace(/\n$/, "");
    text = text.replace(/agent=[^ \0\n]*/g, "agent=<agent>");
    text = text.replace(/session-id=[^ \0\n]*/g, "session-id=<sid>");
    out.push(shown(text));
    if (version === 2 && (text === "packfile" || text === "\u0001packfile")) inPack = true;
  }
  flushPack();
  if (at < bytes.length) out.push(`<truncated ${bytes.length - at}>`);
  return { lines: out, progress: sawProgress };
}

/** A pack as lines: its header count, its objects (sorted) and the delta kinds of its entries. */
function describePack(
  pack: Uint8Array,
  repoDir: string,
  scratch: string,
  home: string,
  n: number,
): string[] {
  if (pack.length < 12) return [`<short pack ${pack.length}>`];
  const count = new DataView(pack.buffer, pack.byteOffset, pack.byteLength).getUint32(8);
  const dir = join(scratch, `idx-${n}`);
  gitOut(home, scratch, ["init", "-q", "--bare", dir]);
  writeFileSync(join(dir, "objects/info/alternates"), `${join(repoDir, ".git/objects")}\n`);
  const r = spawnSync("git", ["index-pack", "--stdin", "--fix-thin"], {
    cwd: dir,
    input: pack,
    env: testEnv(home),
  });
  if (r.status !== 0) return [`pack: ${count} objects`, `<index-pack failed: ${r.stderr}>`];
  const packDir = join(dir, "objects/pack");
  const idx = readdirSync(packDir).find((f) => f.endsWith(".idx"));
  if (!idx) return [`pack: ${count} objects`, "<no idx>"];
  const fixed = new Uint8Array(readFileSync(join(packDir, idx.replace(/\.idx$/, ".pack"))));
  const listed = spawnSync("git", ["show-index"], {
    cwd: dir,
    input: readFileSync(join(packDir, idx)),
    env: testEnv(home),
  })
    .stdout.toString()
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split(" "))
    .map(([offset, id]) => ({ offset: Number(offset), id: id as string }));
  listed.sort((a, b) => a.offset - b.offset);
  const own = listed.slice(0, count);
  const bases = listed.slice(count);
  // whether OFS_DELTA entries were used (the `ofs-delta` capability); which objects git
  // deltifies depends on what its packs held (pack reuse), so REF_DELTA use is not compared
  let ofs = 0;
  for (const { offset } of own) if ((((fixed[offset] ?? 0) >> 4) & 7) === 6) ofs++;
  const ids = own.map((o) => `object ${o.id}`).sort();
  const kinds = `ofs-deltas: ${ofs > 0 ? "yes" : "no"}`;
  return [`pack: ${count} objects`, ...ids, ...bases.map((b) => `base ${b.id}`).sort(), kinds];
}

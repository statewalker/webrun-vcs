/**
 * upload-pack's lazy fetch of absent promisor objects (statewalker/webrun-vcs#521): off by
 * default, as git's upload-pack sets `GIT_NO_LAZY_FETCH=1` (pack-objects then dies `could not
 * fetch <id> from promisor remote`); opted in by the operator (`servedRepositoryOf`'s
 * `lazyFetch`) or, for a local remote, by the client's `GIT_NO_LAZY_FETCH=0`. The promisor URL
 * is the served repository's configuration, so the fetch it makes never carries the
 * operator's or the client's static credentials or headers: a `rec://` connector standing for
 * the promisor host records what each connection was given and serves `lop`, which holds the
 * large blob the served repository lacks. The native twins are in
 * `promisor-remote-capability-native.test.ts` (t5710, git 2.49+).
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromisorFetcher } from "@statewalker/vcs-core";
import {
  createBasePathResolver,
  createDefaultTransports,
  createRepositoryFacade,
  createTransportRefStore,
  type GitConnectRequest,
  type GitTransportRegistry,
  serveGitConnection,
  serveOverDuplex,
} from "@statewalker/vcs-transport";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDuplexPair, openLocalRemote } from "../src/commands/local-transport.js";
import { uploadPackViews } from "../src/commands/served-lazy-fetch.js";
import { type Git, type ServedRepositoryOptions, servedRepositoryOf } from "../src/index.js";
import { openOurs } from "./merge-native-helpers.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { gitOut, testEnv } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

let root: string;
let largeOid: string;
let counter = 0;
const git = (cwd: string, ...args: string[]) => gitOut(root, cwd, args);

const CREDENTIALS = { username: "alice", token: "t0ken" };
const HEADERS = { "X-Token": "s3cret" };

/** What each connection to the promisor host carried. */
let seen: Array<{ host: string; credentials: unknown; headers: unknown }> = [];

/** The client's or operator's transports, plus `rec://`: the promisor host, serving lop. */
function withPromisorHost(base: GitTransportRegistry, host: Git): GitTransportRegistry {
  base.register({
    name: "promisor-host",
    schemes: ["rec"],
    async connect(request: GitConnectRequest) {
      seen.push({
        host: request.url.host ?? "",
        credentials: request.credentials,
        headers: request.headers,
      });
      const lop = await openLocalRemote(host.workingCopy, "../lop");
      const [client, server] = createDuplexPair();
      void serveOverDuplex({
        duplex: server,
        repository: createRepositoryFacade({ history: lop.history }),
        refStore: createTransportRefStore(lop.history.refs),
        service: request.service,
        ...(request.service === "git-upload-pack" && request.protocolVersion === 2
          ? { protocolVersion: "2" as const }
          : {}),
      }).finally(() => server.close?.());
      return { kind: "native", duplex: client, handshake: "implicit" };
    },
  });
  return base;
}

/** A new empty directory opened as ours, in `env`. */
async function client(env: Record<string, string> = {}): Promise<{ g: Git; dir: string }> {
  const dir = `c${counter++}`;
  mkdirSync(join(root, dir));
  git(join(root, dir), "init", "-q");
  const g = await openOurs(
    root,
    createNodeGitHostEnvironment({ env: testEnv(root, env) }),
    undefined,
    dir,
  );
  return { g, dir };
}

/** git:// transports whose daemon serves `servedRepositoryOf(<root>/<path>, options)`. */
async function servedTransports(options: ServedRepositoryOptions): Promise<GitTransportRegistry> {
  const { g: host } = await client();
  const resolveRepository = createBasePathResolver({
    files: createNodeFilesApi({ rootDir: root }),
    exportAll: true,
    openRepository: async (gitDir) => {
      const opened = await openLocalRemote(host.workingCopy, `..${gitDir}`).catch(() => undefined);
      return opened && servedRepositoryOf(opened, options);
    },
  });
  return createDefaultTransports({
    openSocket: async () => {
      const [c, s] = createDuplexPair();
      void serveGitConnection({ duplex: s, resolveRepository });
      return c;
    },
  });
}

/**
 * A fresh copy of the served repository (a lazy fetch stores what it fetched there, as git's
 * does), named as returned.
 */
function freshServer(): string {
  const name = `server${counter++}`;
  execFileSync("cp", ["-a", join(root, "server.pristine"), join(root, name)]);
  return name;
}

/** Whether the clone in `dir` holds the large blob (the server's pack carried it). */
function hasLarge(dir: string): boolean {
  try {
    git(join(root, dir), "cat-file", "-e", largeOid);
    return true;
  } catch {
    return false;
  }
}

describeGit("upload-pack's lazy fetch of absent promisor objects", () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "upload-pack-lazy-"));
    const template = join(root, "template");
    git(root, "init", "-q", "-b", "main", template);
    writeFileSync(join(template, "small"), "small\n");
    writeFileSync(join(template, "large"), "x".repeat(10240));
    git(template, "add", ".");
    git(template, "commit", "-qm", "files");
    largeOid = git(template, "rev-parse", "HEAD:large").trim();
    // lop holds the large blob alone
    git(root, "init", "-q", "--bare", "lop");
    git(join(root, "lop"), "hash-object", "-w", join(template, "large"));
    // the served repository: everything but the large blob, in a promisor pack
    git(root, "clone", "-q", "--bare", "--no-local", template, "server.pristine");
    const server = join(root, "server.pristine");
    mkdirSync(join(root, "filtered"));
    git(
      server,
      "-c",
      "repack.writebitmaps=false",
      "repack",
      "-a",
      "-d",
      "-q",
      "--filter=blob:limit=5k",
      `--filter-to=${join(root, "filtered", "pack")}`,
    );
    for (const pack of execFileSync("ls", [join(server, "objects", "pack")])
      .toString()
      .split("\n")) {
      if (pack.endsWith(".pack")) {
        writeFileSync(join(server, "objects", "pack", pack.replace(/\.pack$/, ".promisor")), "");
      }
    }
    git(server, "remote", "add", "lop", "rec://promisor.example/lop");
    git(server, "config", "remote.lop.promisor", "true");
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  /**
   * The band-2 messages less pack-objects' progress phases ("Enumerating objects", "Counting
   * objects"), which come first since upload-pack relays its --progress (git dies inside
   * "Counting objects", at the missing object's check_object; ours once the phase is done).
   */
  const withoutPhases = (messages: string[]) =>
    messages.filter((m) => !/^(Enumerating|Counting|Compressing) objects/.test(m));

  describe("served (servedRepositoryOf)", () => {
    it("without lazyFetch: pack-objects dies as git's under GIT_NO_LAZY_FETCH", async () => {
      seen = [];
      const progress: string[] = [];
      const { g, dir } = await client();
      const transports = await servedTransports({});
      const error = await g
        .clone()
        .setURI(`git://localhost/${freshServer()}`)
        .setTransports(withPromisorHost(transports, g))
        .setProgressMessageCallback((m) => progress.push(m))
        .call()
        .then(
          () => undefined,
          (e: unknown) => String(e),
        );
      // pack-objects' death on the progress band, upload-pack's abort as the error
      expect(error).toContain("aborting due to possible repository corruption");
      // pack-objects' stderr on the progress band, as git's promisor_remote_get_direct
      expect(withoutPhases(progress)).toEqual([
        "warning: lazy fetching disabled; some objects may not be available",
        `fatal: could not fetch ${largeOid} from promisor remote`,
      ]);
      expect(seen).toEqual([]);
      expect(hasLarge(dir)).toBe(false);
    });

    it("lazyFetch: fetched through the operator's transports, without static credentials", async () => {
      seen = [];
      const { g, dir } = await client();
      const { g: operator } = await client();
      const transports = await servedTransports({
        lazyFetch: { transports: withPromisorHost(createDefaultTransports(), operator) },
      });
      await g
        .clone()
        .setURI(`git://localhost/${freshServer()}`)
        .setCredentials(CREDENTIALS)
        .setHeaders(HEADERS)
        .setTransports(transports)
        .call();
      expect(hasLarge(dir)).toBe(true);
      expect(seen.length).toBeGreaterThan(0);
      for (const request of seen) {
        expect(request).toEqual({
          host: "promisor.example",
          credentials: undefined,
          headers: undefined,
        });
      }
    });
  });

  it("the store's own fetcher stays as it is, and the facade receive-pack reads never fetches", async () => {
    seen = [];
    const { g: host } = await client();
    const { g: operator } = await client();
    const opened = await openLocalRemote(host.workingCopy, `../${freshServer()}`);
    const promisor = opened.history.objects?.promisor;
    expect(promisor).toBeDefined();
    // a fetcher some other reader of the store installed (a command's, with its credentials)
    let asked = 0;
    const own: PromisorFetcher = {
      hasPromisorRemote: () => true,
      invalidate: () => {},
      async fetch(ids) {
        asked++;
        return ids;
      },
    };
    promisor?.setFetcher(own);
    const served = await servedRepositoryOf(opened, {
      lazyFetch: { transports: withPromisorHost(createDefaultTransports(), operator) },
    });
    // receive-pack's facade: the absent blob is absent, nothing asked of any fetcher
    expect(await served.repository.has(largeOid)).toBe(false);
    const read = await served.repository.loadObject?.(largeOid).catch((e: unknown) => e);
    expect(read).toBeUndefined();
    expect(await opened.history.blobs.has(largeOid)).toBe(false);
    const [c, s] = createDuplexPair();
    void serveGitConnection({ duplex: s, resolveRepository: async () => served });
    const { g, dir } = await client();
    await g
      .clone()
      .setURI("git://localhost/server")
      .setTransports(createDefaultTransports({ openSocket: async () => c }))
      .call();
    // upload-pack fetched through its own view; the store's promisor still has its fetcher
    expect(hasLarge(dir)).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    expect(promisor?.fetcher).toBe(own);
    expect(asked).toBe(0);
  });

  describe("local remote (in-process upload-pack)", () => {
    it("without GIT_NO_LAZY_FETCH=0: refused as git's", async () => {
      seen = [];
      const progress: string[] = [];
      const { g, dir } = await client();
      const error = await g
        .clone()
        .setURI(`../${freshServer()}`)
        .setLocal(false)
        .setTransports(withPromisorHost(createDefaultTransports(), g))
        .setProgressMessageCallback((m) => progress.push(m))
        .call()
        .then(
          () => undefined,
          (e: unknown) => String(e),
        );
      expect(error).toContain("aborting due to possible repository corruption");
      // pack-objects' stderr on the progress band, as git's promisor_remote_get_direct
      expect(withoutPhases(progress)).toEqual([
        "warning: lazy fetching disabled; some objects may not be available",
        `fatal: could not fetch ${largeOid} from promisor remote`,
      ]);
      expect(seen).toEqual([]);
      expect(hasLarge(dir)).toBe(false);
    });

    it("GIT_NO_LAZY_FETCH=0: fetched through the client's transports, never its credentials", async () => {
      seen = [];
      const { g, dir } = await client({ GIT_NO_LAZY_FETCH: "0" });
      await g
        .clone()
        .setURI(`../${freshServer()}`)
        .setLocal(false)
        .setCredentials(CREDENTIALS)
        .setHeaders(HEADERS)
        .setTransports(withPromisorHost(createDefaultTransports(), g))
        .call();
      expect(hasLarge(dir)).toBe(true);
      expect(seen.length).toBeGreaterThan(0);
      for (const request of seen) {
        expect(request).toEqual({
          host: "promisor.example",
          credentials: undefined,
          headers: undefined,
        });
      }
    });
  });

  describe("upload-pack's views (statewalker/webrun-vcs#609)", () => {
    it("each connection's view warns once however often it refuses, the store's never", async () => {
      const { g: host } = await client();
      const opened = await openLocalRemote(host.workingCopy, `../${freshServer()}`);
      const views = await uploadPackViews(opened, undefined, undefined);
      expect(views).toBeDefined();
      for (let connection = 0; connection < 3; connection++) {
        const view = views?.();
        for (let read = 0; read < 3; read++) {
          await view?.objects?.get(largeOid).catch(() => undefined);
        }
        expect(view?.objects?.promisor?.warnings).toEqual([
          "warning: lazy fetching disabled; some objects may not be available",
        ]);
      }
      expect(opened.history.objects?.promisor?.warnings).toEqual([]);
    });

    it("a push builds no upload-pack view; each upload-pack connection gets its own", async () => {
      const { g: host } = await client();
      const name = freshServer();
      const opened = await openLocalRemote(host.workingCopy, `../${name}`);
      const promisor = opened.history.objects?.promisor;
      expect(promisor).toBeDefined();
      // what deciding upload-pack's view lists first (receive-pack lists nothing of it)
      const promisorPacks = vi.spyOn(promisor as NonNullable<typeof promisor>, "promisorPacks");
      const served = await servedRepositoryOf(opened, {});
      const serve = () => {
        const [c, s] = createDuplexPair();
        void serveGitConnection({
          duplex: s,
          resolveRepository: async () => served,
          enableReceivePack: true,
        });
        return createDefaultTransports({ openSocket: async () => c });
      };
      // a push of an unrelated history
      const { g: pusher, dir } = await client();
      writeFileSync(join(root, dir, "f"), "f\n");
      git(join(root, dir), "add", "f");
      git(join(root, dir), "commit", "-qm", "f");
      await pusher
        .push()
        .setRemote(`git://localhost/${name}`)
        .setRefSpecs("HEAD:refs/heads/pushed")
        .setTransports(serve())
        .call();
      expect(promisorPacks).not.toHaveBeenCalled();
      // two upload-pack connections, each refused with its own warning
      for (let connection = 0; connection < 2; connection++) {
        const progress: string[] = [];
        const { g } = await client();
        await g
          .clone()
          .setURI(`git://localhost/${name}`)
          .setTransports(serve())
          .setProgressMessageCallback((m) => progress.push(m))
          .call()
          .catch(() => undefined);
        expect(withoutPhases(progress)).toEqual([
          "warning: lazy fetching disabled; some objects may not be available",
          `fatal: could not fetch ${largeOid} from promisor remote`,
        ]);
      }
      // decided once, for the first one
      expect(promisorPacks).toHaveBeenCalledTimes(1);
    });
  });
});

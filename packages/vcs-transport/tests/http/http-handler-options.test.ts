/**
 * Factory option forwarding (statewalker/webrun-vcs#981): `createHttpHandler`, `createFetchHandler`,
 * and `createGitHttpServer` accept the full `HttpServerOptions` set and forward every upload-pack
 * option cleanly.
 */

import {
  createMemoryHistoryWithOperations,
  type ExportOptions,
  type MemoryProfile,
  SMALL_HOST_MEMORY_PROFILE,
} from "@statewalker/vcs-core";
import { describe, expect, it } from "vitest";

import {
  createFetchHandler,
  createGitHttpServer,
  createHttpHandler,
  createRepositoryFacade,
  type HttpHandlerOptions,
  type HttpRequest,
  type HttpResponse,
} from "../../src/index.js";
import { encodeDelim, encodeFlush, encodePacketLine } from "../../src/protocol/pkt-line-codec.js";
import { commitInRepo, createTransportRefStore, createTransportRepo } from "../interop/helpers.js";

const dec = new TextDecoder();

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

async function bodyBytes(response: HttpResponse): Promise<Uint8Array> {
  return response.body instanceof ReadableStream
    ? new Uint8Array(await new Response(response.body).arrayBuffer())
    : response.body;
}

const V2_HEADERS = { "git-protocol": "version=2" };

const infoRefsReq = (headers: Record<string, string> = {}): HttpRequest => ({
  method: "GET",
  path: "/repo.git/info/refs",
  query: { service: "git-upload-pack" },
  headers,
});

const uploadPackPost = (body: Uint8Array, headers: Record<string, string> = {}): HttpRequest => ({
  method: "POST",
  path: "/repo.git/git-upload-pack",
  query: {},
  headers,
  body: new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(body);
      controller.close();
    },
  }),
});

type Adapter = (request: HttpRequest) => Promise<HttpResponse>;

const factories: Record<string, (options: HttpHandlerOptions) => Adapter> = {
  createHttpHandler: (options) => createHttpHandler(options),
  createFetchHandler: (options) => {
    const fetchHandler = createFetchHandler(options);
    return async (request) => {
      const url = new URL(`http://localhost${request.path}`);
      for (const [k, v] of Object.entries(request.query)) url.searchParams.set(k, v);
      const init: RequestInit & { duplex?: "half" } = {
        method: request.method,
        headers: request.headers,
      };
      if (request.body) {
        init.body = request.body;
        init.duplex = "half";
      }
      const res = await fetchHandler(new Request(url, init));
      const outHeaders: Record<string, string> = {};
      res.headers.forEach((value, key) => {
        outHeaders[key] = value;
      });
      return {
        status: res.status,
        headers: outHeaders,
        body: new Uint8Array(await res.arrayBuffer()),
      };
    };
  },
  createGitHttpServer: (options) => {
    const server = createGitHttpServer(options);
    return (request) => server.handleRequest(request);
  },
};

async function setupRepo() {
  const repo = await createTransportRepo();
  const c1 = await commitInRepo(repo, "c1", { "a.txt": "hello\n" });
  const c2 = await commitInRepo(repo, "c2", { "a.txt": "world\n" }, [c1]);
  await repo.refStore.update("refs/heads/main", c2);
  await repo.history.refs.setSymbolic("HEAD", "refs/heads/main");
  const resolveRepository: HttpHandlerOptions["resolveRepository"] = async () => ({
    repository: repo.facade,
    refStore: repo.refStore,
  });
  return { repo, c1, c2, resolveRepository };
}

const CUSTOM_PROFILE: MemoryProfile = { ...SMALL_HOST_MEMORY_PROFILE, deltaWindow: 1 << 20 };

describe("HTTP factories forward all HttpServerOptions (statewalker/webrun-vcs#981)", () => {
  for (const [name, make] of Object.entries(factories)) {
    it(`${name} forwards capabilities, namespace, uploadPackRequestPolicy, and requestPolicy precedence`, async () => {
      const { repo, c2, resolveRepository } = await setupRepo();
      await repo.refStore.update("refs/namespaces/tenant-a/refs/heads/scoped", c2);

      const customCaps = make({
        resolveRepository,
        capabilities: ["multi_ack_detailed", "ofs-delta", "side-band-64k"],
      });
      const capsText = dec.decode(await bodyBytes(await customCaps(infoRefsReq())));
      expect(capsText).toContain("side-band-64k ofs-delta multi_ack_detailed");
      expect(capsText).not.toContain("shallow");

      const namespaced = make({ resolveRepository, namespace: "tenant-a" });
      const nsText = dec.decode(await bodyBytes(await namespaced(infoRefsReq())));
      expect(nsText).toContain("refs/heads/scoped");
      expect(nsText).not.toContain("refs/heads/main");

      const policyOnly = make({
        resolveRepository,
        uploadPackRequestPolicy: "REACHABLE_COMMIT",
      });
      expect(dec.decode(await bodyBytes(await policyOnly(infoRefsReq())))).toContain(
        "allow-reachable-sha1-in-want",
      );

      const overridden = make({
        resolveRepository,
        requestPolicy: "ADVERTISED",
        uploadPackRequestPolicy: "ANY",
      });
      const overriddenText = dec.decode(await bodyBytes(await overridden(infoRefsReq())));
      expect(overriddenText).not.toContain("allow-any-sha1-in-want");
      expect(overriddenText).not.toContain("allow-tip-sha1-in-want");
    });

    it(`${name} forwards keepAliveMs during stalled pack export`, async () => {
      const history = createMemoryHistoryWithOperations();
      await history.initialize();
      const origExport = history.serialization.exportPack.bind(history.serialization);
      history.serialization.exportPack = async function* (wants, haves, opts?: ExportOptions) {
        await new Promise((r) => setTimeout(r, 25));
        yield* origExport(wants, haves, opts);
      };
      const facade = createRepositoryFacade({ history });
      const refStore = createTransportRefStore(history.refs);
      const repo = {
        history,
        facade,
        refStore,
        imports: [],
        close: () => history.close(),
      };
      const tip = await commitInRepo(repo, "c1", { "a.txt": "hello\n" });
      await repo.refStore.update("refs/heads/main", tip);

      const handler = make({
        resolveRepository: async () => ({ repository: repo.facade, refStore: repo.refStore }),
        keepAliveMs: 5,
      });
      const body = concat([
        encodePacketLine(`want ${tip} side-band-64k ofs-delta\n`),
        encodeFlush(),
        encodePacketLine("done\n"),
      ]);
      const response = await handler(uploadPackPost(body));
      expect(response.status).toBe(200);
      const raw = dec.decode(await bodyBytes(response));
      expect(raw).toContain("0005\x01");
      expect(raw).toContain("PACK");
    });

    it(`${name} forwards v2 capability, packfile-uris, bundle-uri, SID, and promisor options`, async () => {
      const { resolveRepository } = await setupRepo();
      const handler = make({
        resolveRepository,
        allowRefInWant: true,
        allowSidebandAll: true,
        blobPackfileUris: ["0000000000000000000000000000000000000001 p1 https://example.com/p1"],
        bundleUris: ["bundle.b1.uri=https://example.com/b1"],
        advertiseSID: true,
        sessionId: "sid-981",
        promisorRemoteInfo: "name=origin",
      });

      const v0 = dec.decode(await bodyBytes(await handler(infoRefsReq())));
      expect(v0).toContain("session-id=sid-981");

      const v2 = dec.decode(await bodyBytes(await handler(infoRefsReq(V2_HEADERS))));
      expect(v2).toMatch(/fetch=[^\n]*ref-in-want/);
      expect(v2).toMatch(/fetch=[^\n]*sideband-all/);
      expect(v2).toMatch(/fetch=[^\n]*packfile-uris/);
      expect(v2).toContain("bundle-uri");
      expect(v2).toContain("session-id=sid-981");
      expect(v2).toContain("promisor-remote=name=origin");
    });

    it(`${name} forwards acknowledgeEveryHave and uploadPackBefore245`, async () => {
      const { c1, c2, resolveRepository } = await setupRepo();

      const ackHandler = make({ resolveRepository, acknowledgeEveryHave: true });
      const ackBody = concat([
        encodePacketLine("command=fetch\n"),
        encodePacketLine("object-format=sha1\n"),
        encodeDelim(),
        encodePacketLine("wait-for-done\n"),
        encodePacketLine(`have ${c2}\n`),
        encodePacketLine(`have ${"2".repeat(40)}\n`),
        encodePacketLine(`have ${c1}\n`),
        encodePacketLine(`have ${c2}\n`),
        encodeFlush(),
      ]);
      const ackText = dec.decode(
        await bodyBytes(await ackHandler(uploadPackPost(ackBody, V2_HEADERS))),
      );
      expect(ackText).toContain(`ACK ${c2}\n`);
      expect(ackText).toContain(`ACK ${c1}\n`);
      expect(ackText.split(`ACK ${c2}`).length - 1).toBe(2);

      const legacyHandler = make({
        resolveRepository,
        allowRefInWant: true,
        uploadPackBefore245: true,
      });
      const legacyBody = concat([
        encodePacketLine("command=fetch\n"),
        encodePacketLine("object-format=sha1\n"),
        encodeDelim(),
        encodePacketLine("want-ref refs/heads/main\n"),
        encodePacketLine("want-ref refs/heads/main\n"),
        encodePacketLine("ofs-delta\n"),
        encodePacketLine("no-progress\n"),
        encodePacketLine("done\n"),
        encodeFlush(),
      ]);
      const legacyRes = await legacyHandler(uploadPackPost(legacyBody, V2_HEADERS));
      expect(legacyRes.status).toBe(200);
      expect(dec.decode(await bodyBytes(legacyRes))).toContain("PACK");
    });

    it(`${name} forwards memory and packObjectsHook`, async () => {
      const history = createMemoryHistoryWithOperations();
      await history.initialize();
      const exportedProfiles: Array<MemoryProfile | undefined> = [];
      const origExport = history.serialization.exportPack.bind(history.serialization);
      history.serialization.exportPack = (wants, haves, opts?: ExportOptions) => {
        exportedProfiles.push(opts?.memory);
        return origExport(wants, haves, opts);
      };
      const refStore = createTransportRefStore(history.refs);
      const facade = createRepositoryFacade({ history });
      const repo = {
        history,
        facade,
        refStore,
        imports: [],
        close: () => history.close(),
      };
      const tip = await commitInRepo(repo, "c1", { "a.txt": "hello\n" });
      await refStore.update("refs/heads/main", tip);

      let hookCalls = 0;
      const handler = make({
        resolveRepository: async () => ({ repository: facade, refStore }),
        memory: CUSTOM_PROFILE,
        packObjectsHook: async () => {
          hookCalls += 1;
          return {
            stdout: (async function* () {
              yield concat([
                new Uint8Array([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, 0, 0, 0, 0]),
                new Uint8Array(20),
              ]);
            })(),
            wait: async () => 0,
          };
        },
      });

      const v0Body = concat([
        encodePacketLine(`want ${tip} side-band-64k ofs-delta\n`),
        encodeFlush(),
        encodePacketLine("done\n"),
      ]);
      const hookRes = await handler(uploadPackPost(v0Body));
      expect(hookRes.status).toBe(200);
      expect(dec.decode(await bodyBytes(hookRes))).toContain("PACK");
      expect(hookCalls).toBe(1);

      const memOnly = make({
        resolveRepository: async () => ({ repository: facade, refStore }),
        memory: CUSTOM_PROFILE,
      });
      const memRes = await memOnly(uploadPackPost(v0Body));
      expect(memRes.status).toBe(200);
      await bodyBytes(memRes);
      expect(exportedProfiles).toEqual([CUSTOM_PROFILE]);
    });
  }
});

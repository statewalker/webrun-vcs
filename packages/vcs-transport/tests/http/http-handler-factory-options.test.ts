/**
 * The HTTP handler factories take every server option (statewalker/webrun-vcs#981):
 * `createHttpHandler` (and so `createFetchHandler`) and `createGitHttpServer` accept what
 * `HttpServerOptions` holds, and every request is served with it. Their `capabilities` is v0
 * upload-pack's list, derived per repository unless given (statewalker/webrun-vcs#985).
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
  type GitHttpServerOptions,
  type HttpHandlerOptions,
  type HttpRequest,
  type HttpResponse,
  type HttpServerOptions,
} from "../../src/index.js";
import { encodeFlush, encodePacketLine } from "../../src/protocol/pkt-line-codec.js";
import { commitInRepo, createTransportRefStore } from "../interop/helpers.js";

const dec = new TextDecoder();

// Every server option but the derived capabilities is a factory option (a type check).
type FactoryServerOptions = Omit<HttpServerOptions, "capabilities" | "logger">;
const _handlerTakesAll = (o: FactoryServerOptions): Omit<HttpHandlerOptions, "resolveRepository"> =>
  o;
const _serverTakesAll = (
  o: FactoryServerOptions,
): Omit<GitHttpServerOptions, "resolveRepository"> => o;
void _handlerTakesAll;
void _serverTakesAll;

async function text(response: HttpResponse): Promise<string> {
  const bytes =
    response.body instanceof ReadableStream
      ? new Uint8Array(await new Response(response.body).arrayBuffer())
      : response.body;
  return dec.decode(bytes);
}

const infoRefs = (headers: Record<string, string> = {}): HttpRequest => ({
  method: "GET",
  path: "/repo.git/info/refs",
  query: { service: "git-upload-pack" },
  headers,
});

const v0Fetch = (want: string): HttpRequest => {
  const body = new Uint8Array([
    ...encodePacketLine(`want ${want} side-band-64k ofs-delta\n`),
    ...encodeFlush(),
    ...encodePacketLine("done\n"),
  ]);
  return {
    method: "POST",
    path: "/repo.git/git-upload-pack",
    query: {},
    headers: {},
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(body);
        controller.close();
      },
    }),
  };
};

/** A served repository with `main` and a namespaced branch; records each export's profile. */
async function served() {
  const history = createMemoryHistoryWithOperations();
  await history.initialize();
  const exported: Array<MemoryProfile | undefined> = [];
  const serialization = history.serialization;
  const exportPack = serialization.exportPack.bind(serialization);
  serialization.exportPack = (wants, haves, opts?: ExportOptions) => {
    exported.push(opts?.memory);
    return exportPack(wants, haves, opts);
  };
  const { createRepositoryFacade } = await import("../../src/index.js");
  const repo = {
    history,
    facade: createRepositoryFacade({ history }),
    refStore: createTransportRefStore(history.refs),
    imports: [],
    close: () => history.close(),
  };
  const tip = await commitInRepo(repo, "c1", { "a.txt": "hello\n" });
  await repo.refStore.update("refs/heads/main", tip);
  await repo.refStore.update("refs/namespaces/ns/refs/heads/side", tip);
  const resolveRepository = async () => ({ repository: repo.facade, refStore: repo.refStore });
  return { tip, resolveRepository, exported };
}

type Options = Omit<GitHttpServerOptions, "resolveRepository">;
const factories: Record<
  string,
  (
    resolveRepository: Awaited<ReturnType<typeof served>>["resolveRepository"],
    options: Options,
  ) => (request: HttpRequest) => Promise<HttpResponse>
> = {
  createHttpHandler: (resolveRepository, options) =>
    createHttpHandler({ resolveRepository, ...options }),
  createGitHttpServer: (resolveRepository, options) => {
    const server = createGitHttpServer({ resolveRepository, ...options });
    return (request) => server.handleRequest(request);
  },
};

describe("handler factories take every server option (statewalker/webrun-vcs#981)", () => {
  for (const [name, make] of Object.entries(factories)) {
    it(`${name}: the v2 advertisement options`, async () => {
      const { resolveRepository } = await served();
      const handler = make(resolveRepository, {
        allowRefInWant: true,
        allowSidebandAll: true,
        blobPackfileUris: [`${"1".repeat(40)} ${"2".repeat(40)} https://cdn.example/p.pack`],
        advertiseSID: true,
        sessionId: "sid-981",
        bundleUris: [],
        promisorRemoteInfo: "name=origin,url=https://example.com/repo.git",
      });
      const adv = await text(await handler(infoRefs({ "git-protocol": "version=2" })));
      expect(adv).toMatch(/fetch=[^\n]*ref-in-want/);
      expect(adv).toMatch(/fetch=[^\n]*sideband-all/);
      expect(adv).toMatch(/fetch=[^\n]*packfile-uris/);
      expect(adv).toContain("session-id=sid-981");
      expect(adv).toContain("bundle-uri");
      expect(adv).toContain("promisor-remote=name=origin");
    });

    it(`${name}: uploadPackRequestPolicy sets the v0 want policy`, async () => {
      const { resolveRepository } = await served();
      const plain = await text(await make(resolveRepository, {})(infoRefs()));
      expect(plain).not.toContain("allow-tip-sha1-in-want");
      const tip = await text(
        await make(resolveRepository, { uploadPackRequestPolicy: "TIP" })(infoRefs()),
      );
      expect(tip).toContain("allow-tip-sha1-in-want");
    });

    it(`${name}: namespace serves only the namespace's refs`, async () => {
      const { resolveRepository } = await served();
      const adv = await text(await make(resolveRepository, { namespace: "ns" })(infoRefs()));
      expect(adv).toContain("refs/heads/side");
      expect(adv).not.toContain("refs/heads/main");
    });

    it(`${name}: memory bounds the served pack`, async () => {
      const { tip, resolveRepository, exported } = await served();
      const handler = make(resolveRepository, { memory: SMALL_HOST_MEMORY_PROFILE });
      expect(await text(await handler(v0Fetch(tip)))).toContain("PACK");
      expect(exported).toEqual([SMALL_HOST_MEMORY_PROFILE]);
    });
  }
});

describe("an explicit capabilities list (statewalker/webrun-vcs#985)", () => {
  const withFetch: typeof factories = {
    ...factories,
    createFetchHandler: (resolveRepository, options) => {
      const handler = createFetchHandler({ resolveRepository, ...options });
      return async (request) => {
        const query = new URLSearchParams(request.query).toString();
        const response = await handler(
          new Request(`http://localhost${request.path}${query ? `?${query}` : ""}`, {
            method: request.method,
            headers: request.headers,
          }),
        );
        return {
          status: response.status,
          headers: {},
          body: new Uint8Array(await response.arrayBuffer()),
        };
      };
    },
  };
  for (const [name, make] of Object.entries(withFetch)) {
    it(`${name}: v0 upload-pack advertises the given list, not the derived one`, async () => {
      const { resolveRepository } = await served();
      const derived = await text(await make(resolveRepository, {})(infoRefs()));
      expect(derived).toContain("shallow");
      const given = await text(
        await make(resolveRepository, {
          capabilities: ["multi_ack_detailed", "ofs-delta", "side-band-64k"],
        })(infoRefs()),
      );
      expect(given).toContain("side-band-64k ofs-delta multi_ack_detailed");
      expect(given).not.toContain("shallow");
    });

    it(`${name}: receive-pack keeps its own capabilities`, async () => {
      const { resolveRepository } = await served();
      const request: HttpRequest = {
        method: "GET",
        path: "/repo.git/info/refs",
        query: { service: "git-receive-pack" },
        headers: {},
      };
      const adv = await text(
        await make(resolveRepository, { capabilities: ["ofs-delta", "side-band-64k"] })(request),
      );
      expect(adv).toContain("report-status");
    });
  }
});

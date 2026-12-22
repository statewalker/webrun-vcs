/**
 * Partial fetches through the handler factories (statewalker/webrun-vcs#973): a handler made
 * by `createHttpHandler` or `createGitHttpServer` with `uploadPackFilter` advertises `filter`
 * and serves `filter blob:none` without blobs, as `handleUploadPack*` given the option do.
 * Without it, `filter` is not advertised and every blob is sent.
 */
import { describe, expect, it } from "vitest";

import {
  createGitHttpServer,
  createHttpHandler,
  type HttpRequest,
  type HttpResponse,
} from "../../src/index.js";
import { encodeDelim, encodeFlush, encodePacketLine } from "../../src/protocol/pkt-line-codec.js";
import { commitInRepo, createTransportRepo } from "../interop/helpers.js";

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

/** The object count of the pack in a side-band response (its `PACK` header). */
function packObjectCount(bytes: Uint8Array): number {
  const text = dec.decode(bytes);
  const at = text.indexOf("PACK");
  expect(at).toBeGreaterThanOrEqual(0);
  const view = new DataView(bytes.buffer, bytes.byteOffset + at);
  return view.getUint32(8);
}

const V2 = { "git-protocol": "version=2" };

const infoRefs = (headers: Record<string, string> = {}): HttpRequest => ({
  method: "GET",
  path: "/repo.git/info/refs",
  query: { service: "git-upload-pack" },
  headers,
});

const fetchRequest = (args: string[], headers: Record<string, string>): HttpRequest => {
  const body = concat(
    headers === V2
      ? [
          encodePacketLine("command=fetch\n"),
          encodePacketLine("object-format=sha1\n"),
          encodeDelim(),
          ...args.map((a) => encodePacketLine(`${a}\n`)),
          encodeFlush(),
        ]
      : [...args.map((a) => encodePacketLine(`${a}\n`)), encodeFlush(), encodePacketLine("done\n")],
  );
  return {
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
  };
};

/** One commit holding one blob: three objects, two without the blob. */
async function repository() {
  const repo = await createTransportRepo();
  const tip = await commitInRepo(repo, "c1", { "a.txt": "hello\n" });
  await repo.refStore.update("refs/heads/main", tip);
  await repo.history.refs.setSymbolic("HEAD", "refs/heads/main");
  const resolveRepository = async () => ({ repository: repo.facade, refStore: repo.refStore });
  return { tip, resolveRepository };
}

const handlers = {
  createHttpHandler: (
    resolveRepository: Awaited<ReturnType<typeof repository>>["resolveRepository"],
    filtering: boolean,
  ) =>
    createHttpHandler({
      resolveRepository,
      ...(filtering ? { uploadPackFilter: { allowFilter: true } } : {}),
    }),
  createGitHttpServer: (
    resolveRepository: Awaited<ReturnType<typeof repository>>["resolveRepository"],
    filtering: boolean,
  ) => {
    const server = createGitHttpServer({
      resolveRepository,
      ...(filtering ? { uploadPackFilter: { allowFilter: true } } : {}),
    });
    return (request: HttpRequest) => server.handleRequest(request);
  },
};

describe("handler factories serve partial fetches (statewalker/webrun-vcs#973)", () => {
  for (const [name, make] of Object.entries(handlers)) {
    it(`${name} with uploadPackFilter advertises filter over v0 and v2`, async () => {
      const { resolveRepository } = await repository();
      const handler = make(resolveRepository, true);
      const v0 = dec.decode(await bodyBytes(await handler(infoRefs())));
      expect(v0).toContain(" filter");
      const v2 = dec.decode(await bodyBytes(await handler(infoRefs(V2))));
      expect(v2).toMatch(/fetch=[^\n]*filter/);
    });

    it(`${name} with uploadPackFilter serves blob:none without blobs (v2)`, async () => {
      const { tip, resolveRepository } = await repository();
      const handler = make(resolveRepository, true);
      const response = await handler(
        fetchRequest([`want ${tip}`, "ofs-delta", "no-progress", "filter blob:none", "done"], V2),
      );
      expect(response.status).toBe(200);
      expect(packObjectCount(await bodyBytes(response))).toBe(2);
    });

    it(`${name} with uploadPackFilter serves blob:none without blobs (v0)`, async () => {
      const { tip, resolveRepository } = await repository();
      const handler = make(resolveRepository, true);
      const response = await handler(
        fetchRequest([`want ${tip} side-band-64k ofs-delta filter`, "filter blob:none"], {}),
      );
      expect(response.status).toBe(200);
      expect(packObjectCount(await bodyBytes(response))).toBe(2);
    });

    it(`${name} without uploadPackFilter advertises no filter`, async () => {
      const { resolveRepository } = await repository();
      const handler = make(resolveRepository, false);
      const v0 = dec.decode(await bodyBytes(await handler(infoRefs())));
      expect(v0).not.toContain(" filter");
      const v2 = dec.decode(await bodyBytes(await handler(infoRefs(V2))));
      expect(v2).not.toMatch(/fetch=[^\n]*filter/);
    });
  }
});

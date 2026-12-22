/**
 * Served packs under the host's `MemoryProfile` (statewalker/webrun-vcs#976): a facade given
 * `memory`, or an HTTP server given `memory`, writes every upload-pack pack with it (the delta
 * window and cache, the big-file threshold), over protocol v0 and v2. Without either, the
 * pack is written as before, with no profile.
 */
import {
  createMemoryHistoryWithOperations,
  type ExportOptions,
  type MemoryProfile,
  SMALL_HOST_MEMORY_PROFILE,
} from "@statewalker/vcs-core";
import { describe, expect, it } from "vitest";

import {
  createHttpHandler,
  createRepositoryFacade,
  type HttpRequest,
  type HttpResponse,
} from "../../src/index.js";
import { encodeDelim, encodeFlush, encodePacketLine } from "../../src/protocol/pkt-line-codec.js";
import { commitInRepo, createTransportRefStore } from "../interop/helpers.js";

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

async function bodyText(response: HttpResponse): Promise<string> {
  const bytes =
    response.body instanceof ReadableStream
      ? new Uint8Array(await new Response(response.body).arrayBuffer())
      : response.body;
  return dec.decode(bytes);
}

const post = (body: Uint8Array, headers: Record<string, string> = {}): HttpRequest => ({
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

const v0Fetch = (want: string) =>
  post(
    concat([
      encodePacketLine(`want ${want} side-band-64k ofs-delta\n`),
      encodeFlush(),
      encodePacketLine("done\n"),
    ]),
  );

const v2Fetch = (want: string) =>
  post(
    concat([
      encodePacketLine("command=fetch\n"),
      encodePacketLine("object-format=sha1\n"),
      encodeDelim(),
      ...[`want ${want}`, "ofs-delta", "no-progress", "done"].map((a) =>
        encodePacketLine(`${a}\n`),
      ),
      encodeFlush(),
    ]),
    { "git-protocol": "version=2" },
  );

/** A served repository whose pack writer records the profile each export was given. */
async function served(options: { facadeMemory?: MemoryProfile; serverMemory?: MemoryProfile }) {
  const history = createMemoryHistoryWithOperations();
  await history.initialize();
  const exported: Array<MemoryProfile | undefined> = [];
  const serialization = history.serialization;
  const exportPack = serialization.exportPack.bind(serialization);
  serialization.exportPack = (wants, haves, opts?: ExportOptions) => {
    exported.push(opts?.memory);
    return exportPack(wants, haves, opts);
  };
  const repo = {
    history,
    facade: createRepositoryFacade({
      history,
      ...(options.facadeMemory ? { memory: options.facadeMemory } : {}),
    }),
    refStore: createTransportRefStore(history.refs),
    imports: [],
    close: () => history.close(),
  };
  const tip = await commitInRepo(repo, "c1", { "a.txt": "hello\n" });
  await repo.refStore.update("refs/heads/main", tip);
  const handler = createHttpHandler({
    resolveRepository: async () => ({ repository: repo.facade, refStore: repo.refStore }),
    ...(options.serverMemory ? { memory: options.serverMemory } : {}),
  });
  return { handler, tip, exported };
}

const PROFILE: MemoryProfile = { ...SMALL_HOST_MEMORY_PROFILE, deltaWindow: 1 << 20 };

describe("served packs under a MemoryProfile (statewalker/webrun-vcs#976)", () => {
  for (const [version, fetch] of [
    ["v0", v0Fetch],
    ["v2", v2Fetch],
  ] as const) {
    it(`a facade given memory writes the ${version} pack with it`, async () => {
      const s = await served({ facadeMemory: PROFILE });
      const response = await s.handler(fetch(s.tip));
      expect(response.status).toBe(200);
      expect(await bodyText(response)).toContain("PACK");
      expect(s.exported).toEqual([PROFILE]);
    });

    it(`an HTTP server given memory writes the ${version} pack with it`, async () => {
      const s = await served({ serverMemory: PROFILE });
      const response = await s.handler(fetch(s.tip));
      expect(await bodyText(response)).toContain("PACK");
      expect(s.exported).toEqual([PROFILE]);
    });

    it(`without memory the ${version} pack is written as before`, async () => {
      const s = await served({});
      const response = await s.handler(fetch(s.tip));
      expect(await bodyText(response)).toContain("PACK");
      expect(s.exported).toEqual([undefined]);
    });
  }

  it("the server's profile wins over the facade's for its packs", async () => {
    const s = await served({ facadeMemory: SMALL_HOST_MEMORY_PROFILE, serverMemory: PROFILE });
    await bodyText(await s.handler(v0Fetch(s.tip)));
    expect(s.exported).toEqual([PROFILE]);
  });
});

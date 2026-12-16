/**
 * `readBundleStream`/`writeBundleStream` (statewalker/webrun-vcs#952): the header read from
 * a stream however it is split, only as far as it goes, and the rest handed on as the pack.
 */

import { SHA1_OBJECT_FORMAT } from "@statewalker/vcs-utils/hash";
import { describe, expect, it } from "vitest";

import {
  type BundleHeader,
  encodeBundleHeader,
  openBundle,
  readBundleStream,
  writeBundleStream,
} from "../src/commands/bundle/index.js";

const ID = "1".repeat(40);
const HEADER: BundleHeader = {
  version: 2,
  objectFormat: SHA1_OBJECT_FORMAT,
  prerequisites: [{ id: "2".repeat(40), comment: "base" }],
  references: [{ id: ID, name: "refs/heads/main" }],
};
const PACK = new TextEncoder().encode("PACK\0\0\0\x02\0\0\0\0rest of the pack");

function bytesOf(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The bytes in chunks of `size`, counting how many were taken. */
function chunked(bytes: Uint8Array, size: number) {
  const counter = { taken: 0, returned: false };
  const stream = (async function* () {
    try {
      for (let at = 0; at < bytes.length; at += size) {
        counter.taken++;
        yield bytes.subarray(at, at + size);
      }
    } finally {
      counter.returned = true;
    }
  })();
  return { stream, counter };
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const chunk of stream) parts.push(chunk);
  return bytesOf(...parts);
}

describe("readBundleStream", () => {
  const bundle = bytesOf(encodeBundleHeader(HEADER), PACK);

  it.each([1, 2, 7, 16, 64, 4096])(
    "reads the header and the pack in chunks of %i",
    async (size) => {
      const { stream } = chunked(bundle, size);
      const read = await readBundleStream(stream, "x.bundle");
      expect(read.ok).toBe(true);
      if (!read.ok) return;
      expect(read.bundle.header).toEqual(HEADER);
      expect(await collect(read.bundle.pack)).toEqual(PACK);
    },
  );

  it("agrees with openBundle on a whole buffer", async () => {
    const read = await readBundleStream(bundle, "x.bundle");
    const whole = openBundle(bundle, "x.bundle");
    expect(read.ok && whole.ok).toBe(true);
    if (!read.ok || !whole.ok) return;
    expect(read.bundle.header).toEqual(whole.bundle.header);
    expect(await collect(read.bundle.pack)).toEqual(whole.bundle.pack);
  });

  it("reads no further than the header, and close stops the input", async () => {
    const big = bytesOf(encodeBundleHeader(HEADER), new Uint8Array(1 << 20));
    const { stream, counter } = chunked(big, 64);
    const read = await readBundleStream(stream, "x.bundle");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const headerChunks = Math.ceil(encodeBundleHeader(HEADER).length / 64);
    expect(counter.taken).toBe(headerChunks);
    await read.bundle.close();
    expect(counter.returned).toBe(true);
  });

  it("refuses what is no bundle at its first line, unread beyond it", async () => {
    const junk = bytesOf(new TextEncoder().encode("not a bundle\n"), new Uint8Array(1 << 20));
    const { stream, counter } = chunked(junk, 8);
    const read = await readBundleStream(stream, "junk");
    expect(read).toEqual({
      ok: false,
      error: "error: 'junk' does not look like a v2 or v3 bundle file\n",
      notABundle: true,
    });
    expect(counter.taken).toBe(2);
    expect(counter.returned).toBe(true);
  });

  it("refuses a first line with no newline once it outgrows a signature", async () => {
    const { stream, counter } = chunked(new Uint8Array(1 << 20).fill(0x41), 4);
    const read = await readBundleStream(stream, "x");
    expect(read.ok).toBe(false);
    expect(counter.taken).toBe(4);
  });

  it("reports git's error for a bad header line", async () => {
    const bad = new TextEncoder().encode("# v2 git bundle\nzz refs/heads/main\n\nPACK");
    const read = await readBundleStream(chunked(bad, 5).stream, "x");
    expect(read).toEqual({
      ok: false,
      error: "error: unrecognized header: zz refs/heads/main (18)\n",
      notABundle: false,
    });
  });

  it("gives an empty pack for a header without its empty line", async () => {
    const headerOnly = new TextEncoder().encode(`# v2 git bundle\n${ID} refs/heads/main\n`);
    const read = await readBundleStream(chunked(headerOnly, 3).stream, "x");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.bundle.header.references).toEqual([{ id: ID, name: "refs/heads/main" }]);
    expect((await collect(read.bundle.pack)).length).toBe(0);
  });

  it("takes a synchronous iterable", async () => {
    const read = await readBundleStream([bundle.subarray(0, 10), bundle.subarray(10)], "x");
    expect(read.ok).toBe(true);
    if (read.ok) expect(await collect(read.bundle.pack)).toEqual(PACK);
  });
});

describe("writeBundleStream", () => {
  it("writes the header, then the pack's chunks as they come", async () => {
    const parts: Uint8Array[] = [];
    for await (const chunk of writeBundleStream(HEADER, [PACK.subarray(0, 5), PACK.subarray(5)])) {
      parts.push(chunk);
    }
    expect(parts.length).toBe(3);
    expect(parts[0]).toEqual(encodeBundleHeader(HEADER));
    expect(bytesOf(...parts)).toEqual(bytesOf(encodeBundleHeader(HEADER), PACK));
  });
});

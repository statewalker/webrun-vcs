/**
 * `createLfsFilterDriver`'s streamed smudge (`smudgeStream`, statewalker/webrun-vcs#914):
 * a pointer whose object the store holds gives the object's size and its stream, read
 * from the store chunk by chunk and never held whole; anything else is left to `smudge`.
 */
import { describe, expect, it } from "vitest";
import {
  createLfsFilterDriver,
  formatLfsPointer,
  type LfsObjectStore,
  sha256Hex,
} from "../src/index.js";

const CHUNK = 64 * 1024;
const enc = (s: string) => new TextEncoder().encode(s);

/** A store holding `objects`, read in chunks of {@link CHUNK}, counting reads. */
function chunkedStore(objects: Map<string, Uint8Array>) {
  const reads = { started: 0 };
  const store = {
    async size(oid: string) {
      return objects.get(oid)?.length;
    },
    async *read(oid: string) {
      reads.started++;
      const bytes = objects.get(oid);
      if (!bytes) return;
      for (let at = 0; at < bytes.length; at += CHUNK) yield bytes.slice(at, at + CHUNK);
    },
  } as unknown as LfsObjectStore;
  return { store, reads };
}

describe("createLfsFilterDriver: smudgeStream", () => {
  it("streams a held object with its size, in the store's chunks", async () => {
    const object = new Uint8Array(3 * 1024 * 1024).map((_, i) => (i * 7) & 0xff);
    const oid = await sha256Hex(object);
    const { store, reads } = chunkedStore(new Map([[oid, object]]));
    const driver = createLfsFilterDriver(store);
    const pointer = enc(formatLfsPointer({ oid, size: object.length }));
    const out = await driver.smudgeStream(pointer, { path: "big.bin" });
    expect(out?.size).toBe(object.length);
    // nothing read until the stream is
    expect(reads.started).toBe(0);
    let total = 0;
    let largest = 0;
    let same = true;
    for await (const chunk of out?.stream ?? []) {
      for (let i = 0; i < chunk.length; i++) if (chunk[i] !== object[total + i]) same = false;
      total += chunk.length;
      largest = Math.max(largest, chunk.length);
    }
    expect(total).toBe(object.length);
    expect(same).toBe(true);
    expect(largest).toBeLessThanOrEqual(CHUNK);
  });

  it("leaves to smudge what is not a held object's pointer", async () => {
    const { store } = chunkedStore(new Map());
    const driver = createLfsFilterDriver(store);
    // not a pointer
    expect(await driver.smudgeStream(enc("plain\n"), { path: "a" })).toBeUndefined();
    // a missing object (smudge fetches it, or checks the pointer out)
    const missing = enc(formatLfsPointer({ oid: "a".repeat(64), size: 10 }));
    expect(await driver.smudgeStream(missing, { path: "a" })).toBeUndefined();
  });
});

/**
 * `withLooseObjectCache`: one gc run reads each loose object once (statewalker/webrun-vcs#900).
 */
import {
  createGitObjects,
  type GitObjects,
  MemoryRawStorage,
  rawStorageStaging,
} from "@statewalker/vcs-core";
import { describe, expect, it } from "vitest";
import { withLooseObjectCache } from "../src/gc-object-cache.js";

const text = (s: string) => new TextEncoder().encode(s);

/** A store counting its `get`s. */
async function store() {
  const objects = createGitObjects(rawStorageStaging(new MemoryRawStorage()));
  const gets: string[] = [];
  const counted = Object.create(objects) as GitObjects;
  Object.defineProperties(counted, {
    get: {
      value: (id: string, o?: { verify?: boolean }) => {
        gets.push(id);
        return objects.get(id, o);
      },
    },
    getNow: { value: undefined },
    header: { value: undefined },
  });
  return { objects: Object.freeze(counted), gets };
}

async function bytesOf(objects: GitObjects, id: string): Promise<string> {
  const o = await objects.get(id);
  if (!o) return "<none>";
  const chunks: Uint8Array[] = [];
  for await (const c of o.content) chunks.push(c);
  return new TextDecoder().decode(Buffer.concat(chunks));
}

describe("withLooseObjectCache", () => {
  it("reads a loose object once: header, type, get and getNow are served from memory after", async () => {
    const { objects, gets } = await store();
    const id = await objects.put("blob", 5, [text("hello")]);
    const cached = withLooseObjectCache(objects, new Set([id]));
    expect(await cached.header?.(id)).toEqual({ type: "blob", size: 5 });
    expect(await cached.objectType?.(id)).toBe("blob");
    expect(await bytesOf(cached, id)).toBe("hello");
    const now = await cached.getNow?.(id);
    expect(now?.bytes && new TextDecoder().decode(now.bytes)).toBe("hello");
    expect(gets).toEqual([id]);
  });

  it("gives each caller its own bytes", async () => {
    const { objects } = await store();
    const id = await objects.put("blob", 5, [text("hello")]);
    const cached = withLooseObjectCache(objects, new Set([id]));
    const a = await cached.get(id);
    a?.bytes?.fill(0);
    expect(await bytesOf(cached, id)).toBe("hello");
  });

  it("leaves other objects, verified reads and objects over the size limit to the store", async () => {
    const { objects, gets } = await store();
    const other = await objects.put("blob", 3, [text("abc")]);
    const big = await objects.put("blob", 10, [text("0123456789")]);
    const cached = withLooseObjectCache(objects, new Set([big]), { maxObjectBytes: 4 });
    await bytesOf(cached, other);
    await bytesOf(cached, other);
    await bytesOf(cached, big);
    expect(await bytesOf(cached, big)).toBe("0123456789");
    await cached.get(big, { verify: true });
    expect(gets).toEqual([other, other, big, big, big]);
    expect(await cached.get("0".repeat(40))).toBeUndefined();
  });

  it("keeps the most recently used objects within its byte budget", async () => {
    const { objects, gets } = await store();
    const a = await objects.put("blob", 4, [text("aaaa")]);
    const b = await objects.put("blob", 4, [text("bbbb")]);
    const c = await objects.put("blob", 4, [text("cccc")]);
    const cached = withLooseObjectCache(objects, new Set([a, b, c]), { budgetBytes: 8 });
    await cached.header?.(a);
    await cached.header?.(b);
    await cached.header?.(a); // a used last: b goes first
    await cached.header?.(c);
    gets.length = 0;
    await cached.header?.(a);
    await cached.header?.(c);
    expect(gets).toEqual([]);
    await cached.header?.(b);
    expect(gets).toEqual([b]);
  });
});

/**
 * The spill buffer: content up to a memory limit stays in memory, longer content goes to a
 * temporary file of a FilesApi, re-readable, movable into place and swept when left behind.
 */
import { describe, expect, it } from "vitest";
import {
  createInMemoryFilesApi,
  createSpill,
  DEFAULT_SPILL_MEMORY_LIMIT,
  type FilesApi,
  SPILL_TMP_PREFIX,
  spill,
  sweepSpills,
} from "../../src/files/index.js";
import { timestampedId } from "../../src/ids/index.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

async function text(stream: AsyncIterable<Uint8Array>): Promise<string> {
  const parts: string[] = [];
  for await (const chunk of stream) parts.push(dec.decode(chunk, { stream: true }));
  return parts.join("") + dec.decode();
}

/** A FilesApi that counts the calls and the bytes written through it. */
function counted(files: FilesApi = createInMemoryFilesApi()) {
  const calls: string[] = [];
  let written = 0;
  const api: FilesApi = new Proxy(files, {
    get(target, name, receiver) {
      const value = Reflect.get(target, name, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push(String(name));
        if (name === "write") {
          const content = args[1] as AsyncIterable<Uint8Array>;
          args[1] = (async function* () {
            for await (const chunk of content) {
              written += chunk.length;
              yield chunk;
            }
          })();
        }
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { api, calls, written: () => written };
}

async function names(files: FilesApi, dir: string): Promise<string[]> {
  const out: string[] = [];
  for await (const info of files.list(dir)) out.push(info.name);
  return out.sort();
}

describe("spill", () => {
  it("keeps content under the limit in memory: the FilesApi is never touched", async () => {
    const { api, calls } = counted();
    const s = await spill([enc.encode("hel"), enc.encode("lo\n")], {
      files: api,
      dir: "/tmp",
      memoryLimit: 6,
    });
    expect(s.size).toBe(6);
    expect(s.spilled).toBe(false);
    expect(s.memory?.map((c) => dec.decode(c))).toEqual(["hel", "lo\n"]);
    expect(await text(s.read())).toBe("hello\n");
    expect(await text(s.read())).toBe("hello\n");
    await s.dispose();
    expect(calls).toEqual([]);
  });

  it("spills content over the limit, whole, to one temporary file, read more than once", async () => {
    const files = createInMemoryFilesApi();
    const s = await spill(
      (async function* () {
        yield enc.encode("hel");
        yield enc.encode("lo\n");
      })(),
      { files, dir: "/tmp", memoryLimit: 4 },
    );
    expect(s.size).toBe(6);
    expect(s.spilled).toBe(true);
    expect(s.memory).toBeUndefined();
    const left = await names(files, "/tmp");
    expect(left).toHaveLength(1);
    expect(left[0]?.startsWith(SPILL_TMP_PREFIX)).toBe(true);
    expect(await text(s.read())).toBe("hello\n");
    expect(await text(s.read())).toBe("hello\n");
    await s.dispose();
    await s.dispose();
    expect(await names(files, "/tmp")).toEqual([]);
  });

  it("reads ranges, in memory and spilled", async () => {
    for (const memoryLimit of [100, 2]) {
      const s = await spill([enc.encode("abc"), enc.encode("defg")], {
        files: createInMemoryFilesApi(),
        dir: "/t",
        memoryLimit,
      });
      expect(await text(s.read({ start: 2, length: 3 }))).toBe("cde");
      expect(await text(s.read({ start: 5 }))).toBe("fg");
      expect(await text(s.read({ length: 1 }))).toBe("a");
      expect(await text(s.read({ start: 9 }))).toBe("");
      await s.dispose();
    }
  });

  it("moves a spilled file into place without copying a byte", async () => {
    const { api, calls, written } = counted();
    const s = await spill([enc.encode("hello"), enc.encode(" world")], {
      files: api,
      dir: "/tmp",
      memoryLimit: 4,
    });
    expect(written()).toBe(11);
    await s.moveTo("/objects/ab/cdef");
    expect(written()).toBe(11);
    expect(calls.filter((c) => c === "write")).toHaveLength(1);
    expect(calls).toContain("move");
    expect(await text(api.read("/objects/ab/cdef"))).toBe("hello world");
    expect(await names(api, "/tmp")).toEqual([]);
    await s.dispose(); // nothing left to remove: the file is the destination's now
    expect(await text(api.read("/objects/ab/cdef"))).toBe("hello world");
    expect(() => s.read()).toThrow();
  });

  it("writes content held in memory to the destination on moveTo", async () => {
    const files = createInMemoryFilesApi();
    const s = await spill([enc.encode("small")], { files, dir: "/tmp" });
    await s.moveTo("/dest/file");
    expect(await text(files.read("/dest/file"))).toBe("small");
  });

  it("holds at most the limit (and the chunk at hand) in memory while spilling", async () => {
    const files = createInMemoryFilesApi();
    const limit = 256 * 1024;
    const chunkSize = 16 * 1024;
    const total = 8 * 1024 * 1024;
    let produced = 0;
    let consumed = 0;
    let held = 0;
    const tracking: FilesApi = {
      ...files,
      read: files.read.bind(files),
      remove: files.remove.bind(files),
      write: (path, content) =>
        files.write(
          path,
          (async function* () {
            for await (const chunk of content as AsyncIterable<Uint8Array>) {
              consumed += chunk.length;
              yield chunk;
            }
          })(),
        ),
    };
    const source = (async function* () {
      while (produced < total) {
        held = Math.max(held, produced - consumed);
        produced += chunkSize;
        yield new Uint8Array(chunkSize).fill(produced % 251);
      }
    })();
    const s = await spill(source, { files: tracking, dir: "/tmp", memoryLimit: limit });
    expect(s.size).toBe(total);
    expect(held).toBeLessThanOrEqual(limit + chunkSize);
    let read = 0;
    for await (const chunk of s.read()) read += chunk.length;
    expect(read).toBe(total);
    await s.dispose();
  });

  it("removes the temporary and releases the source when the write fails", async () => {
    const files = createInMemoryFilesApi();
    let released = false;
    const source = (async function* () {
      try {
        yield enc.encode("abcd");
        yield enc.encode("efgh");
        throw new Error("source failed");
      } finally {
        released = true;
      }
    })();
    await expect(spill(source, { files, dir: "/tmp", memoryLimit: 2 })).rejects.toThrow(
      "source failed",
    );
    expect(released).toBe(true);
    expect(await names(files, "/tmp")).toEqual([]);
  });

  it("spills through an overflow callback instead of a FilesApi", async () => {
    let overflowed = 0;
    const s = await spill([enc.encode("hel"), enc.encode("lo\n")], {
      memoryLimit: 4,
      overflow: async (content) => {
        const chunks: Uint8Array[] = [];
        for await (const chunk of content) chunks.push(chunk);
        overflowed = chunks.reduce((n, c) => n + c.length, 0);
        return {
          size: overflowed,
          read: () =>
            (async function* () {
              yield* chunks;
            })(),
          dispose: async () => {},
        };
      },
    });
    expect(overflowed).toBe(6);
    expect(s.size).toBe(6);
    expect(await text(s.read({ start: 1, length: 3 }))).toBe("ell");
    await expect(s.moveTo("/x")).rejects.toThrow();
    await s.dispose();
  });

  it("keeps everything in memory without a FilesApi or overflow", async () => {
    const s = await spill([enc.encode("x".repeat(10))], { memoryLimit: 2 });
    expect(s.spilled).toBe(false);
    expect(s.size).toBe(10);
  });

  it("defaults to a 1 MiB memory limit", () => {
    expect(DEFAULT_SPILL_MEMORY_LIMIT).toBe(1024 * 1024);
  });
});

describe("createSpill", () => {
  it("accepts chunks pushed one by one, then closes into the content", async () => {
    const files = createInMemoryFilesApi();
    const writer = createSpill({ files, dir: "/tmp", memoryLimit: 4 });
    await writer.write(enc.encode("hel"));
    await writer.write(enc.encode("lo"));
    await writer.write(enc.encode("\n"));
    const s = await writer.close();
    expect(s.spilled).toBe(true);
    expect(await text(s.read())).toBe("hello\n");
    await s.dispose();
    expect(await names(files, "/tmp")).toEqual([]);
  });

  it("removes what was spilled when aborted", async () => {
    const files = createInMemoryFilesApi();
    const writer = createSpill({ files, dir: "/tmp", memoryLimit: 1 });
    await writer.write(enc.encode("abc"));
    await writer.write(enc.encode("def"));
    await writer.abort();
    expect(await names(files, "/tmp")).toEqual([]);
  });

  it("small content pushed stays in memory", async () => {
    const { api, calls } = counted();
    const writer = createSpill({ files: api, dir: "/tmp" });
    await writer.write(enc.encode("tiny"));
    const s = await writer.close();
    expect(s.spilled).toBe(false);
    expect(await text(s.read())).toBe("tiny");
    expect(calls).toEqual([]);
  });
});

describe("sweepSpills", () => {
  it("removes temporaries older than the expiry, keeps young ones, live ones and other files", async () => {
    const files = createInMemoryFilesApi();
    const old = `${SPILL_TMP_PREFIX}${timestampedId(Date.now() - 60 * 60 * 1000)}`;
    const young = `${SPILL_TMP_PREFIX}${timestampedId()}`;
    await files.write(`/tmp/${old}`, [enc.encode("left by an eviction")]);
    await files.write(`/tmp/${young}`, [enc.encode("being written elsewhere")]);
    await files.write("/tmp/keep.txt", [enc.encode("not ours")]);
    const live = await spill([enc.encode("live content")], { files, dir: "/tmp", memoryLimit: 1 });
    const removed = await sweepSpills(files, "/tmp", { olderThanMs: 10 * 60 * 1000 });
    expect(removed).toBe(1);
    const left = await names(files, "/tmp");
    expect(left).not.toContain(old);
    expect(left).toContain(young);
    expect(left).toContain("keep.txt");
    // at start (nothing of this process running), an expiry of 0 takes every leftover
    expect(await sweepSpills(files, "/tmp", { olderThanMs: 0 })).toBe(1);
    expect(await text(live.read())).toBe("live content");
    await live.dispose();
    expect(await names(files, "/tmp")).toEqual(["keep.txt"]);
  });

  it("sweeps nothing in a missing directory", async () => {
    expect(await sweepSpills(createInMemoryFilesApi(), "/none", { olderThanMs: 0 })).toBe(0);
  });
});

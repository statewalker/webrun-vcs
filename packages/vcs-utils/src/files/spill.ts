/**
 * A spill buffer: content of unknown size kept in memory up to a limit, the rest overflowed to
 * a temporary file, so it can be measured, hashed and read again without being held whole.
 *
 * @example
 * ```typescript
 * const content = await spill(upload, { files, dir: "lfs/tmp" });
 * const oid = await sha256Of(content.read());      // first pass: the hash
 * await content.moveTo(`lfs/objects/${oid}`);      // a rename: no byte copied
 * ```
 *
 * Content that ends within `memoryLimit` (1 MiB) never touches the FilesApi. Longer content goes,
 * whole, into one temporary file of `dir` once the limit is crossed, and the memory held so far
 * is released: at most the limit (and the chunk at hand) is ever held. Spill into the FilesApi
 * of the content's destination: `moveTo` is then a `move`, which writes each byte once (git's
 * `finalize_object_file` of a `tmp_obj_*`).
 *
 * A host evicted mid-write leaves its temporaries behind: call `sweepSpills` at start.
 */
import { timestampedId, timestampOfId } from "../ids/index.js";
import { slice } from "../streams/index.js";
import type { FilesApi } from "./files-api.js";
import { joinPath } from "./path-utils.js";

/** Default `SpillOptions.memoryLimit`: 1 MiB. */
export const DEFAULT_SPILL_MEMORY_LIMIT = 1024 * 1024;

/** Default prefix of spill temporaries; `sweepSpills` removes names that start with it. */
export const SPILL_TMP_PREFIX = "tmp_spill_";

/** A byte range of spilled content. */
export interface SpillRange {
  /** First byte (default 0). */
  start?: number;
  /** Number of bytes (default: to the end). */
  length?: number;
}

/** Content written somewhere else by an `overflow` callback (`StagingBlobStore.spool`, say). */
export interface OverflowedContent {
  readonly size: number;
  /** The bytes from the start (`SpooledContent.read`). */
  read(): AsyncIterable<Uint8Array>;
  /** A range of the bytes, where the storage reads ranges; else `read()` is sliced. */
  readRange?(range: SpillRange): AsyncIterable<Uint8Array>;
  /** Make the content the file at `path`; absent where the storage cannot. */
  moveTo?(path: string): Promise<void>;
  dispose(): Promise<void>;
}

/** Writes content that overflowed the memory limit; the content starts with the held bytes. */
export type SpillOverflow = (content: AsyncIterable<Uint8Array>) => Promise<OverflowedContent>;

export interface SpillOptions {
  /** Bytes kept in memory before spilling. Default `DEFAULT_SPILL_MEMORY_LIMIT`. */
  memoryLimit?: number;
  /** Where longer content goes (with `dir`); also where `moveTo` writes. */
  files?: FilesApi;
  /** Directory of the temporaries in `files`. */
  dir?: string;
  /** Prefix of temporary names. Default `SPILL_TMP_PREFIX`. */
  prefix?: string;
  /**
   * Temporary file names (in `dir`). Default: `prefix` and a `timestampedId`, which
   * `sweepSpills` dates by name. A name of another shape is dated by its modification time.
   */
  name?: () => string;
  /** Writes longer content instead of `files` (a store's own temporary storage). */
  overflow?: SpillOverflow;
}

/** Spilled content: satisfies `SpooledContent` (`size`, `read()`, `dispose()`). */
export interface SpilledContent {
  /** Bytes in all. */
  readonly size: number;
  /** Whether the content went to storage (false: held in memory). */
  readonly spilled: boolean;
  /** The chunks while held in memory (the caller's own, unmodified); undefined once spilled. */
  readonly memory?: readonly Uint8Array[];
  /** The bytes, or a range of them; may be called any number of times before `dispose`. */
  read(range?: SpillRange): AsyncIterable<Uint8Array>;
  /**
   * Make the content the file `path` of the spill's FilesApi: a `move` of the temporary when
   * spilled (no byte copied), a write of the held bytes otherwise. The content is then the
   * file's: `read` is over and `dispose` removes nothing.
   */
  moveTo(path: string): Promise<void>;
  /** Remove the temporary (if any). Safe to call more than once. */
  dispose(): Promise<void>;
}

/** Pushes chunks into a spill (`createSpill`). */
export interface SpillWriter {
  /** Add a chunk; resolves once it is taken (spilling waits for the storage). */
  write(chunk: Uint8Array): Promise<void>;
  /** End the content. */
  close(): Promise<SpilledContent>;
  /** Drop what was written, removing any temporary. */
  abort(reason?: unknown): Promise<void>;
}

/** Temporaries of spills running in this process (by FilesApi): `sweepSpills` keeps them. */
const live = new WeakMap<FilesApi, Set<string>>();

function liveOf(files: FilesApi): Set<string> {
  let set = live.get(files);
  if (!set) {
    set = new Set();
    live.set(files, set);
  }
  return set;
}

function iteratorOf(
  content: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
): AsyncIterator<Uint8Array> | Iterator<Uint8Array> {
  return Symbol.asyncIterator in Object(content)
    ? (content as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
    : (content as Iterable<Uint8Array>)[Symbol.iterator]();
}

/**
 * Read `content` into a spill: in memory up to `memoryLimit` bytes, else whole into a temporary
 * (`files`/`dir`, or `overflow`). A failing source or storage leaves no temporary and releases
 * the source.
 */
export async function spill(
  content: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  options: SpillOptions = {},
): Promise<SpilledContent> {
  const { files, dir, overflow } = options;
  const canSpill = overflow !== undefined || (files !== undefined && dir !== undefined);
  const limit = canSpill ? (options.memoryLimit ?? DEFAULT_SPILL_MEMORY_LIMIT) : Infinity;
  const it = iteratorOf(content);
  const head: Uint8Array[] = [];
  let size = 0;
  let crossing: Uint8Array | undefined;
  for (;;) {
    const r = await it.next();
    if (r.done) return inMemory(head, size, files);
    if (size + r.value.length > limit) {
      crossing = r.value;
      break;
    }
    head.push(r.value);
    size += r.value.length;
  }
  // over the limit: the held bytes, the crossing chunk and the rest go to storage
  let total = 0;
  async function* all(): AsyncGenerator<Uint8Array> {
    let done = false;
    try {
      for (const chunk of head.splice(0)) {
        total += chunk.length;
        yield chunk;
      }
      const first = crossing as Uint8Array;
      crossing = undefined;
      total += first.length;
      yield first;
      for (let r = await it.next(); !r.done; r = await it.next()) {
        total += r.value.length;
        yield r.value;
      }
      done = true;
    } finally {
      // stopped early (a failing storage): release the source
      if (!done) await it.return?.();
    }
  }
  const rest = all();
  try {
    if (overflow) return fromOverflow(await overflow(rest));
    return await toFile(files as FilesApi, dir as string, options, rest, () => total);
  } catch (error) {
    // a storage that failed before reading never started `all`: release the source here
    await rest.return(undefined).catch(() => {});
    if (crossing) await Promise.resolve(it.return?.()).catch(() => {});
    throw error;
  }
}

function inMemory(chunks: Uint8Array[], size: number, files: FilesApi | undefined): SpilledContent {
  let held: Uint8Array[] | undefined = chunks;
  const chunksHeld = () => {
    if (!held) throw new Error("spilled content was moved or disposed");
    return held;
  };
  return {
    size,
    spilled: false,
    get memory() {
      return held;
    },
    read(range) {
      const chunks = chunksHeld();
      return slice(chunks, range?.start ?? 0, range?.length ?? Infinity);
    },
    async moveTo(path) {
      if (!files) throw new Error("spill has no FilesApi to move into");
      await files.write(path, chunksHeld());
      held = undefined;
    },
    async dispose() {
      held = undefined;
    },
  };
}

function fromOverflow(o: OverflowedContent): SpilledContent {
  let gone = false;
  const check = () => {
    if (gone) throw new Error("spilled content was moved or disposed");
  };
  return {
    size: o.size,
    spilled: true,
    memory: undefined,
    read(range) {
      check();
      if (!range) return o.read();
      if (o.readRange) return o.readRange(range);
      return slice(o.read(), range.start ?? 0, range.length ?? Infinity);
    },
    async moveTo(path) {
      check();
      if (!o.moveTo) throw new Error("this spill's storage cannot move content into place");
      await o.moveTo(path);
      gone = true;
    },
    async dispose() {
      if (gone) return;
      gone = true;
      await o.dispose();
    },
  };
}

async function toFile(
  files: FilesApi,
  dir: string,
  options: SpillOptions,
  content: AsyncIterable<Uint8Array>,
  size: () => number,
): Promise<SpilledContent> {
  const prefix = options.prefix ?? SPILL_TMP_PREFIX;
  const tmp = joinPath(dir, options.name ? options.name() : `${prefix}${timestampedId()}`);
  const running = liveOf(files);
  running.add(tmp);
  try {
    await files.write(tmp, content);
  } catch (error) {
    await files.remove(tmp).catch(() => false);
    running.delete(tmp);
    throw error;
  }
  const total = size();
  let gone = false;
  const check = () => {
    if (gone) throw new Error("spilled content was moved or disposed");
  };
  return {
    size: total,
    spilled: true,
    memory: undefined,
    read(range) {
      check();
      if (total === 0) return (async function* () {})();
      if (!range || (!range.start && range.length === undefined)) return files.read(tmp);
      const start = Math.max(0, range.start ?? 0);
      const length = Math.max(0, Math.min(range.length ?? total, total - start));
      if (length === 0) return (async function* () {})();
      return files.read(tmp, { start, length });
    },
    async moveTo(path) {
      check();
      if (!(await files.move(tmp, path))) throw new Error(`could not move ${tmp} to ${path}`);
      gone = true;
      running.delete(tmp);
    },
    async dispose() {
      if (gone) return;
      gone = true;
      try {
        await files.remove(tmp).catch(() => false);
      } finally {
        running.delete(tmp);
      }
    },
  };
}

/**
 * Push chunks into a spill (`spill` over the chunks as written). Each `write` resolves once the
 * spill took the chunk, so a spilling write waits for the storage.
 *
 * @example
 * ```typescript
 * const writer = createSpill({ files, dir: "tmp" });
 * for (const part of parts) await writer.write(part);
 * const content = await writer.close();
 * ```
 */
export function createSpill(options: SpillOptions = {}): SpillWriter {
  const queue: Uint8Array[] = [];
  let ended = false;
  let failure: { error: unknown } | undefined;
  let wakeReader: (() => void) | undefined;
  let wakeWriter: (() => void) | undefined;
  const wake = () => {
    const r = wakeReader;
    wakeReader = undefined;
    r?.();
  };
  async function* chunks(): AsyncGenerator<Uint8Array> {
    try {
      for (;;) {
        if (failure) throw failure.error;
        const chunk = queue.shift();
        if (chunk) {
          const w = wakeWriter;
          wakeWriter = undefined;
          w?.();
          yield chunk;
          continue;
        }
        if (ended) return;
        await new Promise<void>((resolve) => {
          wakeReader = resolve;
        });
      }
    } finally {
      // the spill stopped reading (done, failed): let a waiting writer go on
      ended = true;
      const w = wakeWriter;
      wakeWriter = undefined;
      w?.();
    }
  }
  const result = spill(chunks(), options);
  // a failure surfaces through write/close; never as an unhandled rejection meanwhile
  result.catch(() => {});
  return {
    async write(chunk) {
      if (ended) {
        await result; // the spill failed: its error
        throw new Error("spill is closed");
      }
      queue.push(chunk);
      wake();
      // wait until it was taken (or the spill stopped)
      while (queue.includes(chunk) && !ended) {
        await new Promise<void>((resolve) => {
          wakeWriter = resolve;
        });
      }
      if (queue.includes(chunk)) await result;
    },
    async close() {
      ended = true;
      wake();
      return result;
    },
    async abort(reason) {
      failure = { error: reason ?? new Error("spill aborted") };
      ended = true;
      wake();
      await result.then(
        (content) => content.dispose(),
        () => {},
      );
    },
  };
}

/** Options of `sweepSpills`. */
export interface SweepSpillsOptions {
  /** Remove temporaries older than this; 0 or less: every temporary not in use here. */
  olderThanMs: number;
  /** Prefix of the temporaries. Default `SPILL_TMP_PREFIX`. */
  prefix?: string;
}

/**
 * Remove the spill temporaries of `dir` older than `olderThanMs` (left by a process evicted or
 * killed mid-write). The age comes from the name (`timestampedId`), else the file's modification
 * time; one of unknown age is removed only when `olderThanMs <= 0`. Spills of this process still
 * open are kept; one of another process sharing the storage is safe only through its age.
 *
 * @returns The number of temporaries removed
 */
export async function sweepSpills(
  files: FilesApi,
  dir: string,
  { olderThanMs, prefix = SPILL_TMP_PREFIX }: SweepSpillsOptions,
): Promise<number> {
  const cutoff = Date.now() - olderThanMs;
  const running = live.get(files);
  const stale: string[] = [];
  for await (const info of files.list(dir)) {
    if (info.kind !== "file" || !info.name.startsWith(prefix)) continue;
    const path = joinPath(dir, info.name);
    if (running?.has(path)) continue;
    const made = timestampOfId(info.name.slice(prefix.length)) ?? info.lastModified;
    if (olderThanMs <= 0 || (made !== undefined && made < cutoff)) stale.push(path);
  }
  let removed = 0;
  for (const path of stale) {
    if (running?.has(path)) continue;
    if (await files.remove(path).catch(() => false)) removed++;
  }
  return removed;
}

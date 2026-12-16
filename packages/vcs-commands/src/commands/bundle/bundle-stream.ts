/**
 * Bundles as streams: a bundle written as its header followed by the pack's chunks as they
 * come, and read by parsing the header from the first chunks and handing the rest on as the
 * pack, so neither side holds the pack (statewalker/webrun-vcs#952).
 *
 * @example
 * ```typescript
 * // write: header, then the pack as pack-objects produces it
 * for await (const chunk of writeBundleStream(header, facade.exportPack(wants, haves))) {
 *   await sink.write(chunk);
 * }
 * // read: the header, then the pack straight into index-pack
 * const opened = await readBundleStream(files.read("repo.bundle"), "repo.bundle");
 * if (opened.ok) await facade.importPack(opened.bundle.pack, { keepPack: true });
 * ```
 */

import type { ObjectFormat } from "@statewalker/vcs-utils/hash";

import {
  type BundleHeader,
  encodeBundleHeader,
  parseBundleHeader,
  V2_BUNDLE_SIGNATURE,
  V3_BUNDLE_SIGNATURE,
} from "./bundle-format.js";
import type { BundleInput } from "./bundle-verify.js";

/** A bundle being read: its header, and its pack still to be read from the input. */
export interface StreamedBundle {
  header: BundleHeader;
  /**
   * The pack: the bytes after the header's empty line, read from the input as this is
   * iterated (once). Not iterating it leaves the input unread: call `close`.
   */
  pack: AsyncIterable<Uint8Array>;
  /** Stops reading the input (its iterator's `return`), when the pack is not wanted. */
  close(): Promise<void>;
}

/** {@link readBundleStream}'s answer: the bundle, or git's `error:` line. */
export type ReadBundleStreamResult =
  | { ok: true; bundle: StreamedBundle }
  | { ok: false; error: string; notABundle: boolean };

/**
 * `create_bundle`'s output as a stream: the header ({@link encodeBundleHeader}), then each
 * chunk of `pack` as it arrives. Nothing is collected: the memory held is the pack writer's.
 */
export async function* writeBundleStream(
  header: BundleHeader,
  pack: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  yield encodeBundleHeader(header);
  for await (const chunk of pack) yield chunk;
}

/**
 * bundle.c's `read_bundle_header_fd` over a stream: the input is read only up to the header's
 * empty line (the signature checked as soon as its line is in, so a file that is no bundle
 * is never read further), the header parsed as {@link parseBundleHeader} does, and the rest
 * handed on as the pack. Errors are git's `error:` lines (with the prefix and newline), as
 * `openBundle` gives them; on an error the input is closed.
 */
export async function readBundleStream(
  input: BundleInput,
  /** How a bad signature is reported (the bundle's path, `<stdin>` for `-`) */
  name = "<bundle>",
  /** The hash of a header without `@object-format=` (the repository's) */
  defaultFormat?: ObjectFormat,
): Promise<ReadBundleStreamResult> {
  const iterator = iteratorOf(input);
  const close = async () => {
    await iterator.return?.();
  };
  let head = new Uint8Array(4096);
  let length = 0;
  /** Where the header's empty line ends (the pack's first byte); -1 while not found */
  let headerEnd = -1;
  let signatureChecked = false;
  while (headerEnd < 0) {
    const next = await iterator.next();
    if (next.done) break;
    const chunk = next.value;
    if (chunk.length === 0) continue;
    const from = length;
    if (length + chunk.length > head.length) {
      const grown = new Uint8Array(Math.max(head.length * 2, length + chunk.length));
      grown.set(head.subarray(0, length));
      head = grown;
    }
    head.set(chunk, length);
    length += chunk.length;
    if (!signatureChecked) {
      const lf = head.subarray(0, length).indexOf(10);
      const longest = Math.max(V2_BUNDLE_SIGNATURE.length, V3_BUNDLE_SIGNATURE.length);
      if (lf < 0 && length < longest) continue;
      if (lf < 0 || !isSignature(head.subarray(0, lf + 1))) break;
      signatureChecked = true;
    }
    // an empty line: an LF right after an LF (the signature's LF ends the first line)
    for (let i = Math.max(from, 1); i < length; i++) {
      if (head[i] === 10 && head[i - 1] === 10) {
        headerEnd = i + 1;
        break;
      }
    }
  }
  const headerBytes = head.subarray(0, headerEnd < 0 ? length : headerEnd);
  const parsed = parseBundleHeader(headerBytes, name, defaultFormat);
  if (!parsed.ok) {
    await close();
    return { ok: false, error: `error: ${parsed.error}\n`, notABundle: parsed.notABundle };
  }
  // the bytes read past the header are the pack's first; the header buffer is dropped
  const rest = headerEnd < 0 ? new Uint8Array(0) : head.slice(headerEnd, length);
  let started = false;
  const pack: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      if (started) throw new Error("a bundle's pack can be read only once");
      started = true;
      let first: Uint8Array | undefined = rest.length > 0 ? rest : undefined;
      let ended = headerEnd < 0;
      return {
        async next(): Promise<IteratorResult<Uint8Array>> {
          if (first) {
            const value = first;
            first = undefined;
            return { done: false, value };
          }
          if (ended) return { done: true, value: undefined };
          const next = await iterator.next();
          if (next.done) ended = true;
          return next.done ? { done: true, value: undefined } : { done: false, value: next.value };
        },
        async return(): Promise<IteratorResult<Uint8Array>> {
          first = undefined;
          ended = true;
          await close();
          return { done: true, value: undefined };
        },
      };
    },
  };
  return { ok: true, bundle: { header: parsed.header, pack, close } };
}

function isSignature(line: Uint8Array): boolean {
  let text = "";
  for (let i = 0; i < line.length; i++) text += String.fromCharCode(line[i] as number);
  return text === V2_BUNDLE_SIGNATURE || text === V3_BUNDLE_SIGNATURE;
}

/** The input as one async iterator of chunks (a whole buffer is one chunk). */
function iteratorOf(input: BundleInput): AsyncIterator<Uint8Array> {
  if (input instanceof Uint8Array) {
    let done = false;
    return {
      async next() {
        if (done) return { done: true, value: undefined };
        done = true;
        return { done: false, value: input };
      },
      async return() {
        done = true;
        return { done: true, value: undefined };
      },
    };
  }
  if (Symbol.asyncIterator in input) return input[Symbol.asyncIterator]();
  const sync = (input as Iterable<Uint8Array>)[Symbol.iterator]();
  return {
    async next() {
      return sync.next();
    },
    async return() {
      sync.return?.();
      return { done: true, value: undefined };
    },
  };
}

/**
 * A bundle that can be read more than once without being held: a file of a FilesApi, a spilled
 * download, or bytes. Fetch, clone and bundle URIs read a bundle's header first (its refs, its
 * prerequisites) and its pack later, each time from the start, so nothing keeps the pack
 * (statewalker/webrun-vcs#998).
 *
 * @example
 * ```typescript
 * await git.fetch()
 *   .addBundle("repo.bundle", bundleFile(files, "incoming/repo.bundle"))
 *   .setRemote("repo.bundle")
 *   .call();
 * ```
 */

import type { FilesApi } from "@statewalker/vcs-utils/files";
import type { ObjectFormat } from "@statewalker/vcs-utils/hash";

import { type BundleHeader, encodeBundleHeader } from "./bundle-format.js";
import { readBundleStream } from "./bundle-stream.js";
import { openBundle } from "./bundle-verify.js";

/** A bundle read as a stream, from its first byte each time (`SpilledContent` is one). */
export interface BundleSource {
  /** The bundle's bytes from the start; called once per reading */
  read(): AsyncIterable<Uint8Array>;
}

/** A bundle whole, or one that can be opened again. */
export type BundleData = Uint8Array | BundleSource;

/** The bundle file `path` of `files`. */
export function bundleFile(files: Pick<FilesApi, "read">, path: string): BundleSource {
  return { read: () => files.read(path) };
}

/** A bundle's header, and its pack: whole, or read from the source each time it is iterated. */
export interface ReadableBundle {
  readonly header: BundleHeader;
  readonly pack: Uint8Array | AsyncIterable<Uint8Array>;
}

/**
 * `openBundle` without holding the bundle: only the header is read now, and `pack` opens the
 * source again whenever it is iterated (failing when another bundle has taken its place
 * meanwhile: its refs would not be the ones already given). Errors are git's `error:` lines.
 */
export async function openBundleData(
  data: BundleData,
  name: string,
  /** The hash of a header without `@object-format=` (the repository's) */
  defaultFormat?: ObjectFormat,
): Promise<{ ok: true; bundle: ReadableBundle } | { ok: false; error: string }> {
  if (data instanceof Uint8Array) return openBundle(data, name, defaultFormat);
  const opened = await readBundleStream(data.read(), name, defaultFormat);
  if (!opened.ok) return { ok: false, error: opened.error };
  const { header } = opened.bundle;
  await opened.bundle.close();
  const pack: AsyncIterable<Uint8Array> = {
    async *[Symbol.asyncIterator]() {
      const again = await readBundleStream(data.read(), name, defaultFormat);
      if (!again.ok) throw new Error(`fatal: '${name}' changed while it was read`);
      try {
        if (!sameBytes(encodeBundleHeader(again.bundle.header), encodeBundleHeader(header))) {
          throw new Error(`fatal: '${name}' changed while it was read`);
        }
        yield* again.bundle.pack;
      } finally {
        await again.bundle.close();
      }
    },
  };
  return { ok: true, bundle: { header, pack } };
}

/** A bundle's pack as a stream, whichever way it is held. */
export async function* packChunks(pack: ReadableBundle["pack"]): AsyncGenerator<Uint8Array> {
  if (!(pack instanceof Uint8Array)) {
    yield* pack;
    return;
  }
  for (let at = 0; at < pack.length; at += CHUNK) yield pack.subarray(at, at + CHUNK);
}

/** Bytes per chunk a pack held whole is cut into. */
const CHUNK = 64 * 1024;

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

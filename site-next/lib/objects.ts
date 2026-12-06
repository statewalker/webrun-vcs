// The object-model page's checks: each object as git stores it in `.git/objects` (zlib of
// `<type> <size>\0<content>`), undone by the runtime's own DecompressionStream and hashed with
// Web Crypto. When the SHA-1 of the inflated bytes is the object's id, the bytes are git's bytes.
import type { HistoryWithOperations } from "@statewalker/vcs-core";

export interface LooseObjectCheck {
  label: string;
  id: string;
  /** Where git keeps it: `.git/objects/<2>/<38>`. */
  path: string;
  /** The loose object's size (zlib-compressed). */
  stored: number;
  /** The inflated bytes, printable: `\0` for NUL, `\n`, `\xNN` for other bytes. */
  inflated: string;
  sha1: string;
  ok: boolean;
}

export async function checkLooseObjects(
  history: HistoryWithOperations,
  objects: [label: string, id: string][],
): Promise<LooseObjectCheck[]> {
  const rows: LooseObjectCheck[] = [];
  for (const [label, id] of objects) {
    const loose = await collect(history.serialization.serializeLooseObject(id));
    const raw = await inflate(loose);
    const sha1 = hex(await crypto.subtle.digest("SHA-1", raw));
    rows.push({
      label,
      id,
      path: `.git/objects/${id.slice(0, 2)}/${id.slice(2)}`,
      stored: loose.length,
      inflated: printable(raw),
      sha1,
      ok: sha1 === id,
    });
  }
  return rows;
}

async function collect(chunks: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const chunk of chunks) parts.push(chunk);
  return new Uint8Array(await new Blob(parts as BlobPart[]).arrayBuffer());
}

async function inflate(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([bytes as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const hex = (buffer: ArrayBuffer) =>
  [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Text as it is, NUL as \0, newlines as \n, other bytes (a tree's binary ids) as \xNN. */
export const printable = (bytes: Uint8Array) =>
  [...bytes]
    .map((b) =>
      b === 0
        ? "\\0"
        : b === 10
          ? "\\n"
          : b >= 32 && b < 127
            ? String.fromCharCode(b)
            : `\\x${b.toString(16).padStart(2, "0")}`,
    )
    .join("");

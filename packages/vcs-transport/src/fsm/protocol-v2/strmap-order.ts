import { encodeGitPath } from "@statewalker/vcs-utils/encoding";

/** git's 32-bit FNV-1 `strhash` over the name's bytes. */
function strhash(text: string): number {
  let hash = 0x811c9dc5;
  for (const c of encodeGitPath(text)) hash = (Math.imul(hash, 0x01000193) ^ c) >>> 0;
  return hash;
}

/**
 * The keys of a git strmap (hashmap.c keyed by `strhash`: 64 buckets growing fourfold past
 * 80% load, each new entry first in its bucket) in the order its iteration visits them, the
 * keys added in this order: what upload-pack 2.45+ writes its `wanted-refs` in.
 *
 * @example
 * ```ts
 * strmapOrder(["refs/heads/one", "refs/heads/two"]); // ["refs/heads/two", "refs/heads/one"]
 * ```
 */
export function strmapOrder(keys: Iterable<string>): string[] {
  let table: { hash: number; key: string }[][] = Array.from({ length: 64 }, () => []);
  let count = 0;
  for (const key of keys) {
    const hash = strhash(key);
    table[hash & (table.length - 1)]?.unshift({ hash, key });
    count++;
    if (count > Math.floor((table.length * 80) / 100)) {
      const size = table.length * 4;
      const old = table;
      table = Array.from({ length: size }, () => []);
      for (const bucket of old) for (const x of bucket) table[x.hash & (size - 1)]?.unshift(x);
    }
  }
  return table.flat().map((x) => x.key);
}

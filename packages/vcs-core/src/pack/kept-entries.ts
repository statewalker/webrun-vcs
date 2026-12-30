/**
 * What a walk over a whole pack reads, kept from one read of it in pack order: the header of every
 * entry, and all of the small commits, trees and tags, as they are stored (compressed: a few
 * percent of a usual pack). Commits and trees lie between the blobs of a pack, each pushed and
 * fetched part of a history after the other, and a walk visits them in an order of its own: read
 * one by one from a storage that reads by large blocks, they cost each block many times.
 */

/** Default `MemoryProfile.packWindows`. */
export const DEFAULT_PACK_WINDOWS = 32 * 2 ** 20;
/** An entry is kept whole up to this many bytes; a longer one's header is kept alone. */
const KEPT_ENTRY_MAX = 64 * 1024;
/** An entry longer than this is not read through: the read starts again after it. */
const SKIP_FROM = 1024 * 1024;
const SLAB = 64 * 1024;
const BLOB = 3;
const OFS_DELTA = 6;

/** The entries of one pack, by their place in pack order. */
export class KeptEntries {
  private readonly slabs: Uint8Array[] = [];
  private used = SLAB; // in the last slab
  /** `slab * SLAB + offset + 1` of an entry's first bytes, 0 when not kept */
  private readonly at: Float64Array;
  private readonly lengths: Uint32Array;

  constructor(count: number) {
    this.at = new Float64Array(count);
    this.lengths = new Uint32Array(count);
  }

  /** Bytes held, tables included. */
  get bytes(): number {
    return this.slabs.length * SLAB + this.at.byteLength + this.lengths.byteLength;
  }

  /** The bytes kept of the entry at place `k` (all of it, or its header and a little more). */
  get(k: number): Uint8Array | undefined {
    const a = this.at[k];
    if (!a) return undefined;
    const o = (a - 1) % SLAB;
    return this.slabs[Math.floor((a - 1) / SLAB)]?.subarray(o, o + (this.lengths[k] as number));
  }

  /** Keeps a copy of `bytes`, the first ones of the entry at place `k` (at most a slab). */
  put(k: number, bytes: Uint8Array): void {
    if (this.used + bytes.length > SLAB) {
      this.slabs.push(new Uint8Array(SLAB));
      this.used = 0;
    }
    const slab = this.slabs.length - 1;
    (this.slabs[slab] as Uint8Array).set(bytes, this.used);
    this.at[k] = slab * SLAB + this.used + 1;
    this.lengths[k] = bytes.length;
    this.used += bytes.length;
  }
}

/**
 * Reads a pack once, in pack order, and keeps what a walk needs, within `limit` bytes: once only
 * the headers still to come fit, headers alone; once nothing does, no more. `sorted` are the
 * entries' offsets in order, `end` where the last one ends, `headMax` the longest entry header.
 * Nothing is checked: a reader checks the bytes it is given as it does those it reads itself.
 */
export async function keepEntries(
  read: (start: number, length: number) => AsyncIterable<Uint8Array>,
  sorted: Float64Array,
  end: number,
  headMax: number,
  limit: number,
): Promise<KeptEntries | undefined> {
  const n = sorted.length;
  const kept = new KeptEntries(n);
  if (n === 0 || kept.bytes + SLAB > limit) return undefined;
  const endOf = (k: number) => (k + 1 < n ? (sorted[k + 1] as number) : end);
  /** each entry's type, 0 when not known (a REF_DELTA, a delta on one) */
  const types = new Uint8Array(n);
  const pending = new Uint8Array(KEPT_ENTRY_MAX);
  let full = false;

  /** `bytes` are the entry's, all of them or the first `KEPT_ENTRY_MAX`. */
  const entry = (k: number, bytes: Uint8Array): void => {
    const type = typeOf(bytes, sorted, k, types);
    types[k] = type;
    const whole =
      type !== 0 &&
      type !== BLOB &&
      bytes.length === endOf(k) - (sorted[k] as number) &&
      // room for the headers still to come
      kept.bytes + bytes.length + SLAB + (n - k) * headMax * 0.25 < limit;
    kept.put(k, whole ? bytes : bytes.subarray(0, headMax));
    if (kept.bytes + SLAB > limit) full = true;
  };

  let k = 0;
  while (k < n && !full) {
    // up to the next long entry, of which the first bytes are enough
    const from = sorted[k] as number;
    let last = k;
    while (last < n && endOf(last) - (sorted[last] as number) <= SKIP_FROM) last++;
    const to = last < n ? Math.min((sorted[last] as number) + headMax, end) : end;
    let at = from;
    let held = 0;
    for await (const chunk of read(from, to - from)) {
      let c = 0;
      while (c < chunk.length && k < n && !full) {
        const start = sorted[k] as number;
        const stop = Math.min(endOf(k), to);
        const take = Math.min(chunk.length - c, stop - at);
        if (take <= 0) return undefined; // offsets that do not ascend: a corrupt idx
        const room = Math.min(take, KEPT_ENTRY_MAX - held);
        if (at === start && take === stop - start) entry(k, chunk.subarray(c, c + room));
        else {
          if (room > 0) pending.set(chunk.subarray(c, c + room), held);
          held += Math.max(0, room);
          if (at + take === stop) entry(k, pending.subarray(0, held));
        }
        at += take;
        c += take;
        if (at === stop) {
          held = 0;
          k++;
        }
      }
      if (full) break;
    }
    if (full) break;
    if (at < to) return undefined; // the file is shorter than it was
  }
  return kept;
}

/** The type of the entry at place `k` (a delta's is its base's), 0 when its bytes do not say. */
function typeOf(h: Uint8Array, sorted: Float64Array, k: number, types: Uint8Array): number {
  let p = 0;
  let b = h[p++] as number;
  const kind = (b >> 4) & 7;
  if (kind >= 1 && kind <= 4) return kind;
  if (kind !== OFS_DELTA) return 0;
  while (b & 0x80 && p < h.length) b = h[p++] as number;
  if (p >= h.length) return 0;
  b = h[p++] as number;
  let back = b & 0x7f;
  while (b & 0x80 && p < h.length) {
    b = h[p++] as number;
    back = (back + 1) * 128 + (b & 0x7f);
  }
  const base = (sorted[k] as number) - back;
  let lo = 0;
  let hi = k;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((sorted[mid] as number) < base) lo = mid + 1;
    else hi = mid;
  }
  return lo < k && sorted[lo] === base ? (types[lo] as number) : 0;
}

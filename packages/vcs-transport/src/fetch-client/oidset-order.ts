/**
 * The order git's `struct oidset` (oidset.h, a khash set keyed by object id) iterates its ids
 * in: fetch-pack sends `--negotiation-include` haves as `oidset_iter_next` hands them out, so
 * a client must offer them in this order to send git's lines.
 *
 * @example
 * ```ts
 * oidsetOrder([b, a, b]); // [a, b] or [b, a]: deduplicated, in khash bucket order
 * ```
 */

const EMPTY = 0;
const DELETED = 1;
const USED = 2;

/** khash.h's `__ac_HASH_UPPER` */
const HASH_UPPER = 0.77;

/** oidhash: the id's first four bytes read as a little-endian unsigned int. */
function oidHash(hex: string): number {
  return (
    (Number.parseInt(hex.slice(0, 2), 16) |
      (Number.parseInt(hex.slice(2, 4), 16) << 8) |
      (Number.parseInt(hex.slice(4, 6), 16) << 16) |
      (Number.parseInt(hex.slice(6, 8), 16) << 24)) >>>
    0
  );
}

/** khash.h's kroundup32 */
function roundUp32(x: number): number {
  let v = (x - 1) >>> 0;
  v |= v >>> 1;
  v |= v >>> 2;
  v |= v >>> 4;
  v |= v >>> 8;
  v |= v >>> 16;
  return (v + 1) >>> 0;
}

/**
 * Inserts `ids` into a khash set as `oidset_insert` does (kh_put with kh_resize's in-place
 * rehash) and lists them as `oidset_iter_next` does, bucket by bucket.
 */
export function oidsetOrder(ids: Iterable<string>): string[] {
  let buckets = 0;
  let size = 0;
  let occupied = 0;
  let upperBound = 0;
  let flags: number[] = [];
  const keys: string[] = [];

  const resize = (requested: number): void => {
    let wanted = roundUp32(requested);
    if (wanted < 4) wanted = 4;
    // the requested size is too small
    if (size >= Math.trunc(wanted * HASH_UPPER + 0.5)) return;
    const newFlags = new Array<number>(wanted).fill(EMPTY);
    const mask = wanted - 1;
    for (let j = 0; j < buckets; j++) {
      if (flags[j] !== USED) continue;
      let key = keys[j] as string;
      flags[j] = DELETED;
      while (true) {
        let i = oidHash(key) & mask;
        let step = 0;
        while (newFlags[i] !== EMPTY) i = (i + ++step) & mask;
        newFlags[i] = USED;
        if (i < buckets && flags[i] === USED) {
          // kick out the key that held the slot, and place it next
          const kicked = keys[i] as string;
          keys[i] = key;
          key = kicked;
          flags[i] = DELETED;
        } else {
          keys[i] = key;
          break;
        }
      }
    }
    keys.length = wanted;
    flags = newFlags;
    buckets = wanted;
    occupied = size;
    upperBound = Math.trunc(buckets * HASH_UPPER + 0.5);
  };

  const put = (key: string): void => {
    if (occupied >= upperBound) {
      // clear the deleted slots, else grow
      resize(buckets > size << 1 ? buckets - 1 : buckets + 1);
    }
    const mask = buckets - 1;
    let x = buckets;
    let site = buckets;
    let i = oidHash(key) & mask;
    if (flags[i] === EMPTY) {
      x = i;
    } else {
      const last = i;
      let step = 0;
      while (flags[i] !== EMPTY && (flags[i] === DELETED || keys[i] !== key)) {
        if (flags[i] === DELETED) site = i;
        i = (i + ++step) & mask;
        if (i === last) {
          x = site;
          break;
        }
      }
      if (x === buckets) x = flags[i] === EMPTY && site !== buckets ? site : i;
    }
    if (flags[x] === EMPTY) {
      keys[x] = key;
      flags[x] = USED;
      size++;
      occupied++;
    } else if (flags[x] === DELETED) {
      keys[x] = key;
      flags[x] = USED;
      size++;
    }
  };

  for (const id of ids) put(id.toLowerCase());
  const out: string[] = [];
  for (let j = 0; j < buckets; j++) if (flags[j] === USED) out.push(keys[j] as string);
  return out;
}

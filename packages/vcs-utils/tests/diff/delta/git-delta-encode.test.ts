/**
 * The git delta encoder (diff-delta.c's format): what it writes, applyGitDelta
 * reads back exactly, and it gives up once the delta would exceed maxSize.
 */
import { describe, expect, it } from "vitest";
import {
  applyGitDelta,
  createGitDeltaIndex,
  encodeGitDelta,
  gitDeltaIndexBytes,
} from "../../../src/diff/delta/index.js";

function random(n: number, seed: number): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed | 1;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

describe("encodeGitDelta", () => {
  it("round-trips edited content through applyGitDelta, much smaller than the target", () => {
    const base = random(200_000, 7);
    const target = new Uint8Array(base.length + 300);
    target.set(base.subarray(0, 50_000));
    target.set(random(300, 9), 50_000); // an insertion
    target.set(base.subarray(50_000), 50_300);
    target[150_000] ^= 0xff; // and an edit
    const delta = encodeGitDelta(createGitDeltaIndex(base), target);
    expect(delta).toBeDefined();
    expect(applyGitDelta(base, delta as Uint8Array)).toEqual(target);
    expect((delta as Uint8Array).length).toBeLessThan(2000);
  });

  it("handles copies longer than 0x10000, tiny inputs and unrelated content", () => {
    const base = random(300_000, 3);
    const same = encodeGitDelta(createGitDeltaIndex(base), base) as Uint8Array;
    expect(applyGitDelta(base, same)).toEqual(base);
    for (const [b, t] of [
      [new Uint8Array(0), new Uint8Array(0)],
      [new Uint8Array(0), random(10, 1)],
      [random(5, 2), random(3, 4)],
      [random(1000, 5), random(1000, 6)],
    ] as const) {
      const d = encodeGitDelta(createGitDeltaIndex(b), t) as Uint8Array;
      expect(applyGitDelta(b, d)).toEqual(t);
    }
  });

  it("returns undefined once the delta would exceed maxSize", () => {
    const base = random(10_000, 11);
    const target = random(10_000, 12);
    expect(encodeGitDelta(createGitDeltaIndex(base), target, 100)).toBeUndefined();
    expect(gitDeltaIndexBytes(createGitDeltaIndex(base))).toBeGreaterThan(0);
  });
});

/**
 * diff-delta.c ported exactly: the deltas are git's bytes. Expectations come from git's own
 * `test-tool delta -d <from> <data> <out>` (2.43; diff-delta.c has not changed since); with
 * `$GIT_TEST_TOOL` set, more inputs are compared with it directly.
 */
describe("encodeGitDelta is git's create_delta", () => {
  const big = (n: number, s: string) =>
    new TextEncoder().encode(
      `${Array.from({ length: 400 }, (_, i) => `${s} line ${i} of a long file ${i % 7}`).join("\n")}\n${n}\n`,
    );
  const sha1 = async (d: Uint8Array) =>
    Array.from(new Uint8Array(await crypto.subtle.digest("SHA-1", new Uint8Array(d))), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");

  it("gives git's delta of the 11092-byte blobs of statewalker/webrun-vcs#487", async () => {
    const t1 = big(1, "t");
    const b1 = big(1, "b");
    expect(t1.length).toBe(11092);
    const d1 = encodeGitDelta(createGitDeltaIndex(t1), b1) as Uint8Array;
    // git's 6458 bytes, over try_delta's max_size of 5415 at depth 1: b1 stays whole in git
    expect(d1.length).toBe(6458);
    expect(await sha1(d1)).toBe("9f7f143b1f910da9df416d652706a956d6c46321");
    expect(applyGitDelta(t1, d1)).toEqual(b1);
    expect(encodeGitDelta(createGitDeltaIndex(t1), b1, 5415)).toBeUndefined();
    const d2 = encodeGitDelta(createGitDeltaIndex(t1), big(2, "t")) as Uint8Array;
    expect(await sha1(d2)).toBe("ed7eb00f387bdeef169ee1dac9722332be82a353");
  });

  it("gives up at maxSize exactly where the finished delta would pass it", () => {
    const base = random(30_000, 21);
    const target = new Uint8Array(base.length);
    target.set(base);
    for (let i = 0; i < target.length; i += 97) target[i] ^= 0x5a;
    const whole = encodeGitDelta(createGitDeltaIndex(base), target) as Uint8Array;
    const index = createGitDeltaIndex(base);
    expect(encodeGitDelta(index, target, whole.length)).toEqual(whole);
    expect(encodeGitDelta(index, target, whole.length - 1)).toBeUndefined();
  });

  const testTool = process.env.GIT_TEST_TOOL;
  it.skipIf(!testTool)("matches $GIT_TEST_TOOL delta -d byte for byte", async () => {
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "git-delta-"));
    try {
      const cases: [Uint8Array, Uint8Array][] = [[big(1, "t"), big(1, "b")]];
      for (let k = 0; k < 40; k++) {
        const base = random(1000 + k * 997, k + 1);
        const t = new Uint8Array(base.length + 50);
        t.set(base.subarray(0, 300));
        t.set(random(50, k + 99), 300);
        t.set(base.subarray(300), 350);
        for (let j = 0; j < k; j++) t[(j * 131) % t.length] ^= 1;
        cases.push([base, t]);
        // repetitive sources: identical consecutive blocks and culled buckets
        const rep = new Uint8Array(5000 + k * 1000);
        for (let i = 0; i < rep.length; i++) rep[i] = ((i % (k + 3)) * 7) & 0xff;
        const rep2 = rep.slice();
        rep2[k * 10] ^= 0xff;
        cases.push([rep, rep2]);
      }
      // a copy over 0x10000 bytes
      const long = random(200_000, 5);
      cases.push([long, long]);
      for (const [a, b] of cases) {
        writeFileSync(join(dir, "a"), a);
        writeFileSync(join(dir, "b"), b);
        execFileSync(testTool as string, [
          "delta",
          "-d",
          join(dir, "a"),
          join(dir, "b"),
          join(dir, "d"),
        ]);
        const native = new Uint8Array(readFileSync(join(dir, "d")));
        const ours = encodeGitDelta(createGitDeltaIndex(a), b) as Uint8Array;
        expect(ours.length).toBe(native.length);
        expect(Buffer.from(ours).equals(Buffer.from(native))).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

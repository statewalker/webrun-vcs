/**
 * `encodeGitDelta` is git's diff-delta.c byte for byte (statewalker/webrun-vcs#487): over
 * edited, repetitive (identical consecutive blocks, culled buckets) and long-copy inputs, its
 * delta equals git's `test-tool delta -d <from> <data> <out>`. Only a git built from source has
 * `test-tool`: set `$GIT_TEST_TOOL` to its `t/helper/test-tool` (the git 3.0 oracle workflow
 * does); without it the test is skipped (vcs-utils' own tests pin git's bytes for #487's blobs).
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyGitDelta, createGitDeltaIndex, encodeGitDelta } from "@statewalker/vcs-utils/diff";
import { afterAll, describe, expect, it } from "vitest";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const tool = process.env.GIT_TEST_TOOL;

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

const big = (n: number, s: string) =>
  new TextEncoder().encode(
    `${Array.from({ length: 400 }, (_, i) => `${s} line ${i} of a long file ${i % 7}`).join("\n")}\n${n}\n`,
  );

describe.skipIf(!tool)("encodeGitDelta and git's test-tool delta", () => {
  const dir = mkdtempSync(join(tmpdir(), "delta-encode-"));
  afterAll(() => removeTempDir(dir), CLEANUP_TIMEOUT);

  const cases: [string, Uint8Array, Uint8Array][] = [["#487's blobs", big(1, "t"), big(1, "b")]];
  for (let k = 0; k < 40; k += 3) {
    const base = random(1000 + k * 997, k + 1);
    const edited = new Uint8Array(base.length + 50);
    edited.set(base.subarray(0, 300));
    edited.set(random(50, k + 99), 300);
    edited.set(base.subarray(300), 350);
    for (let j = 0; j < k; j++) edited[(j * 131) % edited.length] ^= 1;
    cases.push([`edited ${k}`, base, edited]);
    const rep = new Uint8Array(5000 + k * 1000);
    for (let i = 0; i < rep.length; i++) rep[i] = ((i % (k + 3)) * 7) & 0xff;
    const rep2 = rep.slice();
    rep2[k * 10] ^= 0xff;
    cases.push([`repetitive ${k}`, rep, rep2]);
  }
  const long = random(200_000, 5);
  cases.push(["copies over 0x10000 bytes", long, long]);

  for (const [name, from, data] of cases) {
    it(`${name}: git's delta bytes`, () => {
      writeFileSync(join(dir, "from"), from);
      writeFileSync(join(dir, "data"), data);
      execFileSync(tool as string, [
        "delta",
        "-d",
        join(dir, "from"),
        join(dir, "data"),
        join(dir, "out"),
      ]);
      const native = new Uint8Array(readFileSync(join(dir, "out")));
      const ours = encodeGitDelta(createGitDeltaIndex(from), data) as Uint8Array;
      expect(ours.length).toBe(native.length);
      expect(Buffer.from(ours).equals(Buffer.from(native))).toBe(true);
      expect(Buffer.from(applyGitDelta(from, ours)).equals(Buffer.from(data))).toBe(true);
    });
  }
});

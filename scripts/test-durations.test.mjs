import assert from "node:assert/strict";
import { test } from "node:test";
import { fileDurations, markdown, slowestTenth } from "./test-durations.mjs";

const report = (entries) => ({
  testResults: entries.map(([name, ms, tests = 1, failed = 0]) => ({
    name,
    startTime: 1000,
    endTime: 1000 + ms,
    assertionResults: [
      ...Array.from({ length: tests - failed }, () => ({ status: "passed" })),
      ...Array.from({ length: failed }, () => ({ status: "failed" })),
    ],
  })),
});

test("merges shard reports, slowest first, relative to the root", () => {
  const files = fileDurations(
    [report([["/r/p/tests/a.test.ts", 500]]), report([["/r/p/tests/b.test.ts", 2000, 3, 1]])],
    "/r/p",
  );
  assert.deepEqual(files, [
    { file: "tests/b.test.ts", ms: 2000, tests: 3, failed: 1 },
    { file: "tests/a.test.ts", ms: 500, tests: 1, failed: 0 },
  ]);
});

test("a file reported twice counts once, with its longer run", () => {
  const files = fileDurations([report([["a", 100]]), report([["a", 300]])]);
  assert.deepEqual(
    files.map((f) => f.ms),
    [300],
  );
});

test("the slowest 10% rounds up", () => {
  const files = fileDurations([report(Array.from({ length: 11 }, (_, i) => [`f${i}`, i * 10]))]);
  assert.deepEqual(slowestTenth(files), { count: 2, ms: 100 + 90 });
});

test("the table lists the slowest files with their share", () => {
  const text = markdown(
    fileDurations([
      report([
        ["x", 3000],
        ["y", 1000],
      ]),
    ]),
    1,
  );
  assert.match(text, /2 files, 4\.0 s in all/);
  assert.match(text, /\| 1 \| `x` \| 3\.0 \| 75\.0% \| 1 \|/);
  assert.doesNotMatch(text, /`y`/);
});

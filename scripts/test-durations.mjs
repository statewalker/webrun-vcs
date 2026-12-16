#!/usr/bin/env node
// Per-file test durations from vitest's JSON reports (`--reporter=json --outputFile.json=...`),
// as a Markdown table: the slowest files first, their share of the total, and the slowest 10%
// together (statewalker/webrun-vcs#880). CI writes it into the job summary of every full run.
//
//   node scripts/test-durations.mjs <report.json>... [--top=<n>] [--root=<dir>] [--json]
//
// Several reports (one per shard) are merged. --top limits the table (default: the slowest 10%,
// at least 20 rows); --root strips that directory from the file names; --json prints
// `{ files: [{ file, ms, tests, failed }], totalMs, slowest10PercentMs }` instead.

import { readFileSync } from "node:fs";
import { relative } from "node:path";

/** Files of one or more vitest JSON reports, slowest first. */
export function fileDurations(reports, root) {
  const files = new Map();
  for (const report of reports) {
    for (const result of report.testResults ?? []) {
      const file = root ? relative(root, result.name) : result.name;
      const ms = Math.max(0, (result.endTime ?? 0) - (result.startTime ?? 0));
      const tests = result.assertionResults?.length ?? 0;
      const failed = (result.assertionResults ?? []).filter((t) => t.status === "failed").length;
      const prev = files.get(file);
      // A file reported twice (a re-run) counts once, with its longer run.
      if (!prev || prev.ms < ms) files.set(file, { file, ms, tests, failed });
    }
  }
  return [...files.values()].sort((a, b) => b.ms - a.ms || a.file.localeCompare(b.file));
}

/** The slowest ceil(10%) of the files, and their summed duration. */
export function slowestTenth(files) {
  const count = Math.ceil(files.length / 10);
  const slowest = files.slice(0, count);
  return { count, ms: slowest.reduce((sum, f) => sum + f.ms, 0) };
}

const seconds = (ms) => (ms / 1000).toFixed(1);

export function markdown(files, top) {
  const totalMs = files.reduce((sum, f) => sum + f.ms, 0);
  const tenth = slowestTenth(files);
  const rows = files.slice(0, top ?? Math.max(20, tenth.count));
  const lines = [
    `**${files.length} files, ${seconds(totalMs)} s in all** (summed per file; shards and workers run in parallel). ` +
      `The slowest 10% (${tenth.count} files): ${seconds(tenth.ms)} s, ` +
      `${totalMs ? ((100 * tenth.ms) / totalMs).toFixed(0) : 0}% of the total.`,
    "",
    "| # | File | Seconds | Share | Tests |",
    "|---:|---|---:|---:|---:|",
    ...rows.map(
      (f, i) =>
        `| ${i + 1} | \`${f.file}\` | ${seconds(f.ms)} | ${totalMs ? ((100 * f.ms) / totalMs).toFixed(1) : "0.0"}% | ${f.tests}${f.failed ? ` (${f.failed} failed)` : ""} |`,
    ),
  ];
  return `${lines.join("\n")}\n`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const option = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const paths = args.filter((a) => !a.startsWith("--"));
  const reports = paths.map((p) => JSON.parse(readFileSync(p, "utf8")));
  const files = fileDurations(reports, option("root"));
  if (args.includes("--json")) {
    const tenth = slowestTenth(files);
    const totalMs = files.reduce((sum, f) => sum + f.ms, 0);
    console.log(JSON.stringify({ files, totalMs, slowest10PercentMs: tenth.ms }, null, 2));
  } else {
    const top = option("top");
    process.stdout.write(markdown(files, top ? Number(top) : undefined));
  }
}

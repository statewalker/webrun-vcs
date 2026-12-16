import { appendFileSync } from "node:fs";

/** One row of the research note's prediction table, as a run found it. */
export interface Outcome {
  /** The feature, as the note's table names it */
  feature: string;
  /** What the note predicted */
  predicted: string;
  /** What this run found */
  observed: string;
  /** Whether the observation matches the prediction */
  held: boolean;
}

const cell = (s: string) => s.replaceAll("|", "\\|").replaceAll("\n", " ").slice(0, 400);

/** The table header {@link recordOutcome}'s rows go under. */
export const OUTCOME_HEADER = "| Feature | Predicted | Observed | Held |\n|---|---|---|---|\n";

/**
 * Appends `outcome` as a Markdown table row to `ENROUTE_RESULTS` (the workflow points it at
 * its job summary), and prints it, so a run's results are read off the run, never predicted.
 */
export function recordOutcome(
  outcome: Outcome,
  file: string | undefined = process.env.ENROUTE_RESULTS,
): void {
  const row = `| ${cell(outcome.feature)} | ${cell(outcome.predicted)} | ${cell(outcome.observed)} | ${outcome.held ? "yes" : "**no**"} |\n`;
  console.log(`[enroute outcome] ${row.trim()}`);
  if (file) appendFileSync(file, row);
}

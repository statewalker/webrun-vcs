/**
 * Progress of a long local operation (checkout, gc, repack, index-pack, fsck), reported as
 * git's progress.c reports it to a terminal: one phase at a time, named as git names it
 * ("Updating files", "Writing objects"), with a count and, for most phases, a total.
 *
 * @example
 * ```typescript
 * const seen: string[] = [];
 * await git.fsck().setProgress(({ phase, done, total, finished }) => {
 *   if (finished) seen.push(`${phase}: ${done}/${total ?? "?"}`);
 * }).call();
 * // ["Checking object directories: 256/256", "Checking objects: 15/15", ...]
 * ```
 *
 * A monitor is called synchronously from the operation. A monitor that throws cancels it: the
 * error propagates out of the command, which leaves the repository as git leaves a command
 * interrupted at that point (temporary files removed, locks released, refs untouched).
 */
export type ProgressMonitor = (update: ProgressUpdate) => void;

/** One report of a {@link ProgressMonitor}. */
export interface ProgressUpdate {
  /** The phase, git's title for it: "Counting objects", "Resolving deltas", ... */
  phase: string;
  /** Units done so far in this phase. */
  done: number;
  /** Units the phase will do; undefined for a phase that only counts ("Checking connectivity"). */
  total?: number;
  /** True for the phase's last report (git's ", done."). */
  finished: boolean;
}

/** A phase in progress (git's `struct progress`). */
export interface ProgressTask {
  /** Reports `done` units (git's `display_progress`). */
  update(done: number): void;
  /** Reports one more unit, or `n` more. */
  tick(n?: number): void;
  /**
   * Ends the phase (git's `stop_progress`): a final report with `finished`, but only when the
   * phase reported anything, as git prints nothing for a phase that never displayed.
   */
  stop(): void;
  /** Units reported so far. */
  readonly done: number;
}

const NO_PROGRESS: ProgressTask = {
  update() {},
  tick() {},
  stop() {},
  done: 0,
};

/**
 * Starts a phase (git's `start_progress`): nothing is reported until the first `update`.
 * Without a monitor a shared no-op task is returned, so callers report unconditionally.
 */
export function startProgress(
  monitor: ProgressMonitor | undefined,
  phase: string,
  total?: number,
): ProgressTask {
  if (!monitor) return NO_PROGRESS;
  let done = 0;
  let shown = false;
  let stopped = false;
  const report = (finished: boolean) =>
    monitor(total === undefined ? { phase, done, finished } : { phase, done, total, finished });
  return {
    update(n: number) {
      if (stopped) return;
      done = n;
      shown = true;
      report(false);
    },
    tick(n = 1) {
      this.update(done + n);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      if (shown) report(true);
    },
    get done() {
      return done;
    },
  };
}

/**
 * Runs `body` with a phase started, stopping it when the body succeeds. A body that throws
 * (a monitor cancelling, or a failure) leaves the phase unfinished, as git's die() does.
 */
export async function withProgress<T>(
  monitor: ProgressMonitor | undefined,
  phase: string,
  total: number | undefined,
  body: (task: ProgressTask) => Promise<T> | T,
): Promise<T> {
  const task = startProgress(monitor, phase, total);
  const result = await body(task);
  task.stop();
  return result;
}

/** git's `term_columns` when stderr is no terminal and `COLUMNS` is unset. */
const PROGRESS_COLUMNS = 80;

/**
 * A monitor writing each phase as git's progress.c writes it when stderr is no terminal:
 * with a total, `<phase>: <percent>% (<done>/<total>)\r` each time the percentage changes
 * (`%3u%%`), then `<phase>: 100% (<done>/<total>), done.\n`; without one, only the final
 * `<phase>: <done>, done.\n` (git's other updates come from a one-second timer). A line longer
 * than 80 columns is split as git splits it (the title on a line of its own). What git's
 * upload-pack relays of pack-objects' `--progress` on side band 2.
 *
 * @example
 * ```typescript
 * let text = "";
 * const monitor = progressText((t) => (text += t));
 * const task = startProgress(monitor, "Counting objects", 2);
 * task.update(1); task.update(2); task.stop();
 * // "Counting objects:  50% (1/2)\rCounting objects: 100% (2/2)\r" +
 * // "Counting objects: 100% (2/2), done.\n"
 * ```
 */
export function progressText(write: (text: string) => void): ProgressMonitor {
  let phase: string | undefined;
  let lastPercent = -1;
  let lastCounters = 0;
  let split = false;
  return ({ phase: title, done, total, finished }) => {
    if (title !== phase) {
      phase = title;
      lastPercent = -1;
      lastCounters = 0;
      split = false;
    }
    let counters: string;
    if (total !== undefined && total > 0) {
      const percent = Math.floor((done * 100) / total);
      if (percent === lastPercent && !finished) return;
      lastPercent = percent;
      counters = `${String(percent).padStart(3)}% (${done}/${total})`;
    } else {
      // without a total only the final (forced) update shows
      if (!finished) return;
      counters = String(done);
    }
    const eol = finished ? ", done.\n" : "\r";
    const clear = counters.length < lastCounters ? lastCounters - counters.length + 1 : 0;
    lastCounters = counters.length;
    const padded = eol.padStart(clear);
    if (split) {
      write(`  ${counters}${padded}`);
    } else if (!finished && PROGRESS_COLUMNS < title.length + counters.length + 2) {
      const fill = title.length + 1 < PROGRESS_COLUMNS ? PROGRESS_COLUMNS - title.length - 1 : 0;
      write(`${title}:${" ".repeat(fill)}\n  ${counters}${eol}`);
      split = true;
    } else {
      write(`${title}: ${counters}${padded}`);
    }
  };
}

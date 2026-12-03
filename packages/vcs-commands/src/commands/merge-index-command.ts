/**
 * `git merge-index [-o] [-q] <merge-program> (-a | [--] <file>...)` (builtin/merge-index.c):
 * a merge program run for each unmerged path of the index.
 *
 * @example
 * ```typescript
 * // git merge-index git-merge-one-file -a
 * const r = await git.mergeIndex().setArguments(["git-merge-one-file", "-a"]).call();
 * // r.exitCode 0 when every path merged
 *
 * // git merge-index -o ./my-merge.sh -- file1 file2
 * await git.mergeIndex().setArguments(["-o", "./my-merge.sh", "--", "file1", "file2"]).call();
 * ```
 */

import { compareGitPaths } from "@statewalker/vcs-utils/encoding";
import type { StagingEntry } from "@statewalker/vcs-working-tree";

import { IndexUnreadableError, WorktreeError } from "../errors/index.js";
import { GitCommand } from "../git-command.js";
import type { PlumbingTextOutput } from "./check-ref-format-command.js";
import { MergeOneFileCommand } from "./merge-one-file.js";

const USAGE = "git merge-index [-o] [-q] <merge-program> (-a | [--] [<filename>...])";

/** A death (`die()`): git's message without `fatal: `. */
class Death extends Error {}

/** The program's failure ending the run without `-o` (`exit(1)` under `-q`). */
class Stop extends Error {}

/**
 * Runs a merge program over the index's unmerged paths as `git merge-index` does.
 *
 * The arguments are git's ({@link setArguments}): `-o` then `-q` (in that order only), the
 * program, then paths and `-a` in the order given (`--` makes the rest paths). For each path
 * with conflict stages the program gets the base, ours and theirs ids, the path and the three
 * modes (an absent stage's id and mode empty); a path merged already (stage 0) is skipped, one
 * the index lacks is git's death (`git merge-index: <path> not in the cache`, exit 128). A
 * program that fails stops the run (`merge program failed`, exit 128; exit 1 under `-q`),
 * unless `-o`: the others still run and the exit status is the number of failures (128 with
 * the message unless `-q`).
 *
 * `git-merge-one-file` runs in process ({@link MergeOneFileCommand}); any other program runs
 * through the host's hook runner as git runs it, without a shell, from the worktree's top
 * (with none, it cannot start). The program's stdout and stderr are the command's.
 */
export class MergeIndexCommand extends GitCommand<PlumbingTextOutput> {
  private args: string[] = [];
  private compatibility?: "2.43" | "2.56";

  protected override gitCompatibility(): "2.43" | "2.56" {
    return this.compatibility ?? super.gitCompatibility();
  }

  /** git's arguments after `merge-index`. */
  setArguments(args: readonly string[]): this {
    this.checkCallable();
    this.args = [...args];
    return this;
  }

  /** The git version followed: 2.43 takes `-h` alone as too few arguments. */
  setCompatibility(compatibility: "2.43" | "2.56"): this {
    this.checkCallable();
    this.compatibility = compatibility;
    return this;
  }

  async call(): Promise<PlumbingTextOutput> {
    this.checkCallable();
    this.setCallable(false);
    const argv = ["merge-index", ...this.args];
    let stdout = "";
    let stderr = "";
    const done = (exitCode: number): PlumbingTextOutput => ({ exitCode, stdout, stderr });
    if (
      this.gitCompatibility() !== "2.43" &&
      argv.length === 2 &&
      (argv[1] === "-h" || argv[1] === "--help-all")
    ) {
      stdout += `usage: ${USAGE}\n`;
      return done(0);
    }
    if (argv.length < 3) {
      stderr += `usage: ${USAGE}\n`;
      return done(129);
    }
    try {
      await this.readCurrentIndex(false);
    } catch (error) {
      // a working copy that gives no index at all (a bare one opened without a staging):
      // refused as a death
      if (error instanceof IndexUnreadableError) {
        stderr += `${error.message}\n`;
        return done(128);
      }
      if (!(error instanceof WorktreeError)) throw error;
      stderr += `fatal: ${error.message}\n`;
      return done(128);
    }
    const entries: StagingEntry[] = [];
    const list = this.staging.entryList?.();
    if (list) entries.push(...list);
    else for await (const e of this.staging.entries()) entries.push(e);

    let i = 1;
    let oneShot = false;
    let quiet = false;
    if (argv[i] === "-o") {
      oneShot = true;
      i++;
    }
    if (argv[i] === "-q") {
      quiet = true;
      i++;
    }
    const pgm = argv[i++] ?? "";
    let err = 0;

    const run = async (args: string[]): Promise<boolean> => {
      if (pgm === "git-merge-one-file") {
        const r = await new MergeOneFileCommand(this.workingCopy)
          .shareHooksOf(this)
          .setCompatibility(this.gitCompatibility())
          .setArguments(args)
          .call();
        stdout += r.stdout;
        stderr += r.stderr;
        return r.exitCode === 0;
      }
      const r = await this.hooks.runArgv("merge-index", [pgm, ...args]);
      if (!r || r.startError) {
        stderr += `${
          r?.startError ??
          (pgm.includes("/")
            ? `fatal: cannot exec '${pgm}': No such file or directory`
            : `error: cannot run ${pgm}: No such file or directory`)
        }\n`;
        return false;
      }
      stdout += r.stdout;
      stderr += r.stderr;
      return r.exitCode === 0;
    };

    /** merge_entry: the stages of `path` from `pos`, the program run; how many it found. */
    const mergeEntry = async (pos: number, path: string): Promise<number> => {
      if (pos >= entries.length) throw new Death(`git merge-index: ${path} not in the cache`);
      const args = ["", "", "", path, "", "", ""];
      let found = 0;
      for (let p = pos; p < entries.length; p++) {
        const e = entries[p] as StagingEntry;
        if (e.path !== path) break;
        found++;
        const stage = e.stage;
        args[stage - 1] = e.objectId;
        args[stage + 3] = e.mode.toString(8);
      }
      if (!found) throw new Death(`git merge-index: ${path} not in the cache`);
      if (!(await run(args))) {
        if (oneShot) err++;
        else {
          if (!quiet) throw new Death("merge program failed");
          throw new Stop();
        }
      }
      return found;
    };

    try {
      let forceFile = false;
      for (; i < argv.length; i++) {
        const arg = argv[i] as string;
        if (!forceFile && arg.startsWith("-")) {
          if (arg === "--") {
            forceFile = true;
            continue;
          }
          if (arg === "-a") {
            for (let k = 0; k < entries.length; k++) {
              const e = entries[k] as StagingEntry;
              if (!e.stage) continue;
              k += (await mergeEntry(k, e.path)) - 1;
            }
            continue;
          }
          throw new Death(`git merge-index: unknown option ${arg}`);
        }
        // merge_one_path: a path at stage 0 is merged already
        const pos = entries.findIndex((e) => compareGitPaths(e.path, arg) >= 0);
        const at = pos < 0 ? entries.length : pos;
        const first = entries[at];
        if (first && first.path === arg && first.stage === 0) continue;
        await mergeEntry(at, arg);
      }
    } catch (error) {
      if (error instanceof Death) {
        stderr += `fatal: ${error.message}\n`;
        return done(128);
      }
      if (error instanceof Stop) return done(1);
      throw error;
    }
    if (err && !quiet) {
      stderr += "fatal: merge program failed\n";
      return done(128);
    }
    return done(err & 0xff);
  }
}

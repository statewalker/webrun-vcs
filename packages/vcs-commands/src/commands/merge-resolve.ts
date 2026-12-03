import type { ObjectId } from "@statewalker/vcs-core";
import type { Staging, WorkingCopy } from "@statewalker/vcs-working-tree";

import { GitApiError } from "../errors/git-api-error.js";
import type { CommandCommits, CommandRefs, CommandTrees, GitCommand } from "../git-command.js";
import { MergeIndexCommand } from "./merge-index-command.js";
import { flatTree, indexChanges, readIndex } from "./merge-support.js";
import { parseReadTreeArgv } from "./read-tree-argv.js";
import { ReadTreeCommand } from "./read-tree-command.js";
import { WriteTreeCommand } from "./write-tree-command.js";

/** What {@link runGitMergeResolve} works with: the command running it and its stores. */
export interface MergeResolveHost {
  /** The command git-merge-resolve runs for (its hooks are shared with the plumbing) */
  owner: GitCommand<unknown>;
  workingCopy: WorkingCopy;
  staging: Staging;
  trees: CommandTrees;
  /** HEAD's tree (`git diff-index --cached HEAD`); undefined: HEAD does not resolve */
  headTree: ObjectId | undefined;
  compatibility: "2.43" | "2.56";
}

/** How git-merge-resolve ended, as git's child process does. */
export interface MergeResolveRun {
  /** 0: merged (the index's tree), 1: conflicts left, 2: the strategy gave up */
  exitCode: 0 | 1 | 2;
  /** What the script printed on stdout (`Trying simple merge.`, git-merge-one-file's lines) */
  stdout: string[];
  /** What it printed on stderr (read-tree's refusal, git-merge-one-file's errors) */
  stderr: string[];
  /** The unmerged paths of the index it left, in index order */
  conflicts: string[];
  /** The script's last `git write-tree` (exit 0: the tree; else its failure) */
  written?: { exitCode: number; stdout: string; stderr: string };
}

/**
 * git-merge-resolve (git-merge-resolve.sh, the same script in 2.43 and 2.5x) run as git's
 * `git merge-resolve <argv>...`: `argv` is what builtin/merge.c's and the sequencer's
 * try_merge_command hand it (`--<option>` of each `-X`, the bases, `--`, the head, the
 * remotes). The index is checked against HEAD (`diff-index --cached`), the arguments split
 * by the script's `case` loop, then `read-tree -u -m --aggressive <bases> <head> <remotes>`
 * (read-tree's own parsing, {@link parseReadTreeArgv}: an `-X` it does not know dies there,
 * one it knows is applied), `write-tree`, and when that fails `merge-index -o
 * git-merge-one-file -a`. The index and worktree are written as those commands write them;
 * nothing is restored: the caller does what git's caller does with the exit status.
 */
export async function runGitMergeResolve(
  host: MergeResolveHost,
  argv: readonly string[],
): Promise<MergeResolveRun> {
  const { owner, workingCopy, staging, compatibility } = host;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const giveUp = (): MergeResolveRun => ({ exitCode: 2, stdout, stderr, conflicts: [] });
  // Abort if index does not match HEAD
  if (host.headTree === undefined) {
    // `git diff-index` of an unborn HEAD dies, twice: the check and the listing
    stdout.push("Error: Your local changes to the following files would be overwritten by merge");
    stderr.push("fatal: bad revision 'HEAD'", "fatal: bad revision 'HEAD'");
    return giveUp();
  }
  const headFlat = await flatTree(host.trees, host.headTree);
  const staged = indexChanges((await readIndex(staging)).index, headFlat);
  if (staged.length > 0) {
    stdout.push(
      "Error: Your local changes to the following files would be overwritten by merge",
      ...staged.map((p) => `    ${p}`),
    );
    return giveUp();
  }
  // the script's `case ",$sep_seen,$head,$arg," in` loop over its arguments
  let bases = "";
  let headArg = "";
  let remotes = "";
  let sepSeen = "";
  for (const arg of argv) {
    const key = `,${sepSeen},${headArg},${arg},`;
    if (key.endsWith(",--,")) sepSeen = "yes";
    else if (key.startsWith(",yes,,")) headArg = arg;
    else if (sepSeen === "yes" && key.startsWith(",yes,")) remotes += `${arg} `;
    else bases += `${arg} `;
  }
  // Give up if we are given two or more remotes, or if this is a baseless merge
  if (/^.+ .+$/s.test(remotes) || bases === "") return giveUp();
  // the unquoted `$bases $head $remotes`: split into words
  const words = (text: string) => text.split(/[ \t\n]+/).filter((w) => w !== "");
  const parsed = parseReadTreeArgv(
    ["-u", "-m", "--aggressive", ...words(bases), ...words(headArg), ...words(remotes)],
    compatibility,
  );
  if (parsed.death) {
    stderr.push(...parsed.death.stderr);
    return giveUp();
  }
  const o = parsed.options;
  const readTree = new ReadTreeCommand(workingCopy)
    .shareHooksOf(owner)
    .setCompatibility(compatibility)
    .setMerge(o.merge)
    .setUpdate(o.update)
    .setIndexOnly(o.indexOnly)
    .setAggressive(o.aggressive)
    .setTrivial(o.trivial)
    .setReset(o.reset)
    .setPrefix(o.prefix)
    .setEmpty(o.empty)
    .setDryRun(o.dryRun)
    .setSkipSparseCheckout(o.skipSparseCheckout);
  if (o.recurseSubmodules !== undefined) readTree.setRecurseSubmodules(o.recurseSubmodules);
  if (o.superPrefix) readTree.setSuperPrefix(o.superPrefix);
  if (o.indexOutput !== undefined) readTree.setIndexOutput(o.indexOutput);
  if (o.debugUnpack) readTree.setDebugUnpack(true);
  for (const tree of parsed.trees) readTree.addTree(tree);
  try {
    // `--help` under 2.56: read-tree printed its usage and exits 0, having read nothing
    if (!parsed.help) {
      const read = await readTree.call();
      // read-tree's stdout (`--debug-unpack`'s dump) comes before the script's own lines
      stdout.push(...(read.output ?? []));
      stderr.push(...read.warnings);
    }
  } catch (error) {
    if (!(error instanceof GitApiError)) throw error;
    // `--quiet`: unpack-trees reports no refusal (its deaths still print)
    const quiet = o.quiet > 0 && !error.message.startsWith("fatal: ");
    if (!quiet) stderr.push(error.message);
    return giveUp();
  }
  stdout.push("Trying simple merge.");
  const lines = (text: string) => text.split("\n").filter((l, i, all) => l || i < all.length - 1);
  let written: MergeResolveRun["written"] = await new WriteTreeCommand(workingCopy).call();
  let exitCode: 0 | 1 = 0;
  if (written.exitCode !== 0) {
    stdout.push("Simple merge failed, trying Automatic merge.");
    const merged = await new MergeIndexCommand(workingCopy)
      .shareHooksOf(owner)
      .setCompatibility(compatibility)
      .setArguments(["-o", "git-merge-one-file", "-a"])
      .call();
    stdout.push(...lines(merged.stdout));
    stderr.push(...lines(merged.stderr));
    exitCode = merged.exitCode === 0 ? 0 : 1;
    // the script ends after merge-index: no write-tree of its own
    written = undefined;
  }
  const conflicts: string[] = [];
  for await (const e of staging.entries()) {
    if (e.stage !== 0 && conflicts[conflicts.length - 1] !== e.path) conflicts.push(e.path);
  }
  return { exitCode, stdout, stderr, conflicts, ...(written ? { written } : {}) };
}

/**
 * The tree of the index git-merge-resolve left once it merged (exit 0): its own
 * `write-tree` when that succeeded, else `write-tree` again, as git's caller writes the
 * index as a tree. A failure gives verify_cache's lines (`You have both ...`).
 */
export async function mergeResolveTree(
  workingCopy: WorkingCopy,
  run: MergeResolveRun,
): Promise<{ treeId: ObjectId } | { errors: string[] }> {
  const written =
    run.written?.exitCode === 0 ? run.written : await new WriteTreeCommand(workingCopy).call();
  if (written.exitCode === 0) return { treeId: written.stdout.trim() as ObjectId };
  return {
    errors: written.stderr.split("\n").filter((l) => l !== "" && !l.startsWith("fatal: ")),
  };
}

/** HEAD's tree for git-merge-resolve's index check; undefined when HEAD does not resolve. */
export async function headTreeOf(
  refs: CommandRefs,
  commits: CommandCommits,
): Promise<ObjectId | undefined> {
  const head = (await refs.resolve("HEAD").catch(() => undefined))?.objectId;
  return head ? await commits.getTree(head) : undefined;
}

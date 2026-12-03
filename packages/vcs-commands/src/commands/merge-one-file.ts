/**
 * git-merge-one-file (git-merge-one-file.sh, the same script in 2.43 and 2.5x): git's
 * default per-path merge program, run by `git merge-index` for each unmerged path with its
 * three stage ids, the path and the three modes (an absent stage empty).
 *
 * {@link planOneFile} is the script's `case` statement over the stages, computed in memory:
 * what it prints, what it puts in the index and the worktree, and whether it fails. The
 * octopus strategy applies the plan to its in-memory merge; {@link MergeOneFileCommand}
 * applies it as the script does, through `git update-index` and `git checkout-index`.
 *
 * @example
 * ```typescript
 * // git merge-one-file <base> <ours> <theirs> file 100644 100644 100644
 * const r = await git.mergeOneFile().setArguments([base, ours, theirs, "file", "100644", "100644", "100644"]).call();
 * // r.exitCode 0, r.stdout "Auto-merging file\n"
 * ```
 */

import { type Blobs, EMPTY_BLOB_ID, type ObjectId } from "@statewalker/vcs-core";
import { type ConflictStyle, mergeLines } from "@statewalker/vcs-utils";
import { decodeGitPath } from "@statewalker/vcs-utils/encoding";
import { collect } from "@statewalker/vcs-utils/streams";
import type { Worktree } from "@statewalker/vcs-working-tree";

import { CheckoutIndexFailedError, UpdateIndexFailedError } from "../errors/index.js";
import { GitCommand } from "../git-command.js";
import { isBinaryContent } from "../rename/index.js";
import type { PlumbingTextOutput } from "./check-ref-format-command.js";
import { CheckoutIndexCommand } from "./checkout-index-command.js";
import { conflictStyleOf } from "./merge-config.js";
import { readBlob } from "./ort-merge.js";
import { UpdateIndexCommand } from "./update-index-command.js";

/** One path's stages as git-merge-one-file gets them: ids and octal modes, "" when absent. */
export interface OneFileStages {
  path: string;
  /** `$1 $2 $3`: the base, ours, theirs */
  ids: [string, string, string];
  /** `$5 $6 $7` */
  modes: [string, string, string];
}

/** What git-merge-one-file does for one path. */
export type OneFilePlan =
  /** Leaves the path unmerged (exit 1), printing `errors` */
  | { kind: "fail"; output: string[]; errors: string[] }
  /**
   * `git update-index --remove`: deleted in both, or in one and unchanged in the other;
   * `unlink`: ours was there, its file is removed first (with its emptied directories)
   */
  | { kind: "remove"; output: string[]; unlink: boolean }
  /**
   * `git update-index --add --cacheinfo`: added on one side or identically in both;
   * `checkout`: the file written too (`git checkout-index -u -f`), refused when a file is
   * already there (`untracked`)
   */
  | {
      kind: "add";
      output: string[];
      mode: string;
      id: string;
      checkout: boolean;
      untracked: boolean;
    }
  /**
   * A content merge: the worktree file is ours (`checkout-index --stage=2`) holding
   * `content` (the merge's result, or ours when merge-file failed); `message` is the
   * `ERROR: <message> in <path>` that leaves the path unmerged, "" when the merged file is
   * added to the index (`git update-index`). `temporary` are unpack-file's files (ours,
   * theirs, base) with what they hold, `errors` what was printed before the message.
   */
  | {
      kind: "merge";
      output: string[];
      errors: string[];
      content: Uint8Array;
      /** Ours could not be unpacked: `cat` of its empty name fails after the checkout */
      oursMissing?: boolean;
      /** The blob `content` is when it is ours unchanged */
      contentId?: ObjectId;
      message: string;
      temporary: { name: string; content: Uint8Array }[];
    };

/** What the planner reads. */
export interface OneFileContext {
  blobs: Blobs;
  style?: ConflictStyle;
  /** The next temporary file name, as `mkstemp` gives unpack-file's (`.merge_file_XXXXXX`) */
  tempName: () => string;
}

/** git-merge-one-file's `case "${1:-.}${2:-.}${3:-.}"`, computed in memory. */
export async function planOneFile(
  ctx: OneFileContext,
  stages: OneFileStages,
): Promise<OneFilePlan> {
  const { path } = stages;
  const [s1, s2, s3] = stages.ids;
  const [m5, m6, m7] = stages.modes;
  const key = `${s1 || "."}${s2 || "."}${s3 || "."}`;
  const output: string[] = [];
  const fail = (...errors: string[]): OneFilePlan => ({ kind: "fail", output, errors });
  // deleted in both, or deleted in one and unchanged in the other
  if (key === `${s1}..` || key === `${s1}.${s1}` || key === `${s1}${s1}.`) {
    if ((!m6 && m5 !== m7) || (!m7 && m5 !== m6)) {
      return fail(
        `ERROR: File ${path} deleted on one branch but had its`,
        "ERROR: permissions changed on the other.",
      );
    }
    if (s2) output.push(`Removing ${path}`);
    return { kind: "remove", output, unlink: s2 !== "" };
  }
  // added in one
  if (key === `.${s2}.`) {
    return { kind: "add", output, mode: m6, id: s2, checkout: false, untracked: false };
  }
  if (key === `..${s3}`) {
    output.push(`Adding ${path}`);
    return { kind: "add", output, mode: m7, id: s3, checkout: true, untracked: true };
  }
  // added in both, identically
  if (key === `.${s3}${s2}`) {
    if (m6 !== m7) {
      return fail(
        `ERROR: File ${path} added identically in both branches,`,
        `ERROR: but permissions conflict ${m6}->${m7}.`,
      );
    }
    output.push(`Adding ${path}`);
    return { kind: "add", output, mode: m6, id: s2, checkout: true, untracked: false };
  }
  // modified in both, but differently
  if (key === `${s1}${s2}${s3}` || key === `.${s2}${s3}`) {
    const modes = `,${m6},${m7},`;
    if (modes.includes(",120000,"))
      return fail(`ERROR: ${path}: Not merging symbolic link changes.`);
    if (modes.includes(",160000,")) {
      return fail(`ERROR: ${path}: Not merging conflicting submodule changes.`);
    }
    const errors: string[] = [];
    // `$(git unpack-file <id>)`: a temporary file holding the blob, or "" when unpack-file
    // dies on a blob it cannot read
    const unpack = async (
      id: string,
    ): Promise<{ name: string; content: Uint8Array } | undefined> => {
      if (!(await ctx.blobs.has(id))) {
        errors.push(`fatal: unable to read blob object ${id}`);
        return undefined;
      }
      const content = await readBlob(ctx.blobs, id);
      return { name: ctx.tempName(), content };
    };
    const src1 = await unpack(s2);
    const src2 = await unpack(s3);
    let orig: { name: string; content: Uint8Array } | undefined;
    if (!s1) {
      output.push(`Added ${path} in both, but differently.`);
      // the base is `$(git hash-object /dev/null)`, which nothing may have stored
      orig = await unpack(ctx.blobs.objectFormat?.emptyBlobId ?? EMPTY_BLOB_ID);
    } else {
      output.push(`Auto-merging ${path}`);
      orig = await unpack(s1);
    }
    const temporary = [src1, src2, orig].filter((t) => t !== undefined);
    let content = src1?.content ?? new Uint8Array(0);
    let contentId: ObjectId | undefined = src1 ? s2 : undefined;
    let failed = true;
    // `git merge-file <src1> <orig> <src2>` reads its files in order and stops at the first
    // it cannot read or that is binary
    const files = [src1, orig, src2];
    const refused = files.findIndex((f) => !f || isBinaryContent(f.content));
    if (refused >= 0) {
      const f = files[refused];
      errors.push(
        f
          ? `error: Cannot merge binary files: ${f.name}`
          : "error: Could not stat : No such file or directory",
      );
    } else if (src1 && src2 && orig) {
      const merged = mergeLines(orig.content, src1.content, src2.content, {
        oursLabel: src1.name,
        baseLabel: orig.name,
        theirsLabel: src2.name,
        style: ctx.style,
        algorithm: "myers",
        level: "zealous-alnum",
      });
      content = merged.content;
      contentId = undefined;
      failed = merged.conflicts > 0;
      src1.content = content;
    }
    let message = failed || !s1 ? "content conflict" : "";
    if (m6 !== m7) {
      message = `${message ? `${message}, ` : ""}permissions conflict: ${m5}->${m6},${m7}`;
    }
    return {
      kind: "merge",
      output,
      errors,
      content,
      ...(contentId ? { contentId } : {}),
      ...(src1 ? {} : { oursMissing: true }),
      message,
      temporary,
    };
  }
  return fail(`ERROR: ${path}: Not handling case ${s1} -> ${s2} -> ${s3}`);
}

const TEMP_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** A name as `mkstemp` gives unpack-file's temporary files. */
export function mkstempName(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  let suffix = "";
  for (const b of bytes) suffix += TEMP_CHARS[b % TEMP_CHARS.length];
  return `.merge_file_${suffix}`;
}

const USAGE = "<orig blob> <our blob> <their blob> <path> <orig mode> <our mode> <their mode>";
const LONG_USAGE = `usage: git merge-one-file ${USAGE}\n\nusage: git merge-one-file ${USAGE}\n\nBlob ids and modes should be empty for missing files.\n`;

/**
 * `git merge-one-file <orig blob> <our blob> <their blob> <path> <orig mode> <our mode>
 * <their mode>` (git-merge-one-file.sh), from the worktree's top.
 *
 * Trivial cases are resolved in the index: a path deleted in both or in one side and
 * unchanged in the other is removed (with its file when ours had it), one added on one side
 * or identically in both is added (and checked out when theirs). Otherwise the three are
 * merged as `git merge-file` merges them (`merge.conflictStyle`, conflict markers labelled
 * with unpack-file's temporary names): the worktree file is ours holding the result, added
 * to the index when the merge is clean. Failures print git's `ERROR:` lines and give exit
 * status 1, the path left unmerged. Never throws for git's failures: the result is the
 * script's exit status, stdout and stderr.
 */
export class MergeOneFileCommand extends GitCommand<PlumbingTextOutput> {
  private args: string[] = [];

  /** The script's arguments (seven; an absent stage's id and mode empty). */
  setArguments(args: readonly string[]): this {
    this.checkCallable();
    this.args = [...args];
    return this;
  }

  async call(): Promise<PlumbingTextOutput> {
    this.checkCallable();
    this.setCallable(false);
    return runMergeOneFile(this, this.args);
  }

  private compatibility?: "2.43" | "2.56";

  /** The git version followed by the script's `git update-index` (default: the hook runner's). */
  setCompatibility(compatibility: "2.43" | "2.56"): this {
    this.checkCallable();
    this.compatibility = compatibility;
    return this;
  }

  protected override gitCompatibility(): "2.43" | "2.56" {
    return this.compatibility ?? super.gitCompatibility();
  }

  /** @internal What the shared runner needs of this command. */
  get oneFileHost(): OneFileHost {
    return {
      // a bare repository's working copy refuses its worktree: none, asked without touching it
      worktree: this.optionalWorktree,
      blobs: this.blobs,
      style: () => conflictStyleOf(this.workingCopy),
      updateIndex: () =>
        new UpdateIndexCommand(this.workingCopy)
          .shareHooksOf(this)
          .setCompatibility(this.gitCompatibility()),
      checkoutIndex: () => new CheckoutIndexCommand(this.workingCopy).shareHooksOf(this),
    };
  }
}

/** @internal What running git-merge-one-file needs. */
export interface OneFileHost {
  worktree: Worktree | undefined;
  blobs: Blobs;
  style: () => ConflictStyle;
  updateIndex: () => UpdateIndexCommand;
  checkoutIndex: () => CheckoutIndexCommand;
}

class Out {
  stdout = "";
  stderr = "";
  line(text: string) {
    this.stdout += `${text}\n`;
  }
  error(text: string) {
    this.stderr += `${text}\n`;
  }
  done(exitCode: number): PlumbingTextOutput {
    return { exitCode, stdout: this.stdout, stderr: this.stderr };
  }
}

/** A child `git update-index` or `git checkout-index`: its exit status, output appended. */
async function child(
  out: Out,
  run: () => Promise<{ exitCode: number; output: string; errors: string }>,
): Promise<number> {
  try {
    const r = await run();
    out.stdout += r.output;
    out.stderr += r.errors;
    return r.exitCode;
  } catch (error) {
    if (error instanceof UpdateIndexFailedError || error instanceof CheckoutIndexFailedError) {
      out.stdout += error.output ?? "";
      out.stderr += `${error.message}\n`;
      return error.exitCode;
    }
    throw error;
  }
}

/** git-merge-one-file.sh over a worktree: the plan applied as the script does. */
export async function runMergeOneFile(
  command: { oneFileHost: OneFileHost },
  args: readonly string[],
): Promise<PlumbingTextOutput> {
  const host = command.oneFileHost;
  const out = new Out();
  // git-sh-setup: `-h` first prints the long usage
  if (args[0] === "-h") {
    out.stdout += LONG_USAGE;
    return out.done(0);
  }
  // cd_to_toplevel, then require_work_tree
  const worktree = host.worktree;
  if (!worktree) {
    out.error("fatal: this operation must be run in a work tree");
    // (gettextln of a literal `\$cdup`: git prints the name, not its value)
    out.error("Cannot chdir to $cdup, the toplevel of the working tree");
    return out.done(1);
  }
  if (args.length !== 7) {
    out.stdout += LONG_USAGE;
    return out.done(1);
  }
  const [s1 = "", s2 = "", s3 = "", path = "", m5 = "", m6 = "", m7 = ""] = args;
  const plan = await planOneFile(
    { blobs: host.blobs, style: host.style(), tempName: mkstempName },
    { path, ids: [s1, s2, s3], modes: [m5, m6, m7] },
  );
  for (const line of plan.output) out.line(line);
  const removeFromIndex = () =>
    child(out, () => host.updateIndex().setRemove().addPath(path).call());
  const hexLength = host.blobs.objectFormat?.hexLength ?? 40;
  const addToIndex = async (mode: string, id: string): Promise<number> => {
    // update-index's `--cacheinfo <mode> <id> <path>`: `strtoul_ui(mode, 8)` then
    // `get_oid_hex(id)`, dying with the argument that failed
    const refuse = (arg: string) => {
      out.error(`fatal: git update-index: --cacheinfo cannot add ${arg}`);
      return 128;
    };
    const octal = /^[ \t\n\v\f\r]*\+?([0-7]+)$/.exec(mode);
    const value = octal ? Number.parseInt(octal[1] as string, 8) : Number.NaN;
    if (!octal || value > 0xffffffff) return refuse(mode);
    const hex = id.slice(0, hexLength);
    if (hex.length !== hexLength || !/^[0-9a-fA-F]+$/.test(hex)) return refuse(id);
    return child(out, () =>
      host.updateIndex().setAdd().addCacheInfo(value, hex.toLowerCase(), path).call(),
    );
  };
  const checkout = (stage?: 2) =>
    child(out, () => {
      const cmd = host.checkoutIndex().setForce().addPath(path);
      return (stage ? cmd.setStage(stage) : cmd.setUpdateIndex()).call();
    });
  switch (plan.kind) {
    case "fail":
      for (const line of plan.errors) out.error(line);
      return out.done(1);
    case "remove": {
      if (plan.unlink && (await isRegularFile(worktree, path))) {
        await worktree.remove(path);
        // rmdir -p of the path's directory, quietly stopping at the first that is not empty
        let dir = path.slice(0, Math.max(0, path.lastIndexOf("/")));
        while (dir) {
          if (!(await removeIfEmpty(worktree, dir))) break;
          dir = dir.slice(0, Math.max(0, dir.lastIndexOf("/")));
        }
      }
      return out.done(await removeFromIndex());
    }
    case "add": {
      if (plan.untracked && (await isRegularFile(worktree, path))) {
        out.error(`ERROR: untracked ${path} is overwritten by the merge.`);
        return out.done(1);
      }
      const status = await addToIndex(plan.mode, plan.id);
      if (status !== 0 || !plan.checkout) return out.done(status);
      return out.done(await checkout());
    }
    case "merge": {
      for (const line of plan.errors) out.error(line);
      // `git checkout-index -f --stage=2 -- <path> && cat <ours> ><path> || exit 1`
      if ((await checkout(2)) !== 0) {
        for (const t of plan.temporary) {
          await worktree.writeContent(t.name, t.content, { raw: true, mode: 0o100600 });
        }
        return out.done(1);
      }
      if (plan.oursMissing) {
        // `cat ""` fails: the script exits with the temporary files left
        out.error("cat: '': No such file or directory");
        for (const t of plan.temporary) {
          await worktree.writeContent(t.name, t.content, { raw: true, mode: 0o100600 });
        }
        return out.done(1);
      }
      const mode = (await worktree.getEntry(path))?.mode ?? 0o100644;
      await worktree.writeContent(path, plan.content, { raw: true, mode: Number(mode) });
      if (plan.message) {
        out.error(`ERROR: ${plan.message} in ${path}`);
        return out.done(1);
      }
      return out.done(await child(out, () => host.updateIndex().addPath(path).call()));
    }
  }
}

/**
 * The shell's `test -f`: a regular file, a symbolic link followed to what it names (relative
 * targets resolved inside the worktree, at most 40 links; an absolute target, which the
 * worktree cannot reach portably, counts as no file).
 */
async function isRegularFile(worktree: Worktree, path: string): Promise<boolean> {
  let current = path;
  for (let links = 0; links <= 40; links++) {
    const entry = await worktree.getEntry(current).catch(() => undefined);
    if (!entry || entry.isDirectory) return false;
    const type = Number(entry.mode) & 0o170000;
    if (type === 0o100000) return true;
    if (type !== 0o120000) return false;
    const target = decodeGitPath(await collect(worktree.readContent(current)));
    if (!target || target.startsWith("/")) return false;
    const parts = current.split("/").slice(0, -1);
    for (const part of target.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") {
        if (parts.length === 0) return false;
        parts.pop();
      } else parts.push(part);
    }
    if (parts.length === 0) return false;
    current = parts.join("/");
  }
  return false;
}

async function removeIfEmpty(worktree: Worktree, dir: string): Promise<boolean> {
  try {
    return (await worktree.removeEmptyDirectory?.(dir)) ?? false;
  } catch {
    return false;
  }
}

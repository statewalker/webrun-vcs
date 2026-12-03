/**
 * A configured merge driver's command (`merge.<name>.driver`), run as merge-ll.c's
 * `ll_ext_merge` runs it: the three versions written to temporary files `.merge_file_XXXXXX`
 * in the directory git runs in (the worktree top, the git directory when bare), `%O`, `%A`,
 * `%B`, `%L`, `%P` (and `%S`, `%X`, `%Y`, the labels, from git 2.44) substituted, the line
 * run through the shell by the host's hook runner (portable code starts no process), `%A`
 * read back as the result whatever the exit status: 0 is a clean merge, 1 to 128 a conflict
 * (sh's 127 for a command it cannot find), above 128 (a signal) a driver error.
 *
 * Without a hook runner the command cannot run: the path is a conflict keeping ours (`%A`
 * unchanged), as git's merge when the command cannot start, with a warning naming the
 * driver; never the builtin `text` merge.
 *
 * @example
 * ```typescript
 * // .gitattributes: `*.txt merge=custom`; config: merge.custom.driver = "cat %B > %A"
 * const env = createNodeGitHostEnvironment({ hookRunner: createNodeHookRunner() });
 * await git.merge().include("feature").call(); // *.txt take theirs, as git's driver does
 * ```
 */

import type { FilesApi } from "@statewalker/vcs-utils/files";
import type { HookSession } from "./git-hooks.js";
import type {
  MergeDriverCommandRunner,
  MergeDriverInput,
  MergeDriverResult,
} from "./merge-drivers.js";

const TEMP_LETTERS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/** mkstemp's name: `.merge_file_` and six random letters (merge-ll.c's `create_temp`) */
function tempName(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let out = ".merge_file_";
  for (const b of bytes) out += TEMP_LETTERS[b % TEMP_LETTERS.length];
  return out;
}

/** quote.c's `sq_quote_buf`: `'...'`, each `'` and `!` closed, escaped and reopened */
function sqQuote(text: string): string {
  return `'${text.replace(/['!]/g, (c) => `'\\${c}'`)}'`;
}

/**
 * The command line git runs (`ll_ext_merge`'s expansion): `%O`, `%A`, `%B` the temporary
 * files, `%L` the marker size, `%P` the path quoted for the shell, `%S`, `%X`, `%Y` the
 * labels quoted (`labels`: git 2.44+; 2.43 leaves them as written), `%%` a percent sign,
 * any other `%` kept with the character after it.
 */
export function expandMergeDriverCommand(
  command: string,
  values: {
    base: string;
    ours: string;
    theirs: string;
    markerSize: number;
    path: string;
    baseLabel: string;
    oursLabel: string;
    theirsLabel: string;
  },
  labels: boolean,
): string {
  const table: Record<string, string> = {
    "%": "%",
    O: values.base,
    A: values.ours,
    B: values.theirs,
    L: String(values.markerSize),
    P: sqQuote(values.path),
    ...(labels
      ? {
          S: sqQuote(values.baseLabel),
          X: sqQuote(values.oursLabel),
          Y: sqQuote(values.theirsLabel),
        }
      : {}),
  };
  let out = "";
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string;
    if (c !== "%" || i + 1 >= command.length) {
      out += c;
      continue;
    }
    const next = command[i + 1] as string;
    const value = table[next];
    if (value === undefined) out += "%";
    else {
      out += value;
      i++;
    }
  }
  return out;
}

/** The warning when no host can run a driver's command (none in git, which always can) */
export function mergeDriverNotRunWarning(driver: string): string {
  return `warning: cannot run custom merge driver ${driver}: no hook runner`;
}

async function readAll(stream: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    size += chunk.length;
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/**
 * The runner of configured merge driver commands for a command's {@link HookSession}: the
 * command's stdout goes to the session's stdout, its stderr to the session's output (git's
 * child inherits both), and a driver that cannot run leaves its warning there.
 */
export function mergeDriverCommandRunnerOf(hooks: HookSession): MergeDriverCommandRunner {
  const notRun = (name: string, input: MergeDriverInput): MergeDriverResult => {
    hooks.append(`${mergeDriverNotRunWarning(name)}\n`);
    return { content: input.ours, conflict: true };
  };
  return {
    async run(name, command, input) {
      if (!hooks.enabled) return notRun(name, input);
      const sides = [input.base, input.ours, input.theirs];
      const temps: Array<{ name: string; files: FilesApi; path: string }> = [];
      try {
        for (const content of sides) {
          const fileName = tempName();
          const at = await hooks.fileAt(fileName);
          if (!at) return notRun(name, input);
          // listed before the write, so a write failing halfway leaves no file behind
          temps.push({ name: fileName, files: at.files, path: at.path });
          await at.files.write(at.path, [content]);
        }
        const [base, ours, theirs] = temps as [
          (typeof temps)[number],
          (typeof temps)[number],
          (typeof temps)[number],
        ];
        const line = expandMergeDriverCommand(
          command,
          {
            base: base.name,
            ours: ours.name,
            theirs: theirs.name,
            markerSize: input.markerSize,
            path: input.path,
            baseLabel: input.baseLabel,
            oursLabel: input.oursLabel,
            theirsLabel: input.theirsLabel,
          },
          hooks.compatibility !== "2.43",
        );
        const ran = await hooks.runProgram("merge-driver", line, [], {});
        if (!ran) return notRun(name, input);
        if (ran.stdout.length > 0) hooks.appendStdout(new TextDecoder().decode(ran.stdout));
        if (ran.stderr.length > 0) hooks.append(new TextDecoder().decode(ran.stderr));
        // %A read back whatever the status; a file gone is an empty result
        const stat = await ours.files.stats(ours.path);
        const content =
          stat?.kind === "file" ? await readAll(ours.files.read(ours.path)) : new Uint8Array(0);
        // run_command's status: a signal is 128 + its number (LL_MERGE_ERROR)
        if (ran.exitCode === 0) return { content, conflict: false };
        if (ran.exitCode <= 128) return { content, conflict: true };
        return { content, conflict: true, error: true };
      } finally {
        for (const t of temps) {
          try {
            await t.files.remove(t.path);
          } catch {
            // unlink_or_warn: nothing more to do
          }
        }
      }
    },
  };
}

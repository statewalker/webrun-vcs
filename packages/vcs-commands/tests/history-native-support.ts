/**
 * `git history reword`, `split` (builtin/history.c, git 2.54+), `fixup` (2.55+) and `drop`
 * (2.56+), native twins of t3450-history.sh, t3451-history-reword.sh, t3452-history-split.sh,
 * t3453-history-fixup.sh and t3454-history-drop.sh (skipped where the native git lacks the
 * subcommand): each fixture is built with native git and copied (`cp -a`); one copy runs
 * native `git history`, the other our `HistoryRewordCommand`/`HistorySplitCommand`/
 * `HistoryFixupCommand`/`HistoryDropCommand`, with the same
 * editor answers (the messages a fake editor writes, in order) and the same hunk answers (git's stdin). Compared: exit
 * status, stdout (dry-run ref updates, split's hunk transcript), stderr, what each editor was
 * shown, `COMMIT_EDITMSG`, then every ref, HEAD, the reflogs, the commits reachable (their
 * ids: the dates are fixed), the index and the worktree's status.
 *
 * The suite runs against a native git given by the caller: the git on `PATH` when it has
 * `git history` (`history-native.test.ts`), and git master as `$GIT3`
 * (`history-git3-native.test.ts`, the git3-oracle workflow).
 */

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitFilesBackend, openGitLinkedWorktrees } from "@statewalker/vcs-store-files";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
  createNodeSigner,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Git, type HistoryResult, type PatchRequest } from "../src/index.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

/** A native git and the environment it runs with. */
export interface NativeGit {
  binary: string;
  env: (home: string) => Record<string, string>;
}

interface Outcome {
  status: number;
  stdout: string;
  stderr: string;
}

/** Whether `binary` has `git history` with the `split` subcommand (2.54+). */
export function hasHistory(native: NativeGit): boolean {
  const home = tmpdir();
  const r = spawnSync(native.binary, ["history", "split", "-h"], {
    env: native.env(home),
    encoding: "utf8",
  });
  return /usage: git history split/.test(r.stdout + r.stderr);
}

/** Whether `binary` has `git history drop` (2.56+). */
export function hasHistoryDrop(native: NativeGit): boolean {
  const r = spawnSync(native.binary, ["history", "drop", "-h"], {
    env: native.env(tmpdir()),
    encoding: "utf8",
  });
  return /usage: git history drop/.test(r.stdout + r.stderr);
}

/** Whether `binary` has `git history fixup` (2.55+). */
export function hasHistoryFixup(native: NativeGit): boolean {
  const r = spawnSync(native.binary, ["history", "fixup", "-h"], {
    env: native.env(tmpdir()),
    encoding: "utf8",
  });
  return /usage: git history fixup/.test(r.stdout + r.stderr);
}

/**
 * Whether `binary`'s `git history` signs its rewrites (`-S`, `--[no-]gpg-sign`,
 * `commit.gpgSign`): git master, after 2.56.1, whose `git history` signs nothing and refuses
 * the options.
 */
export function historySigns(native: NativeGit): boolean {
  const r = spawnSync(native.binary, ["history", "reword", "-h"], {
    env: native.env(tmpdir()),
    encoding: "utf8",
  });
  return /gpg-sign/.test(r.stdout + r.stderr);
}

/** Whether `binary` has `git history squash` (git master only). */
export function hasHistorySquash(native: NativeGit): boolean {
  const r = spawnSync(native.binary, ["history", "squash", "-h"], {
    env: native.env(tmpdir()),
    encoding: "utf8",
  });
  return /usage: git history squash/.test(r.stdout + r.stderr);
}

/** What the scenarios of another file get from {@link historyTwins}'s harness. */
export interface HistoryHarness {
  /** The suite's temporary root */
  root(): string;
  /** A fresh number, for names under the root */
  next(): number;
  git(
    cwd: string,
    args: string[],
    options?: { env?: Record<string, string>; input?: string },
  ): Outcome;
  ok(cwd: string, ...args: string[]): string;
  /** test_tick */
  tick(): void;
  /** A new repository on `main` */
  repository(): string;
  /** Twin copies of a fixture */
  twins(fixture: string): { native: string; ours: string };
  /** A fixture is a bare repository (git runs there with `GIT_DIR=.`) */
  markBare(dir: string): void;
  /** `git history <argv>` in both twins, compared; the native outcome */
  step(
    t: { native: string; ours: string },
    argv: string[],
    options?: HistoryStepOptions,
  ): Promise<Outcome>;
  /** A deterministic `gpg.program` */
  fakeGpg(): string;
  /** `git history <argv>` run by ours alone in `dir` (where ours deliberately differs) */
  ours(dir: string, argv: string[]): Promise<Outcome>;
}

/** The options of {@link HistoryHarness.step}. */
export interface HistoryStepOptions {
  /** The messages the editor writes, one per launch (none: the editor is `true`) */
  messages?: string[];
  /** The editor fails (`false`) */
  failingEditor?: boolean;
  /** git's stdin: the answers to split's prompts */
  answers?: string[];
  /** A bare repository: the git directory is the twin itself */
  bare?: boolean;
  /** `-c key=value` of the native run (ours: the config written in both twins first) */
  config?: Record<string, string>;
}

/**
 * The scenarios of t3450 to t3454 against `native`; `more` adds scenarios of other files
 * (`squash`, git master only) over the same harness.
 */
export function historyTwins(
  title: string,
  native: NativeGit | undefined,
  more?: (h: HistoryHarness) => void,
): void {
  const describeGit = native && process.platform !== "win32" ? describe : describe.skip;
  // the signing twins need a git whose `git history` signs (git master)
  const itSigning = native && historySigns(native) ? it : it.skip;
  // drop is 2.56+
  const itDrop = native && hasHistoryDrop(native) ? it : it.skip;
  // fixup is 2.55+
  const itFixup = native && hasHistoryFixup(native) ? it : it.skip;

  describeGit(title, () => {
    const nat = native as NativeGit;
    let root: string;
    let counter = 0;
    let time = 1112911993;
    /** Bare repositories: git runs there with `GIT_DIR=.` (git 3.0's safe.bareRepository) */
    const bareDirs = new Set<string>();

    const env = (extra: Record<string, string> = {}): Record<string, string> => ({
      ...nat.env(root),
      GIT_AUTHOR_DATE: `${time} -0700`,
      GIT_COMMITTER_DATE: `${time} -0700`,
      // fixtures stay on the files backend whatever the build's default
      GIT_DEFAULT_REF_FORMAT: "files",
      ...extra,
    });

    const git = (
      cwd: string,
      args: string[],
      options: { env?: Record<string, string>; input?: string } = {},
    ): Outcome => {
      const r = spawnSync(nat.binary, args, {
        cwd,
        env: env({ ...(bareDirs.has(cwd) ? { GIT_DIR: "." } : {}), ...options.env }),
        input: options.input ?? "",
        encoding: "utf8",
      });
      return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    };
    const ok = (cwd: string, ...args: string[]): string => {
      const r = git(cwd, args);
      if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
      return r.stdout;
    };

    /** test_tick */
    const tick = () => {
      time += 60;
    };

    /** test_commit <message> [<file> [<contents>]]: a commit and its lightweight tag. */
    const commit = (dir: string, message: string, file = `${message}.t`, contents = message) => {
      writeFileSync(join(dir, file), `${contents}\n`);
      ok(dir, "add", "--", file);
      tick();
      ok(dir, "commit", "-q", "-m", message);
      ok(dir, "tag", message);
    };

    /** `git commit -m <message>` of everything staged. */
    const commitAll = (dir: string, message: string, ...args: string[]) => {
      tick();
      ok(dir, "commit", "-q", ...args, "-m", message);
    };

    /** A new repository on `main`. */
    const repository = (): string => {
      const dir = join(root, `repo-${counter++}`);
      ok(root, "init", "-q", "-b", "main", dir);
      return dir;
    };

    /** Twin copies of `fixture`. */
    const twins = (fixture: string) => {
      const id = counter++;
      const native = join(root, `native-${id}`);
      const ours = join(root, `ours-${id}`);
      for (const to of [native, ours]) {
        const r = spawnSync("cp", ["-a", fixture, to]);
        if (r.status !== 0) throw new Error(`cp failed: ${r.stderr}`);
        if (bareDirs.has(fixture)) bareDirs.add(to);
        // `cp -a` changes ctime and inode: unpack-trees trusts the stat data (drop's
        // worktree update), so both copies are refreshed first
        else git(to, ["update-index", "-q", "--refresh"]);
      }
      return { native, ours };
    };

    async function openOurs(dir: string, gitDir: string): Promise<Git> {
      const files = createNodeFilesApi({ rootDir: dir });
      const environment = createNodeGitHostEnvironment({
        env: env(),
        signer: createNodeSigner({ env: env() }),
      });
      const { history } = await createGitFilesBackend({ files, gitDir, environment });
      const worktrees = await openGitLinkedWorktrees({ files, gitDir, history, environment });
      return gitDir === "."
        ? Git.fromWorktreeAdmin(await worktrees.openAdmin())
        : Git.fromWorkingCopy(await worktrees.openCurrent());
    }

    type StepOptions = HistoryStepOptions;

    async function oursOnly(dir: string, argv: string[]): Promise<Outcome> {
      const git = await openOurs(dir, ".git");
      const result = await historyArgs(git, argv).call();
      git.close();
      return { status: result.exitCode, stdout: result.stdout, stderr: result.stderr };
    }

    /**
     * `git history <argv>` in both twins, compared with the repositories' state after; the
     * native outcome.
     */
    async function step(
      t: { native: string; ours: string },
      argv: string[],
      options: StepOptions = {},
    ): Promise<Outcome> {
      for (const [key, value] of Object.entries(options.config ?? {})) {
        ok(t.native, "config", key, value);
        ok(t.ours, "config", key, value);
      }
      const id = counter++;
      const seen = join(root, `seen-${id}`);
      const input = join(root, `input-${id}`);
      let editor = "true";
      if (options.failingEditor) editor = "false";
      else if (options.messages) {
        writeFileSync(input, options.messages.map((m) => `${m}\n`).join(""));
        const script = join(root, `editor-${id}.sh`);
        writeFileSync(
          script,
          `#!/bin/sh\ncat "$1" >>"${seen}"\nhead -n1 "${input}" >"$1"\n` +
            `sed 1d "${input}" >"${input}.t" && mv "${input}.t" "${input}"\n`,
        );
        chmodSync(script, 0o755);
        editor = script;
      }
      const native = git(t.native, ["history", ...argv], {
        env: { GIT_EDITOR: editor },
        input: (options.answers ?? []).map((a) => `${a}\n`).join(""),
      });

      const ours = await openOurs(t.ours, options.bare ? "." : ".git");
      const shown: string[] = [];
      const messages = [...(options.messages ?? [])];
      const answers = [...(options.answers ?? [])];
      const command = historyArgs(ours, argv);
      command.setEditor(async (_path, text) => {
        if (options.failingEditor) {
          throw new Error("error: there was a problem with the editor 'false'");
        }
        shown.push(text);
        if (!options.messages) return text;
        return `${messages.shift() ?? ""}\n`;
      });
      if ("setPatchSelector" in command) {
        command.setPatchSelector((request: PatchRequest) =>
          request.type === "hunk" ? answers.shift() : undefined,
        );
      }
      const result: HistoryResult = await command.call();
      ours.close();
      expect({
        argv,
        status: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      }).toEqual({ argv, ...native });
      if (options.messages) {
        expect(shown.join("")).toBe(existsSync(seen) ? readFileSync(seen, "utf8") : "");
      }
      compareState(t, options.bare ?? false);
      return native;
    }

    /** Refs, HEAD, reflogs, the commits reachable, COMMIT_EDITMSG and the worktree's status. */
    function compareState(t: { native: string; ours: string }, bare: boolean): void {
      const state = (dir: string) => {
        const refs = ok(dir, "for-each-ref", "--format=%(refname) %(objectname)");
        const head =
          git(dir, ["symbolic-ref", "-q", "HEAD"]).stdout || ok(dir, "rev-parse", "HEAD");
        const reflogs = ["HEAD", ...refs.split("\n").filter(Boolean)]
          .map((line) => line.split(" ")[0] as string)
          .filter((ref) => ref === "HEAD" || ref.startsWith("refs/heads/"))
          .map((ref) => `${ref}:\n${git(dir, ["log", "-g", "--format=%H %gs", ref]).stdout}`)
          .join("");
        const log = ok(dir, "log", "--all", "--format=%H %P %an %ae %ad %cn %ce %cd%n%B");
        const gitDir = bare ? dir : join(dir, ".git");
        const editMsg = existsSync(join(gitDir, "COMMIT_EDITMSG"))
          ? readFileSync(join(gitDir, "COMMIT_EDITMSG"), "utf8")
          : undefined;
        const status = bare ? "" : ok(dir, "status", "--porcelain");
        const index = bare ? "" : ok(dir, "ls-files", "-s");
        const tmpIndex = existsSync(join(gitDir, "history-split.index"));
        return { refs, head, reflogs, log, editMsg, status, index, tmpIndex };
      };
      expect(state(t.ours)).toEqual(state(t.native));
    }

    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), "history-native-"));
    });
    afterAll(async () => {
      await removeTempDir(root);
    }, CLEANUP_TIMEOUT);

    /** first, second, third on main */
    const linear = () => {
      const dir = repository();
      commit(dir, "first");
      commit(dir, "second");
      commit(dir, "third");
      return dir;
    };

    /** base; ours on main; theirs on branch; on main merged (`git merge theirs`) */
    const merged = () => {
      const dir = repository();
      commit(dir, "base");
      ok(dir, "branch", "branch");
      commit(dir, "ours");
      ok(dir, "switch", "-q", "branch");
      commit(dir, "theirs");
      ok(dir, "switch", "-q", "-");
      tick();
      ok(dir, "merge", "-q", "--no-edit", "theirs");
      return dir;
    };

    /** base, then `bar` and `foo` (empty) added as split-me */
    const splitMe = (files = ["bar", "foo"], withBase = true) => {
      const dir = repository();
      if (withBase) commit(dir, "base");
      for (const f of files) writeFileSync(join(dir, f), "");
      ok(dir, "add", ".");
      commitAll(dir, "split-me");
      return dir;
    };

    // t3450-history.sh's two cases are argv parsing ("need a subcommand", "unknown
    // subcommand"): the library has one command class per subcommand

    it('t3451-history-reword.sh: "can reword tip of a branch"', async () => {
      const t = twins(linear());
      await step(t, ["reword", "HEAD"], { messages: ["third reworded"] });
    });

    it('t3451-history-reword.sh: "can reword commit in the middle"', async () => {
      const t = twins(linear());
      await step(t, ["reword", "HEAD~"], { messages: ["second reworded"] });
    });

    it('t3451-history-reword.sh: "can reword commit in the middle even on detached head"', async () => {
      const dir = repository();
      commit(dir, "first");
      commit(dir, "second");
      commit(dir, "third_on_main");
      ok(dir, "checkout", "-q", "--detach", "HEAD^");
      commit(dir, "third_on_head");
      const t = twins(dir);
      await step(t, ["reword", "HEAD~"], { messages: ["second reworded"] });
    });

    it('t3451-history-reword.sh: "can reword the detached head"', async () => {
      const dir = repository();
      commit(dir, "first");
      commit(dir, "second");
      ok(dir, "checkout", "-q", "--detach", "HEAD");
      commit(dir, "third");
      const t = twins(dir);
      await step(t, ["reword", "HEAD"], { messages: ["third reworded"] });
    });

    it('t3451-history-reword.sh: "can reword root commit"', async () => {
      const t = twins(linear());
      await step(t, ["reword", "HEAD~2"], { messages: ["first reworded"] });
    });

    it('t3451-history-reword.sh: "can reword in a bare repo"', async () => {
      const dir = repository();
      commit(dir, "first");
      const bare = join(root, `bare-${counter++}.git`);
      ok(root, "clone", "-q", "--bare", dir, bare);
      bareDirs.add(bare);
      const t = twins(bare);
      await step(t, ["reword", "HEAD"], { messages: ["reworded"], bare: true });
    });

    it('t3451-history-reword.sh: "can reword a commit on a different branch"', async () => {
      const dir = repository();
      commit(dir, "base");
      ok(dir, "branch", "theirs");
      commit(dir, "ours");
      ok(dir, "switch", "-q", "theirs");
      commit(dir, "theirs");
      const t = twins(dir);
      await step(t, ["reword", "theirs"], { messages: ["Reworded theirs"] });
    });

    it('t3451-history-reword.sh: "can reword a merge commit"', async () => {
      const t = twins(merged());
      await step(t, ["reword", "HEAD~"], { failingEditor: true });
      await step(t, ["reword", "HEAD"], { messages: ["Reworded merge commit"] });
    });

    it('t3451-history-reword.sh: "--dry-run prints ref updates without modifying repo"', async () => {
      const dir = repository();
      commit(dir, "base");
      ok(dir, "branch", "branch");
      commit(dir, "ours");
      ok(dir, "switch", "-q", "branch");
      commit(dir, "theirs");
      const t = twins(dir);
      await step(t, ["reword", "--dry-run", "--update-refs=head", "base"], {
        messages: ["reworded commit"],
      });
      await step(t, ["reword", "--dry-run", "base"], { messages: ["reworded commit"] });
      // detached, with several branches at one commit
      ok(t.native, "branch", "z");
      ok(t.ours, "branch", "z");
      ok(t.native, "checkout", "-q", "--detach");
      ok(t.ours, "checkout", "-q", "--detach");
      await step(t, ["reword", "-n", "base"], { messages: ["reworded commit"] });
      await step(t, ["reword", "--dry-run", "--update-refs=head", "HEAD"], {
        messages: ["reworded commit"],
      });
    });

    it('t3451-history-reword.sh: "--update-refs=head updates only HEAD"', async () => {
      const dir = repository();
      commit(dir, "base");
      ok(dir, "branch", "branch");
      commit(dir, "theirs");
      ok(dir, "switch", "-q", "branch");
      commit(dir, "ours");
      const t = twins(dir);
      await step(t, ["reword", "--update-refs=head", "theirs"], { failingEditor: true });
      await step(t, ["reword", "--update-refs=head", "base"], { messages: ["reworded base"] });
    });

    it('t3451-history-reword.sh: "editor shows proper status"', async () => {
      const dir = repository();
      commit(dir, "first");
      const t = twins(dir);
      await step(t, ["reword", "HEAD"]);
    });

    it('t3451-history-reword.sh: "hooks are not executed for rewritten commits"', async () => {
      const dir = linear();
      for (const hook of ["prepare-commit-msg", "pre-commit", "post-commit", "commit-msg"]) {
        const path = join(dir, ".git/hooks", hook);
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, "#!/bin/sh\ntouch hooks.log\n");
        chmodSync(path, 0o755);
      }
      const t = twins(dir);
      await step(t, ["reword", "HEAD~"], { messages: ["second reworded"] });
    });

    it('t3451-history-reword.sh: "aborts with empty commit message"', async () => {
      const dir = repository();
      commit(dir, "first");
      const t = twins(dir);
      await step(t, ["reword", "HEAD"], { messages: [""] });
    });

    it('t3451-history-reword.sh: "retains changes in the worktree and index"', async () => {
      const dir = repository();
      writeFileSync(join(dir, "a"), "");
      writeFileSync(join(dir, "b"), "");
      ok(dir, "add", ".");
      commitAll(dir, "initial commit");
      writeFileSync(join(dir, "a"), "foo\n");
      writeFileSync(join(dir, "b"), "bar\n");
      ok(dir, "add", "b");
      const t = twins(dir);
      await step(t, ["reword", "HEAD"], { messages: ["message"] });
    });

    it("reword: argument checks and an empty message", async () => {
      const t = twins(linear());
      await step(t, ["reword", "does-not-exist"]);
      await step(t, ["reword"]);
      await step(t, ["reword", "HEAD", "HEAD~"]);
      await step(t, ["reword", "first"], { messages: ["", "x"], failingEditor: false });
    });

    it('t3452-history-split.sh: "refuses to work with merge commits"', async () => {
      const t = twins(merged());
      await step(t, ["split", "HEAD"]);
      await step(t, ["split", "HEAD~"]);
    });

    it('t3452-history-split.sh: "errors on missing commit argument"', async () => {
      const dir = repository();
      commit(dir, "initial");
      await step(twins(dir), ["split"]);
    });

    it('t3452-history-split.sh: "errors on unknown revision"', async () => {
      const dir = repository();
      commit(dir, "initial");
      await step(twins(dir), ["split", "does-not-exist"]);
    });

    it('t3452-history-split.sh: "--dry-run does not modify any refs"', async () => {
      const t = twins(splitMe());
      await step(t, ["split", "--dry-run", "HEAD"], {
        messages: ["first", "second"],
        answers: ["y", "n"],
      });
    });

    it('t3452-history-split.sh: "can split up tip commit"', async () => {
      const t = twins(splitMe());
      await step(t, ["split", "HEAD"], { messages: ["first", "second"], answers: ["y", "n"] });
    });

    it('t3452-history-split.sh: "can split up root commit"', async () => {
      const dir = repository();
      writeFileSync(join(dir, "bar"), "");
      writeFileSync(join(dir, "foo"), "");
      ok(dir, "add", ".");
      commitAll(dir, "split-me");
      commit(dir, "on-top");
      const t = twins(dir);
      await step(t, ["split", "HEAD~"], { messages: ["first", "second"], answers: ["y", "n"] });
    });

    it('t3452-history-split.sh: "can split up in-between commit"', async () => {
      const dir = splitMe();
      commit(dir, "on-top");
      const t = twins(dir);
      await step(t, ["split", "HEAD~"], { messages: ["first", "second"], answers: ["y", "n"] });
    });

    it('t3452-history-split.sh: "can split HEAD only"', async () => {
      const dir = repository();
      commit(dir, "base");
      writeFileSync(join(dir, "a"), "");
      writeFileSync(join(dir, "b"), "");
      ok(dir, "add", ".");
      commitAll(dir, "split-me");
      ok(dir, "branch", "unrelated");
      const t = twins(dir);
      await step(t, ["split", "--update-refs=head", "HEAD"], {
        messages: ["ours-a", "ours-b"],
        answers: ["y", "n"],
      });
    });

    it('t3452-history-split.sh: "can split detached HEAD"', async () => {
      const dir = splitMe();
      ok(dir, "checkout", "-q", "--detach");
      const t = twins(dir);
      await step(t, ["split", "--update-refs=head", "HEAD"], {
        messages: ["first", "second"],
        answers: ["y", "n"],
      });
    });

    it('t3452-history-split.sh: "can split commit in unrelated branch"', async () => {
      const dir = repository();
      commit(dir, "base");
      ok(dir, "branch", "ours");
      ok(dir, "switch", "-q", "-c", "theirs");
      writeFileSync(join(dir, "theirs-a"), "");
      writeFileSync(join(dir, "theirs-b"), "");
      ok(dir, "add", ".");
      commitAll(dir, "theirs");
      ok(dir, "switch", "-q", "ours");
      commit(dir, "ours");
      const t = twins(dir);
      await step(t, ["split", "--update-refs=head", "theirs"]);
      await step(t, ["split", "theirs"], {
        messages: ["theirs-rewritten-a", "theirs-rewritten-b"],
        answers: ["y", "n"],
      });
    });

    it('t3452-history-split.sh: "updates multiple descendant branches"', async () => {
      const dir = splitMe();
      ok(dir, "branch", "-q", "one");
      commit(dir, "two-commit");
      ok(dir, "branch", "-q", "two");
      ok(dir, "switch", "-q", "-c", "three", "one");
      commit(dir, "three-commit");
      const t = twins(dir);
      await step(t, ["split", "HEAD~"], { messages: ["split-a", "split-b"], answers: ["y", "n"] });
    });

    it('t3452-history-split.sh: "can pick multiple hunks"', async () => {
      const t = twins(splitMe(["bar", "baz", "foo", "qux"], false));
      await step(t, ["split", "HEAD"], {
        messages: ["first", "second"],
        answers: ["y", "n", "y", "n"],
      });
    });

    it('t3452-history-split.sh: "can use only last hunk"', async () => {
      const t = twins(splitMe(["bar", "foo"], false));
      await step(t, ["split", "HEAD"], { messages: ["first", "second"], answers: ["n", "y"] });
    });

    it('t3452-history-split.sh: "can split commit with file deletions"', async () => {
      const dir = repository();
      for (const f of ["a", "b", "c"]) writeFileSync(join(dir, f), `${f}\n`);
      ok(dir, "add", ".");
      commitAll(dir, "base");
      ok(dir, "rm", "-q", "a", "b");
      commitAll(dir, "delete-both");
      const t = twins(dir);
      await step(t, ["split", "HEAD"], {
        messages: ["delete-a", "delete-b"],
        answers: ["y", "n"],
      });
    });

    it('t3452-history-split.sh: "preserves original authorship"', async () => {
      const dir = repository();
      writeFileSync(join(dir, "bar"), "");
      writeFileSync(join(dir, "foo"), "");
      ok(dir, "add", ".");
      commitAll(dir, "split-me", "--author=Other <other@example.com>");
      const t = twins(dir);
      await step(t, ["split", "HEAD"], { messages: ["first", "second"], answers: ["y", "n"] });
    });

    it('t3452-history-split.sh: "aborts with empty commit message"', async () => {
      const t = twins(splitMe());
      await step(t, ["split", "HEAD"], { messages: [""], answers: ["y", "n"] });
    });

    it('t3452-history-split.sh: "commit message editor sees split-out changes"', async () => {
      const t = twins(splitMe());
      await step(t, ["split", "HEAD"], {
        messages: ["some commit message", "some commit message"],
        answers: ["y", "n"],
      });
    });

    it('t3452-history-split.sh: "can use pathspec to limit what gets split"', async () => {
      const t = twins(splitMe());
      await step(t, ["split", "HEAD", "--", "foo"], {
        messages: ["first", "second"],
        answers: ["y"],
      });
    });

    it('t3452-history-split.sh: "pathspec matching no files produces empty split error"', async () => {
      const t = twins(splitMe());
      await step(t, ["split", "HEAD", "--", "nonexistent"], { messages: ["first", "second"] });
    });

    it('t3452-history-split.sh: "split with multiple pathspecs"', async () => {
      const t = twins(splitMe(["a", "b", "c", "d"]));
      await step(t, ["split", "HEAD", "--", "a", "c"], {
        messages: ["split-ac", "remainder"],
        answers: ["y", "y"],
      });
    });

    it('t3452-history-split.sh: "split with file mode change"', async () => {
      const dir = repository();
      writeFileSync(join(dir, "script"), "content\n");
      ok(dir, "add", ".");
      commitAll(dir, "base");
      chmodSync(join(dir, "script"), 0o755);
      writeFileSync(join(dir, "script"), "change\n");
      commitAll(dir, "mode and content change", "-a");
      const t = twins(dir);
      await step(t, ["split", "HEAD"], {
        messages: ["mode-change", "content-change"],
        answers: ["y", "n"],
      });
    });

    it('t3452-history-split.sh: "refuses to create empty split-out commit"', async () => {
      const t = twins(splitMe());
      await step(t, ["split", "HEAD"], { answers: ["n", "n"] });
    });

    it('t3452-history-split.sh: "refuses to create empty original commit"', async () => {
      const t = twins(splitMe());
      await step(t, ["split", "HEAD"], { answers: ["y", "y"] });
    });

    it('t3452-history-split.sh: "retains changes in the worktree and index"', async () => {
      const dir = repository();
      writeFileSync(join(dir, "a"), "a\n");
      writeFileSync(join(dir, "b"), "b\n");
      ok(dir, "add", ".");
      commitAll(dir, "initial commit");
      writeFileSync(join(dir, "a"), "a2\n");
      writeFileSync(join(dir, "b"), "b2\n");
      ok(dir, "add", "b");
      const t = twins(dir);
      await step(t, ["split", "HEAD"], {
        messages: ["a-only", "remainder"],
        answers: ["y", "n"],
      });
    });

    /**
     * A deterministic `gpg.program` (signing-native.test.ts's way): a fixed signature, so a
     * signed commit has the same id in both twins and an unsigned one differs.
     */
    const fakeGpg = (): string => {
      const path = join(root, `gpg-${counter++}.sh`);
      writeFileSync(
        path,
        "#!/bin/sh\ncat >/dev/null\n" +
          "printf '[GNUPG:] KEY_CONSIDERED 1234 2\\n[GNUPG:] SIG_CREATED D 22 10 00 1 2\\n' >&2\n" +
          "printf -- '-----BEGIN PGP SIGNATURE-----\\n\\niHUEABYKAB0WIQRzSmc1\\n=AbCd\\n" +
          "-----END PGP SIGNATURE-----\\n'\n",
      );
      chmodSync(path, 0o755);
      return path;
    };

    // test_reword_gpg_sign / test_split_gpg_sign: [commit.gpgsign, options, signs]
    const signMatrix: [string, string[], boolean][] = [
      ["false", [], false],
      ["true", [], true],
      ["false", ["--gpg-sign"], true],
      ["true", ["--no-gpg-sign"], false],
      ["true", ["--gpg-sign", "--no-gpg-sign"], false],
      ["false", ["--no-gpg-sign", "--gpg-sign"], true],
    ];
    for (const [conf, args, signs] of signMatrix) {
      const will = signs ? "will" : "will not";
      itSigning(
        `t3451-history-reword.sh: 'reword ${args.join(" ")} with commit.gpgsign=${conf} ${will} sign rewritten history'`,
        async () => {
          const t = twins(linear());
          await step(t, ["reword", ...args, "HEAD~"], {
            messages: ["second reworded"],
            config: { "gpg.program": fakeGpg(), "commit.gpgsign": conf },
          });
          expect(
            ok(t.ours, "cat-file", "commit", "HEAD").match(/^gpgsig(-sha256)? /m) !== null,
          ).toBe(signs);
        },
      );
      itSigning(
        `t3452-history-split.sh: 'split ${args.join(" ")} with commit.gpgsign=${conf} ${will} sign rewritten history'`,
        async () => {
          const dir = splitMe();
          commit(dir, "tip");
          const t = twins(dir);
          await step(t, ["split", ...args, "HEAD~"], {
            messages: ["first", "second"],
            answers: ["y", "n"],
            config: { "gpg.program": fakeGpg(), "commit.gpgsign": conf },
          });
          expect(
            ok(t.ours, "cat-file", "commit", "HEAD~2").match(/^gpgsig(-sha256)? /m) !== null,
          ).toBe(signs);
        },
      );
      itSigning(
        `t3453-history-fixup.sh: 'fixup ${args.join(" ")} with commit.gpgsign=${conf} ${will} sign rewritten history'`,
        async () => {
          const t = twins(linear());
          for (const d of [t.native, t.ours]) {
            writeFileSync(join(d, "second.t"), "fix\n", { flag: "a" });
            ok(d, "add", "second.t");
          }
          await step(t, ["fixup", ...args, "HEAD~"], {
            config: { "gpg.program": fakeGpg(), "commit.gpgsign": conf },
          });
          for (const rev of ["HEAD~", "HEAD"]) {
            expect(
              ok(t.ours, "cat-file", "commit", rev).match(/^gpgsig(-sha256)? /m) !== null,
            ).toBe(signs);
          }
        },
      );
    }

    itSigning(
      't3451-history-reword.sh: "reword uses an explicit signing key for rewritten history"',
      async () => {
        const t = twins(linear());
        await step(t, ["reword", "-SB7227189", "HEAD~"], {
          messages: ["second reworded"],
          config: { "gpg.program": fakeGpg() },
        });
      },
    );

    itSigning("reword: a signing program that fails moves no ref", async () => {
      const t = twins(linear());
      await step(t, ["reword", "--gpg-sign", "HEAD~"], {
        messages: ["second reworded"],
        config: { "gpg.program": "false" },
      });
    });

    // t3454-history-drop.sh (git 2.56+)

    /** `git history drop <argv>` in both twins (the native outcome). */
    const drop = (t: { native: string; ours: string }, argv: string[], options?: StepOptions) =>
      step(t, ["drop", ...argv], options);

    /** Runs native `git <args>` in both twins. */
    const both = (t: { native: string; ours: string }, ...args: string[]) => {
      ok(t.native, ...args);
      ok(t.ours, ...args);
    };

    itDrop('t3454-history-drop.sh: "errors on missing commit argument"', async () => {
      const dir = repository();
      commit(dir, "initial");
      const t = twins(dir);
      await drop(t, []);
    });

    itDrop('t3454-history-drop.sh: "errors on too many arguments"', async () => {
      const dir = repository();
      commit(dir, "initial");
      const t = twins(dir);
      await drop(t, ["HEAD", "HEAD"]);
    });

    itDrop('t3454-history-drop.sh: "errors on unknown revision"', async () => {
      const dir = repository();
      commit(dir, "initial");
      const t = twins(dir);
      await drop(t, ["does-not-exist"]);
    });

    itDrop('t3454-history-drop.sh: "errors with invalid --empty= value"', async () => {
      const dir = repository();
      commit(dir, "initial");
      commit(dir, "second");
      const t = twins(dir);
      await drop(t, ["--empty=bogus", "HEAD"]);
    });

    itDrop(
      't3454-history-drop.sh: "drops a commit in the middle and replays descendants"',
      async () => {
        const t = twins(linear());
        await drop(t, ["HEAD~"]);
        expect(existsSync(join(t.ours, "second.t"))).toBe(false);
      },
    );

    itDrop('t3454-history-drop.sh: "drops the HEAD commit"', async () => {
      const dir = repository();
      commit(dir, "first");
      commit(dir, "second");
      const t = twins(dir);
      await drop(t, ["HEAD"]);
    });

    itDrop('t3454-history-drop.sh: "drops a commit on detached HEAD"', async () => {
      const dir = linear();
      ok(dir, "checkout", "-q", "--detach", "HEAD");
      const t = twins(dir);
      await drop(t, ["HEAD~"]);
    });

    itDrop('t3454-history-drop.sh: "refuses to drop the root commit"', async () => {
      const dir = repository();
      commit(dir, "first");
      commit(dir, "second");
      const t = twins(dir);
      await drop(t, ["HEAD~"]);
    });

    itDrop(
      't3454-history-drop.sh: "refuses to drop the root commit when branch becomes empty"',
      async () => {
        const dir = repository();
        commit(dir, "first");
        const t = twins(dir);
        await drop(t, ["HEAD"]);
      },
    );

    itDrop('t3454-history-drop.sh: "refuses to drop a merge commit"', async () => {
      const t = twins(merged());
      await drop(t, ["HEAD"]);
    });

    itDrop('t3454-history-drop.sh: "refuses when descendants contain a merge commit"', async () => {
      const dir = repository();
      commit(dir, "base");
      commit(dir, "middle");
      ok(dir, "branch", "branch");
      commit(dir, "ours");
      ok(dir, "switch", "-q", "branch");
      commit(dir, "theirs");
      ok(dir, "switch", "-q", "-");
      tick();
      ok(dir, "merge", "-q", "--no-edit", "theirs");
      const t = twins(dir);
      await drop(t, ["middle"]);
    });

    itDrop('t3454-history-drop.sh: "works in a bare repository"', async () => {
      const bare = join(root, `bare-${counter++}.git`);
      ok(root, "clone", "-q", "--bare", linear(), bare);
      bareDirs.add(bare);
      const t = twins(bare);
      await drop(t, ["HEAD~"], { bare: true });
    });

    itDrop('t3454-history-drop.sh: "updates branches on other lines of descent"', async () => {
      const dir = repository();
      commit(dir, "base");
      commit(dir, "target");
      ok(dir, "branch", "theirs");
      commit(dir, "ours");
      ok(dir, "switch", "-q", "theirs");
      commit(dir, "theirs");
      const t = twins(dir);
      await drop(t, ["target"]);
    });

    itDrop(
      't3454-history-drop.sh: "moves branch pointing at dropped commit to its parent"',
      async () => {
        const dir = repository();
        commit(dir, "first");
        commit(dir, "second");
        ok(dir, "branch", "points-at-second");
        commit(dir, "third");
        const t = twins(dir);
        await drop(t, ["second"]);
      },
    );

    itDrop(
      't3454-history-drop.sh: "--dry-run prints ref updates without modifying repo"',
      async () => {
        const dir = repository();
        commit(dir, "base");
        ok(dir, "branch", "branch");
        commit(dir, "middle");
        commit(dir, "ours");
        ok(dir, "switch", "-q", "branch");
        commit(dir, "theirs");
        const t = twins(dir);
        const native = await drop(t, ["--dry-run", "main~"]);
        expect(native.stdout).toContain("update refs/heads/main");
        for (const dir of [t.native, t.ours]) {
          const r = git(dir, ["update-ref", "--stdin"], { input: native.stdout });
          expect(r.status).toBe(0);
        }
        await drop(t, ["-n", "--update-refs=head", "base"]);
      },
    );

    itDrop(
      't3454-history-drop.sh: "--dry-run detects conflicts with modified working tree"',
      async () => {
        const dir = repository();
        commit(dir, "first");
        commit(dir, "second", "modify-me");
        writeFileSync(join(dir, "modify-me"), "modified\n");
        const t = twins(dir);
        await drop(t, ["--dry-run", "HEAD"]);
      },
    );

    itDrop('t3454-history-drop.sh: "--update-refs=head updates only HEAD"', async () => {
      const dir = repository();
      commit(dir, "base");
      commit(dir, "target");
      ok(dir, "branch", "theirs");
      commit(dir, "ours");
      ok(dir, "switch", "-q", "theirs");
      commit(dir, "theirs");
      const t = twins(dir);
      await drop(t, ["--update-refs=head", "main"]);
      both(t, "switch", "-q", "main");
      await drop(t, ["--update-refs=head", "target"]);
    });

    itDrop('t3454-history-drop.sh: "--update-refs=head can rewrite detached HEAD"', async () => {
      const dir = linear();
      ok(dir, "switch", "-q", "--detach", "HEAD");
      const t = twins(dir);
      await drop(t, ["--update-refs=head", "second"]);
    });

    /**
     * An unfinished merge's conflict: update_worktree's reset_working_tree reads the index
     * with repo_read_index_unmerged (the dry run index_state_unmerged_to_stage0), and
     * twoway_merge then takes the new tree's entry where the old and new HEAD trees agree on
     * the conflicted path, else refuses it (statewalker/webrun-vcs#616).
     */
    const conflicted = (dropped: "kept" | "conflicting") => {
      const dir = repository();
      commit(dir, "a");
      if (dropped === "conflicting") {
        // the dropped commit (HEAD) adds the file the merge conflicts on
        ok(dir, "branch", "t");
        commit(dir, "c", "c.t", "main");
        ok(dir, "switch", "-q", "t");
        commit(dir, "theirs", "c.t", "theirs");
      } else {
        commit(dir, "b");
        ok(dir, "branch", "t", "HEAD~");
        ok(dir, "switch", "-q", "t");
        commit(dir, "theirs", "a.t", "theirs");
        ok(dir, "switch", "-q", "main");
        commit(dir, "m", "a.t", "m");
      }
      ok(dir, "switch", "-q", "main");
      tick();
      expect(git(dir, ["merge", "-q", "--no-edit", "t"]).status).toBe(1);
      return dir;
    };

    itDrop(
      "an unfinished merge's conflict where both HEAD trees agree: taken from the new tree",
      async () => {
        const t = twins(conflicted("kept"));
        await drop(t, ["--dry-run", "HEAD~"]);
        await drop(t, ["HEAD~"]);
        for (const dir of [t.native, t.ours])
          expect(readFileSync(join(dir, "a.t"), "utf8")).toBe("m\n");
      },
    );

    itDrop(
      "an unfinished merge's conflicted path now a directory with an untracked file: refused",
      async () => {
        const dir = conflicted("kept");
        rmSync(join(dir, "a.t"));
        mkdirSync(join(dir, "a.t"));
        writeFileSync(join(dir, "a.t", "u"), "untracked\n");
        const t = twins(dir);
        await drop(t, ["--dry-run", "HEAD~"]);
        const native = await drop(t, ["HEAD~"]);
        expect(native.status).not.toBe(0);
      },
    );

    itDrop("an unfinished merge's conflict where the HEAD trees differ: refused", async () => {
      const t = twins(conflicted("conflicting"));
      const dry = await drop(t, ["--dry-run", "HEAD"]);
      expect(dry.status).not.toBe(0);
      const native = await drop(t, ["HEAD"]);
      expect(native.status).not.toBe(0);
    });

    itDrop('t3454-history-drop.sh: "conflict with replayed commit aborts cleanly"', async () => {
      const dir = repository();
      commit(dir, "base");
      commit(dir, "conflict-a", "file");
      commit(dir, "conflict-b", "file");
      const t = twins(dir);
      await drop(t, ["HEAD~"]);
    });

    /** setup_empty_descendant_repo: a descendant of drop-me reverts it */
    const emptyDescendant = () => {
      const dir = repository();
      const write = (contents: string, message: string) => {
        writeFileSync(join(dir, "file"), `${contents}\n`);
        ok(dir, "add", "file");
        commitAll(dir, message);
        ok(dir, "tag", message);
      };
      write("C1", "base");
      write("C2", "drop-me");
      commit(dir, "middle");
      write("C1", "revert-drop-me");
      return dir;
    };

    itDrop(
      't3454-history-drop.sh: "--empty=drop drops descendants that become empty"',
      async () => {
        const t = twins(emptyDescendant());
        await drop(t, ["--empty=drop", "drop-me"]);
      },
    );

    itDrop(
      't3454-history-drop.sh: "--empty=keep keeps descendants that become empty"',
      async () => {
        const t = twins(emptyDescendant());
        await drop(t, ["--empty=keep", "drop-me"]);
      },
    );

    itDrop(
      't3454-history-drop.sh: "--empty=abort errors out when a descendant becomes empty"',
      async () => {
        const t = twins(emptyDescendant());
        await drop(t, ["--empty=abort", "drop-me"]);
      },
    );

    itDrop('t3454-history-drop.sh: "updates index and worktree when HEAD moves"', async () => {
      const t = twins(linear());
      await drop(t, ["second"]);
    });

    itDrop('t3454-history-drop.sh: "updates worktree when dropping HEAD itself"', async () => {
      const dir = repository();
      commit(dir, "first");
      commit(dir, "second");
      const t = twins(dir);
      await drop(t, ["HEAD"]);
    });

    /** first, `unrelated.txt` added, second, third */
    const withUnrelated = () => {
      const dir = repository();
      commit(dir, "first");
      writeFileSync(join(dir, "unrelated.txt"), "first-content\n");
      ok(dir, "add", "unrelated.txt");
      commitAll(dir, "add unrelated");
      commit(dir, "second");
      commit(dir, "third");
      return dir;
    };

    itDrop('t3454-history-drop.sh: "preserves unrelated unstaged modifications"', async () => {
      const dir = withUnrelated();
      writeFileSync(join(dir, "unrelated.txt"), "locally-modified\n");
      const t = twins(dir);
      await drop(t, ["second"]);
    });

    itDrop('t3454-history-drop.sh: "preserves unrelated staged changes"', async () => {
      const dir = withUnrelated();
      writeFileSync(join(dir, "unrelated.txt"), "staged-change\n");
      ok(dir, "add", "unrelated.txt");
      const t = twins(dir);
      await drop(t, ["second"]);
    });

    itDrop(
      't3454-history-drop.sh: "aborts when local modifications would be overwritten"',
      async () => {
        const dir = repository();
        commit(dir, "base");
        commit(dir, "conflict");
        writeFileSync(join(dir, "conflict.t"), "local-edit\n");
        const t = twins(dir);
        await drop(t, ["HEAD"]);
      },
    );

    itDrop("drop: an untracked file in the way is refused after the refs moved", async () => {
      // update_worktree's dry run has no update, so only the real switch sees the file
      const dir = linear();
      ok(dir, "rm", "-q", "--cached", "second.t");
      const t = twins(dir);
      await drop(t, ["HEAD~"]);
    });

    itDrop("drop: a merging replay, a staged path the switch refuses, a reflog", async () => {
      // the dropped commit and a descendant touch one file in separate hunks
      const dir = repository();
      const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
      const write = (message: string) => {
        writeFileSync(join(dir, "f"), `${lines.join("\n")}\n`);
        ok(dir, "add", "f");
        commitAll(dir, message);
      };
      write("base");
      lines[1] = "dropped change";
      write("drop me");
      lines[10] = "kept change";
      write("keep me");
      commit(dir, "tip");
      const t = twins(dir);
      // a staged change of f refuses the switch
      for (const d of [t.native, t.ours]) {
        writeFileSync(join(d, "f"), "staged\n");
        ok(d, "add", "f");
      }
      await drop(t, ["HEAD~2"]);
      both(t, "reset", "-q", "--hard");
      await drop(t, ["HEAD~2"]);
      expect(readFileSync(join(t.ours, "f"), "utf8")).toContain("kept change");
    });

    // t3453-history-fixup.sh (git 2.55+)

    /** `git history fixup <argv>` in both twins (the native outcome). */
    const fixup = (t: { native: string; ours: string }, argv: string[], options?: StepOptions) =>
      step(t, ["fixup", ...argv], options);

    /** Runs `edit(dir)` in both twins (staging the same change). */
    const stage = (t: { native: string; ours: string }, edit: (dir: string) => void) => {
      edit(t.native);
      edit(t.ours);
    };

    /** `echo <line> >><file> && git add <file>` */
    const append = (file: string, line: string) => (dir: string) => {
      writeFileSync(join(dir, file), `${line}\n`, { flag: "a" });
      ok(dir, "add", "--", file);
    };

    /** initial; file.txt "content" added as "add file" */
    const withFile = (more?: (dir: string) => void) => {
      const dir = repository();
      commit(dir, "initial");
      writeFileSync(join(dir, "file.txt"), "content\n");
      ok(dir, "add", "file.txt");
      commitAll(dir, "add file");
      more?.(dir);
      return dir;
    };

    /** base, remove-me removed as "remove", then reintroduced (t3453's empty-replay history) */
    const reintroduced = () => {
      const dir = repository();
      writeFileSync(join(dir, "base"), "");
      writeFileSync(join(dir, "remove-me"), "");
      ok(dir, "add", ".");
      commitAll(dir, "base");
      ok(dir, "rm", "-q", "remove-me");
      commitAll(dir, "remove");
      writeFileSync(join(dir, "reintroduce"), "");
      writeFileSync(join(dir, "remove-me"), "");
      ok(dir, "add", ".");
      commitAll(dir, "reintroduce");
      return dir;
    };

    /** base; branch at base; tip on main; branch-tip on branch (back on main unless stay) */
    const forked = (tip: string, branchTip: string, stay = false) => {
      const dir = repository();
      commit(dir, "base");
      ok(dir, "branch", "branch");
      commit(dir, tip);
      ok(dir, "switch", "-q", "branch");
      commit(dir, branchTip);
      if (!stay) ok(dir, "switch", "-q", "main");
      return dir;
    };

    const addFix = (dir: string) => {
      writeFileSync(join(dir, "fix.txt"), "fix\n");
      ok(dir, "add", "fix.txt");
    };

    itFixup('t3453-history-fixup.sh: "errors on missing commit argument"', async () => {
      const dir = repository();
      commit(dir, "initial");
      await fixup(twins(dir), []);
    });

    itFixup('t3453-history-fixup.sh: "errors on too many arguments"', async () => {
      const dir = repository();
      commit(dir, "initial");
      await fixup(twins(dir), ["HEAD", "HEAD"]);
    });

    itFixup('t3453-history-fixup.sh: "errors on unknown revision"', async () => {
      const dir = repository();
      commit(dir, "initial");
      await fixup(twins(dir), ["does-not-exist"]);
    });

    itFixup('t3453-history-fixup.sh: "errors when nothing is staged"', async () => {
      const dir = repository();
      commit(dir, "initial");
      await fixup(twins(dir), ["HEAD"]);
    });

    itFixup('t3453-history-fixup.sh: "errors in a bare repository"', async () => {
      const dir = repository();
      commit(dir, "initial");
      const bare = join(root, `bare-${counter++}.git`);
      ok(root, "clone", "-q", "--bare", dir, bare);
      bareDirs.add(bare);
      await fixup(twins(bare), ["HEAD"], { bare: true });
    });

    itFixup('t3453-history-fixup.sh: "errors with invalid --empty= value"', async () => {
      const dir = repository();
      commit(dir, "initial");
      await fixup(twins(dir), ["--empty=bogus", "HEAD"]);
    });

    itFixup('t3453-history-fixup.sh: "can fixup the tip commit"', async () => {
      const t = twins(withFile());
      stage(t, append("file.txt", "fix"));
      await fixup(t, ["HEAD"]);
    });

    itFixup('t3453-history-fixup.sh: "can fixup a commit in the middle of history"', async () => {
      const t = twins(withFile((dir) => commit(dir, "third")));
      stage(t, append("file.txt", "fix"));
      await fixup(t, ["HEAD~"]);
    });

    itFixup('t3453-history-fixup.sh: "can fixup root commit"', async () => {
      const dir = repository();
      writeFileSync(join(dir, "root.txt"), "initial\n");
      ok(dir, "add", "root.txt");
      commitAll(dir, "root");
      commit(dir, "second");
      const t = twins(dir);
      stage(t, append("root.txt", "fix"));
      await fixup(t, ["HEAD~"]);
    });

    itFixup('t3453-history-fixup.sh: "preserves commit message and authorship"', async () => {
      const dir = repository();
      commit(dir, "initial");
      writeFileSync(join(dir, "file.txt"), "content\n");
      ok(dir, "add", "file.txt");
      commitAll(dir, "original message", "--author=Original <original@example.com>");
      const t = twins(dir);
      stage(t, append("file.txt", "fix"));
      await fixup(t, ["HEAD"]);
    });

    itFixup('t3453-history-fixup.sh: "updates all descendant branches by default"', async () => {
      const t = twins(forked("ours", "theirs"));
      stage(t, addFix);
      await fixup(t, ["base"]);
    });

    itFixup('t3453-history-fixup.sh: "can fixup commit on a different branch"', async () => {
      const dir = repository();
      commit(dir, "base");
      ok(dir, "branch", "theirs");
      commit(dir, "ours");
      ok(dir, "switch", "-q", "theirs");
      commit(dir, "theirs");
      const t = twins(dir);
      stage(t, addFix);
      await fixup(t, ["theirs"]);
    });

    itFixup(
      't3453-history-fixup.sh: "--dry-run prints ref updates without modifying repo"',
      async () => {
        const t = twins(forked("main-tip", "branch-tip"));
        stage(t, addFix);
        await fixup(t, ["--dry-run", "base"]);
        await fixup(t, ["-n", "--update-refs=head", "base"]);
      },
    );

    itFixup('t3453-history-fixup.sh: "--update-refs=head updates only HEAD"', async () => {
      const t = twins(forked("main-tip", "branch-tip", true));
      stage(t, addFix);
      await fixup(t, ["--update-refs=head", "base"]);
    });

    itFixup(
      't3453-history-fixup.sh: "--update-refs=head refuses to rewrite commits not in HEAD ancestry"',
      async () => {
        const dir = repository();
        commit(dir, "base");
        ok(dir, "branch", "other");
        commit(dir, "main-tip");
        ok(dir, "switch", "-q", "other");
        commit(dir, "other-tip");
        const t = twins(dir);
        stage(t, addFix);
        await fixup(t, ["--update-refs=head", "main-tip"]);
      },
    );

    /** file.txt "line one" as first, "line two" as second, then `staged` staged */
    const overwritten = (first: string, second: string, staged: string) => {
      const dir = repository();
      writeFileSync(join(dir, "file.txt"), `${first}\n`);
      ok(dir, "add", "file.txt");
      commitAll(dir, first === "base" ? "base" : "first");
      writeFileSync(join(dir, "file.txt"), `${second}\n`);
      ok(dir, "add", "file.txt");
      commitAll(dir, second === "change" ? "change" : "second");
      const t = twins(dir);
      stage(t, (d) => {
        writeFileSync(join(d, "file.txt"), `${staged}\n`);
        ok(d, "add", "file.txt");
      });
      return t;
    };

    itFixup('t3453-history-fixup.sh: "aborts when fixup would produce conflicts"', async () => {
      await fixup(overwritten("line one", "line two", "conflicting change"), ["HEAD~"]);
    });

    itFixup('t3453-history-fixup.sh: "index is unchanged on conflict"', async () => {
      await fixup(overwritten("base", "change", "conflict"), ["HEAD~"]);
    });

    itFixup(
      't3453-history-fixup.sh: "--reedit-message opens editor for the commit message"',
      async () => {
        const t = twins(withFile());
        stage(t, append("file.txt", "fix"));
        await fixup(t, ["--reedit-message", "HEAD"], { messages: ["add file with fix"] });
      },
    );

    itFixup(
      't3453-history-fixup.sh: "retains unstaged working tree changes after fixup"',
      async () => {
        const dir = repository();
        writeFileSync(join(dir, "a"), "");
        writeFileSync(join(dir, "b"), "");
        ok(dir, "add", ".");
        commitAll(dir, "initial commit");
        const t = twins(dir);
        stage(t, (d) => {
          writeFileSync(join(d, "a"), "staged\n");
          writeFileSync(join(d, "b"), "unstaged\n");
          ok(d, "add", "a");
        });
        await fixup(t, ["HEAD"]);
      },
    );

    itFixup(
      't3453-history-fixup.sh: "index is clean after fixup when target is HEAD"',
      async () => {
        const dir = repository();
        commit(dir, "initial");
        const t = twins(dir);
        stage(t, addFix);
        await fixup(t, ["HEAD"]);
      },
    );

    itFixup(
      't3453-history-fixup.sh: "--empty=drop removes target commit and replays descendants onto its parent"',
      async () => {
        const t = twins(linear());
        stage(t, (d) => ok(d, "rm", "-q", "second.t"));
        await fixup(t, ["--empty=drop", "HEAD~"]);
      },
    );

    itFixup(
      't3453-history-fixup.sh: "--empty=drop errors out when dropping the root commit"',
      async () => {
        const dir = repository();
        commit(dir, "first");
        commit(dir, "second");
        const t = twins(dir);
        stage(t, (d) => ok(d, "rm", "-q", "first.t"));
        await fixup(t, ["--empty=drop", "HEAD~"]);
      },
    );

    itFixup('t3453-history-fixup.sh: "--empty=drop can drop the HEAD commit"', async () => {
      const dir = repository();
      commit(dir, "first");
      commit(dir, "second");
      const t = twins(dir);
      stage(t, (d) => ok(d, "rm", "-q", "second.t"));
      await fixup(t, ["--empty=drop", "HEAD"]);
    });

    itFixup('t3453-history-fixup.sh: "--empty=drop drops empty replayed commits"', async () => {
      const t = twins(reintroduced());
      stage(t, (d) => ok(d, "rm", "-q", "remove-me"));
      await fixup(t, ["--empty=drop", "HEAD~2"]);
    });

    itFixup(
      't3453-history-fixup.sh: "--empty=keep keeps commit when fixup target becomes empty"',
      async () => {
        const t = twins(linear());
        stage(t, (d) => ok(d, "rm", "-q", "second.t"));
        await fixup(t, ["--empty=keep", "HEAD~"]);
      },
    );

    itFixup(
      't3453-history-fixup.sh: "--empty=keep keeps commit when replayed commit becomes empty"',
      async () => {
        const t = twins(reintroduced());
        stage(t, (d) => ok(d, "rm", "-q", "remove-me"));
        await fixup(t, ["--empty=keep", "HEAD~2"]);
      },
    );

    itFixup(
      't3453-history-fixup.sh: "--empty=abort errors out when fixup target becomes empty"',
      async () => {
        const dir = repository();
        commit(dir, "first");
        commit(dir, "second");
        const t = twins(dir);
        stage(t, (d) => ok(d, "rm", "-q", "first.t"));
        await fixup(t, ["--empty=abort", "HEAD~"]);
      },
    );

    itFixup(
      't3453-history-fixup.sh: "--empty=abort errors out when a descendant becomes empty during replay"',
      async () => {
        const t = twins(reintroduced());
        stage(t, (d) => ok(d, "rm", "-q", "remove-me"));
        await fixup(t, ["--empty=abort", "HEAD~2"]);
      },
    );

    itFixup("fixup: the default --empty drops a commit the fixup empties", async () => {
      const t = twins(linear());
      stage(t, (d) => ok(d, "rm", "-q", "second.t"));
      await fixup(t, ["HEAD~"]);
    });

    itFixup(
      "fixup: --reedit-message of a kept empty commit, a failing editor, an empty message",
      async () => {
        const t = twins(linear());
        stage(t, (d) => ok(d, "rm", "-q", "second.t"));
        await fixup(t, ["--reedit-message", "HEAD~"], { failingEditor: true });
        await fixup(t, ["--reedit-message", "--empty=keep", "HEAD~"], { messages: [""] });
        await fixup(t, ["--reedit-message", "--empty=keep", "HEAD~"], {
          messages: ["second, now empty"],
        });
      },
    );

    itFixup("fixup: a three-way merge into an older commit, its descendants replayed", async () => {
      // the staged change and the later commits touch one file in separate hunks
      const dir = repository();
      const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
      const write = (message: string) => {
        writeFileSync(join(dir, "f"), `${lines.join("\n")}\n`);
        ok(dir, "add", "f");
        commitAll(dir, message);
      };
      write("base");
      lines[1] = "target change";
      write("target");
      lines[10] = "later change";
      write("later");
      commit(dir, "tip");
      ok(dir, "branch", "side", "HEAD~");
      const t = twins(dir);
      stage(t, (d) => {
        const now = readFileSync(join(d, "f"), "utf8").replace("line 6", "staged fix");
        writeFileSync(join(d, "f"), now);
        ok(d, "add", "f");
      });
      await fixup(t, ["HEAD~2"]);
      expect(readFileSync(join(t.ours, "f"), "utf8")).toContain("staged fix");
    });

    itFixup("fixup: a descendant the fixed-up commit conflicts with", async () => {
      // the staged change of f merges into the target, then conflicts with the later commit
      const dir = repository();
      const lines = Array.from({ length: 6 }, (_, i) => `line ${i + 1}`);
      const write = (message: string) => {
        writeFileSync(join(dir, "f"), `${lines.join("\n")}\n`);
        ok(dir, "add", "f");
        commitAll(dir, message);
      };
      write("base");
      writeFileSync(join(dir, "g"), "g\n");
      ok(dir, "add", "g");
      commitAll(dir, "target");
      lines[2] = "later";
      write("later");
      const t = twins(dir);
      stage(t, (d) => {
        writeFileSync(join(d, "f"), `${lines.join("\n").replace("later", "staged")}\n`);
        ok(d, "add", "f");
      });
      await fixup(t, ["HEAD~"]);
    });

    itFixup("fixup: an intent-to-add entry counts as staged, on a detached HEAD", async () => {
      const dir = linear();
      ok(dir, "checkout", "-q", "--detach");
      const t = twins(dir);
      stage(t, (d) => {
        writeFileSync(join(d, "new.t"), "new\n");
        ok(d, "add", "-N", "new.t");
      });
      await fixup(t, ["HEAD~"]);
    });

    it("split: hunks within one file, help and quit", async () => {
      const dir = repository();
      const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
      writeFileSync(join(dir, "f"), `${lines.join("\n")}\n`);
      ok(dir, "add", ".");
      commitAll(dir, "base");
      lines[1] = "changed 2";
      lines[17] = "changed 18";
      writeFileSync(join(dir, "f"), `${lines.join("\n")}\n`);
      commitAll(dir, "two hunks", "-a");
      const t = twins(dir);
      await step(t, ["split", "HEAD"], {
        messages: ["one", "two"],
        answers: ["?", "y", "q"],
      });
    });

    more?.({
      root: () => root,
      next: () => counter++,
      git,
      ok,
      tick,
      repository,
      twins,
      markBare: (dir) => bareDirs.add(dir),
      step,
      fakeGpg,
      ours: oursOnly,
    });
  });
}

/** `git history <argv>` mapped onto our commands. */
function historyArgs(git: Git, argv: string[]) {
  const [sub, ...rest] = argv;
  const command =
    sub === "split"
      ? git.historySplit()
      : sub === "drop"
        ? git.historyDrop()
        : sub === "fixup"
          ? git.historyFixup()
          : sub === "squash"
            ? git.historySquash()
            : git.historyReword();
  let options = true;
  for (const arg of rest) {
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (options && arg.startsWith("-")) {
      if (arg === "--dry-run" || arg === "-n") command.setDryRun(true);
      else if (arg === "--gpg-sign" || arg === "-S") command.setSign(true);
      else if (arg === "--no-gpg-sign") command.setSign(false);
      else if (arg.startsWith("--gpg-sign=")) command.setSigningKey(arg.slice(11));
      else if (arg.startsWith("-S")) command.setSigningKey(arg.slice(2));
      else if (arg === "--reedit-message" && "setReeditMessage" in command) {
        command.setReeditMessage(true);
      } else if (arg.startsWith("--empty=") && "setEmpty" in command) {
        command.setEmpty(arg.slice("--empty=".length));
      } else if (arg.startsWith("--update-refs=")) {
        command.setUpdateRefs(arg.slice("--update-refs=".length) as "branches" | "head");
      } else if (
        (arg === "--no-edit" || arg === "--edit" || arg === "-e") &&
        "setEdit" in command
      ) {
        command.setEdit(arg !== "--no-edit");
      } else if (sub === "squash") {
        // squash's rev-list options (PARSE_OPT_KEEP_UNKNOWN_OPT) go to the revision walk
        command.addArgument(arg);
      } else throw new Error(`unmapped option ${arg}`);
      continue;
    }
    command.addArgument(arg);
  }
  return command;
}

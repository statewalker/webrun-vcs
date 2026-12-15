/**
 * git's hooks (githooks(5), hook.c): finding a hook as `find_hook` does and running it
 * through the host's {@link HookRunner}.
 *
 * ```typescript
 * const hooks = new HookSession(workingCopy);
 * const result = await hooks.run("pre-commit", { env: { GIT_INDEX_FILE: ".git/index" } });
 * if (result && result.exitCode !== 0) throw new Error("pre-commit refused the commit");
 * hooks.output; // what the hook wrote (git relays it on stderr), and any hints
 * ```
 *
 * A hook is a file named after it in `core.hooksPath` (relative to the worktree top, the git
 * directory when bare; `~/` the home directory) or else in `$GIT_DIR/hooks` (the common git
 * directory of a linked worktree). It counts only when executable: a file that is not gets
 * git's `advice.ignoredHook` hint, once per hook name. Without a runner on the host
 * environment (`GitHostEnvironment.hookRunner`), nothing is looked up and no hook runs.
 *
 * Every hook runs in the worktree top (the git directory when bare) with `GIT_PREFIX` empty,
 * as git's setup exports it, plus the variables of the call; its stdout goes to its stderr
 * unless the call asks otherwise (`RUN_HOOKS_OPT_INIT`'s `stdout_to_stderr`).
 */

import {
  gitTransactionOrder,
  type RefTransactionHook,
  type RefTransactionUpdate,
  transactionUpdateLevels,
} from "@statewalker/vcs-core";
import { parseGitBool } from "@statewalker/vcs-utils";
import {
  type FilesApi,
  sharedRepositoryOf,
  withReadOnlyObjectFiles,
  withSharedPerm,
} from "@statewalker/vcs-utils/files";
import type { ObjectFormat } from "@statewalker/vcs-utils/hash";
import {
  expandUserPath,
  type GitHostEnvironment,
  type HookInvocation,
  type HookOutcome,
  type HookProcess,
  type HookRunner,
  type WorkingCopy,
} from "@statewalker/vcs-working-tree";
import { GitApiError, HookFailedError } from "../errors/index.js";
import { RemoteConfigStore } from "../remote-config/index.js";
import { hostEnvironmentOf } from "./git-ident.js";
import { configBool, configValue } from "./merge-config.js";

/** What a hook is given beyond its name. */
export interface HookCallOptions {
  /** Arguments after the script */
  args?: string[];
  /** What the hook reads on stdin (text is written as UTF-8) */
  stdin?: string | Uint8Array;
  /** Variables set for the hook (GIT_INDEX_FILE, GIT_EDITOR, ...) */
  env?: Record<string, string>;
  /** Keep the hook's stdout apart (default false: sent to stderr, as git's hooks) */
  keepStdout?: boolean;
  /**
   * The directory the hook runs in, a path of the repository's FilesApi, in place of the
   * worktree top (git's `opt.dir`: `worktree add` runs post-checkout in the new worktree);
   * the hook is then named by its absolute path, as git names it there
   */
  dir?: string;
  /**
   * Whether git's setup exported `GIT_PREFIX` (default true: the commands that run in a
   * repository; `clone` and the receive side do not)
   */
  prefix?: boolean;
  /**
   * Variables the hook runs without, the host's own and the session's included (git's
   * `opt.env` entries without a value: `worktree add` unsets `GIT_DIR` and `GIT_WORK_TREE`)
   */
  unsetEnv?: string[];
}

/** What running a hook gave: its exit code and output as text. */
export interface HookResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * A hook started by {@link HookSession.start}: its stdin and stdout, and its exit. The shape
 * of the transport's `ProcReceiveProcess`.
 */
export interface StartedHook {
  /** false: it takes its whole stdin before it runs (the runner has no `start`) */
  readonly interactive: boolean;
  write(data: Uint8Array): Promise<void>;
  closeStdin(): Promise<void>;
  readonly stdout: AsyncIterable<Uint8Array>;
  closeStdout(): void;
  /** Waits for it to exit (its stderr kept in the session's output): its exit code */
  wait(): Promise<number>;
  /** Stops it, where the runner can (`HookProcess.kill`) */
  kill?(): void;
}

/** A hook found: where it is, for the runner and for git's messages. */
export interface FoundHook {
  /** The path git names it by, relative to the hook's directory or absolute */
  path: string;
  /** Its path in the repository's FilesApi, when it lies there */
  filesPath?: string;
  /** Its absolute path on the host, when known */
  hostPath?: string;
}

const decoder = new TextDecoder();
const encoder = new TextEncoder();

const trimSlashes = (path: string) => path.replace(/^\/+/, "").replace(/\/+$/, "");

/** `a` and `b` joined as FilesApi paths ("" is the root). */
function joinFilesPath(a: string, b: string): string {
  const left = trimSlashes(a);
  const right = trimSlashes(b);
  if (!left) return right;
  if (!right) return left;
  return `${left}/${right}`;
}

/** A path with `.` and `..` components resolved (no leading slash). */
function normalizeFilesPath(path: string): string {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

/** Whether resolving `..` components of a FilesApi path climbs above the root. */
function leavesFilesRoot(path: string): boolean {
  let depth = 0;
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (depth === 0) return true;
      depth--;
    } else depth++;
  }
  return false;
}

/** `path` relative to `from` (both FilesApi paths). */
function relativeFilesPath(from: string, path: string): string {
  const a = normalizeFilesPath(from).split("/").filter(Boolean);
  const b = normalizeFilesPath(path).split("/").filter(Boolean);
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return [...a.slice(i).map(() => ".."), ...b.slice(i)].join("/") || ".";
}

/** The host's absolute path of a FilesApi path, where the FilesApi has a root directory. */
function hostPathOf(files: FilesApi, path: string): string | undefined {
  const root = (files as { rootDirectory?: string }).rootDirectory;
  if (!root) return undefined;
  const base = root.replace(/\/+$/, "");
  const rest = normalizeFilesPath(path);
  return rest ? `${base}/${rest}` : base || "/";
}

/** The FilesApi path of an absolute host path inside the FilesApi's root directory. */
function filesPathOfHost(files: FilesApi, hostPath: string): string | undefined {
  const root = (files as { rootDirectory?: string }).rootDirectory;
  if (!root) return undefined;
  const base = root.replace(/\/+$/, "");
  if (hostPath === base) return "";
  if (!hostPath.startsWith(`${base}/`)) return undefined;
  return normalizeFilesPath(hostPath.slice(base.length + 1));
}

/** The hook runner of a working copy's host environment, if any. */
export function hookRunnerOf(workingCopy: WorkingCopy): HookRunner | undefined {
  return hostEnvironmentOf(workingCopy)?.hookRunner;
}

/** Where the repository's files are, for hooks: its FilesApi, worktree top and git dirs. */
export interface HookLayout {
  files: FilesApi;
  /** The worktree top ("" for the FilesApi root) */
  top: string;
  /** The git directory */
  gitDir: string;
  /** Where the hook runs: the worktree top, the git directory when bare */
  cwd: string;
  bare: boolean;
  /**
   * The git directory as git exports it to hooks (`GIT_DIR`): where the worktree's `.git` is
   * a gitfile (a linked worktree, a submodule), the real path of the git directory it names
   * (setup.c, `read_gitfile_gently`'s `real_pathdup`); `.` in a bare repository (discovered
   * from its top, where hooks run); absent for a `.git` directory, which git does not export
   */
  gitDirEnv?: string;
}

/**
 * The repository a {@link HookSession} runs hooks of: where its files are, its settings and
 * the host's environment (the runner). A working copy gives all three (see
 * {@link hookHostOf}); the receive side of a local push gives the remote repository's.
 */
export interface HookHost {
  layout(): Promise<HookLayout | undefined>;
  configValue(key: string): string | undefined;
  environment(): GitHostEnvironment | undefined;
  /**
   * The `hook.<name>.<variable>` settings (event, command, enabled) in the configuration's
   * order, for git 2.5x's configured hooks; absent: none are configured
   */
  hookSettings?(): HookSetting[];
  /**
   * Variables of the host every hook of this repository runs without unless a call sets them
   * itself: the receive side of a local push, which git starts with `local_repo_env` cleared
   * ({@link LOCAL_REPO_ENV}, connect.c)
   */
  unsetEnv?: readonly string[];
}

/**
 * environment.c's `local_repo_env` (git 2.43 and 2.56): the variables naming the local
 * repository, which connect.c removes from the environment of a receive-pack or upload-pack
 * it starts for a local (or `ext::`, `ssh` on the same host) remote, so the remote's hooks
 * never see the pushing repository's objects, config or index.
 */
export const LOCAL_REPO_ENV: readonly string[] = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
];

/** One `hook.<name>.<variable>` setting (git 2.5x's configured hooks). */
export interface HookSetting {
  /** The hook's friendly name (`<name>`) */
  name: string;
  variable: "event" | "command" | "enabled";
  /** The value as git reads it (unquoted); undefined for a variable without `=` */
  value: string | undefined;
  /** The file it was read from, as the host names it (absent where the config cannot tell) */
  file?: string;
  /** Its line in that file, from 1 */
  line?: number;
  /** The scope of that file (git's `config_scope_name`: `local`, `global`, ...) */
  scope?: string;
}

/** The hook host of a working copy. */
export function hookHostOf(workingCopy: WorkingCopy): HookHost {
  return {
    layout: () => hookLayout(workingCopy),
    configValue: (key) => configValue(workingCopy, key),
    environment: () => hostEnvironmentOf(workingCopy),
    hookSettings: () => hookSettingsOf(workingCopy),
  };
}

/**
 * The hook host of a working copy whose git commands git starts in its git directory with
 * `GIT_DIR=.` (submodule.c's `prepare_submodule_repo_env_in_gitdir`: a submodule's fetch run
 * by its superproject): hooks run there, told `GIT_DIR=.`.
 */
export function hookHostInGitDir(workingCopy: WorkingCopy): HookHost {
  const host = hookHostOf(workingCopy);
  return {
    ...host,
    layout: async () => {
      const layout = await host.layout();
      return layout ? { ...layout, cwd: layout.gitDir, gitDirEnv: "." } : undefined;
    },
  };
}

const HOOK_VARIABLES = ["event", "command", "enabled"] as const;

/**
 * The `hook.*` settings of a working copy's configuration, in its order: by file (in the
 * order the files are first met) and line where the configuration tells them, else as read.
 */
function hookSettingsOf(workingCopy: WorkingCopy): HookSetting[] {
  const store = RemoteConfigStore.from(workingCopy);
  let names: string[];
  try {
    names = store.subsections("hook");
  } catch {
    return [];
  }
  const found: Array<HookSetting & { seq: number }> = [];
  for (const name of names) {
    for (const variable of HOOK_VARIABLES) {
      const key = `hook.${name}.${variable}`;
      // the values as git reads them (unquoted, unescaped; undefined without `=`) and where
      // they were read, for the order and git's messages
      for (const where of store.valuesWithOrigin(key)) {
        found.push({
          name,
          variable,
          value: where.text,
          ...(where.file !== undefined ? { file: where.file } : {}),
          ...(where.line !== undefined ? { line: where.line } : {}),
          ...(where.scope !== undefined ? { scope: where.scope } : {}),
          seq: found.length,
        });
      }
    }
  }
  const fileOrder = new Map<string, number>();
  for (const f of found)
    if (f.file !== undefined && !fileOrder.has(f.file)) fileOrder.set(f.file, fileOrder.size);
  const rank = (f: (typeof found)[number]) =>
    f.file !== undefined && f.line !== undefined
      ? [fileOrder.get(f.file) ?? 0, f.line]
      : [Number.MAX_SAFE_INTEGER, f.seq];
  return found
    .sort((a, b) => {
      const [fa, la] = rank(a);
      const [fb, lb] = rank(b);
      return (fa as number) - (fb as number) || (la as number) - (lb as number) || a.seq - b.seq;
    })
    .map(({ seq: _seq, ...setting }) => setting);
}

/**
 * The `hook.<name>.<variable>` settings (event, command, enabled) among a configuration's
 * entries in the order git reads them (an opened repository's `listWithOrigin`, else `list`
 * without origins): the hook settings of a repository a push reaches.
 */
export function hookSettingsFromEntries(
  entries: ReadonlyArray<{
    key: string;
    value: string | null;
    file?: string;
    line?: number;
    scope?: string;
  }>,
): HookSetting[] {
  const out: HookSetting[] = [];
  for (const e of entries) {
    const first = e.key.indexOf(".");
    const last = e.key.lastIndexOf(".");
    if (first < 0 || last <= first) continue;
    if (e.key.slice(0, first).toLowerCase() !== "hook") continue;
    const variable = e.key.slice(last + 1).toLowerCase();
    if (variable !== "event" && variable !== "command" && variable !== "enabled") continue;
    out.push({
      name: e.key.slice(first + 1, last),
      variable,
      value: e.value === null ? undefined : e.value,
      ...(e.file !== undefined ? { file: e.file } : {}),
      ...(e.line !== undefined ? { line: e.line } : {}),
      ...(e.scope !== undefined ? { scope: e.scope } : {}),
    });
  }
  return out;
}

/** git's hook names (hook-list.h, from githooks(5)): no friendly name may be one of them. */
const KNOWN_HOOKS = new Set([
  "applypatch-msg",
  "commit-msg",
  "fsmonitor-watchman",
  "p4-changelist",
  "p4-post-changelist",
  "p4-pre-submit",
  "p4-prepare-changelist",
  "post-applypatch",
  "post-checkout",
  "post-commit",
  "post-index-change",
  "post-merge",
  "post-receive",
  "post-rewrite",
  "post-update",
  "pre-applypatch",
  "pre-auto-gc",
  "pre-commit",
  "pre-merge-commit",
  "pre-push",
  "pre-rebase",
  "pre-receive",
  "prepare-commit-msg",
  "proc-receive",
  "push-to-checkout",
  "reference-transaction",
  "sendemail-validate",
  "update",
]);

/** Whether `name` is one of git's hooks (hook.c `is_known_hook`, hook-list.h). */
export function isKnownHook(name: string): boolean {
  return KNOWN_HOOKS.has(name);
}

/**
 * What git 2.5x dies with (or warns of) on reading the configured hooks, which it does on
 * looking up any hook (hook.c `hook_config_lookup_all`, `build_hook_config_map`): a
 * variable without `=` (`error: missing value for ...`, then git's `bad config variable`), a
 * friendly name that is a known hook name, a name of some event with no command (unless
 * disabled). Returns the fatal message (undefined when none) and git's warnings (a friendly
 * name equal to its event; a disabled one without a command).
 */
export function hookSettingsCheck(settings: readonly HookSetting[]): {
  fatal?: string;
  warnings: string[];
} {
  const warnings: string[] = [];
  const events = new Map<string, string[]>();
  const commands = new Set<string>();
  const disabled = new Set<string>();
  for (const s of settings) {
    const key = `hook.${s.name}.${s.variable}`;
    if (s.value === undefined) {
      const fatal =
        s.file !== undefined && s.line !== undefined
          ? `fatal: bad config variable '${key}' in file '${s.file}' at line ${s.line}`
          : `fatal: unable to parse '${key}' from command-line config`;
      return { fatal: `error: missing value for '${key}'\n${fatal}`, warnings };
    }
    if (s.variable === "event") {
      if (s.value === "") {
        for (const list of events.values()) {
          const at = list.indexOf(s.name);
          if (at >= 0) list.splice(at, 1);
        }
        continue;
      }
      if (KNOWN_HOOKS.has(s.name)) {
        return {
          fatal: `fatal: hook friendly-name '${s.name}' collides with a known event name; please choose a different friendly-name`,
          warnings,
        };
      }
      if (s.name === s.value) {
        warnings.push(
          `warning: hook friendly-name '${s.name}' is the same as its event; this may cause ambiguity with hook.${s.name}.enabled`,
        );
      }
      const list = events.get(s.value) ?? [];
      const at = list.indexOf(s.name);
      if (at >= 0) list.splice(at, 1);
      list.push(s.name);
      events.set(s.value, list);
    } else if (s.variable === "command") {
      commands.add(s.name);
    } else {
      const enabled = parseGitBool(s.value);
      if (enabled === false) disabled.add(s.name);
      else if (enabled === true) disabled.delete(s.name);
    }
  }
  for (const list of events.values()) {
    for (const name of list) {
      if (commands.has(name)) continue;
      if (disabled.has(name)) {
        warnings.push(`warning: disabled hook '${name}' has no command configured`);
        continue;
      }
      return {
        fatal: `fatal: 'hook.${name}.command' must be configured or 'hook.${name}.event' must be removed; aborting.`,
        warnings,
      };
    }
  }
  return { warnings };
}

/** One configured hook of an event, as git 2.5x's `list_hooks` keeps it (`git hook list`). */
export interface ConfiguredHookEntry {
  /** Its friendly name (`hook.<name>`) */
  name: string;
  /** Its `hook.<name>.command` (absent: only a disabled hook may have none) */
  command?: string;
  /** `hook.<name>.enabled=false` */
  disabled: boolean;
  /** The whole event is disabled (`hook.<event>.enabled=false`, `<event>` no friendly name) */
  eventDisabled: boolean;
  /** The scope of its last event line (`local`, `global`, ...), where the config tells */
  scope?: string;
}

/**
 * git 2.5x's configured hooks of `event` (hook.c `build_hook_config_map`,
 * `list_hooks_add_configured`): the friendly names whose `hook.<name>.event` names it, in the
 * order of their last such line (an empty value drops the name from every event), each with
 * its last `hook.<name>.command`, whether `hook.<name>.enabled=false` disables it and whether
 * the event itself is disabled (`hook.<event>.enabled=false`, `<event>` not a friendly name).
 * Disabled ones are kept, as `git hook list` shows them; none of them runs.
 */
export function configuredHookEntries(
  settings: readonly HookSetting[],
  event: string,
): ConfiguredHookEntry[] {
  const events = new Map<string, Array<{ name: string; scope?: string }>>();
  const commands = new Map<string, string>();
  const disabled = new Set<string>();
  const drop = (list: Array<{ name: string }>, name: string) => {
    const at = list.findIndex((e) => e.name === name);
    if (at >= 0) list.splice(at, 1);
  };
  for (const s of settings) {
    if (s.variable === "event") {
      if (s.value === undefined) continue;
      if (s.value === "") {
        // an empty value drops the name from every event
        for (const list of events.values()) drop(list, s.name);
        continue;
      }
      // moved to the end of its event's list (last-seen order)
      const list = events.get(s.value) ?? [];
      drop(list, s.name);
      list.push({ name: s.name, ...(s.scope !== undefined ? { scope: s.scope } : {}) });
      events.set(s.value, list);
    } else if (s.variable === "command") {
      if (s.value !== undefined) commands.set(s.name, s.value);
    } else {
      const enabled = parseGitBool(s.value ?? "true");
      if (enabled === false) disabled.add(s.name);
      else if (enabled === true) disabled.delete(s.name);
    }
  }
  const friendly = (name: string) =>
    commands.has(name) || [...events.values()].some((list) => list.some((e) => e.name === name));
  const eventDisabled = disabled.has(event) && !friendly(event);
  return (events.get(event) ?? []).map(({ name, scope }) => {
    const command = commands.get(name);
    return {
      name,
      ...(command !== undefined ? { command } : {}),
      disabled: disabled.has(name),
      eventDisabled,
      ...(scope !== undefined ? { scope } : {}),
    };
  });
}

/**
 * git 2.5x's configured hooks of `event` that run (see {@link configuredHookEntries}): those
 * neither disabled nor of a disabled event. A name with no command is left out (git refuses
 * to run any hook then, see {@link hookSettingsCheck}).
 */
export function configuredHooks(
  settings: readonly HookSetting[],
  event: string,
): Array<{ name: string; command: string }> {
  const out: Array<{ name: string; command: string }> = [];
  for (const e of configuredHookEntries(settings, event)) {
    if (e.command === undefined || e.disabled || e.eventDisabled) continue;
    out.push({ name: e.name, command: e.command });
  }
  return out;
}

/** One hook `git hook list` lists: a configured one or the hooks directory's script. */
export type HookListEntry =
  | ({ kind: "configured" } & ConfiguredHookEntry)
  | {
      kind: "traditional";
      /** The script's path as git names it (`.git/hooks/pre-commit`) */
      path: string;
    };

/** A hook to run: a script of the hooks directory or one the configuration defines. */
type HookToRun =
  | { kind: "traditional"; found: FoundHook }
  | { kind: "configured"; name: string; command: string };

async function hookLayout(workingCopy: WorkingCopy): Promise<HookLayout | undefined> {
  let worktree:
    | { getFiles?(): FilesApi; getGitDir?(): string | undefined; getRoot?(): string }
    | undefined;
  try {
    worktree = workingCopy.worktree as typeof worktree;
  } catch {
    // a bare repository's working copy refuses its worktree: its hooks run in the
    // repository's directory (`WorktreeAdmin.bareRepository`)
    worktree = (workingCopy as { bareRepository?: typeof worktree }).bareRepository;
  }
  const files = worktree?.getFiles?.();
  const gitDir = worktree?.getGitDir?.();
  if (!files || gitDir === undefined) return undefined;
  const top = normalizeFilesPath(worktree?.getRoot?.() ?? "");
  const bareValue = configValue(workingCopy, "core.bare");
  const bare = bareValue !== undefined && configBool(workingCopy, "core.bare", false);
  const dir = normalizeFilesPath(gitDir);
  const gitDirEnv = await gitDirEnvOf(files, top, bare, hostEnvironmentOf(workingCopy));
  return {
    files,
    top,
    gitDir: dir,
    cwd: bare ? dir : top,
    bare,
    ...(gitDirEnv ? { gitDirEnv } : {}),
  };
}

/**
 * `GIT_DIR` as git's discovery exports it to hooks (see {@link HookLayout.gitDirEnv}): for a
 * gitfile `<top>/.git`, the real path of the git directory it names (a linked worktree's own:
 * the worktree's `getGitDir()` is the repository's common directory), as `read_gitfile_gently`
 * resolves it; `.` for a bare repository; undefined otherwise.
 */
async function gitDirEnvOf(
  files: FilesApi,
  top: string,
  bare: boolean,
  environment: GitHostEnvironment | undefined,
): Promise<string | undefined> {
  const dotGit = joinFilesPath(top, ".git");
  const gitfile = await files
    .stats(dotGit)
    .then((s) => s?.kind === "file")
    .catch(() => false);
  if (!gitfile) return bare ? "." : undefined;
  const host = await gitfileTarget(files, dotGit);
  return host ? realHostPath(host, environment) : undefined;
}

/** `path` with its symbolic links followed where the host can tell (`realpath(3)`). */
async function realHostPath(
  path: string,
  environment: GitHostEnvironment | undefined,
): Promise<string> {
  return (await environment?.realPath?.(path).catch(() => undefined)) ?? path;
}

/**
 * The host path of the git directory the gitfile at `path` names (relative to its
 * directory, or absolute); undefined when it names none or the FilesApi has no host path.
 */
async function gitfileTarget(files: FilesApi, path: string): Promise<string | undefined> {
  const top = normalizeFilesPath(path.slice(0, Math.max(0, path.lastIndexOf("/"))));
  try {
    const chunks: Uint8Array[] = [];
    for await (const chunk of files.read(path)) chunks.push(chunk);
    const text = decoder.decode(chunks.length === 1 ? chunks[0] : concat(chunks));
    const m = /^gitdir: (.*?)\r?\n?$/.exec(text.split("\n")[0] ?? "");
    const target = m?.[1];
    if (!target) return undefined;
    if (target.startsWith("/")) return normalizeHostPath(target);
    const topHost = hostPathOf(files, top);
    return topHost ? normalizeHostPath(`${topHost}/${target}`) : undefined;
  } catch {
    return undefined;
  }
}

/** An absolute host path with `.` and `..` components resolved. */
function normalizeHostPath(path: string): string {
  return `/${normalizeFilesPath(path)}`;
}

/**
 * A file of a working copy's common git directory (`remotes/<name>`, `packed-refs`) as the
 * repository's FilesApi names it; undefined when the working copy has no files layout.
 */
export async function commonGitFileOf(
  workingCopy: WorkingCopy,
  name: string,
): Promise<{ files: FilesApi; path: string } | undefined> {
  return new HookSession(hookHostOf(workingCopy)).commonGitFile(name);
}

/**
 * A file of a working copy's own git directory (a linked worktree's `worktrees/<id>/`:
 * `modules/`, which git keeps per worktree) as the repository's FilesApi names it; undefined
 * when the working copy has no files layout.
 */
export async function gitFileOf(
  workingCopy: WorkingCopy,
  name: string,
): Promise<{ files: FilesApi; path: string } | undefined> {
  const session = new HookSession(hookHostOf(workingCopy));
  // a linked worktree's own git directory is `<common>/worktrees/<id>` (its worktree's
  // FilesApi layout names the common directory)
  const current = (await workingCopy.worktrees?.list().catch(() => undefined))?.find(
    (w) => w.current,
  );
  if (current?.id !== undefined) return session.commonGitFile(`worktrees/${current.id}/${name}`);
  return session.gitFile(name);
}

/** The common git directory of `gitDir` (its `commondir` file), as a FilesApi path. */
async function commonDirOf(files: FilesApi, gitDir: string): Promise<string> {
  const path = joinFilesPath(gitDir, "commondir");
  try {
    if ((await files.stats(path))?.kind !== "file") return gitDir;
    const chunks: Uint8Array[] = [];
    for await (const chunk of files.read(path)) chunks.push(chunk);
    const text = decoder
      .decode(chunks.length === 1 ? chunks[0] : concat(chunks))
      .replace(/\r?\n$/, "");
    if (!text) return gitDir;
    if (text.startsWith("/")) return filesPathOfHost(files, text) ?? gitDir;
    return normalizeFilesPath(joinFilesPath(gitDir, text));
  } catch {
    return gitDir;
  }
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** What `access(path, X_OK)` says: executable, present but not executable, or absent. */
async function accessOf(
  files: FilesApi | undefined,
  filesPath: string | undefined,
  hostPath: string | undefined,
  environment: GitHostEnvironment | undefined,
): Promise<"executable" | "not-executable" | "absent"> {
  if (files && filesPath !== undefined) {
    try {
      return await filesAccessOf(files, filesPath, environment);
    } catch {
      return "absent";
    }
  }
  return hostAccessOf(hostPath, environment);
}

/** `access(X_OK)` of a host path, by its stat (links followed) through the host. */
async function hostAccessOf(
  hostPath: string | undefined,
  environment: GitHostEnvironment | undefined,
): Promise<"executable" | "not-executable" | "absent"> {
  if (!hostPath || !environment?.statFile) return "absent";
  const stats = await environment.statFile(hostPath);
  if (!stats) return "absent";
  if (stats.kind === "directory" || stats.mode === undefined) return "executable";
  return (stats.mode & 0o111) !== 0 ? "executable" : "not-executable";
}

/** The most links followed before giving up (the kernel's ELOOP limit). */
const MAX_LINK_HOPS = 40;

/**
 * `access(X_OK)` of a FilesApi path: a symbolic link followed to its target (through the
 * FilesApi while the target lies in it, else by its host path through the host), whose mode
 * decides, as `access` follows links. A FilesApi without `lstat` gives no modes: present
 * counts as executable.
 */
async function filesAccessOf(
  files: FilesApi,
  start: string,
  environment: GitHostEnvironment | undefined,
): Promise<"executable" | "not-executable" | "absent"> {
  const posix = files as {
    lstat?(path: string): Promise<{ kind: string; mode?: number } | undefined>;
    readlink?(path: string): Promise<Uint8Array | undefined>;
  };
  if (!posix.lstat) {
    const stats = await files.stats(start);
    return stats ? "executable" : "absent";
  }
  let path = normalizeFilesPath(start);
  for (let hop = 0; hop <= MAX_LINK_HOPS; hop++) {
    const link = await posix.lstat(path);
    if (!link) return "absent";
    if (link.kind !== "symlink") {
      if (link.kind !== "file" || link.mode === undefined) return "executable";
      return (link.mode & 0o111) !== 0 ? "executable" : "not-executable";
    }
    const raw = posix.readlink ? await posix.readlink(path) : undefined;
    if (!raw) return "absent";
    const target = decoder.decode(raw);
    const slash = path.lastIndexOf("/");
    const parent = slash < 0 ? "" : path.slice(0, slash);
    if (target.startsWith("/")) {
      const inside = filesPathOfHost(files, target);
      if (inside === undefined) return hostAccessOf(target, environment);
      path = inside;
      continue;
    }
    // a relative target that climbs out of the FilesApi is reached through the host
    if (escapesRoot(parent ? `${parent}/${target}` : target)) {
      const parentHost = hostPathOf(files, parent);
      return hostAccessOf(parentHost ? `${parentHost}/${target}` : undefined, environment);
    }
    path = normalizeFilesPath(joinFilesPath(parent, target));
  }
  return "absent";
}

/** Whether a relative path's `..` components climb above its root. */
function escapesRoot(path: string): boolean {
  let depth = 0;
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      depth--;
      if (depth < 0) return true;
    } else depth++;
  }
  return false;
}

/**
 * The hooks one command runs, with git's per-process memory of the hints given and the
 * output the hooks wrote (git relays it on its stderr, the hints included).
 */
export class HookSession {
  /** The hook names whose `advice.ignoredHook` hint was given (git's `advise_given`) */
  private readonly advised = new Set<string>();
  /** What the hooks wrote, and the hints, in order */
  private readonly chunks: string[] = [];
  /** What the hooks whose stdout git keeps apart (pre-push) wrote there */
  private readonly stdoutChunks: string[] = [];

  private readonly host: HookHost;
  /** Variables every hook of this session gets, below each call's own (see {@link withEnv}) */
  private processEnv: Record<string, string> = {};

  constructor(source: WorkingCopy | HookHost) {
    this.host = "layout" in source ? source : hookHostOf(source);
  }

  /**
   * A session sharing this one's output and hints whose hooks all get `env` too (below each
   * call's own variables): the hooks of a git command git runs as a child process with
   * variables set, as a sequencer's `git commit` with GIT_REFLOG_ACTION.
   */
  withEnv(env: Record<string, string>): HookSession {
    const derived = Object.create(HookSession.prototype) as HookSession;
    Object.assign(derived, this);
    derived.processEnv = { ...this.processEnv, ...env };
    return derived;
  }

  /** The host environment the hooks run in (its hook runner, variables, compatibility). */
  get hostEnvironment(): GitHostEnvironment | undefined {
    return this.host.environment();
  }

  private get runner(): HookRunner | undefined {
    return this.host.environment()?.hookRunner;
  }

  /**
   * The committer variables the host sets (`GIT_COMMITTER_NAME`, `GIT_COMMITTER_EMAIL`), as
   * the host environment's `committer` gives them: what git's http-backend checks before
   * naming the pushing user the committer of its children.
   */
  get hostCommitter(): { name?: string; email?: string } {
    return this.host.environment()?.committer ?? {};
  }

  /**
   * The host's `GIT_ALTERNATE_OBJECT_DIRECTORIES` (the host environment's
   * `alternateObjectDirectories`): what a quarantined pre-receive gets the repository's
   * objects appended to, as tmp-objdir.c's `env_append` appends them.
   */
  get hostAlternateObjectDirectories(): string | undefined {
    // the receive side of a local push runs without them (local_repo_env)
    if (this.host.unsetEnv?.includes("GIT_ALTERNATE_OBJECT_DIRECTORIES")) return undefined;
    return this.host.environment()?.alternateObjectDirectories;
  }

  /**
   * Starts a command git runs through the shell in the hook's directory (`use_shell`:
   * `sh -c '<command> "$@"' '<command>' <args>...`), its stdin given whole and its stdout read
   * as it writes it, its stderr handed to `onStderr` chunk by chunk: upload-pack's
   * `uploadpack.packObjectsHook`. Undefined without a runner, or when it cannot start.
   */
  async startShellCommand(
    name: string,
    command: string,
    args: readonly string[],
    stdin: Uint8Array,
    onStderr: (chunk: Uint8Array) => void,
  ): Promise<{ stdout: AsyncIterable<Uint8Array>; wait(): Promise<number> } | undefined> {
    const runner = this.runner;
    if (!runner) return undefined;
    const layout = await this.host.layout();
    if (!layout) return undefined;
    const { invocation } = this.invocationOf(
      layout,
      name,
      { kind: "configured", name, command },
      { args: [...args], keepStdout: true, prefix: false },
    );
    if (runner.start) {
      let started: HookProcess | undefined;
      try {
        started = await runner.start(invocation, { onStderr });
      } catch {
        return undefined;
      }
      if (!started) return undefined;
      const process = started;
      // pack-objects reads its whole input before it writes the pack
      void (async () => {
        try {
          await process.write(stdin);
        } catch {
          // it exited without reading: its status tells
        }
        await process.closeStdin().catch(() => {});
      })();
      return {
        stdout: process.stdout,
        wait: async () => (await process.wait()).exitCode,
      };
    }
    // a runner that only runs to the end: the whole output at once
    let outcome: HookOutcome | undefined;
    try {
      outcome = await runner.run({ ...invocation, stdin });
    } catch {
      return undefined;
    }
    if (!outcome) return undefined;
    const done = outcome;
    if (done.stderr.length > 0) onStderr(done.stderr);
    return {
      stdout: {
        async *[Symbol.asyncIterator]() {
          if (done.stdout.length > 0) yield done.stdout;
        },
      },
      wait: async () => done.exitCode,
    };
  }

  /** Whether hooks can run at all: the host environment has a runner. */
  get enabled(): boolean {
    return this.runner !== undefined;
  }

  /** The runner's git version (default 2.56). */
  get compatibility(): "2.43" | "2.56" {
    return this.runner?.compatibility ?? "2.56";
  }

  /** Everything the hooks wrote (stderr, and stdout sent there) and the hints, as git shows it. */
  get output(): string {
    return this.chunks.join("");
  }

  /** What the hooks whose stdout git keeps on its own stdout wrote there (pre-push). */
  get stdout(): string {
    return this.stdoutChunks.join("");
  }

  /** Text added to what hooks wrote on git's stdout (a child git's pre-push hook's). */
  appendStdout(text: string): void {
    if (text) this.stdoutChunks.push(text);
  }

  /** Text added to the output, as git writes its own messages between the hooks' output. */
  append(text: string): void {
    if (text) this.chunks.push(text);
  }

  /**
   * A file of the git directory as git names it to hooks (`git_path`): relative to the
   * directory the hooks run in (`.git/index`, `.git/COMMIT_EDITMSG`), else absolute.
   * `absolute` names it by its host path where there is one, as git names a lock file
   * (lockfile.c resolves the path it locks: `index.lock` of `commit -a`).
   */
  async gitPath(name: string, absolute = false): Promise<string> {
    const layout = await this.host.layout();
    if (!layout) return `.git/${name}`;
    const filesPath = joinFilesPath(layout.gitDir, name);
    if (absolute) {
      const host = hostPathOf(layout.files, filesPath);
      if (host) return host;
    }
    const relative = relativeFilesPath(layout.cwd, filesPath);
    if (!relative.startsWith("../")) return relative;
    return hostPathOf(layout.files, filesPath) ?? filesPath;
  }

  /** A file of the git directory as the repository's FilesApi names it (no layout: none). */
  async gitFile(name: string): Promise<{ files: FilesApi; path: string } | undefined> {
    const layout = await this.host.layout();
    if (!layout) return undefined;
    return { files: await this.repositoryFiles(layout), path: joinFilesPath(layout.gitDir, name) };
  }

  /**
   * The repository's FilesApi for writes in its git directories, wrapped as the files
   * backend's own FilesApi is: under `core.sharedRepository` what is created there gets git's
   * modes (`adjust_shared_perm`), otherwise the object files git keeps read-only are 0444.
   */
  private async repositoryFiles(layout: HookLayout): Promise<FilesApi> {
    let shared = 0;
    try {
      shared = sharedRepositoryOf(this.host.configValue("core.sharedRepository"));
    } catch {
      shared = 0;
    }
    const common = await commonDirOf(layout.files, layout.gitDir);
    // unshared, git still creates loose objects and pack-family files 0444 (umask applied)
    if (!shared) return withReadOnlyObjectFiles(layout.files, joinFilesPath(common, "objects"));
    return withSharedPerm(layout.files, () => shared, common);
  }

  /**
   * A file of the repository's common directory (the main git directory of a linked
   * worktree: `objects/`, `packed-refs`) as the repository's FilesApi names it.
   */
  async commonGitFile(name: string): Promise<{ files: FilesApi; path: string } | undefined> {
    const layout = await this.host.layout();
    if (!layout) return undefined;
    return {
      files: await this.repositoryFiles(layout),
      path: joinFilesPath(await commonDirOf(layout.files, layout.gitDir), name),
    };
  }

  /**
   * A path of the repository's FilesApi as hooks are told it: its absolute host path where the
   * files have one (as git names `GIT_QUARANTINE_PATH`), else relative to the directory the
   * hooks run in; as given without a layout.
   */
  async hookPathOf(filesPath: string): Promise<string> {
    const layout = await this.host.layout();
    if (!layout) return filesPath;
    return hostPathOf(layout.files, filesPath) ?? relativeFilesPath(layout.cwd, filesPath);
  }

  /**
   * Runs a shell command git runs for a setting (trailer.c's `apply_command`: `use_shell`,
   * stdin closed, `local_repo_env` unset) in the directory git runs in, through the hook
   * runner: its exit code, stdout and stderr (not kept in {@link output}: the caller places
   * it). Undefined without a runner or a layout (the command is not run); a runner that
   * cannot start it answers as a failure (exit code 1).
   */
  async runShellCommand(
    name: string,
    command: string,
    args: string[] = [],
  ): Promise<{ exitCode: number; stdout: string; stderr: string } | undefined> {
    const outcome = await this.runShellCommandBytes(name, command, args);
    if (!outcome) return undefined;
    return {
      exitCode: outcome.exitCode,
      stdout: decoder.decode(outcome.stdout),
      stderr: decoder.decode(outcome.stderr),
    };
  }

  /**
   * {@link runShellCommand} with stdout and stderr as bytes (a program printing paths that
   * are not UTF-8: the fsmonitor hook).
   */
  async runShellCommandBytes(
    name: string,
    command: string,
    args: string[] = [],
  ): Promise<{ exitCode: number; stdout: Uint8Array; stderr: Uint8Array } | undefined> {
    const runner = this.runner;
    if (!runner) return undefined;
    const layout = await this.host.layout();
    if (!layout) return undefined;
    const { invocation } = this.invocationOf(
      layout,
      name,
      { kind: "configured", name, command },
      { args, keepStdout: true, prefix: false, unsetEnv: [...LOCAL_REPO_ENV] },
    );
    let outcome: HookOutcome | undefined;
    try {
      outcome = await runner.run(invocation);
    } catch {
      outcome = undefined;
    }
    if (!outcome) return { exitCode: 1, stdout: new Uint8Array(0), stderr: new Uint8Array(0) };
    return { exitCode: outcome.exitCode, stdout: outcome.stdout, stderr: outcome.stderr };
  }

  /**
   * A credential helper as credential.c's `run_credential_helper` starts it: `command` (the
   * helper and its operation, `git credential-store get`) through the shell (`use_shell`) in
   * the directory git runs in, `stdin` written to it, its stdout kept (read only for `get`),
   * its stderr git's. Undefined without a runner or a layout (no helper runs); an exit code of
   * 127 when the runner fails to start it.
   */
  async runCredentialHelper(
    command: string,
    stdin: string,
  ): Promise<{ exitCode: number; stdout: Uint8Array; stderr: Uint8Array } | undefined> {
    const runner = this.runner;
    if (!runner) return undefined;
    const layout = await this.host.layout();
    if (!layout) return undefined;
    const { invocation } = this.invocationOf(
      layout,
      "credential-helper",
      { kind: "configured", name: "credential-helper", command },
      { keepStdout: true, prefix: false, stdin },
    );
    let outcome: HookOutcome | undefined;
    try {
      outcome = await runner.run(invocation);
    } catch {
      outcome = undefined;
    }
    if (!outcome) return { exitCode: 127, stdout: new Uint8Array(0), stderr: new Uint8Array(0) };
    return { exitCode: outcome.exitCode, stdout: outcome.stdout, stderr: outcome.stderr };
  }

  /**
   * Runs a program git starts from an argv without a shell (run-command.c with `use_shell =
   * 0`, as `pipe_command` runs `gpg.ssh.defaultKeyCommand`): `argv[0]` as `execvp` runs it
   * (a word with a `/` is a path from the directory git runs in, any other is looked up in
   * `PATH`; no `~` or variable expansion), the arguments verbatim, stdin closed, git's own
   * variables with nothing removed. Its exit code and output; `startError` is the line git
   * prints when it cannot start the program (`error: cannot run <word>: <reason>` for a word
   * it looks up in `PATH`, `fatal: cannot exec '<path>': <reason>` for a path), the program
   * then counting as failed (exit code 127). Undefined without a runner or a layout.
   */
  async runArgv(
    name: string,
    argv: readonly string[],
  ): Promise<
    { exitCode: number; stdout: string; stderr: string; startError?: string } | undefined
  > {
    const runner = this.runner;
    if (!runner) return undefined;
    const layout = await this.host.layout();
    if (!layout) return undefined;
    const [program = "", ...args] = argv;
    const { invocation } = this.invocationOf(
      layout,
      name,
      { kind: "configured", name, command: program },
      { args, keepStdout: true },
    );
    delete invocation.command;
    invocation.argv = true;
    let outcome: HookOutcome | undefined;
    let failure: string | undefined;
    try {
      outcome = await runner.run(invocation);
    } catch (error) {
      failure = String((error as Error)?.message ?? error);
    }
    failure = outcome ? outcome.startFailure : (failure ?? "No such file or directory");
    if (failure !== undefined) {
      // run-command.c: a PATH lookup that fails is the parent's error(), an exec that fails
      // is the child's die (child_err_spew)
      // locate_in_PATH skips files that are not executable, so a word it cannot run is
      // always ENOENT there, where execvp may answer EACCES
      const startError = program.includes("/")
        ? `fatal: cannot exec '${program}': ${failure}`
        : `error: cannot run ${program}: No such file or directory`;
      return { exitCode: 127, stdout: "", stderr: "", startError };
    }
    return {
      exitCode: outcome?.exitCode ?? 127,
      stdout: decoder.decode(outcome?.stdout ?? new Uint8Array(0)),
      stderr: decoder.decode(outcome?.stderr ?? new Uint8Array(0)),
    };
  }

  /**
   * A program git runs through the shell with variables of its own (diff.c's
   * `run_external_diff`: `use_shell`, the worktree's top as its directory, its stdout git's):
   * its exit code and output as bytes; undefined without a runner or a layout, an exit code
   * of 127 when the runner fails to start it.
   */
  async runProgram(
    name: string,
    command: string,
    args: readonly string[],
    env: Record<string, string>,
  ): Promise<{ exitCode: number; stdout: Uint8Array; stderr: Uint8Array } | undefined> {
    const runner = this.runner;
    if (!runner) return undefined;
    const layout = await this.host.layout();
    if (!layout) return undefined;
    const { invocation } = this.invocationOf(
      layout,
      name,
      { kind: "configured", name, command },
      { args: [...args], keepStdout: true, env },
    );
    let outcome: HookOutcome | undefined;
    try {
      outcome = await runner.run(invocation);
    } catch {
      outcome = undefined;
    }
    if (!outcome) return { exitCode: 127, stdout: new Uint8Array(0), stderr: new Uint8Array(0) };
    return { exitCode: outcome.exitCode, stdout: outcome.stdout, stderr: outcome.stderr };
  }

  /**
   * A file a git option names as the repository's FilesApi reaches it: a relative path from
   * the directory git runs in (the worktree top). Undefined without a layout, or for a path
   * outside the FilesApi.
   */
  async fileAt(path: string): Promise<{ files: FilesApi; path: string } | undefined> {
    const layout = await this.host.layout();
    if (!layout) return undefined;
    if (path.startsWith("/")) {
      const filesPath = filesPathOfHost(layout.files, path);
      return filesPath === undefined ? undefined : { files: layout.files, path: filesPath };
    }
    const joined = joinFilesPath(layout.cwd, path);
    if (leavesFilesRoot(joined)) return undefined;
    return { files: layout.files, path: normalizeFilesPath(joined) };
  }

  /**
   * The bytes of a file a git option names (`git hook run --to-stdin=<path>`): a relative
   * path from the directory git runs in (the worktree top, the git directory when bare),
   * through the repository's FilesApi; an absolute one through it when it lies there, else
   * through the host. Undefined when it cannot be read.
   */
  async readFileAt(path: string): Promise<Uint8Array | undefined> {
    const layout = await this.host.layout();
    const environment = this.host.environment();
    // A relative path that climbs above the FilesApi's root names a host file outside it:
    // resolve it against the host path of the directory git runs in, never clamp it.
    let hostPath = path.startsWith("/") ? path : undefined;
    let filesPath: string | undefined;
    if (layout && !path.startsWith("/")) {
      const joined = joinFilesPath(layout.cwd, path);
      if (leavesFilesRoot(joined)) {
        const hostCwd = hostPathOf(layout.files, layout.cwd);
        if (!hostCwd) return undefined;
        hostPath = `/${normalizeFilesPath(`${hostCwd}/${path}`)}`;
        filesPath = filesPathOfHost(layout.files, hostPath);
      } else {
        filesPath = normalizeFilesPath(joined);
      }
    } else if (layout && hostPath) {
      filesPath = filesPathOfHost(layout.files, hostPath);
    }
    try {
      if (layout && filesPath !== undefined) {
        if ((await layout.files.stats(filesPath))?.kind !== "file") return undefined;
        const chunks: Uint8Array[] = [];
        for await (const chunk of layout.files.read(filesPath)) chunks.push(chunk);
        return chunks.length === 1 ? chunks[0] : concat(chunks);
      }
      if (hostPath && environment) return await environment.readFile(hostPath);
    } catch {
      return undefined;
    }
    return undefined;
  }

  /**
   * The git directory's absolute host path, where the repository's files have one: its real
   * path (symbolic links followed), as git names it after a `getcwd` (clone's GIT_DIR, the
   * receive side's `absolute_path` in the git directory), or with `{ real: false }` as the
   * host names it, as git's `absolute_path` of `.git` from the top keeps the logical `$PWD`
   * (lockfile.c's "Unable to create" message).
   */
  async hostGitDir(options: { real?: boolean } = {}): Promise<string | undefined> {
    const layout = await this.host.layout();
    const host = layout ? hostPathOf(layout.files, layout.gitDir) : undefined;
    if (!host || options.real === false) return host;
    return realHostPath(host, this.host.environment());
  }

  /**
   * The host directory git runs its child processes in (the worktree top, the git directory
   * when bare), where the repository's files have a host path: a signing program's cwd.
   */
  async hostWorkingDirectory(): Promise<string | undefined> {
    const layout = await this.host.layout();
    return layout ? hostPathOf(layout.files, layout.cwd) : undefined;
  }

  /**
   * The repository as git's remote helpers see it (transport-helper's `get_helper`): `GIT_DIR`
   * as `get_git_dir()` gives it after setup (`.git` from the worktree top, `.` when bare, a
   * gitfile's real target, else absolute) and the host directory git runs in; undefined when
   * the repository's files have no host path. Where setup.c leaves git in the directory it
   * started in (the host environment's `currentDirectory`), so does this: an explicit
   * `$GIT_DIR` without a worktree setting (`setup_explicit_git_dir`: the value as given, a
   * gitfile's real target) and a bare repository discovered from a subdirectory
   * (`setup_bare_git_dir`: its absolute physical path).
   */
  async helperRepository(): Promise<{ gitDir?: string; cwd?: string } | undefined> {
    const layout = await this.host.layout();
    const cwd = layout ? hostPathOf(layout.files, layout.cwd) : undefined;
    if (!layout || !cwd) return undefined;
    const environment = this.host.environment();
    const start = environment?.currentDirectory;
    if (start?.startsWith("/")) {
      const explicit = environment?.gitDir;
      if (
        explicit !== undefined &&
        environment?.workTree === undefined &&
        this.host.configValue("core.worktree") === undefined
      ) {
        const host = explicit.startsWith("/")
          ? explicit
          : `/${normalizeFilesPath(`${start}/${explicit}`)}`;
        const filesPath = filesPathOfHost(layout.files, host);
        const gitfile =
          filesPath !== undefined &&
          (await layout.files
            .stats(filesPath)
            .then((st) => st?.kind === "file")
            .catch(() => false));
        const target = gitfile ? await gitfileTarget(layout.files, filesPath) : undefined;
        const named = await realHostPath(target ?? host, environment);
        // only for the repository $GIT_DIR names: a submodule sharing the superproject's
        // environment, or a host whose process started elsewhere, keeps its own values
        if (await this.isOwnGitDir(layout, named)) {
          return { gitDir: target ? named : explicit, cwd: start };
        }
      }
      const gitDirHost = hostPathOf(layout.files, layout.gitDir);
      if (explicit === undefined && layout.bare && gitDirHost) {
        const real = await realHostPath(gitDirHost, environment);
        const here = await realHostPath(start, environment);
        if (here.startsWith(`${real}/`)) return { gitDir: real, cwd: here };
      }
    }
    let gitDir = layout.gitDirEnv;
    if (gitDir === undefined) {
      const relative = relativeFilesPath(layout.cwd, layout.gitDir);
      gitDir = relative.startsWith("../") ? hostPathOf(layout.files, layout.gitDir) : relative;
    }
    return { ...(gitDir !== undefined ? { gitDir } : {}), cwd };
  }

  /**
   * Whether the real host path `named` is this layout's git directory (its common directory,
   * or a linked worktree's own, as its gitfile names it).
   */
  private async isOwnGitDir(layout: HookLayout, named: string): Promise<boolean> {
    const environment = this.host.environment();
    const own = hostPathOf(layout.files, layout.gitDir);
    if (own !== undefined && (await realHostPath(own, environment)) === named) return true;
    return layout.gitDirEnv?.startsWith("/") === true && layout.gitDirEnv === named;
  }

  /** Whether `name` exists as an executable hook (git's `hook_exists`), giving no hint. */
  async exists(name: string): Promise<boolean> {
    if (!this.enabled) return false;
    return (await this.list(name, false)).length > 0;
  }

  /**
   * The hooks of `name` git runs, in order (hook.c `list_hooks`): the configured ones (git
   * 2.5x, see {@link configuredHooks}), then the hooks directory's script ({@link find}).
   */
  private async list(name: string, advise = true): Promise<HookToRun[]> {
    const out: HookToRun[] = [];
    if (this.compatibility !== "2.43") {
      const settings = this.host.hookSettings?.() ?? [];
      if (settings.length > 0) this.checkSettings(settings);
      for (const hook of configuredHooks(settings, name)) out.push({ kind: "configured", ...hook });
    }
    const found = await this.find(name, advise);
    if (found) out.push({ kind: "traditional", found });
    return out;
  }

  /**
   * Every hook of `name` git 2.5x's `list_hooks` keeps, in order (`git hook list`): the
   * configured ones, disabled ones included (see {@link configuredHookEntries}; none under
   * 2.43), then the hooks directory's script ({@link find}, its hint given). Throws git's
   * fatal error for a broken `hook.*` configuration.
   */
  async listAll(name: string): Promise<HookListEntry[]> {
    const out: HookListEntry[] = [];
    if (this.compatibility !== "2.43") {
      const settings = this.host.hookSettings?.() ?? [];
      if (settings.length > 0) this.checkSettings(settings);
      for (const entry of configuredHookEntries(settings, name)) {
        out.push({ kind: "configured", ...entry });
      }
    }
    const found = await this.find(name);
    if (found) out.push({ kind: "traditional", path: found.path });
    return out;
  }

  /** Whether the configured hooks' warnings were given (git gives them once per process). */
  private settingsChecked = false;

  /**
   * git 2.5x's checks of the configured hooks on a hook's lookup ({@link hookSettingsCheck}):
   * its warnings once, its fatal error thrown (on every lookup, as each git process dies).
   */
  private checkSettings(settings: readonly HookSetting[]): void {
    const { fatal, warnings } = hookSettingsCheck(settings);
    if (!this.settingsChecked) {
      this.settingsChecked = true;
      if (warnings.length > 0) this.append(`${warnings.join("\n")}\n`);
    }
    if (fatal) throw new GitApiError(fatal);
  }

  /**
   * The hook `name` (git's `find_hook`): undefined when absent or not executable; the latter
   * gives the `advice.ignoredHook` hint (once per name) unless `advise` is false.
   */
  async find(name: string, advise = true): Promise<FoundHook | undefined> {
    const layout = await this.host.layout();
    if (!layout) return undefined;
    const environment = this.host.environment();
    const configured = this.host.configValue("core.hooksPath");
    let found: FoundHook;
    if (configured !== undefined && configured !== "") {
      const expanded = expandUserPath(configured, environment) ?? configured;
      const named = `${expanded.replace(/\/+$/, "")}/${name}`;
      if (named.startsWith("/")) {
        const filesPath = filesPathOfHost(layout.files, named);
        found = { path: named, hostPath: named, ...(filesPath !== undefined ? { filesPath } : {}) };
      } else {
        const filesPath = normalizeFilesPath(joinFilesPath(layout.cwd, named));
        const hostPath = hostPathOf(layout.files, filesPath);
        found = { path: named, filesPath, ...(hostPath ? { hostPath } : {}) };
      }
    } else {
      const commonDir = await commonDirOf(layout.files, layout.gitDir);
      const filesPath = joinFilesPath(commonDir, `hooks/${name}`);
      const hostPath = hostPathOf(layout.files, filesPath);
      // git names it from its git directory, which it reaches relative to the worktree top
      // when inside it (".git/hooks/pre-commit"), else by its absolute path
      const inside =
        !layout.top || filesPath.startsWith(`${layout.top}/`) || layout.bare
          ? relativeFilesPath(layout.cwd, filesPath)
          : undefined;
      const path = inside && !inside.startsWith("../") ? inside : (hostPath ?? filesPath);
      found = { path, filesPath, ...(hostPath ? { hostPath } : {}) };
    }
    const access = await accessOf(layout.files, found.filesPath, found.hostPath, environment);
    if (access === "executable") return found;
    if (
      access === "not-executable" &&
      advise &&
      (parseGitBool(this.host.configValue("advice.ignoredHook")) ?? true) &&
      !this.advised.has(name)
    ) {
      this.advised.add(name);
      const set = this.compatibility === "2.43" ? "" : " set";
      this.append(
        `hint: The '${found.path}' hook was ignored because it's not set as executable.\n` +
          `hint: You can disable this warning with \`git config${set} advice.ignoredHook false\`.\n`,
      );
    }
    return undefined;
  }

  /**
   * Runs the hook `name` (git's `run_hooks_opt`): undefined when there is none (or no
   * runner), else its exit code and output. Its output is kept in {@link output}.
   */
  async run(name: string, options: HookCallOptions = {}): Promise<HookResult | undefined> {
    const runner = this.runner;
    if (!runner) return undefined;
    const hooks = await this.list(name);
    if (hooks.length === 0) return undefined;
    const layout = await this.host.layout();
    if (!layout) return undefined;
    // each in turn, their exit codes or'ed together (hook.c notify_hook_finished)
    let ran: HookResult | undefined;
    for (const hook of hooks) {
      const result = await this.runOne(runner, layout, name, hook, options);
      if (!result) continue;
      ran = ran
        ? {
            exitCode: ran.exitCode | result.exitCode,
            stdout: ran.stdout + result.stdout,
            stderr: ran.stderr + result.stderr,
          }
        : result;
    }
    return ran;
  }

  /**
   * Starts the hook `name` found as git's `find_hook` finds it (the hooks directory's script
   * alone: no configured hook, as receive-pack's proc-receive), its stdin and stdout piped to
   * the caller. Undefined when there is none (or no runner). Its stderr is kept in
   * {@link output} and handed to `onStderr` as it comes where the runner streams it (git's
   * `copy_to_sideband`), else once it exited; either way all of it before `wait()` resolves.
   *
   * A runner that cannot start a hook it talks to (no `HookRunner.start`) gets a process that
   * takes the whole stdin first (`interactive: false`): the hook runs once its stdin is closed.
   */
  async start(
    name: string,
    options: HookCallOptions & { onStderr?: (text: string) => Promise<void> | void } = {},
  ): Promise<StartedHook | undefined> {
    const runner = this.runner;
    if (!runner) return undefined;
    const found = await this.find(name);
    if (!found) return undefined;
    const layout = await this.host.layout();
    if (!layout) return undefined;
    const { invocation, hook } = this.invocationOf(
      layout,
      name,
      { kind: "traditional", found },
      {
        ...options,
        keepStdout: true,
      },
    );
    const finish = async (outcome: HookOutcome | undefined): Promise<number> => {
      const stderr = outcome ? decoder.decode(outcome.stderr) : "";
      this.append(stderr);
      if (stderr) await options.onStderr?.(stderr);
      return outcome?.exitCode ?? 0;
    };
    if (runner.start) {
      // its stderr relayed chunk by chunk, in order, every chunk before wait() resolves
      const streamed = new TextDecoder();
      let relayed: Promise<void> = Promise.resolve();
      const relay = (text: string) => {
        if (!text) return;
        this.append(text);
        relayed = relayed.then(() => options.onStderr?.(text)).catch(() => {});
      };
      let process: HookProcess | undefined;
      try {
        process = await runner.start(invocation, {
          onStderr: (chunk) => relay(streamed.decode(chunk, { stream: true })),
        });
      } catch (error) {
        const text = `error: cannot run ${hook.path}: ${String((error as Error)?.message ?? error)}\n`;
        this.append(text);
        await options.onStderr?.(text);
        return undefined;
      }
      if (!process) return undefined;
      const started = process;
      return {
        interactive: true,
        write: (data) => started.write(data),
        closeStdin: () => started.closeStdin(),
        stdout: started.stdout,
        closeStdout: () => started.closeStdout(),
        wait: async () => {
          const outcome = await started.wait();
          relay(streamed.decode());
          await relayed;
          return finish(outcome);
        },
        ...(started.kill ? { kill: () => started.kill?.() } : {}),
      };
    }
    // the whole stdin first, then one run
    const chunks: Uint8Array[] = [];
    let ran: Promise<HookOutcome | undefined> | undefined;
    const runOnce = () => {
      ran ??= runner.run({ ...invocation, stdin: concat(chunks) }).catch(() => undefined);
      return ran;
    };
    return {
      interactive: false,
      write: async (data) => {
        if (ran) throw new Error("the hook's stdin is closed");
        chunks.push(data.slice());
      },
      closeStdin: async () => {
        void runOnce();
      },
      stdout: {
        async *[Symbol.asyncIterator]() {
          const outcome = await runOnce();
          if (outcome?.stdout.length) yield outcome.stdout;
        },
      },
      closeStdout: () => {},
      wait: async () => finish(await runOnce()),
    };
  }

  /** The invocation of one hook of `name` (see {@link runOne}). */
  private invocationOf(
    layout: HookLayout,
    name: string,
    toRun: HookToRun,
    options: HookCallOptions,
  ): { invocation: HookInvocation; hook: FoundHook } {
    const cwd = options.dir !== undefined ? normalizeFilesPath(options.dir) : layout.cwd;
    const hostCwd = hostPathOf(layout.files, cwd);
    const hook: FoundHook = toRun.kind === "traditional" ? toRun.found : { path: toRun.command };
    // in another directory (git's opt.dir) the hook is named by its absolute path, else by
    // its path from that directory
    const path =
      toRun.kind === "configured" || options.dir === undefined || hook.path.startsWith("/")
        ? hook.path
        : (hook.hostPath ??
          relativeFilesPath(cwd, hook.filesPath ?? joinFilesPath(layout.cwd, hook.path)));
    const stdin =
      options.stdin === undefined
        ? undefined
        : typeof options.stdin === "string"
          ? encoder.encode(options.stdin)
          : options.stdin;
    const env: Record<string, string> = {
      ...(options.prefix === false ? {} : { GIT_PREFIX: "" }),
      ...(layout.gitDirEnv ? { GIT_DIR: layout.gitDirEnv } : {}),
      ...this.processEnv,
      ...(options.env ?? {}),
    };
    // the call's own unset variables, then the host's (local_repo_env) the call does not set
    const unsetEnv = [
      ...(options.unsetEnv ?? []),
      ...(this.host.unsetEnv ?? []).filter(
        (key) => options.env?.[key] === undefined && !options.unsetEnv?.includes(key),
      ),
    ];
    for (const key of unsetEnv) delete env[key];
    const invocation: HookInvocation = {
      name,
      path,
      ...(hook.hostPath ? { hostPath: hook.hostPath } : {}),
      args: options.args ?? [],
      ...(stdin ? { stdin } : {}),
      env,
      ...(unsetEnv.length > 0 ? { unsetEnv } : {}),
      cwd,
      ...(hostCwd ? { hostCwd } : {}),
      stdoutToStderr: !options.keepStdout,
      ...(toRun.kind === "configured" ? { command: toRun.command } : {}),
    };
    return { invocation, hook };
  }

  /** Runs one hook of `name` (see {@link run}). */
  private async runOne(
    runner: HookRunner,
    layout: HookLayout,
    name: string,
    toRun: HookToRun,
    options: HookCallOptions,
  ): Promise<HookResult | undefined> {
    const { invocation, hook } = this.invocationOf(layout, name, toRun, options);
    let outcome: HookOutcome | undefined;
    try {
      outcome = await runner.run(invocation);
    } catch (error) {
      // git's notify_start_failure: the hook counts as failed
      this.append(
        `error: cannot run ${hook.path}: ${String((error as Error)?.message ?? error)}\n`,
      );
      return { exitCode: 1, stdout: "", stderr: "" };
    }
    if (!outcome) return undefined;
    const result = {
      exitCode: outcome.exitCode,
      stdout: decoder.decode(outcome.stdout),
      stderr: decoder.decode(outcome.stderr),
    };
    this.append(result.stderr);
    if (result.stdout) this.stdoutChunks.push(result.stdout);
    return result;
  }
}

/** git's null object id of the length of `like` (sha1 when none is known). */
export function nullIdLike(like?: string): string {
  return "0".repeat(like?.length === 64 ? 64 : 40);
}

/**
 * The post-checkout hook (githooks(5)): the HEAD left and the one checked out (git's null id
 * for none) and `1` for a branch switch, `0` for a path checkout. Its exit code (0 when no
 * hook ran) becomes the command's exit status in git.
 */
export async function runPostCheckoutHook(
  hooks: HookSession,
  oldId: string | undefined,
  newId: string | undefined,
  branchSwitch: boolean,
  env?: Record<string, string>,
  /** The directory it runs in (a FilesApi path), in place of the worktree top */
  dir?: string,
  /** Whether git's setup exported `GIT_PREFIX` (not for clone) */
  prefix = true,
  /** Variables the hook runs without (`worktree add`: `GIT_DIR`, `GIT_WORK_TREE`) */
  unsetEnv?: string[],
): Promise<number> {
  if (!hooks.enabled) return 0;
  const like = oldId ?? newId;
  const result = await hooks.run("post-checkout", {
    args: [oldId ?? nullIdLike(like), newId ?? nullIdLike(like), branchSwitch ? "1" : "0"],
    ...(env ? { env } : {}),
    ...(dir !== undefined ? { dir } : {}),
    prefix,
    ...(unsetEnv ? { unsetEnv } : {}),
  });
  return result?.exitCode ?? 0;
}

/** What the sequencer's hooks write: `COMMIT_EDITMSG` and the rest of the git directory's state. */
export interface SequencerHookState {
  read(path: string): Promise<string | undefined>;
  write(path: string, content: string): Promise<void>;
}

/**
 * try_to_commit's prepare-commit-msg (sequencer.c `run_prepare_commit_msg_hook`): when the
 * hook exists, the message written to COMMIT_EDITMSG, the hook told `message`, and the file's
 * text taken back as the commit's message. A failing hook throws git's "'prepare-commit-msg'
 * hook failed". Without the hook, the message as it is.
 */
export async function sequencerPrepareMessage(
  hooks: HookSession,
  state: SequencerHookState,
  message: string,
): Promise<string> {
  if (!hooks.enabled || !(await hooks.exists("prepare-commit-msg"))) return message;
  await state.write("COMMIT_EDITMSG", message);
  const file = await hooks.gitPath("COMMIT_EDITMSG");
  const result = await hooks.run("prepare-commit-msg", {
    args: [file, "message"],
    env: { GIT_INDEX_FILE: await hooks.gitPath("index"), GIT_EDITOR: ":" },
  });
  if (result && result.exitCode !== 0) {
    throw new HookFailedError(
      "prepare-commit-msg",
      result.exitCode,
      "error: 'prepare-commit-msg' hook failed",
      hooks.output,
    );
  }
  return (await state.read("COMMIT_EDITMSG")) ?? message;
}

/** try_to_commit's post-commit hook (`run_commit_hook(0, index_file, ..., "post-commit")`). */
export async function sequencerPostCommit(hooks: HookSession): Promise<void> {
  if (!hooks.enabled) return;
  await hooks.run("post-commit", {
    env: { GIT_INDEX_FILE: await hooks.gitPath("index"), GIT_EDITOR: ":" },
  });
}

/**
 * git's reference-transaction hook (refs.c `run_transaction_hook`) for a ref store's
 * transactions: told `preparing` (2.5x), `prepared`, `committed` or `aborted` with an
 * `<old> <new> <ref>` line per update (git 2.43 lists a symbolic ref the update went
 * through, HEAD, ahead of the ref it names; 2.5x leaves it out); a refusal in `preparing`
 * or `prepared` aborts the transaction. Calls about a transaction only the other git
 * version makes (`context.only`) are left out.
 */
export function refTransactionHookOf(
  hooks: HookSession,
  /**
   * How the hook runs beyond its state and stdin (the receive side: GIT_DIR, no prefix), and
   * the repository's object format, whose null id stands for a missing side (64 zeros in a
   * SHA-256 repository, even for an update with no id at all: a deletion of a missing ref)
   */
  runOptions: Pick<HookCallOptions, "env" | "prefix"> & { objectFormat?: ObjectFormat } = {},
): RefTransactionHook {
  const { objectFormat, ...callOptions } = runOptions;
  return async (state, updates, context) => {
    const legacy = hooks.compatibility === "2.43";
    if (context?.only && context.only !== hooks.compatibility) return true;
    if (state === "preparing" && legacy) return true;
    const lineOf = (u: RefTransactionUpdate, name: string) => {
      const zero = objectFormat?.nullId ?? nullIdLike(u.new ?? u.old ?? undefined);
      const next = u.newTarget !== undefined ? `ref:${u.newTarget}` : (u.new ?? zero);
      return `${u.old ?? zero} ${next} ${name}\n`;
    };
    let lines: string[];
    if (state === "preparing" || context?.asAsked) {
      lines = updates.map((u) => lineOf(u, u.requested));
    } else if (legacy) {
      // git 2.43 lists its log-only updates too, as files_transaction_prepare grew the
      // transaction: each symbolic level and HEAD's log-only update appended after the
      // commands, one level per appended update (split_symref_update, split_head_update)
      lines = gitTransactionOrder(
        updates.map((u) => {
          const levels = transactionUpdateLevels(u);
          const headSplit = u.headSplit ?? (u.viaHead ? levels.length - 1 : undefined);
          return { levels, ...(headSplit !== undefined ? { headSplit } : {}) };
        }),
      ).map((e) => lineOf(updates[e.update] as RefTransactionUpdate, e.name));
    } else {
      lines = updates.map((u) => lineOf(u, u.name));
    }
    const result = await hooks.run("reference-transaction", {
      ...callOptions,
      args: [state],
      stdin: lines.join(""),
    });
    if (!result || result.exitCode === 0 || state === "committed" || state === "aborted") {
      return true;
    }
    // 2.43 dies with one message for every state
    return legacy ? "ref updates aborted by hook" : false;
  };
}

/** How a sequencer runs `git commit` (sequencer.c `run_git_commit`), for its hooks. */
export interface GitCommitHookRun {
  /** VERIFY_MSG: pre-commit and commit-msg run (else `git commit -n`) */
  verify: boolean;
  /** EDIT_MSG (`-e`): an editor runs, so the hooks get no `GIT_EDITOR=:` */
  editor: boolean;
  /** prepare-commit-msg's arguments after the message file (`message`, `commit HEAD`) */
  hookArgs: string[];
  /** Variables of the `git commit` run (`GIT_REFLOG_ACTION`) */
  env?: Record<string, string>;
}

/** The variables of the hooks of a `git commit` run (run_commit_hook). */
async function gitCommitHookEnv(
  hooks: HookSession,
  run: GitCommitHookRun,
  index = true,
): Promise<Record<string, string>> {
  return {
    ...(index ? { GIT_INDEX_FILE: await hooks.gitPath("index") } : {}),
    ...(run.editor ? {} : { GIT_EDITOR: ":" }),
    ...(run.env ?? {}),
  };
}

/**
 * The hooks of a `git commit` a sequencer runs, up to the commit (builtin/commit.c
 * `prepare_to_commit`): pre-commit (with VERIFY_MSG), `template` written to COMMIT_EDITMSG
 * for prepare-commit-msg, the editor over what it left (`edit`), then commit-msg (with
 * VERIFY_MSG). The file's text once they ran; a refusing hook throws {@link HookFailedError}.
 */
export async function gitCommitMessageHooks(
  hooks: HookSession,
  state: SequencerHookState,
  template: string,
  run: GitCommitHookRun,
  edit: (text: string) => string | Promise<string>,
): Promise<string> {
  const env = await gitCommitHookEnv(hooks, run);
  const refuse = async (name: string, args: string[] = []) => {
    const result = await hooks.run(name, { args, env });
    if (result && result.exitCode !== 0) {
      throw new HookFailedError(
        name,
        result.exitCode,
        `the ${name} hook refused the commit (exit code ${result.exitCode})`,
        hooks.output,
      );
    }
  };
  if (run.verify) await refuse("pre-commit");
  await state.write("COMMIT_EDITMSG", template);
  const file = await hooks.gitPath("COMMIT_EDITMSG");
  await refuse("prepare-commit-msg", [file, ...run.hookArgs]);
  const edited = await edit((await state.read("COMMIT_EDITMSG")) ?? template);
  await state.write("COMMIT_EDITMSG", edited);
  if (run.verify) await refuse("commit-msg", [file]);
  return (await state.read("COMMIT_EDITMSG")) ?? edited;
}

/**
 * The hooks of a `git commit` a sequencer runs, once HEAD has moved: post-commit, then for an
 * amend post-rewrite told `amend` with `<old> <new>` (commit_post_rewrite).
 */
export async function gitCommitAfterHooks(
  hooks: HookSession,
  run: GitCommitHookRun,
  amended?: { from: string; to: string },
): Promise<void> {
  if (!hooks.enabled) return;
  await hooks.run("post-commit", { env: await gitCommitHookEnv(hooks, run) });
  if (amended) {
    await hooks.run("post-rewrite", {
      args: ["amend"],
      stdin: `${amended.from} ${amended.to}\n`,
      env: await gitCommitHookEnv(hooks, run, false),
    });
  }
}

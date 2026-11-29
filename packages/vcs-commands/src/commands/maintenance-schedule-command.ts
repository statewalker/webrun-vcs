/**
 * `git maintenance register`, `unregister`, `start` and `stop` (builtin/gc.c's
 * `maintenance_register`, `maintenance_unregister`, `maintenance_start`, `maintenance_stop`).
 *
 * register and unregister are configuration edits: the repository's path (its worktree top,
 * the git directory when bare, real path) goes into, or out of, `maintenance.repo` of the
 * global configuration or `--config-file`, and register turns the repository's foreground
 * maintenance off (`maintenance.auto=false`) and gives it the `incremental` strategy unless
 * one is set. Every edit goes through {@link ConfigCommand}, so the files' bytes are git's.
 *
 * start and stop drive the operating system's scheduler, which is the host's
 * ({@link GitHostEnvironment.maintenanceScheduler}): start disables the runs of every other
 * scheduler the host has, enables those of the chosen one, then registers; stop disables
 * them on every scheduler and leaves the registration alone. Both hold
 * `<objects>/schedule.lock` while they do. Without a host scheduler git finds none: start
 * dies as git does, stop does nothing.
 *
 * @example
 * ```typescript
 * await git.maintenanceRegister().call();                       // { exitCode: 0, stderr: "" }
 * await git.maintenanceUnregister().setForce(true).call();
 * await git.maintenanceStart().setScheduler("crontab").call();  // needs a host scheduler
 * ```
 */

import { atomicFilesOver } from "@statewalker/vcs-utils/files";
import type {
  GitHostEnvironment,
  MaintenanceFrequency,
  MaintenanceScheduleRequest,
  MaintenanceSchedulerName,
} from "@statewalker/vcs-working-tree";
import { expandUserPath } from "@statewalker/vcs-working-tree";
import { GitApiError } from "../errors/index.js";
import { GitCommand } from "../git-command.js";
import { ConfigCommand } from "./config-command.js";
import { hookHostOf } from "./git-hooks.js";
import { hostEnvironmentOf } from "./git-ident.js";
import { objectsDirectoryDisplay } from "./object-store/objects-directory.js";
import { worktreeHostPath } from "./submodule-model.js";

/** How a maintenance subcommand ended, as git's process. */
export interface MaintenanceScheduleResult {
  /** git's exit status: 0, 128 for a death, 129 for a usage error, 255 for an `error()` return */
  exitCode: number;
  /** git's stderr */
  stderr: string;
}

const KEY = "maintenance.repo";
const FREQUENCIES: readonly MaintenanceFrequency[] = ["hourly", "daily", "weekly"];
/** builtin/gc.c's `scheduler_fn[]` order (after `SCHEDULER_AUTO`) */
const SCHEDULERS: readonly MaintenanceSchedulerName[] = [
  "crontab",
  "systemctl",
  "launchctl",
  "schtasks",
];

/** A death of git's: its stderr lines and exit status. */
class Death {
  constructor(
    readonly exitCode: number,
    readonly lines: string[],
  ) {}
}

/** The shared part: the repository's path, git's version, the config edits and deaths. */
abstract class MaintenanceScheduleBase extends GitCommand<MaintenanceScheduleResult> {
  protected stderrLines: string[] = [];

  protected get v243(): boolean {
    return this.hooks.compatibility === "2.43";
  }

  async call(): Promise<MaintenanceScheduleResult> {
    this.checkCallable();
    this.setCallable(false);
    let exitCode: number;
    try {
      exitCode = await this.run();
    } catch (error) {
      if (!(error instanceof Death)) throw error;
      this.stderrLines.push(...error.lines);
      exitCode = error.exitCode;
    }
    return { exitCode, stderr: this.stderrLines.map((l) => `${l}\n`).join("") };
  }

  protected abstract run(): Promise<number>;

  /** git's `get_maintpath`: the real path of the worktree top, the git directory when bare. */
  protected async maintPath(): Promise<string> {
    // a bare repository's working copy has no `worktree` (and refuses to be asked for one)
    const top =
      "worktree" in this.workingCopy && this.worktreeAccess
        ? await worktreeHostPath(this.workingCopy)
        : undefined;
    if (top !== undefined) return top;
    const layout = await hookHostOf(this.workingCopy).layout();
    const root = (layout?.files as { rootDirectory?: string } | undefined)?.rootDirectory;
    if (!layout || !root) {
      throw new GitApiError("git maintenance needs the repository's path on the host");
    }
    const rest = layout.gitDir.replace(/^\/+|\/+$/g, "");
    const path = `${root.replace(/\/+$/, "")}${rest ? `/${rest}` : ""}`;
    const environment = hostEnvironmentOf(this.workingCopy);
    return (await environment?.realPath?.(path).catch(() => undefined)) ?? path;
  }

  /** A config command over this working copy, aimed at `--config-file`, else at `scope`. */
  protected async config(
    file: string | undefined,
    scope: "local" | "global" | "all",
  ): Promise<ConfigCommand> {
    const command = new ConfigCommand(this.workingCopy).setCompatibility(
      this.v243 ? "2.43" : "2.56",
    );
    if (file !== undefined) return command.setFile(file);
    if (scope === "local") return command;
    if (scope === "all") return command;
    // 2.43's `git_global_config(&user, &xdg)` writes `~/.gitconfig` (or $GIT_CONFIG_GLOBAL)
    // even where only the XDG file exists; 2.5x's `git_global_config()` is ConfigCommand's
    if (!this.v243) return command.setScope("global");
    const environment = hostEnvironmentOf(this.workingCopy);
    const path = environment?.globalConfig ?? expandUserPath("~/.gitconfig", environment);
    if (path === undefined) throw new Death(128, ["fatal: $HOME not set"]);
    return command.setFile(path);
  }

  /**
   * `repo_config_get_string_multi` (or a config set of one file): the values, or undefined
   * when a key without a value makes git refuse the list (`error: missing value for ...`).
   */
  protected async repoValues(file: string | undefined): Promise<string[] | undefined> {
    const values = await (await this.config(file, "all")).get(KEY).callValues();
    if (values.some((v) => v === undefined)) {
      this.stderrLines.push(`error: missing value for '${KEY}'`);
      return undefined;
    }
    return values as string[];
  }

  /** `repo_config_set`: the repository's config set, or git's death. */
  protected async setLocal(key: string, value: string): Promise<void> {
    const outcome = await (await this.config(undefined, "local")).set(key, value).call();
    if (outcome.exitCode !== 0) {
      throw new Death(128, [
        ...lines(outcome.stderr),
        `fatal: could not set '${key}' to '${value}'`,
      ]);
    }
  }

  /** maintenance_register's body after its options: the local settings, then the path. */
  protected async register(file: string | undefined): Promise<void> {
    const path = await this.maintPath();
    await this.setLocal("maintenance.auto", "false");
    const strategy = await (await this.config(undefined, "all"))
      .get("maintenance.strategy")
      .callValues();
    if (strategy.length === 0) await this.setLocal("maintenance.strategy", "incremental");
    const values = await this.repoValues(undefined);
    if (values?.includes(path)) return;
    const outcome = await (await this.config(file, "global")).add(KEY, path).call();
    if (outcome.exitCode !== 0) {
      throw new Death(128, [
        ...lines(outcome.stderr),
        `fatal: unable to add '${KEY}' value of '${path}'`,
      ]);
    }
  }

  /**
   * update_background_schedule: under `<objects>/schedule.lock`, every available scheduler
   * but the one enabled told to disable (their failures ignored), then the chosen one to
   * enable. Returns git's result: 0, or -1 for a failure.
   */
  protected async updateSchedule(enable: MaintenanceSchedulerName | undefined): Promise<number> {
    const objects = await this.hooks.commonGitFile("objects");
    if (!objects) throw new GitApiError("git maintenance needs a files repository");
    const atomic = atomicFilesOver(objects.files, objects.path);
    if (!(await atomic.createExclusive("schedule.lock", new Uint8Array(0)))) {
      if (this.v243) {
        this.stderrLines.push("error: another process is scheduling background maintenance");
      } else {
        // absolute_path("<objects>/schedule"): the objects directory as git names it, from
        // where git runs (the worktree top, the git directory when bare)
        const display = await objectsDirectoryDisplay(this.hooks, this.workingCopy);
        const base = display.startsWith("/") ? display : `${await this.maintPath()}/${display}`;
        const lockPath = `${base}/schedule.lock`;
        this.stderrLines.push(
          `error: unable to create '${lockPath}': File exists.`,
          "",
          "Another scheduled git-maintenance(1) process seems to be running in this",
          "repository. Please make sure no other maintenance processes are running and",
          "then try again. If it still fails, a git-maintenance(1) process may have",
          "crashed in this repository earlier: remove the file manually to continue.",
        );
      }
      return -1;
    }
    try {
      const host = hostEnvironmentOf(this.workingCopy)?.maintenanceScheduler;
      if (!host) return enable === undefined ? 0 : -1;
      for (const scheduler of SCHEDULERS) {
        if (scheduler === enable) continue;
        if (!(await host.isAvailable(scheduler))) continue;
        // git ignores what disabling another scheduler returns, but prints its errors
        await this.askScheduler(this.request(scheduler, false));
      }
      if (enable === undefined) return 0;
      return (await this.askScheduler(this.request(enable, true))) ? 0 : -1;
    } finally {
      await atomic.remove("schedule.lock");
    }
  }

  private request(
    scheduler: MaintenanceSchedulerName,
    enable: boolean,
  ): MaintenanceScheduleRequest {
    const v243 = this.v243;
    return {
      scheduler,
      enable,
      frequencies: FREQUENCIES,
      command: (frequency) => [
        ...(v243 ? [] : ["-c", "credential.interactive=false", "-c", "core.askPass=true"]),
        "for-each-repo",
        ...(v243 ? [] : ["--keep-going"]),
        `--config=${KEY}`,
        "maintenance",
        "run",
        `--schedule=${frequency}`,
      ],
      minute: Math.floor(Math.random() * 60),
    };
  }

  /** One scheduler update: whether it succeeded, its `error:` lines printed. */
  private async askScheduler(request: MaintenanceScheduleRequest): Promise<boolean> {
    const host = hostEnvironmentOf(this.workingCopy)?.maintenanceScheduler;
    if (!host) return false;
    const outcome = await host.updateSchedule(request);
    if (outcome === undefined || outcome === true) return true;
    if (outcome === false) return false;
    this.stderrLines.push(...(outcome.errors ?? []));
    return outcome.ok;
  }
}

function lines(text: string): string[] {
  return text === "" ? [] : text.replace(/\n$/, "").split("\n");
}

/**
 * `git maintenance register [--config-file <path>]`: `maintenance.auto=false` and, when no
 * strategy is configured, `maintenance.strategy=incremental` in the repository's config,
 * then the repository's path added to `maintenance.repo` of the global configuration (or of
 * {@link setConfigFile}) unless the whole configuration already lists it.
 */
export class MaintenanceRegisterCommand extends MaintenanceScheduleBase {
  private configFile?: string;

  /**
   * `--config-file <path>`: the file the path is added to, an absolute host path or one
   * relative to the worktree top. The "already registered" check still reads the whole
   * configuration, as git's does.
   */
  setConfigFile(path: string | undefined): this {
    this.checkCallable();
    this.configFile = path;
    return this;
  }

  protected async run(): Promise<number> {
    await this.register(this.configFile);
    return 0;
  }
}

/**
 * `git maintenance unregister [--config-file <path>] [--force]`: the repository's path
 * removed from `maintenance.repo` of the global configuration (or of {@link setConfigFile},
 * the only file then read), the section dropped when it empties. Dies
 * `repository '<path>' is not registered` (128) when the configuration does not list it,
 * unless {@link setForce}.
 */
export class MaintenanceUnregisterCommand extends MaintenanceScheduleBase {
  private configFile?: string;
  private force = false;

  /** `--config-file <path>`: the only file read and written (absolute, or from the worktree top). */
  setConfigFile(path: string | undefined): this {
    this.checkCallable();
    this.configFile = path;
    return this;
  }

  /** `--force`: success even when the repository is not registered. */
  setForce(force: boolean): this {
    this.checkCallable();
    this.force = force;
    return this;
  }

  protected async run(): Promise<number> {
    const path = await this.maintPath();
    const values = await this.repoValues(this.configFile);
    if (values?.includes(path)) {
      const outcome = await (await this.config(this.configFile, "global"))
        .unset(KEY)
        .setValuePattern(path)
        .setFixedValue(true)
        .setAll(true)
        .call();
      // CONFIG_NOTHING_SET (5): listed by another file than the one edited, fatal even forced
      if (outcome.exitCode !== 0 && (!this.force || outcome.exitCode === 5)) {
        throw new Death(128, [
          ...lines(outcome.stderr),
          `fatal: unable to unset '${KEY}' value of '${path}'`,
        ]);
      }
    } else if (!this.force) {
      throw new Death(128, [`fatal: repository '${path}' is not registered`]);
    }
    return 0;
  }
}

/** `--scheduler` values git takes (`parse_scheduler`, case-insensitive). */
function parseScheduler(value: string): MaintenanceSchedulerName | "auto" | undefined {
  switch (value.toLowerCase()) {
    case "auto":
      return "auto";
    case "cron":
    case "crontab":
      return "crontab";
    case "systemd":
    case "systemd-timer":
      return "systemctl";
    case "launchctl":
      return "launchctl";
    case "schtasks":
      return "schtasks";
    default:
      return undefined;
  }
}

/**
 * `git maintenance start [--scheduler=<scheduler>]`: the host scheduler
 * ({@link GitHostEnvironment.maintenanceScheduler}) told to remove the runs of every other
 * scheduler it has and to schedule the hourly, daily and weekly runs on the chosen one, then
 * the repository registered ({@link MaintenanceRegisterCommand}). `auto` (the default) picks
 * by the host's `systemName` as git does by its build: launchctl on Darwin, schtasks on
 * Windows, systemd timers else crontab on Linux, crontab elsewhere.
 */
export class MaintenanceStartCommand extends MaintenanceScheduleBase {
  private scheduler = "auto";

  /** `--scheduler=<scheduler>`: auto, crontab (cron), systemd (systemd-timer), launchctl, schtasks. */
  setScheduler(scheduler: string): this {
    this.checkCallable();
    this.scheduler = scheduler;
    return this;
  }

  protected async run(): Promise<number> {
    const parsed = parseScheduler(this.scheduler);
    if (parsed === undefined) {
      throw new Death(129, [`error: unrecognized --scheduler argument '${this.scheduler}'`]);
    }
    const scheduler = await this.resolve(parsed);
    if (!(await this.available(scheduler))) {
      throw new Death(128, [`fatal: ${scheduler} scheduler is not available`]);
    }
    if ((await this.updateSchedule(scheduler)) !== 0) {
      throw new Death(128, ["fatal: failed to set up maintenance schedule"]);
    }
    await this.register(undefined);
    return 0;
  }

  private async available(scheduler: MaintenanceSchedulerName): Promise<boolean> {
    const host = hostEnvironmentOf(this.workingCopy)?.maintenanceScheduler;
    return host ? await host.isAvailable(scheduler) : false;
  }

  /** git's `resolve_scheduler`, by the host's system instead of git's build. */
  private async resolve(
    scheduler: MaintenanceSchedulerName | "auto",
  ): Promise<MaintenanceSchedulerName> {
    if (scheduler !== "auto") return scheduler;
    const system = (hostEnvironmentOf(this.workingCopy) as GitHostEnvironment | undefined)
      ?.systemName;
    if (system === "Darwin") return "launchctl";
    if (system !== undefined && /^windows/i.test(system)) return "schtasks";
    if (system === "Linux") {
      if (await this.available("systemctl")) return "systemctl";
      if (await this.available("crontab")) return "crontab";
      throw new Death(128, ["fatal: neither systemd timers nor crontab are available"]);
    }
    return "crontab";
  }
}

/**
 * `git maintenance stop`: the host scheduler told to remove the runs from every scheduler it
 * has. The repository stays registered, as git leaves it. Exit 0 even with no scheduler
 * (nothing to remove) or when a removal fails; 255 when another process holds the lock.
 */
export class MaintenanceStopCommand extends MaintenanceScheduleBase {
  protected async run(): Promise<number> {
    return (await this.updateSchedule(undefined)) === 0 ? 0 : 255;
  }
}

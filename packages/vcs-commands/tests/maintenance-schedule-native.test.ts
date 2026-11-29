/**
 * `git maintenance register`, `unregister`, `start` and `stop` against native git. Each
 * scenario builds the same repository in two twin directories with native git, each with its
 * own temporary global configuration (`GIT_CONFIG_GLOBAL`, never /dev/null) and home, then
 * runs every step in native git in one and in ours in the other, comparing after each step
 * the exit status, stderr and the bytes of the global, local and `--config-file` files (the
 * twin's directory written as `<dir>`). Native `start`/`stop` run with
 * `GIT_TEST_MAINT_SCHEDULER=crontab:<cmd>` (git's scheduler step through `<cmd>`); ours get
 * a host scheduler offering crontab alone, which fails where `<cmd>` is `false`.
 * Native git always gets a `GIT_TEST_MAINT_SCHEDULER` (`none:true` where a step offers no
 * scheduler), so no step ever reaches the machine's real crontab or systemd timers.
 * Scenarios come from t7900-maintenance, each named by its title. Run with the system git
 * (2.43) and a 2.5x first on `PATH`.
 */
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRepositoryFromEnvironment } from "@statewalker/vcs-store-files";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
  createNodeHookRunner,
} from "@statewalker/vcs-utils-node/files";
import type {
  MaintenanceScheduleRequest,
  MaintenanceScheduler,
  WorkingCopy,
} from "@statewalker/vcs-working-tree";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Git, type MaintenanceScheduleResult } from "../src/index.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { gitAtLeast } from "./native-git-working-copy.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

let root = "";
let v243 = true;

/** A twin's environment: its own global file and home; `extra` values may name `{dir}`. */
function envOf(dir: string, extra: Record<string, string | undefined> = {}) {
  const env: Record<string, string> = {
    ...nativeGitEnv(join(dir, "home")),
    GIT_CONFIG_GLOBAL: join(dir, "global"),
  };
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v.replaceAll("{dir}", dir);
  }
  return env;
}

type Sub = "register" | "unregister" | "start" | "stop";

/** A step: a maintenance subcommand with git's options, or native setup in both twins. */
interface Step {
  sub?: Sub;
  configFile?: string;
  force?: boolean;
  scheduler?: string;
  /** `GIT_TEST_MAINT_SCHEDULER`'s crontab command for start/stop (ours: fail on `false`) */
  crontab?: "true" | "false";
  /** native shell run in both twins (in the repository's directory) instead */
  sh?: string;
  /** a pre-existing `<objects>/schedule.lock` for this step */
  locked?: boolean;
}

interface Scenario {
  title: string;
  /** setup in the twin's directory, the repository at `cwd` */
  setup: string;
  cwd: string;
  bare?: boolean;
  env?: Record<string, string | undefined>;
  watch?: string[];
  steps: Step[];
  only25x?: boolean;
}

function sh(dir: string, script: string, env: Record<string, string>): void {
  const r = spawnSync("sh", ["-c", script], { cwd: dir, env, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`setup failed: ${script}\n${r.stderr}`);
}

function argvOf(step: Step): string[] {
  const args = ["maintenance", step.sub as string];
  if (step.configFile !== undefined) args.push("--config-file", step.configFile);
  if (step.force) args.push("--force");
  if (step.scheduler !== undefined) args.push(`--scheduler=${step.scheduler}`);
  return args;
}

function nativeStep(dir: string, scenario: Scenario, step: Step): MaintenanceScheduleResult {
  const env = envOf(dir, {
    ...scenario.env,
    // never the host's real scheduler: without a crontab mock, a list naming none of git's
    // (every scheduler unavailable, as for ours without a host scheduler)
    GIT_TEST_MAINT_SCHEDULER: step.crontab ? `crontab:${step.crontab}` : "none:true",
  });
  const r = spawnSync("git", argvOf(step), { cwd: join(dir, scenario.cwd), env, encoding: "utf8" });
  return { exitCode: r.status ?? -1, stderr: r.stderr };
}

/** Our host scheduler: crontab only, succeeding unless told `false` (git's `'crontab' died`). */
function schedulerOf(step: Step, calls: MaintenanceScheduleRequest[]): MaintenanceScheduler {
  return {
    isAvailable: (name) => step.crontab !== undefined && name === "crontab",
    updateSchedule(request) {
      calls.push(request);
      return step.crontab === "false" ? { ok: false, errors: ["error: 'crontab' died"] } : true;
    },
  };
}

async function oursStep(dir: string, scenario: Scenario, step: Step) {
  const env = envOf(dir, scenario.env);
  const calls: MaintenanceScheduleRequest[] = [];
  const environment = {
    ...createNodeGitHostEnvironment({
      env,
      hookRunner: createNodeHookRunner({ env, compatibility: v243 ? "2.43" : "2.56" }),
    }),
    maintenanceScheduler: schedulerOf(step, calls),
  };
  const { admin, setup } = await openRepositoryFromEnvironment({
    files: createNodeFilesApi({ rootDir: "/" }),
    cwd: realpathSync(join(dir, scenario.cwd)).slice(1),
    environment,
  });
  const git =
    setup.workTree === undefined
      ? Git.fromWorktreeAdmin(admin)
      : Git.fromWorkingCopy(admin as WorkingCopy);
  let result: MaintenanceScheduleResult;
  switch (step.sub) {
    case "register":
      result = await git.maintenanceRegister().setConfigFile(step.configFile).call();
      break;
    case "unregister":
      result = await git
        .maintenanceUnregister()
        .setConfigFile(step.configFile)
        .setForce(step.force ?? false)
        .call();
      break;
    case "start": {
      const start = git.maintenanceStart();
      if (step.scheduler !== undefined) start.setScheduler(step.scheduler);
      result = await start.call();
      break;
    }
    default:
      result = await git.maintenanceStop().call();
  }
  await git.close();
  return { result, calls };
}

/** The config files of a twin, its directory written as `<dir>` (absent as null). */
function snapshot(dir: string, scenario: Scenario): Record<string, string | null> {
  const real = realpathSync(dir);
  const local = scenario.bare ? `${scenario.cwd}/config` : "r/.git/config";
  const out: Record<string, string | null> = {};
  for (const name of ["global", local, ...(scenario.watch ?? [])]) {
    const path = join(dir, name);
    out[name] = existsSync(path) ? readFileSync(path, "latin1").replaceAll(real, "<dir>") : null;
  }
  return out;
}

const normalized = (dir: string, text: string) => text.replaceAll(realpathSync(dir), "<dir>");

async function runScenario(scenario: Scenario): Promise<void> {
  const caseDir = mkdtempSync(join(root, "case-"));
  const native = join(caseDir, "native");
  const ours = join(caseDir, "ours");
  for (const dir of [native, ours]) {
    mkdirSync(join(dir, "home"), { recursive: true });
    sh(dir, scenario.setup, envOf(dir, scenario.env));
  }
  for (const [i, step] of scenario.steps.entries()) {
    const label = `${scenario.title} step ${i}: ${step.sh ?? argvOf(step).join(" ")}`;
    if (step.sh !== undefined) {
      for (const dir of [native, ours]) {
        sh(join(dir, scenario.cwd), step.sh, envOf(dir, scenario.env));
      }
      continue;
    }
    const lock = (dir: string) =>
      join(dir, scenario.cwd, scenario.bare ? "" : ".git", "objects", "schedule.lock");
    if (step.locked) for (const dir of [native, ours]) writeFileSync(lock(dir), "");
    const theirs = nativeStep(native, scenario, step);
    const { result: mine, calls } = await oursStep(ours, scenario, step);
    expect({ exitCode: mine.exitCode, stderr: normalized(ours, mine.stderr) }, label).toEqual({
      exitCode: theirs.exitCode,
      stderr: normalized(native, theirs.stderr),
    });
    expect(snapshot(ours, scenario), label).toEqual(snapshot(native, scenario));
    expect(existsSync(lock(ours)), `${label}: lock`).toBe(existsSync(lock(native)));
    if (step.crontab !== undefined && theirs.exitCode !== 128 && theirs.exitCode !== 129) {
      // the scheduler was asked: enable for start, disable for stop
      expect(
        calls.map((c) => [c.scheduler, c.enable]),
        label,
      ).toEqual(step.locked ? [] : [["crontab", step.sub === "start"]]);
    }
  }
}

const REPO = "git init -q r";

const SCENARIOS: Scenario[] = [
  {
    title: 't7900-maintenance.sh: "register and unregister"',
    setup: REPO,
    cwd: "r",
    watch: ["r/other"],
    steps: [
      { sub: "unregister" },
      { sub: "unregister", force: true },
      { sh: "git config --global --add maintenance.repo /existing1" },
      { sh: "git config --global --add maintenance.repo /existing2" },
      { sub: "register" },
      { sub: "register" },
      { sub: "unregister" },
      { sh: "git config --file ./other --add maintenance.repo /existing1" },
      { sh: "git config --file ./other --add maintenance.repo /existing2" },
      { sub: "register", configFile: "./other" },
      { sub: "unregister", configFile: "./other" },
      { sub: "unregister" },
      { sub: "unregister", force: true },
      { sub: "unregister", configFile: "./other" },
      { sub: "unregister", configFile: "./other", force: true },
      { sh: "git config --global --unset-all maintenance.repo" },
      { sub: "register" },
      { sub: "unregister" },
    ],
  },
  {
    title: 't7900-maintenance.sh: "register preserves existing strategy"',
    setup: `${REPO} && git -C r config maintenance.strategy none`,
    cwd: "r",
    steps: [
      { sub: "register" },
      { sh: "git config --unset maintenance.strategy" },
      { sub: "register" },
    ],
  },
  {
    title: 't7900-maintenance.sh: "register with no value for maintenance.repo"',
    setup: `${REPO} && printf '[maintenance]\\n\\trepo\\n' >>r/.git/config`,
    cwd: "r",
    steps: [{ sub: "register" }],
  },
  {
    title: 't7900-maintenance.sh: "unregister with no value for maintenance.repo"',
    setup: `${REPO} && printf '[maintenance]\\n\\trepo\\n' >>r/.git/config`,
    cwd: "r",
    steps: [{ sub: "unregister" }, { sub: "unregister", force: true }],
  },
  {
    title: 't7900-maintenance.sh: "register and unregister bare repo"',
    setup: "git init -q --bare barerepo",
    cwd: "barerepo",
    bare: true,
    steps: [{ sub: "register" }, { sub: "unregister" }, { sub: "unregister" }],
  },
  {
    title: 't7900-maintenance.sh: "register and unregister with regex metacharacters"',
    setup: "git init -q 'a+b*c'",
    cwd: "a+b*c",
    bare: false,
    watch: ["a+b*c/.git/config"],
    steps: [{ sub: "register" }, { sub: "unregister" }, { sub: "unregister" }],
  },
  {
    title: "a linked worktree registers its own top",
    setup: `${REPO} && git -C r commit -q --allow-empty -m one && git -C r worktree add -q ../wt`,
    cwd: "wt",
    steps: [
      { sub: "register" },
      { sh: "cd ../r && git maintenance register" },
      { sub: "unregister" },
      { sub: "unregister" },
    ],
  },
  {
    title: "a path listed by the repository's config alone cannot be unset from the global file",
    setup: REPO,
    cwd: "r",
    steps: [
      { sub: "register" },
      { sh: 'git config maintenance.repo "$(pwd -P)"' },
      { sub: "unregister", force: true },
      { sub: "unregister" },
      { sub: "unregister", force: true },
    ],
  },
  {
    title: 't7900-maintenance.sh: "register uses XDG_CONFIG_HOME config if it exists"',
    setup: `${REPO} && mkdir -p xdg/git && : >xdg/git/config`,
    cwd: "r",
    env: {
      GIT_CONFIG_GLOBAL: undefined,
      HOME: "{dir}/must-not-exist",
      XDG_CONFIG_HOME: "{dir}/xdg",
    },
    watch: ["xdg/git/config", "must-not-exist/.gitconfig"],
    // 2.43 writes `~/.gitconfig` in a home that does not exist: "could not lock config file"
    steps: [{ sub: "register" }, { sub: "unregister" }],
  },
  {
    title: 't7900-maintenance.sh: "register does not need XDG_CONFIG_HOME config to exist"',
    setup: REPO,
    cwd: "r",
    env: { GIT_CONFIG_GLOBAL: undefined, XDG_CONFIG_HOME: "{dir}/xdg" },
    watch: ["xdg/git/config", "home/.gitconfig"],
    steps: [{ sub: "register" }, { sub: "unregister" }],
  },
  {
    title: 't7900-maintenance.sh: "start --scheduler=<scheduler>"',
    setup: REPO,
    cwd: "r",
    steps: [
      { sub: "start", scheduler: "foo", crontab: "true" },
      { sub: "start", scheduler: "systemd", crontab: "true" },
      { sub: "start", scheduler: "launchctl", crontab: "true" },
      { sub: "start" },
      { sub: "start", scheduler: "crontab" },
      { sub: "start", scheduler: "CRON", crontab: "true" },
    ],
  },
  {
    title: 't7900-maintenance.sh: "start from empty cron table"',
    setup: REPO,
    cwd: "r",
    steps: [
      { sub: "start", crontab: "true" },
      { sub: "start", crontab: "true" },
      { sub: "stop", crontab: "true" },
      { sub: "stop" },
      { sub: "unregister" },
    ],
  },
  {
    title: 't7900-maintenance.sh: "failed schedule prevents config change"',
    setup: "git init -q --bare failcase",
    cwd: "failcase",
    bare: true,
    steps: [
      { sub: "start", crontab: "false" },
      { sub: "stop", crontab: "false" },
    ],
  },
  {
    title: "start and stop refuse while another process holds the schedule lock",
    setup: REPO,
    cwd: "r",
    steps: [
      { sub: "stop", crontab: "true", locked: true },
      { sh: "rm .git/objects/schedule.lock" },
      { sub: "start", crontab: "true", locked: true },
      { sh: "rm .git/objects/schedule.lock" },
    ],
  },
];

describeGit("git maintenance register/unregister/start/stop vs native git", () => {
  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "maint-schedule-")));
    const version = spawnSync("git", ["--version"], { encoding: "utf8" }).stdout;
    v243 = !gitAtLeast(version, 2, 44);
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  for (const scenario of SCENARIOS) {
    const run = scenario.only25x ? (v243 ? it.skip : it) : it;
    run(scenario.title, () => runScenario(scenario), 60_000);
  }
});

describe("git maintenance start/stop and the host scheduler", () => {
  let dir = "";
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "maint-sched-host-")));
  });
  afterAll(() => removeTempDir(dir), CLEANUP_TIMEOUT);

  async function openRepo(
    name: string,
    scheduler: MaintenanceScheduler | undefined,
    compatibility: "2.43" | "2.56",
    systemName = "Linux",
  ) {
    const repo = join(dir, name);
    mkdirSync(join(repo, ".git", "objects"), { recursive: true });
    mkdirSync(join(repo, ".git", "refs", "heads"), { recursive: true });
    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(repo, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n");
    const env = {
      ...nativeGitEnv(join(dir, "home")),
      GIT_CONFIG_GLOBAL: join(dir, `${name}.global`),
    };
    const environment = {
      ...createNodeGitHostEnvironment({
        env,
        hookRunner: createNodeHookRunner({ env, compatibility }),
      }),
      systemName,
      ...(scheduler ? { maintenanceScheduler: scheduler } : {}),
    };
    const { admin } = await openRepositoryFromEnvironment({
      files: createNodeFilesApi({ rootDir: "/" }),
      cwd: repo.slice(1),
      environment,
    });
    return { git: Git.fromWorkingCopy(admin as WorkingCopy), repo, env };
  }

  /** A scheduler offering `names`, recording what it is asked. */
  function recording(names: string[]) {
    const calls: { scheduler: string; enable: boolean; commands: string[][]; minute: number }[] =
      [];
    const scheduler: MaintenanceScheduler = {
      isAvailable: (name) => names.includes(name),
      updateSchedule(request) {
        calls.push({
          scheduler: request.scheduler,
          enable: request.enable,
          commands: request.frequencies.map((f) => request.command(f)),
          minute: request.minute,
        });
      },
    };
    return { scheduler, calls };
  }

  it('t7900-maintenance.sh: "start and stop when several schedulers are available"', async () => {
    const { scheduler, calls } = recording(["systemctl", "launchctl", "schtasks"]);
    const { git } = await openRepo("several", scheduler, "2.56");
    expect(await git.maintenanceStart().setScheduler("systemd-timer").call()).toEqual({
      exitCode: 0,
      stderr: "",
    });
    const command = (f: string) => [
      "-c",
      "credential.interactive=false",
      "-c",
      "core.askPass=true",
      "for-each-repo",
      "--keep-going",
      "--config=maintenance.repo",
      "maintenance",
      "run",
      `--schedule=${f}`,
    ];
    // every other available scheduler is disabled first, in scheduler_fn's order
    expect(calls.map((c) => [c.scheduler, c.enable])).toEqual([
      ["launchctl", false],
      ["schtasks", false],
      ["systemctl", true],
    ]);
    expect(calls[2]?.commands).toEqual(["hourly", "daily", "weekly"].map(command));
    expect(calls[2]?.minute).toBeGreaterThanOrEqual(0);
    expect(calls[2]?.minute).toBeLessThan(60);

    calls.length = 0;
    const { git: again } = await openRepo("several", scheduler, "2.56");
    expect((await again.maintenanceStop().call()).exitCode).toBe(0);
    expect(calls.map((c) => [c.scheduler, c.enable])).toEqual([
      ["systemctl", false],
      ["launchctl", false],
      ["schtasks", false],
    ]);
  });

  it("2.43 schedules the command without --keep-going and the -c pairs", async () => {
    const { scheduler, calls } = recording(["crontab"]);
    const { git } = await openRepo("old", scheduler, "2.43");
    expect((await git.maintenanceStart().call()).exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.commands[1]).toEqual([
      "for-each-repo",
      "--config=maintenance.repo",
      "maintenance",
      "run",
      "--schedule=daily",
    ]);
  });

  it("auto picks the host system's scheduler", async () => {
    for (const [system, expected] of [
      ["Darwin", "launchctl"],
      ["Windows_NT", "schtasks"],
      ["Linux", "crontab"],
      ["FreeBSD", "crontab"],
    ] as const) {
      const { scheduler, calls } = recording([expected]);
      const { git } = await openRepo(`auto-${system}`, scheduler, "2.56", system);
      expect((await git.maintenanceStart().call()).exitCode, system).toBe(0);
      expect(calls.map((c) => c.scheduler)).toEqual([expected]);
    }
  });

  it("without a host scheduler start fails as git with none available; stop does nothing", async () => {
    const { git, env, repo } = await openRepo("none", undefined, "2.56");
    expect(await git.maintenanceStart().call()).toEqual({
      exitCode: 128,
      stderr: "fatal: neither systemd timers nor crontab are available\n",
    });
    const { git: other } = await openRepo("none", undefined, "2.56", "Darwin");
    expect(await other.maintenanceStart().call()).toEqual({
      exitCode: 128,
      stderr: "fatal: launchctl scheduler is not available\n",
    });
    const { git: third } = await openRepo("none", undefined, "2.56");
    expect(await third.maintenanceStart().setScheduler("crontab").call()).toEqual({
      exitCode: 128,
      stderr: "fatal: crontab scheduler is not available\n",
    });
    const { git: fourth } = await openRepo("none", undefined, "2.56");
    expect(await fourth.maintenanceStop().call()).toEqual({ exitCode: 0, stderr: "" });
    // nothing registered, nothing set
    expect(existsSync(env.GIT_CONFIG_GLOBAL)).toBe(false);
    expect(readFileSync(join(repo, ".git", "config"), "utf8")).not.toContain("maintenance");
    appendFileSync(join(repo, ".git", "config"), "");
  });

  it("a scheduler that throws fails the command with its error", async () => {
    const scheduler: MaintenanceScheduler = {
      isAvailable: () => true,
      updateSchedule() {
        throw new Error("boom");
      },
    };
    const { git } = await openRepo("throws", scheduler, "2.56");
    await expect(git.maintenanceStart().setScheduler("crontab").call()).rejects.toThrow("boom");
  });
});

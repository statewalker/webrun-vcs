/**
 * `ext::<command>` remotes against native git (builtin/remote-ext.c, t5802-connect-helper):
 * native git runs the command as its remote-ext helper does, ours hands the expanded argv to
 * a host callback (here: Node's `spawn`, its stdio served over a `MessagePort`) and speaks
 * the pack protocol over that port. Compared: the argv and variables each command got (a
 * recorder script), the refs and objects clones, pulls and pushes leave, the command's own
 * stderr and git's report, the refusals of `protocol.ext.allow`/`protocol.allow` with
 * `GIT_PROTOCOL_FROM_USER`, and git's lines for a bad placeholder or a command that cannot run.
 */

import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRepositoryFromEnvironment } from "@statewalker/vcs-store-files";
import { createDefaultTransports, type ExtCommand } from "@statewalker/vcs-transport";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
  createNodeHookRunner,
} from "@statewalker/vcs-utils-node/files";
import type { WorkingCopy } from "@statewalker/vcs-working-tree";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installPromisorFetcher } from "../src/commands/promisor-remote.js";
import {
  fetchOutputText,
  Git,
  type LsRemoteResult,
  pushOutputText,
  pushSucceeded,
} from "../src/index.js";
import { cloneStateOf, compatibility, ourClone } from "./clone-options-native-support.js";
import { openOurs } from "./merge-native-helpers.js";
import { childProcessPort } from "./native-connect-support.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { gitOut, gitRun, testEnv } from "./status-native-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

/** The repository t5802 works in (its trash directory) */
let src: string;
let root: string;
let counter = 0;
/** The test's `PATH`, with the trash directory first (t5802's fake-daemon) */
const path = () => `${src}:${process.env.PATH ?? "/usr/bin:/bin"}`;
/** Native git's (and our host's) environment: t5802's global config, `PATH` */
const nativeEnv = (extra: Record<string, string> = {}) => ({
  PATH: path(),
  GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
  ...extra,
});
const git = (cwd: string, ...args: string[]) => gitOut(root, cwd, args, nativeEnv());

let tick = 1112911993;
/** test_tick: every commit and tag a second after the last */
function ticked(cwd: string, ...args: string[]) {
  tick += 60;
  const date = `${tick} -0700`;
  return gitOut(root, cwd, args, nativeEnv({ GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }));
}

/** What our host's callback saw and printed. */
interface HostLog {
  /** Each command: `{ argv, env }` as JSON */
  calls: string[];
  /** The commands' stderr, in order */
  stderr: string[];
}

/**
 * The host's `extExec`: runs `argv` in `cwd` without a shell (as remote-ext's `execvp`), the
 * test environment plus the variables remote-ext sets, its stdin and stdout given back as a
 * `MessagePort`, its stderr collected (git's child writes to git's stderr).
 */
function extExec(cwd: string, log: HostLog) {
  return async ({ argv, env, cwd: given }: ExtCommand): Promise<MessagePort> => {
    log.calls.push(JSON.stringify({ argv, env }));
    const [program = "", ...args] = argv;
    // execvp of an empty name fails as of a missing program (Node refuses it outright)
    if (program === "") throw new Error("error: cannot run : No such file or directory");
    // the directory git runs its helper in, else the host's own (`cwd` stands for it)
    const child = spawn(program, args, {
      cwd: given ?? cwd,
      env: { ...testEnv(root, nativeEnv()), ...env },
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", (error: NodeJS.ErrnoException) =>
        reject(
          new Error(
            `error: cannot run ${program}: ${error.code === "ENOENT" ? "No such file or directory" : error.message}`,
          ),
        ),
      );
    });
    child.stderr.on("data", (chunk: Buffer) => log.stderr.push(chunk.toString("latin1")));
    return childProcessPort(child);
  };
}

const transportsFor = (cwd: string, log: HostLog) =>
  createDefaultTransports({ extExec: extExec(cwd, log) });

/** Our working copy at `<root>/<rel>` with `extra` in its environment. */
async function ours(rel: string, extra: Record<string, string> = {}): Promise<Git> {
  return openOurs(
    root,
    createNodeGitHostEnvironment({ env: testEnv(root, nativeEnv(extra)) }),
    undefined,
    rel,
  );
}

/** {@link ours}, its hook runner following the native git's version where versions differ. */
async function oursCompat(rel: string): Promise<Git> {
  return openOurs(
    root,
    createNodeGitHostEnvironment({
      env: testEnv(root, nativeEnv()),
      hookRunner: createNodeHookRunner({ compatibility }),
    }),
    undefined,
    rel,
  );
}

const refsOf = (dir: string) => git(dir, "for-each-ref", "refs/heads/", "refs/tags/");
const rel = (dir: string) => dir.slice(root.length + 1);

/** Lines of a native stderr the ext command wrote, and the rest (git's own). */
function splitStderr(stderr: string): { command: string[]; git: string[] } {
  const lines = stderr.split("\n").filter(Boolean);
  return {
    command: lines.filter((l) => l.startsWith("ext::")),
    git: lines.filter((l) => !l.startsWith("ext::")),
  };
}

/** git ls-remote's stdout for our result: HEAD first, each ref, a tag's peeled line after it. */
function lsRemoteText(result: LsRemoteResult): string {
  const lines = result.head ? [`${result.head}\tHEAD`] : [];
  for (const r of result.refs) {
    lines.push(`${r.objectId}\t${r.name}`);
    if (r.peeledObjectId) lines.push(`${r.peeledObjectId}\t${r.name}^{}`);
  }
  return lines.map((l) => `${l}\n`).join("");
}

/** Our failure as git prints it: message and exit status. */
async function failure(
  run: () => Promise<unknown>,
): Promise<{ message: string; exitCode?: number } | undefined> {
  try {
    await run();
    return undefined;
  } catch (error) {
    const e = error as Error & { exitCode?: number };
    return { message: e.message, exitCode: e.exitCode };
  }
}

describeGit("ext:: remotes, as native git (t5802-connect-helper)", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "ext-transport-native-"));
    src = join(root, "trash");
    mkdirSync(src);
    // t5802's `git config --global protocol.ext.allow user`
    writeFileSync(
      join(root, "gitconfig"),
      '[protocol "ext"]\n\tallow = user\n[init]\n\tdefaultBranch = main\n',
    );
    git(src, "init", "-q", "-b", "main");
    // t5802-connect-helper.sh: "setup"
    ticked(src, "commit", "-q", "--allow-empty", "-m", "initial");
    ticked(src, "commit", "-q", "--allow-empty", "-m", "second");
    ticked(src, "commit", "-q", "--allow-empty", "-m", "third");
    ticked(src, "tag", "-a", "-m", "tip three", "three");
    ticked(src, "commit", "-q", "--allow-empty", "-m", "fourth");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const nDst = () => join(src, "ndst");
  const oDst = () => join(src, "odst");
  /** t5802's `ext::sh -c $cmd` with an `echo` to stderr before upload-pack */
  const cmd = "echo% >&2% ext::sh% invoked% &&% %S% ..";

  it('t5802-connect-helper.sh: "clone"', async () => {
    const url = "ext::sh -c %S% .";
    const native = gitRun(root, src, ["clone", url, "ndst"], nativeEnv());
    expect(native.status, native.stderr).toBe(0);
    const log: HostLog = { calls: [], stderr: [] };
    await ourClone(root, oDst(), (c) => c.setURI(url).setTransports(transportsFor(src, log)), {
      extraEnv: nativeEnv(),
    });
    // git runs the command with the service in its argument, no shell, remote-ext's variables
    expect(log.calls).toEqual([
      JSON.stringify({
        argv: ["sh", "-c", "git-upload-pack ."],
        // the new repository's git directory, as clone's get_helper exports it
        env: {
          GIT_DIR: `${oDst()}/.git`,
          GIT_EXT_SERVICE: "git-upload-pack",
          GIT_EXT_SERVICE_NOPREFIX: "upload-pack",
        },
      }),
    ]);
    const nState = cloneStateOf(root, nDst());
    const oState = cloneStateOf(root, oDst());
    expect(oState.refs).toBe(nState.refs);
    expect(oState.objects).toEqual(nState.objects);
    expect(oState.config).toBe(nState.config);
    expect(oState.files).toEqual(nState.files);
    expect(refsOf(oDst())).toBe(refsOf(src));
    for (const dst of [nDst(), oDst()])
      git(dst, "config", "remote.origin.url", `ext::sh -c ${cmd}`);
  });

  /** A pull in both clones through `ext::sh -c $cmd`, compared as t5802 compares it. */
  async function pullBoth() {
    const native = gitRun(root, nDst(), ["pull"], nativeEnv());
    expect(native.status, native.stderr).toBe(0);
    const log: HostLog = { calls: [], stderr: [] };
    const g = await ours(rel(oDst()));
    const result = await g
      .pull()
      .setCompatibility(compatibility)
      .setTransports(transportsFor(oDst(), log))
      .call();
    const theirs = splitStderr(native.stderr);
    expect(log.stderr.join("").split("\n").filter(Boolean)).toEqual(theirs.command);
    expect(
      fetchOutputText(result.fetchResult ?? ({} as never), false)
        .split("\n")
        .filter(Boolean),
    ).toEqual(theirs.git);
    expect(refsOf(nDst())).toBe(refsOf(src));
    expect(refsOf(oDst())).toBe(refsOf(nDst()));
  }

  it('t5802-connect-helper.sh: "update following tag"', async () => {
    ticked(src, "commit", "-q", "--allow-empty", "-m", "fifth");
    ticked(src, "tag", "-a", "-m", "tip five", "five");
    await pullBoth();
  });

  it('t5802-connect-helper.sh: "update backfilled tag"', async () => {
    ticked(src, "commit", "-q", "--allow-empty", "-m", "sixth");
    ticked(src, "tag", "-a", "-m", "tip two", "two", "three^1");
    await pullBoth();
  });

  it('t5802-connect-helper.sh: "update backfilled tag without primary transfer"', async () => {
    ticked(src, "tag", "-a", "-m", "tip one ", "one", "two^1");
    await pullBoth();
  });

  it("push through ext:: (`%s`: git receive-pack)", async () => {
    const targets = { n: join(src, "remote-push-n.git"), o: join(src, "remote-push-o.git") };
    for (const t of Object.values(targets)) git(src, "init", "-q", "--bare", t);
    const native = gitRun(
      root,
      nDst(),
      ["push", `ext::git %s ${targets.n}`, "main", "refs/tags/five"],
      nativeEnv(),
    );
    const log: HostLog = { calls: [], stderr: [] };
    const g = await ours(rel(oDst()));
    const url = `ext::git %s ${targets.o}`;
    const result = await g
      .push()
      .setRemote(url)
      .setRefSpecs("main", "refs/tags/five")
      .setTransports(transportsFor(oDst(), log))
      .call();
    expect(pushSucceeded(result)).toBe(native.status === 0);
    expect(log.calls).toEqual([
      JSON.stringify({
        argv: ["git", "receive-pack", targets.o],
        // get_helper's GIT_DIR, relative to the worktree top the command runs in
        env: {
          GIT_DIR: ".git",
          GIT_EXT_SERVICE: "git-receive-pack",
          GIT_EXT_SERVICE_NOPREFIX: "receive-pack",
        },
      }),
    ]);
    expect(pushOutputText(result).replaceAll(targets.o, "<t>")).toBe(
      native.stderr.replaceAll(targets.n, "<t>"),
    );
    expect(git(targets.o, "for-each-ref")).toBe(git(targets.n, "for-each-ref"));
  });

  describe("a fake git-daemon behind %G and %V", () => {
    beforeAll(() => {
      // t5802-connect-helper.sh: "set up fake git-daemon"
      mkdirSync(join(src, "remote"));
      git(src, "init", "-q", "--bare", "remote/one.git");
      mkdirSync(join(src, "remote/host"));
      git(src, "init", "-q", "--bare", "remote/host/two.git");
      ticked(
        join(src, "remote/host/two.git"),
        "--work-tree=.",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "two",
      );
      const daemon = join(src, "fake-daemon");
      writeFileSync(
        daemon,
        `#!/bin/sh\nexec git daemon --inetd --informative-errors --export-all --base-path="${src}/remote" --interpolated-path="${src}/remote/%H%D" "${src}/remote"\n`,
      );
      chmodSync(daemon, 0o755);
    });

    for (const [title, url] of [
      ["ext command can connect to git daemon (no vhost)", "ext::fake-daemon %G/one.git"],
      ["ext command can connect to git daemon (vhost)", "ext::fake-daemon %G/two.git %Vhost"],
    ] as const) {
      it(`t5802-connect-helper.sh: "${title}"`, async () => {
        const k = counter++;
        const n = join(src, `dn${k}`);
        const o = join(src, `do${k}`);
        const native = gitRun(root, src, ["clone", url, n], nativeEnv());
        expect(native.status, native.stderr).toBe(0);
        const log: HostLog = { calls: [], stderr: [] };
        await ourClone(root, o, (c) => c.setURI(url).setTransports(transportsFor(src, log)), {
          extraEnv: nativeEnv(),
        });
        expect(log.calls).toEqual([
          JSON.stringify({
            argv: ["fake-daemon"],
            env: {
              GIT_DIR: `${o}/.git`,
              GIT_EXT_SERVICE: "git-upload-pack",
              GIT_EXT_SERVICE_NOPREFIX: "upload-pack",
            },
          }),
        ]);
        const nState = cloneStateOf(root, n);
        const oState = cloneStateOf(root, o);
        expect(oState.refs).toBe(nState.refs);
        expect(oState.objects).toEqual(nState.objects);
        expect(oState.head).toBe(nState.head);
      });
    }
  });

  describe("command lines expanded as remote-ext's strip_escapes", () => {
    let recorder: string;
    beforeAll(() => {
      // logs its argv (each argument bracketed), remote-ext's variables and, with a `%G`
      // request, the packet read first; then exits without answering
      recorder = join(src, "rec");
      writeFileSync(
        recorder,
        [
          "#!/bin/sh",
          '{ printf "[%s]" "$0" "$@"; echo; echo "$GIT_EXT_SERVICE $GIT_EXT_SERVICE_NOPREFIX"',
          '  if [ -n "$REC_STDIN" ]; then len=$(head -c 4); printf "%s" "$len"; head -c $((0x$len - 4)) | od -An -c; fi',
          '} >>"$REC_LOG"',
          "exit 1",
        ].join("\n"),
      );
      chmodSync(recorder, 0o755);
    });

    const lines: [string, Record<string, string>?][] = [
      ["rec %S %s"],
      ["rec a%%b% c %%s"],
      ["rec  a"],
      ["rec a "],
      ["rec a  b"],
      [" rec x"],
      ["rec %Gsome/repo.git y", { REC_STDIN: "1" }],
      ["rec %G/two.git %Vex% ample% %%", { REC_STDIN: "1" }],
      ["rec %Vonly x"],
      ["rec %G/a %G/b", { REC_STDIN: "1" }],
      ["rec %G", { REC_STDIN: "1" }],
      ["rec a\\ b 'c d' \"e\""],
    ];
    for (const [command, extra = {}] of lines) {
      for (const op of ["ls-remote", "push"] as const) {
        it(`${op} "ext::${command}"`, async () => {
          const k = counter++;
          const nLog = join(root, `rec-n${k}.log`);
          const oLog = join(root, `rec-o${k}.log`);
          const url = `ext::${command}`;
          const args = op === "ls-remote" ? ["ls-remote", url] : ["push", url, "main"];
          const native = gitRun(root, src, args, nativeEnv({ ...extra, REC_LOG: nLog }));
          const log: HostLog = { calls: [], stderr: [] };
          const env = { ...extra, REC_LOG: oLog };
          const g = await ours("trash", env);
          const transports = createDefaultTransports({
            extExec: (c) => extExec(src, log)({ ...c, env: { ...c.env, ...env } }),
          });
          const error = await failure(() =>
            op === "ls-remote"
              ? g.lsRemote().setRemote(url).setTransports(transports).call()
              : g.push().setRemote(url).setRefSpecs("main").setTransports(transports).call(),
          );
          const read = (p: string) => (existsSync(p) ? readFileSync(p, "latin1") : "");
          expect(read(oLog)).toBe(read(nLog));
          expect(native.status).toBe(128);
          expect(error?.message).toBe(native.stderr.trim());
          expect(error?.exitCode).toBe(native.status);
        });
      }
    }

    for (const command of ["rec %x", "rec %", "rec a%Gb", "rec x%V", "rec a%Vb"]) {
      it(`a bad placeholder: "ext::${command}"`, async () => {
        const url = `ext::${command}`;
        const native = gitRun(root, src, ["ls-remote", url], nativeEnv());
        const log: HostLog = { calls: [], stderr: [] };
        const g = await ours("trash");
        const error = await failure(() =>
          g.lsRemote().setRemote(url).setTransports(transportsFor(src, log)).call(),
        );
        expect(log.calls).toEqual([]);
        expect(error?.message).toBe(native.stderr.trim());
        expect(error?.exitCode).toBe(native.status);
      });
    }

    it("a command that cannot run", async () => {
      const url = "ext::no-such-program-here x";
      const native = gitRun(root, src, ["ls-remote", url], nativeEnv());
      const log: HostLog = { calls: [], stderr: [] };
      const g = await ours("trash");
      const error = await failure(() =>
        g.lsRemote().setRemote(url).setTransports(transportsFor(src, log)).call(),
      );
      expect(error?.message).toBe(native.stderr.trim());
      expect(error?.exitCode).toBe(native.status);
    });
  });

  describe("protocol.ext.allow, protocol.allow and GIT_PROTOCOL_FROM_USER", () => {
    const cases: { name: string; config: [string, string][]; env?: Record<string, string> }[] = [
      { name: "unset", config: [] },
      { name: "never", config: [["protocol.ext.allow", "never"]] },
      { name: "user", config: [["protocol.ext.allow", "user"]] },
      {
        name: "user, GIT_PROTOCOL_FROM_USER=0",
        config: [["protocol.ext.allow", "user"]],
        env: { GIT_PROTOCOL_FROM_USER: "0" },
      },
      {
        name: "user, GIT_PROTOCOL_FROM_USER=1",
        config: [["protocol.ext.allow", "user"]],
        env: { GIT_PROTOCOL_FROM_USER: "1" },
      },
      { name: "always", config: [["protocol.ext.allow", "always"]] },
      {
        name: "always, GIT_PROTOCOL_FROM_USER=0",
        config: [["protocol.ext.allow", "always"]],
        env: { GIT_PROTOCOL_FROM_USER: "0" },
      },
      { name: "protocol.allow=always", config: [["protocol.allow", "always"]] },
      {
        name: "protocol.allow=user, GIT_PROTOCOL_FROM_USER=0",
        config: [["protocol.allow", "user"]],
        env: { GIT_PROTOCOL_FROM_USER: "0" },
      },
      {
        name: "protocol.ext.allow=never over protocol.allow=always",
        config: [
          ["protocol.allow", "always"],
          ["protocol.ext.allow", "never"],
        ],
      },
      { name: "GIT_ALLOW_PROTOCOL=ext", config: [], env: { GIT_ALLOW_PROTOCOL: "ext" } },
    ];
    for (const c of cases) {
      it(`ls-remote: ${c.name}`, async () => {
        const k = counter++;
        const dir = join(root, `policy${k}`);
        git(root, "init", "-q", "-b", "main", dir);
        for (const [key, value] of c.config) git(dir, "config", key, value);
        const url = `ext::sh -c %S% ${src}`;
        // no global config: protocol.ext.allow is the repository's alone
        const env = { GIT_CONFIG_GLOBAL: "/dev/null", ...c.env };
        const native = gitRun(root, dir, ["ls-remote", url], nativeEnv(env));
        const log: HostLog = { calls: [], stderr: [] };
        const g = await ours(rel(dir), env);
        let ourOutput = "";
        const error = await failure(async () => {
          const result = await g
            .lsRemote()
            .setRemote(url)
            .setTransports(transportsFor(dir, log))
            .call();
          ourOutput = lsRemoteText(result);
        });
        if (native.status === 0) {
          expect(error).toBeUndefined();
          expect(ourOutput).toBe(native.stdout);
        } else {
          expect(log.calls).toEqual([]);
          expect(error?.message).toBe(native.stderr.trim());
          expect(error?.exitCode).toBe(native.status);
        }
      });
    }

    it("without a host exec callback, an allowed ext:: remote fails with git's helper line", async () => {
      const g = await ours("trash");
      const error = await failure(() =>
        g.lsRemote().setRemote("ext::sh -c %S% .").setTransports(createDefaultTransports()).call(),
      );
      expect(error?.message).toBe("fatal: unable to find remote helper for 'ext'");
      expect(error?.exitCode).toBe(128);
    });
  });

  /**
   * statewalker/webrun-vcs#642: transport-helper's get_helper starts remote-ext with
   * `GIT_DIR=<get_git_dir()>` in git's working directory (the worktree top after setup, where
   * `git clone` ran for a clone), so the command sees both: a recorder prints them.
   */
  describe("GIT_DIR and the directory the command runs in", () => {
    const RECORDER = `#!/bin/sh
echo "GIT_DIR=\${GIT_DIR-<unset>} PWD=$(pwd -P)" >>"$REC_ENV_LOG"
exec git "$@"
`;
    let other: string;
    beforeAll(() => {
      writeFileSync(join(src, "rec-env"), RECORDER);
      chmodSync(join(src, "rec-env"), 0o755);
      other = join(root, "other.git");
      git(root, "clone", "-q", "--bare", src, other);
    });

    /** A repository with a `sub` directory, for each side. */
    function repos(): { n: string; o: string } {
      const k = counter++;
      const dirs = { n: join(root, `env${k}-n`), o: join(root, `env${k}-o`) };
      for (const d of Object.values(dirs)) {
        git(root, "init", "-q", "-b", "main", d);
        mkdirSync(join(d, "sub"));
      }
      return dirs;
    }

    const read = (p: string) => (existsSync(p) ? readFileSync(p, "latin1") : "");
    /** A log line with each side's directory written as `<repo>` */
    const normalized = (text: string, dir: string) => text.replaceAll(dir, "<repo>");

    for (const where of ["top", "sub"] as const) {
      it(`ls-remote from the worktree's ${where === "top" ? "top" : "subdirectory"}`, async () => {
        const dirs = repos();
        const logs = {
          n: join(root, `env${counter}-n.log`),
          o: join(root, `env${counter++}-o.log`),
        };
        const url = `ext::rec-env %s ${other}`;
        const native = gitRun(
          root,
          where === "top" ? dirs.n : join(dirs.n, "sub"),
          ["ls-remote", url],
          nativeEnv({ REC_ENV_LOG: logs.n }),
        );
        expect(native.status, native.stderr).toBe(0);
        const g = await ours(rel(dirs.o), { REC_ENV_LOG: logs.o });
        const transports = createDefaultTransports({
          extExec: (c) =>
            extExec(join(dirs.o, "sub"), { calls: [], stderr: [] })({
              ...c,
              env: { ...c.env, REC_ENV_LOG: logs.o },
            }),
        });
        const result = await g.lsRemote().setRemote(url).setTransports(transports).call();
        expect(lsRemoteText(result)).toBe(native.stdout);
        expect(read(logs.n)).toBe(`GIT_DIR=.git PWD=${dirs.n}\n`);
        expect(normalized(read(logs.o), dirs.o)).toBe(normalized(read(logs.n), dirs.n));
      });
    }

    it("fetch from a subdirectory: a relative path in the command is the worktree top's", async () => {
      const dirs = repos();
      // ../other.git from the top names <root>/other.git; from sub/ it would name nothing
      for (const d of Object.values(dirs)) {
        git(d, "remote", "add", "origin", "ext::git %s ../other.git");
      }
      const native = gitRun(root, join(dirs.n, "sub"), ["fetch", "origin"], nativeEnv());
      expect(native.status, native.stderr).toBe(0);
      const g = await ours(rel(dirs.o));
      const result = await g
        .fetch()
        .setCompatibility(compatibility)
        .setRemote("origin")
        .setTransports(transportsFor(join(dirs.o, "sub"), { calls: [], stderr: [] }))
        .call();
      // remote-ext's stray "Bad command" from the tag backfill's second helper: a deliberate
      // divergence (CLAUDE.md, `ext::` remotes; statewalker/webrun-vcs#692)
      expect(fetchOutputText(result)).toBe(native.stderr.replaceAll("Bad command", ""));
      expect(git(dirs.o, "for-each-ref")).toBe(git(dirs.n, "for-each-ref"));
    });

    it("clone from outside a repository: the new git directory, where clone ran", async () => {
      const k = counter++;
      const dirs = { n: join(root, `envclone${k}-n`), o: join(root, `envclone${k}-o`) };
      const logs = { n: join(root, `envclone${k}-n.log`), o: join(root, `envclone${k}-o.log`) };
      const url = `ext::rec-env %s ${other}`;
      const native = gitRun(
        root,
        root,
        ["clone", "-q", url, dirs.n],
        nativeEnv({ REC_ENV_LOG: logs.n }),
      );
      expect(native.status, native.stderr).toBe(0);
      // the host runs commands in its own directory (where our clone "ran"): <root>
      const transports = createDefaultTransports({
        extExec: (c) =>
          extExec(root, { calls: [], stderr: [] })({
            ...c,
            env: { ...c.env, REC_ENV_LOG: logs.o },
          }),
      });
      await ourClone(root, dirs.o, (c) => c.setURI(url).setTransports(transports), {
        extraEnv: nativeEnv(),
      });
      expect(read(logs.n)).toBe(`GIT_DIR=${dirs.n}/.git PWD=${root}\n`);
      expect(read(logs.o).replaceAll(dirs.o, "<dst>")).toBe(
        read(logs.n).replaceAll(dirs.n, "<dst>"),
      );
      expect(cloneStateOf(root, dirs.o).refs).toBe(cloneStateOf(root, dirs.n).refs);
    });

    /**
     * statewalker/webrun-vcs#704: the setups git's setup.c leaves in other states. Each side
     * gets a base directory of its own (a bare repository, a repository with `sub/`, a linked
     * worktree of it, a `--separate-git-dir` one); logs are compared with the base written as
     * `<base>`.
     */
    describe("the setups git exports GIT_DIR from (setup.c)", () => {
      /** Two bases, `<k>-n` and `<k>-o`, each holding the repositories of the setups. */
      function bases(): { n: string; o: string } {
        const k = counter++;
        const dirs = { n: join(root, `setup${k}-n`), o: join(root, `setup${k}-o`) };
        for (const d of Object.values(dirs)) {
          mkdirSync(d);
          git(d, "init", "-q", "--bare", "b.git");
          git(d, "init", "-q", "-b", "main", "w");
          mkdirSync(join(d, "w", "sub"));
          ticked(join(d, "w"), "commit", "-q", "--allow-empty", "-m", "one");
          git(join(d, "w"), "worktree", "add", "-q", "../lw");
          git(d, "init", "-q", "-b", "main", `--separate-git-dir=${join(d, "sep.git")}`, "sw");
        }
        return dirs;
      }

      /**
       * Native `ls-remote` from `<base>/<at>` and ours, opened as git's setup opens it there
       * (`openRepositoryFromEnvironment`, the host's current directory that one), each command's
       * `GIT_DIR` and directory recorded; `env` holds `GIT_DIR` and the like.
       */
      async function twin(at: string, env: Record<string, string> = {}) {
        const dirs = bases();
        const logs = { n: `${dirs.n}.log`, o: `${dirs.o}.log` };
        const url = `ext::rec-env %s ${other}`;
        const native = gitRun(
          root,
          join(dirs.n, at),
          ["ls-remote", url],
          nativeEnv({ ...env, REC_ENV_LOG: logs.n }),
        );
        expect(native.status, native.stderr).toBe(0);
        const cwd = realpathSync(join(dirs.o, at));
        const environment = createNodeGitHostEnvironment({
          env: testEnv(root, nativeEnv(env)),
          currentDirectory: cwd,
        });
        const { admin, setup } = await openRepositoryFromEnvironment({
          files: createNodeFilesApi({ rootDir: "/" }),
          cwd: cwd.slice(1),
          environment,
        });
        const g =
          setup.workTree === undefined
            ? Git.fromWorktreeAdmin(admin)
            : Git.fromWorkingCopy(admin as WorkingCopy);
        // the host runs a command git gives no directory in its own: <root>
        const transports = createDefaultTransports({
          extExec: (c) =>
            extExec(root, { calls: [], stderr: [] })({
              ...c,
              env: { ...c.env, REC_ENV_LOG: logs.o },
            }),
        });
        const result = await g.lsRemote().setRemote(url).setTransports(transports).call();
        expect(lsRemoteText(result)).toBe(native.stdout);
        const real = { n: realpathSync(dirs.n), o: realpathSync(dirs.o) };
        expect(read(logs.o).replaceAll(real.o, "<base>")).toBe(
          read(logs.n).replaceAll(real.n, "<base>"),
        );
        return read(logs.n).replaceAll(real.n, "<base>");
      }

      it("a bare repository discovered from its top: GIT_DIR=., in the git directory", async () => {
        expect(await twin("b.git")).toBe("GIT_DIR=. PWD=<base>/b.git\n");
      });

      it("a bare repository discovered from a subdirectory: absolute, where git started", async () => {
        expect(await twin("b.git/refs")).toBe("GIT_DIR=<base>/b.git PWD=<base>/b.git/refs\n");
      });

      it("GIT_DIR without GIT_WORK_TREE: as given, where git started", async () => {
        expect(await twin("w/sub", { GIT_DIR: "../.git" })).toBe(
          "GIT_DIR=../.git PWD=<base>/w/sub\n",
        );
      });

      // review of #727: a host environment's $GIT_DIR (a submodule shares the superproject's,
      // a library host passes `env` beside another discovery directory) applies only to the
      // repository it names, resolved from where the process started; elsewhere the
      // repository's own values stay (native git clears local_repo_env for submodules)
      for (const [name, gitDirOf] of [
        ["another repository's absolute $GIT_DIR", (d: string) => join(d, "b.git")],
        ["a relative $GIT_DIR that names nothing from the process's directory", () => "../.git"],
      ] as const) {
        it(`${name}: the repository's own GIT_DIR and directory`, async () => {
          const dirs = bases();
          const log = `${dirs.o}.log`;
          const g = await ours(rel(join(dirs.o, "w")), { GIT_DIR: gitDirOf(dirs.o) });
          const transports = createDefaultTransports({
            extExec: (c) =>
              extExec(root, { calls: [], stderr: [] })({
                ...c,
                env: { ...c.env, REC_ENV_LOG: log },
              }),
          });
          await g.lsRemote().setRemote(`ext::rec-env %s ${other}`).setTransports(transports).call();
          expect(read(log)).toBe(`GIT_DIR=.git PWD=${realpathSync(join(dirs.o, "w"))}\n`);
        });
      }

      it("a linked worktree: its real git directory, in the worktree", async () => {
        expect(await twin("lw")).toBe("GIT_DIR=<base>/w/.git/worktrees/lw PWD=<base>/lw\n");
      });

      it("--separate-git-dir: the real git directory, in the worktree", async () => {
        expect(await twin("sw")).toBe("GIT_DIR=<base>/sep.git PWD=<base>/sw\n");
      });

      it("clone --bare: the new repository's real path, where clone ran", async () => {
        const k = counter++;
        const dirs = { n: join(root, `envbare${k}-n`), o: join(root, `envbare${k}-o`) };
        const logs = { n: `${dirs.n}.log`, o: `${dirs.o}.log` };
        const url = `ext::rec-env %s ${other}`;
        const native = gitRun(
          root,
          root,
          ["clone", "-q", "--bare", url, dirs.n],
          nativeEnv({ REC_ENV_LOG: logs.n }),
        );
        expect(native.status, native.stderr).toBe(0);
        const transports = createDefaultTransports({
          extExec: (c) =>
            extExec(root, { calls: [], stderr: [] })({
              ...c,
              env: { ...c.env, REC_ENV_LOG: logs.o },
            }),
        });
        await ourClone(root, dirs.o, (c) => c.setURI(url).setBare(true).setTransports(transports), {
          bare: true,
          extraEnv: nativeEnv(),
        });
        expect(read(logs.n)).toBe(`GIT_DIR=${dirs.n} PWD=${root}\n`);
        expect(read(logs.o).replaceAll(dirs.o, "<dst>")).toBe(
          read(logs.n).replaceAll(dirs.n, "<dst>"),
        );
        expect(cloneStateOf(root, dirs.o).refs).toBe(cloneStateOf(root, dirs.n).refs);
      });

      // promisor-remote.c fetch_objects: a child `git fetch` in git's directory (the worktree
      // top), GIT_DIR inherited, so a relative path in the command is the top's
      it("a lazy fetch from an ext:: promisor remote: GIT_DIR=.git, in the worktree top", async () => {
        const k = counter++;
        // a server with a blob to promise; ext:: sessions are v0: unadvertised wants allowed
        const server = join(root, `lazy${k}.git`);
        const work = join(root, `lazy${k}-work`);
        git(root, "init", "-q", "-b", "main", work);
        writeFileSync(join(work, "a.txt"), "a\n");
        git(work, "add", "a.txt");
        ticked(work, "commit", "-q", "-m", "a");
        git(root, "clone", "-q", "--bare", work, server);
        git(server, "config", "uploadpack.allowFilter", "true");
        git(server, "config", "uploadpack.allowAnySHA1InWant", "true");
        const dirs = { n: join(root, `envlazy${k}-n`), o: join(root, `envlazy${k}-o`) };
        const logs = { n: `${dirs.n}.log`, o: `${dirs.o}.log` };
        for (const d of Object.values(dirs)) {
          const run = gitRun(
            root,
            root,
            ["clone", "-q", "--no-checkout", "--filter=blob:none", `ext::git %s ${server}`, d],
            nativeEnv(),
          );
          expect(run.status, run.stderr).toBe(0);
          // ../lazy<k>.git from the top names the server; from sub/ it would name nothing
          git(d, "config", "remote.origin.url", `ext::rec-env %s ../lazy${k}.git`);
          mkdirSync(join(d, "sub"));
        }
        const native = gitRun(
          root,
          join(dirs.n, "sub"),
          ["checkout", "-q", "main"],
          nativeEnv({ REC_ENV_LOG: logs.n }),
        );
        expect(native.status, native.stderr).toBe(0);
        const g = await ours(rel(dirs.o));
        installPromisorFetcher(g.workingCopy, {
          transports: createDefaultTransports({
            extExec: (c) =>
              extExec(join(dirs.o, "sub"), { calls: [], stderr: [] })({
                ...c,
                env: { ...c.env, REC_ENV_LOG: logs.o },
              }),
          }),
        });
        await g.checkout().setName("main").call();
        expect(read(logs.n)).toBe(`GIT_DIR=.git PWD=${dirs.n}\n`);
        expect(read(logs.o).replaceAll(dirs.o, "<repo>")).toBe(
          read(logs.n).replaceAll(dirs.n, "<repo>"),
        );
        expect(git(dirs.o, "ls-files")).toBe(git(dirs.n, "ls-files"));
      });
    });
  });

  /**
   * statewalker/webrun-vcs#639: transport-helper's process_connect_service asks remote-ext
   * (no `option` capability) to set `servpath` when `--upload-pack`/`--receive-pack` or
   * `remote.<name>.uploadpack`/`receivepack` names a program other than the service: git warns
   * `setting remote service path not supported by protocol` and runs the service's name.
   */
  describe("a program for the service (--upload-pack, --receive-pack)", () => {
    const WARNING = "warning: setting remote service path not supported by protocol";
    const url = () => `ext::sh -c %S% ${src}`;

    for (const program of ["foo", undefined, "git-upload-pack"]) {
      it(`ls-remote${program ? ` --upload-pack=${program}` : ""}`, async () => {
        const native = gitRun(
          root,
          src,
          ["ls-remote", ...(program ? [`--upload-pack=${program}`] : []), url()],
          nativeEnv(),
        );
        expect(native.status, native.stderr).toBe(0);
        const g = await ours("trash");
        const command = g
          .lsRemote()
          .setRemote(url())
          .setTransports(transportsFor(src, { calls: [], stderr: [] }));
        if (program) command.setUploadPack(program);
        const result = await command.call();
        expect(lsRemoteText(result)).toBe(native.stdout);
        expect(result.warnings ?? []).toEqual(native.stderr.split("\n").filter(Boolean));
        expect(result.warnings ?? []).toEqual(program === "foo" ? [WARNING] : []);
      });
    }

    /** A fresh repository for each side, named `<prefix>-n`/`<prefix>-o`. */
    function pair(prefix: string): { n: string; o: string } {
      const k = counter++;
      const dirs = { n: join(root, `${prefix}${k}-n`), o: join(root, `${prefix}${k}-o`) };
      for (const d of Object.values(dirs)) git(root, "init", "-q", "-b", "main", d);
      return dirs;
    }

    for (const how of ["--upload-pack", "remote.<name>.uploadpack"] as const) {
      it(`fetch with ${how}`, async () => {
        const dirs = pair("fetch");
        for (const d of Object.values(dirs)) {
          git(d, "remote", "add", "origin", url());
          if (how !== "--upload-pack") git(d, "config", "remote.origin.uploadpack", "foo");
        }
        const native = gitRun(
          root,
          dirs.n,
          ["fetch", ...(how === "--upload-pack" ? ["--upload-pack=foo"] : []), "origin"],
          nativeEnv(),
        );
        expect(native.status, native.stderr).toBe(0);
        const g = await ours(rel(dirs.o));
        const command = g
          .fetch()
          .setCompatibility(compatibility)
          .setRemote("origin")
          .setTransports(transportsFor(dirs.o, { calls: [], stderr: [] }));
        if (how === "--upload-pack") command.setUploadPack("foo");
        const result = await command.call();
        // the tag backfill starts a second remote-ext helper that git disconnects before any
        // `connect`: remote-ext's "Bad command" on its stderr, with or without a program (a
        // helper ours never starts: a deliberate divergence, CLAUDE.md's `ext::` remotes,
        // statewalker/webrun-vcs#692); it has no newline of its own, so it may run into the
        // next line git writes ("Bad commandFrom ext::...")
        const theirs = native.stderr.replaceAll("Bad command", "").split("\n").filter(Boolean);
        // git's first line, before the ref lines
        expect(theirs[0]).toBe(WARNING);
        expect(result.messages[0]).toBe(WARNING);
        expect(result.messages.filter((l) => l === WARNING)).toHaveLength(1);
        const text = fetchOutputText(result).split("\n").filter(Boolean);
        expect(text.filter((l) => l !== WARNING)).toEqual(theirs.slice(1));
        expect(refsOf(dirs.o)).toBe(refsOf(dirs.n));
        expect(git(dirs.o, "for-each-ref", "refs/remotes/")).toBe(
          git(dirs.n, "for-each-ref", "refs/remotes/"),
        );
      });
    }

    it("clone --upload-pack=foo", async () => {
      const k = counter++;
      const dirs = { n: join(root, `clone${k}-n`), o: join(root, `clone${k}-o`) };
      const native = gitRun(root, root, ["clone", "--upload-pack=foo", url(), dirs.n], nativeEnv());
      expect(native.status, native.stderr).toBe(0);
      const result = await ourClone(
        root,
        dirs.o,
        (c) =>
          c
            .setURI(url())
            .setUploadPack("foo")
            .setTransports(transportsFor(root, { calls: [], stderr: [] })),
        { extraEnv: nativeEnv() },
      );
      // git's lines: "Cloning into ...", then the warning
      expect(native.stderr.split("\n").filter(Boolean)).toEqual([
        `Cloning into '${dirs.n}'...`,
        WARNING,
      ]);
      expect(result.messages ?? []).toEqual([`${WARNING}\n`]);
      expect(cloneStateOf(root, dirs.o).refs).toBe(cloneStateOf(root, dirs.n).refs);
    });

    it("push --receive-pack=foo", async () => {
      const targets = {
        n: join(root, `push${counter}-n.git`),
        o: join(root, `push${counter++}-o.git`),
      };
      for (const t of Object.values(targets)) git(root, "init", "-q", "--bare", t);
      const native = gitRun(
        root,
        src,
        ["push", "--receive-pack=foo", `ext::sh -c %S% ${targets.n}`, "main"],
        nativeEnv(),
      );
      expect(native.status, native.stderr).toBe(0);
      const g = await ours("trash");
      const result = await g
        .push()
        .setRemote(`ext::sh -c %S% ${targets.o}`)
        .setReceivePack("foo")
        .setRefSpecs("main")
        .setTransports(transportsFor(src, { calls: [], stderr: [] }))
        .call();
      expect(pushSucceeded(result)).toBe(true);
      expect(result.warnings).toEqual([WARNING]);
      expect(pushOutputText(result).replaceAll(targets.o, "<t>")).toBe(
        native.stderr.replaceAll(targets.n, "<t>"),
      );
      expect(git(targets.o, "for-each-ref")).toBe(git(targets.n, "for-each-ref"));
    });

    // git warns before remote-ext parses or runs the command, so its failures follow the warning
    for (const command of ["rec %Z", "no-such-program-here x"]) {
      it(`ls-remote --upload-pack=foo "ext::${command}": the warning, then the failure`, async () => {
        const remote = `ext::${command}`;
        const native = gitRun(root, src, ["ls-remote", "--upload-pack=foo", remote], nativeEnv());
        expect(native.stderr.split("\n")[0]).toBe(WARNING);
        const g = await ours("trash");
        const error = await failure(() =>
          g
            .lsRemote()
            .setRemote(remote)
            .setUploadPack("foo")
            .setTransports(transportsFor(src, { calls: [], stderr: [] }))
            .call(),
        );
        expect(error?.message).toBe(native.stderr.trim());
        expect(error?.exitCode).toBe(native.status);
      });
    }

    it("remote show with remote.<name>.uploadpack", async () => {
      const dirs = pair("show");
      for (const d of Object.values(dirs)) {
        git(d, "remote", "add", "o", url());
        git(d, "config", "remote.o.uploadpack", "foo");
      }
      const native = gitRun(root, dirs.n, ["remote", "show", "o"], nativeEnv());
      expect(native.status, native.stderr).toBe(0);
      const g = await ours(rel(dirs.o));
      const command = g
        .remoteShow()
        .setRemoteNames("o")
        .setTransports(transportsFor(dirs.o, { calls: [], stderr: [] }));
      const text = await command.callText();
      expect(text).toBe(native.stdout);
      expect(command.getMessages()).toEqual([WARNING]);
      expect(command.getMessages().join("\n")).toBe(native.stderr.trimEnd());
    });

    // builtin/remote.c set_head -> get_remote_ref_states -> transport_get with remote->uploadpack
    it("remote set-head -a with remote.<name>.uploadpack", async () => {
      const dirs = pair("sethead");
      for (const d of Object.values(dirs)) {
        git(d, "remote", "add", "origin", url());
        git(d, "config", "remote.origin.uploadpack", "foo");
        gitRun(root, d, ["fetch", "-q", "origin"], nativeEnv());
      }
      const native = gitRun(root, dirs.n, ["remote", "set-head", "origin", "-a"], nativeEnv());
      expect(native.status, native.stderr).toBe(0);
      // the hooks' compatibility picks set-head's report: 2.43's "origin/HEAD set to main"
      const g = await oursCompat(rel(dirs.o));
      const command = g
        .remoteSetHead()
        .setRemoteName("origin")
        .setAuto(true)
        .setTransports(transportsFor(dirs.o, { calls: [], stderr: [] }));
      expect(await command.call()).toBe("refs/remotes/origin/main");
      expect(
        command
          .getMessages()
          .map((l) => `${l}\n`)
          .join(""),
      ).toBe(native.stdout);
      expect(command.getWarnings()).toEqual([WARNING]);
      expect(command.getWarnings().join("\n")).toBe(native.stderr.trimEnd());
      expect(git(dirs.o, "symbolic-ref", "refs/remotes/origin/HEAD")).toBe(
        git(dirs.n, "symbolic-ref", "refs/remotes/origin/HEAD"),
      );
    });

    // builtin/remote.c show: per remote, get_remote_ref_states' remote_get (2.5x's legacy
    // warning) then its transport_get (the program's warning); 2.43 has no legacy warning
    it("remote show a b: two legacy remotes files, each with remote.<name>.uploadpack", async () => {
      const dirs = pair("legacy");
      for (const d of Object.values(dirs)) {
        mkdirSync(join(d, ".git", "remotes"));
        for (const name of ["a", "b"]) {
          writeFileSync(
            join(d, ".git", "remotes", name),
            `URL: ${url()}\nPull: refs/heads/main:refs/remotes/${name}/main\n`,
          );
          git(d, "config", `remote.${name}.uploadpack`, "foo");
        }
      }
      const native = gitRun(root, dirs.n, ["remote", "show", "a", "b"], nativeEnv());
      expect(native.status, native.stderr).toBe(0);
      const g = await oursCompat(rel(dirs.o));
      const command = g
        .remoteShow()
        .setRemoteNames("a", "b")
        .setTransports(transportsFor(dirs.o, { calls: [], stderr: [] }));
      expect(await command.callText()).toBe(native.stdout);
      expect(command.getMessages().join("\n")).toBe(native.stderr.trimEnd());
      const legacy = (name: string) =>
        command.getMessages().findIndex((m) => m.includes(`"remotes/${name}"`));
      const warnings = command.getMessages().flatMap((m, i) => (m === WARNING ? [i] : []));
      expect(warnings).toHaveLength(2);
      if (compatibility !== "2.43") {
        // legacy(a), warn(a), legacy(b), warn(b)
        expect([legacy("a"), warnings[0], legacy("b"), warnings[1]]).toEqual([0, 1, 2, 3]);
      }
    });
  });
});

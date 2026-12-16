import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type EnrouteBinaryOptions, privateTempDir, unpackEnroute } from "./binary.js";

const run = promisify(execFile);

export interface StartEnrouteOptions extends EnrouteBinaryOptions {
  /**
   * `dev` (default): `enroute dev`, one node with a generated configuration and no hooks.
   * `serve`: `enroute --config file:///… serve` with the same configuration as `dev` plus
   * `[ledger] allow_sha256 = true`, which `dev` cannot set; repositories are then made with
   * {@link EnrouteServer.createRepo}.
   */
  mode?: "dev" | "serve";
  /** How long to wait for the node to answer (default 90 s) */
  startTimeoutMs?: number;
}

export interface EnrouteServer {
  /** `http://127.0.0.1:<git port>` */
  gitUrl: string;
  /** `http://127.0.0.1:<api port>` */
  apiUrl: string;
  /** The repository URL for `key`: `<gitUrl>/<key>.git` */
  repoUrl(key: string): string;
  /** `enroute repo create <key> --object-format <format>` against this node's API */
  createRepo(key: string, objectFormat?: "sha1" | "sha256"): Promise<string>;
  /** What the node printed so far (stdout and stderr, the last 64 KiB) */
  log(): string;
  /** Stops the node and removes its directory */
  stop(): Promise<void>;
}

/** The environment Enroute runs in: no proxy for loopback and none of the caller's ENROUTE_*. */
function enrouteEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(https?_proxy|all_proxy|no_proxy|ENROUTE_)/i.test(k)) continue;
    env[k] = v;
  }
  return { ...env, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" };
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

/** A base N with N, N+1 and N+2 free on 127.0.0.1 (`enroute dev --port-base`). */
async function freePortBase(): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const base = 20_000 + Math.floor(Math.random() * 30_000);
    if ((await portFree(base)) && (await portFree(base + 1)) && (await portFree(base + 2)))
      return base;
  }
  throw new Error("no three consecutive free ports for Enroute");
}

function tcpAnswers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new Socket();
    socket.setTimeout(1000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.connect(port, "127.0.0.1");
  });
}

const toml = (value: string) => JSON.stringify(value.replaceAll("$", () => "$$"));

/**
 * The configuration `enroute dev` generates for a node in `dir` (ER: `src/cli/dev.rs`,
 * `config_toml`, v0.4.2), plus `[ledger] allow_sha256 = true`.
 */
export function serveConfig(dir: string, base: number): string {
  return (
    `[bucket]\nuri = ${toml(`file://${join(dir, "objects")}`)}\n` +
    `[node]\nrole = "both"\ndata_dir = ${toml(join(dir, "node"))}\n` +
    `internal_listen = "127.0.0.1:${base + 2}"\n` +
    `[listen]\napi = "127.0.0.1:${base + 1}"\ngit = "127.0.0.1:${base}"\n` +
    "[git]\nallow_private_remotes = true\n" +
    "[ledger]\nallow_sha256 = true\n"
  );
}

/**
 * Starts a pinned, verified Enroute node on free loopback ports, in a private temporary
 * directory, and waits until its git and API ports answer. Throws (with the node's output)
 * when it exits or does not answer in time.
 */
export async function startEnroute(opts: StartEnrouteOptions = {}): Promise<EnrouteServer> {
  const work = await privateTempDir(tmpdir(), "enroute-oracle-");
  let child: ChildProcess | undefined;
  let output = "";
  const append = (chunk: Buffer) => {
    output = (output + chunk.toString()).slice(-65_536);
  };
  try {
    const bin = await unpackEnroute(work, opts);
    const base = await freePortBase();
    const data = join(work, "data");
    let args: string[];
    if ((opts.mode ?? "dev") === "dev") {
      args = ["dev", "--dir", data, "--port-base", String(base)];
    } else {
      await mkdir(join(data, "objects"), { recursive: true });
      await mkdir(join(data, "node"), { recursive: true });
      const config = join(work, "enroute.toml");
      await writeFile(config, serveConfig(data, base));
      args = ["--config", `file://${config}`, "serve"];
    }
    const env = enrouteEnv();
    const started = spawn(bin, args, { cwd: work, env, stdio: ["ignore", "pipe", "pipe"] });
    child = started;
    started.stdout?.on("data", append);
    started.stderr?.on("data", append);
    let exited: string | undefined;
    started.once("exit", (code, signal) => {
      exited = `exited with ${signal ?? code}`;
    });
    started.once("error", (e) => {
      exited = `could not start: ${e.message}`;
    });

    const gitUrl = `http://127.0.0.1:${base}`;
    const apiUrl = `http://127.0.0.1:${base + 1}`;
    const deadline = Date.now() + (opts.startTimeoutMs ?? 90_000);
    for (;;) {
      if (exited) throw new Error(`enroute ${args[0]} ${exited}`);
      if ((await tcpAnswers(base)) && (await tcpAnswers(base + 1))) {
        try {
          // any HTTP answer: the git router is up
          await fetch(`${gitUrl}/probe.git/info/refs?service=git-upload-pack`);
          break;
        } catch {
          // not yet
        }
      }
      if (Date.now() > deadline) throw new Error(`enroute ${args[0]} did not answer in time`);
      await new Promise((r) => setTimeout(r, 250));
    }

    const stop = async () => {
      if (started.exitCode === null && started.signalCode === null) {
        const gone = new Promise((r) => started.once("exit", r));
        started.kill("SIGTERM");
        const timer = setTimeout(() => started.kill("SIGKILL"), 10_000);
        await gone;
        clearTimeout(timer);
      }
      await rm(work, { recursive: true, force: true });
    };
    return {
      gitUrl,
      apiUrl,
      repoUrl: (key) => `${gitUrl}/${key}.git`,
      async createRepo(key, objectFormat = "sha1") {
        const { stdout } = await run(
          bin,
          ["repo", "create", key, "--object-format", objectFormat, "--api", apiUrl],
          { cwd: work, env, timeout: 60_000 },
        );
        return stdout;
      },
      log: () => output,
      stop,
    };
  } catch (e) {
    child?.kill("SIGKILL");
    await rm(work, { recursive: true, force: true });
    throw new Error(`${(e as Error).message}\n--- enroute output ---\n${output}`, { cause: e });
  }
}

/**
 * A stand-in for Enroute: native `git http-backend` behind a loopback HTTP server, with the
 * same {@link EnrouteServer} shape. It is no oracle (the oracle is Enroute); it lets the test
 * code itself be run and debugged where Enroute cannot be executed
 * (`ENROUTE=1 ENROUTE_STAND_IN=http-backend`). Repositories are made on first use, as Enroute's
 * `create_on_push` does; the tests that check Enroute's own answers (its refusals, its CORS
 * answer) skip under it. The server runs in a process of its own (`stand-in-server.mjs`),
 * since the tests call native git synchronously.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EnrouteServer } from "../src/index.js";

export function standInEnabled(): boolean {
  return process.env.ENROUTE_STAND_IN === "http-backend";
}

/** Starts the stand-in; `createRepo` makes a bare repository in the format it names. */
export async function startStandIn(): Promise<EnrouteServer> {
  const root = mkdtempSync(join(tmpdir(), "enroute-stand-in-"));
  const child = spawn(process.execPath, [join(import.meta.dirname, "stand-in-server.mjs"), root], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const port = await new Promise<number>((resolve, reject) => {
    child.stdout.once("data", (chunk: Buffer) => resolve(Number.parseInt(chunk.toString(), 10)));
    child.once("exit", (code) => reject(new Error(`stand-in exited with ${code}`)));
  });
  const gitUrl = `http://127.0.0.1:${port}`;
  return {
    gitUrl,
    apiUrl: "",
    repoUrl: (key) => `${gitUrl}/${key}.git`,
    async createRepo(key, objectFormat = "sha1") {
      const dir = join(root, `${key}.git`);
      if (!existsSync(dir))
        execFileSync(
          "git",
          ["init", "-q", "--bare", "-b", "main", `--object-format=${objectFormat}`, dir],
          {
            env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
          },
        );
      return "";
    },
    log: () => "",
    async stop() {
      const gone = new Promise((r) => child.once("exit", r));
      child.kill();
      await gone;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

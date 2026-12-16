import { homedir } from "node:os";
import { join } from "node:path";

type Env = Record<string, string | undefined>;

/**
 * Whether the Enroute oracle tests run: `ENROUTE=1` (or `true`). Otherwise they are skipped.
 * When they run, an Enroute that cannot be obtained or started is a failure, never a skip.
 */
export function enrouteOracleEnabled(env: Env = process.env): boolean {
  const v = env.ENROUTE?.trim().toLowerCase();
  return v === "1" || v === "true";
}

/**
 * Where verified releases are kept: `ENROUTE_CACHE_DIR`, else
 * `$XDG_CACHE_HOME/webrun-vcs-enroute` or `~/.cache/webrun-vcs-enroute`. The directory must
 * belong to the current user and be writable by no one else (`ensureEnrouteBinary` refuses it
 * otherwise).
 */
export function enrouteCacheDir(env: Env = process.env, home: string = homedir()): string {
  const dir = env.ENROUTE_CACHE_DIR?.trim();
  if (dir) return dir;
  const xdg = env.XDG_CACHE_HOME?.trim();
  return join(xdg ? xdg : join(home, ".cache"), "webrun-vcs-enroute");
}

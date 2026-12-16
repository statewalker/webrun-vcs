import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { enrouteCacheDir } from "./env.js";
import { type EnrouteRelease, enrouteRelease, sumFor } from "./release.js";

const run = promisify(execFile);

/** The SHA-256 of a file, streamed. */
export async function fileSha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

const octal = (mode: number) => (mode & 0o777).toString(8).padStart(3, "0");

/**
 * Throws unless `path` is a real directory (not a symlink) owned by the current user and
 * writable by no one else: nobody else may swap a cached archive between its hash check and
 * its use. A no-op where there are no uids.
 */
export async function assertPrivateDir(path: string): Promise<void> {
  const uid = process.getuid?.();
  if (uid === undefined) return;
  const st = await lstat(path);
  if (!st.isDirectory())
    throw new Error(`Enroute cache ${path} is not a directory (a symlink or a file)`);
  if (st.uid !== uid)
    throw new Error(`Enroute cache ${path} belongs to uid ${st.uid}, not to this user (${uid})`);
  if (st.mode & 0o022)
    throw new Error(
      `Enroute cache ${path} is writable by group or others (mode ${octal(st.mode)})`,
    );
}

/** Downloads with curl: it follows the environment's proxy settings, which Node's fetch does not. */
async function download(url: string, dest: string, timeoutMs: number): Promise<void> {
  await run("curl", ["-sSfL", "--retry", "3", "--connect-timeout", "30", "-o", dest, url], {
    timeout: timeoutMs,
  });
}

export interface EnrouteBinaryOptions {
  /** The release to use (default: the pinned one for this platform) */
  release?: EnrouteRelease;
  /** Where verified archives are kept (default: {@link enrouteCacheDir}) */
  cacheDir?: string;
  /**
   * A local copy of the release archive to take instead of downloading it (default:
   * `ENROUTE_ARCHIVE`). It must still have the pinned SHA-256.
   */
  source?: string;
  /** Download time limit (default 5 minutes) */
  downloadTimeoutMs?: number;
}

/**
 * Checks the three hashes agree: the pin in `release.ts`, the release's `SHA256SUMS`
 * entry for the archive, and the archive's bytes. Throws with all three otherwise.
 */
export function checkArchive(release: EnrouteRelease, sums: string, archiveSha256: string): void {
  const listed = sumFor(sums, release.archive);
  if (listed !== release.sha256)
    throw new Error(
      `${release.archive}: SHA256SUMS lists ${listed ?? "nothing"}, the pin is ${release.sha256}`,
    );
  if (archiveSha256 !== release.sha256)
    throw new Error(`${release.archive}: SHA-256 ${archiveSha256}, expected ${release.sha256}`);
}

/**
 * A verified Enroute release archive and its `SHA256SUMS`, kept in the cache directory as
 * `<cacheDir>/<archive>` and `<cacheDir>/SHA256SUMS-<version>`. The directory must be private
 * to the current user ({@link assertPrivateDir}); a new one is made with mode 0700. Both files
 * are checked on every call ({@link checkArchive}); missing or altered ones are fetched again
 * into a private temporary directory and renamed into place only once they pass.
 */
export async function ensureEnrouteArchive(opts: EnrouteBinaryOptions = {}): Promise<string> {
  const release = opts.release ?? enrouteRelease();
  const dir = opts.cacheDir ?? enrouteCacheDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await assertPrivateDir(dir);
  const archive = join(dir, release.archive);
  const sumsFile = join(dir, `SHA256SUMS-${release.version}`);
  const valid = async () => {
    try {
      checkArchive(release, await readFile(sumsFile, "utf8"), await fileSha256(archive));
      return true;
    } catch {
      return false;
    }
  };
  if (await valid()) return archive;

  const staging = await mkdtemp(join(dir, ".fetch-"));
  const tmpArchive = join(staging, release.archive);
  const tmpSums = join(staging, "SHA256SUMS");
  const timeout = opts.downloadTimeoutMs ?? 300_000;
  try {
    await download(release.sumsUrl, tmpSums, timeout);
    const source = opts.source ?? process.env.ENROUTE_ARCHIVE;
    if (source) await copyFile(source, tmpArchive);
    else await download(release.url, tmpArchive, timeout);
    checkArchive(release, await readFile(tmpSums, "utf8"), await fileSha256(tmpArchive));
    await rename(tmpSums, sumsFile);
    await rename(tmpArchive, archive);
  } catch (e) {
    // another writer may have put valid files in place meanwhile
    if (!(await valid()))
      throw new Error(`cannot obtain Enroute ${release.version}: ${(e as Error).message}`, {
        cause: e,
      });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return archive;
}

/**
 * Unpacks the verified archive into `dest` (a new private directory) and returns the path of
 * the `enroute` binary in it. The archive is hashed again right before `tar` reads it, so the
 * bytes that run are the bytes that were checked.
 */
export async function unpackEnroute(
  dest: string,
  opts: EnrouteBinaryOptions = {},
): Promise<string> {
  const release = opts.release ?? enrouteRelease();
  const archive = await ensureEnrouteArchive({ ...opts, release });
  const copy = join(dest, release.archive);
  await copyFile(archive, copy);
  const got = await fileSha256(copy);
  if (got !== release.sha256)
    throw new Error(`${copy}: SHA-256 ${got}, expected ${release.sha256}`);
  await run("tar", ["-xzf", copy, "-C", dest]);
  await rm(copy, { force: true });
  const bin = join(dest, release.directory, "enroute");
  const st = await lstat(bin);
  if (!st.isFile()) throw new Error(`${bin} is not a regular file`);
  await chmod(bin, 0o700);
  return bin;
}

/** A private (0700) temporary directory under `parent`. */
export async function privateTempDir(parent: string, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(parent, prefix));
  await chmod(dir, 0o700);
  return dir;
}

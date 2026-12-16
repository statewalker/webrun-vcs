/**
 * The Enroute release the oracle runs: one pinned version, with the SHA-256 of each archive as
 * the release's `SHA256SUMS` lists it. An archive is used only when its hash matches both the
 * pin here and the `SHA256SUMS` downloaded beside it, so bumping the version means updating
 * the version and every hash here (and the cache key in `.github/workflows/enroute-oracle.yml`,
 * which hashes this file).
 */
export const ENROUTE_VERSION = "0.4.2";

/** `SHA256SUMS` of {@link ENROUTE_VERSION}, per Enroute target triple. */
const SHA256: Record<string, string> = {
  "x86_64-unknown-linux-gnu": "919d86afff745eabe61e109f63d8c685b3d9b0b8ef236eef35e640368f02afc4",
  "aarch64-unknown-linux-gnu": "adda21e272ea1faaf3a2d8aac258fd2ec1d1e8add655c138a395ff59dad4d5ad",
  "aarch64-apple-darwin": "4e941c2bd62f24a4a5b396757cd032000e0d0706942fac2215d07680bf36b505",
};

export interface EnrouteRelease {
  version: string;
  /** Enroute's target triple, e.g. `x86_64-unknown-linux-gnu` */
  target: string;
  /** The archive's file name, e.g. `enroute-0.4.2-x86_64-unknown-linux-gnu.tar.gz` */
  archive: string;
  /** The directory the archive unpacks to, holding the `enroute` binary */
  directory: string;
  url: string;
  /** The release's `SHA256SUMS` */
  sumsUrl: string;
  sha256: string;
}

/** Enroute's target for a Node `platform`/`arch` pair, or `undefined` when no release is pinned for it. */
export function enrouteTarget(platform: string, arch: string): string | undefined {
  const cpu = arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : undefined;
  if (!cpu) return undefined;
  const os =
    platform === "linux" ? "unknown-linux-gnu" : platform === "darwin" ? "apple-darwin" : "";
  const name = `${cpu}-${os}`;
  return name in SHA256 ? name : undefined;
}

/** The pinned release for a platform (default: this process's); throws where none is pinned. */
export function enrouteRelease(
  platform: string = process.platform,
  arch: string = process.arch,
): EnrouteRelease {
  const target = enrouteTarget(platform, arch);
  if (!target)
    throw new Error(
      `no Enroute ${ENROUTE_VERSION} release is pinned for ${platform}-${arch} ` +
        `(pinned: ${Object.keys(SHA256).join(", ")})`,
    );
  const directory = `enroute-${ENROUTE_VERSION}-${target}`;
  const base = `https://github.com/enroute-sh/enroute/releases/download/v${ENROUTE_VERSION}`;
  return {
    version: ENROUTE_VERSION,
    target,
    archive: `${directory}.tar.gz`,
    directory,
    url: `${base}/${directory}.tar.gz`,
    sumsUrl: `${base}/SHA256SUMS`,
    sha256: SHA256[target] as string,
  };
}

/**
 * The hash `SHA256SUMS` (the `sha256sum` format: `<hex>  <file>` per line) gives for
 * `fileName`, or `undefined` when it lists none.
 */
export function sumFor(sums: string, fileName: string): string | undefined {
  for (const line of sums.split("\n")) {
    const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim());
    if (m && m[2] === fileName) return m[1];
  }
  return undefined;
}

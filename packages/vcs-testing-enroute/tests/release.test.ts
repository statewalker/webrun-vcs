import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkArchive,
  ENROUTE_VERSION,
  enrouteCacheDir,
  enrouteOracleEnabled,
  enrouteRelease,
  enrouteTarget,
  fileSha256,
  recordOutcome,
  serveConfig,
  sumFor,
} from "../src/index.js";

/** The pin and its checks run everywhere; only starting Enroute needs ENROUTE=1. */
describe("Enroute release pin", () => {
  // the release's own SHA256SUMS for v0.4.2, as published
  const SUMS = [
    "4e941c2bd62f24a4a5b396757cd032000e0d0706942fac2215d07680bf36b505  enroute-0.4.2-aarch64-apple-darwin.tar.gz",
    "adda21e272ea1faaf3a2d8aac258fd2ec1d1e8add655c138a395ff59dad4d5ad  enroute-0.4.2-aarch64-unknown-linux-gnu.tar.gz",
    "919d86afff745eabe61e109f63d8c685b3d9b0b8ef236eef35e640368f02afc4  enroute-0.4.2-x86_64-unknown-linux-gnu.tar.gz",
    "",
  ].join("\n");

  it("pins 0.4.2 for the published targets, and none elsewhere", () => {
    expect(ENROUTE_VERSION).toBe("0.4.2");
    expect(enrouteTarget("linux", "x64")).toBe("x86_64-unknown-linux-gnu");
    expect(enrouteTarget("linux", "arm64")).toBe("aarch64-unknown-linux-gnu");
    expect(enrouteTarget("darwin", "arm64")).toBe("aarch64-apple-darwin");
    // no Intel macOS or Windows release
    expect(enrouteTarget("darwin", "x64")).toBeUndefined();
    expect(enrouteTarget("win32", "x64")).toBeUndefined();
    expect(() => enrouteRelease("win32", "x64")).toThrow(/no Enroute 0.4.2 release is pinned/);
    const r = enrouteRelease("linux", "x64");
    expect(r.url).toBe(
      "https://github.com/enroute-sh/enroute/releases/download/v0.4.2/enroute-0.4.2-x86_64-unknown-linux-gnu.tar.gz",
    );
    expect(r.sumsUrl).toBe(
      "https://github.com/enroute-sh/enroute/releases/download/v0.4.2/SHA256SUMS",
    );
  });

  it("every pin is what the release's SHA256SUMS lists", () => {
    for (const [platform, arch] of [
      ["linux", "x64"],
      ["linux", "arm64"],
      ["darwin", "arm64"],
    ] as const) {
      const r = enrouteRelease(platform, arch);
      expect(sumFor(SUMS, r.archive)).toBe(r.sha256);
      expect(() => checkArchive(r, SUMS, r.sha256)).not.toThrow();
    }
    expect(sumFor(SUMS, "enroute-0.4.2-x86_64-unknown-linux-gnu.tar")).toBeUndefined();
    expect(sumFor("919d  enroute.tar.gz", "enroute.tar.gz")).toBeUndefined();
  });

  it("an archive is refused unless the pin, SHA256SUMS and its bytes agree", () => {
    const r = enrouteRelease("linux", "x64");
    const other = "0".repeat(64);
    expect(() => checkArchive(r, SUMS, other)).toThrow(/SHA-256 0{64}, expected 919d/);
    expect(() => checkArchive(r, SUMS.replace(r.sha256, other), r.sha256)).toThrow(
      /SHA256SUMS lists 0{64}, the pin is 919d/,
    );
    expect(() => checkArchive(r, "", r.sha256)).toThrow(/SHA256SUMS lists nothing/);
  });

  it("hashes a file as sha256sum does", async () => {
    const dir = mkdtempSync(join(tmpdir(), "enroute-hash-"));
    try {
      writeFileSync(join(dir, "f"), "abc");
      expect(await fileSha256(join(dir, "f"))).toBe(
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs only with ENROUTE=1, and caches per user", () => {
    expect(enrouteOracleEnabled({})).toBe(false);
    expect(enrouteOracleEnabled({ ENROUTE: "1" })).toBe(true);
    expect(enrouteOracleEnabled({ ENROUTE: "true" })).toBe(true);
    expect(enrouteOracleEnabled({ ENROUTE: "0" })).toBe(false);
    expect(enrouteCacheDir({}, "/home/a")).toBe("/home/a/.cache/webrun-vcs-enroute");
    expect(enrouteCacheDir({ XDG_CACHE_HOME: "/x" }, "/home/a")).toBe("/x/webrun-vcs-enroute");
    expect(enrouteCacheDir({ ENROUTE_CACHE_DIR: "/c" }, "/home/a")).toBe("/c");
  });

  it("the serve configuration is dev's plus allow_sha256, on the given ports", () => {
    const text = serveConfig("/tmp/a $b", 9000);
    expect(text).toContain('uri = "file:///tmp/a $$b/objects"');
    expect(text).toContain('data_dir = "/tmp/a $$b/node"');
    expect(text).toContain('git = "127.0.0.1:9000"');
    expect(text).toContain('api = "127.0.0.1:9001"');
    expect(text).toContain('internal_listen = "127.0.0.1:9002"');
    expect(text).toContain('role = "both"');
    expect(text).toMatch(/\[ledger\]\nallow_sha256 = true\n$/);
  });

  it("records an outcome as a Markdown row, escaping cells", () => {
    const dir = mkdtempSync(join(tmpdir(), "enroute-out-"));
    try {
      const file = join(dir, "results.md");
      recordOutcome({ feature: "a|b", predicted: "Works", observed: "x\ny", held: false }, file);
      expect(readFileSync(file, "utf8")).toBe("| a\\|b | Works | x y | **no** |\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

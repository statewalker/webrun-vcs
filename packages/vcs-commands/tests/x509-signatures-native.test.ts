/**
 * `gpg.format=x509` against native git (statewalker/webrun-vcs#213): commits and tags signed
 * through gpgsm, checked by `verify-commit`, `verify-tag`, the `%G` placeholders,
 * `verify-tag --format` and for-each-ref's `%(signature)` atoms, ours through the Node signer
 * and verifier (`createNodeSigner`, `createNodeVerifier`) running the same gpgsm.
 *
 * A throwaway identity in this test's temporary directory, as git's `t/lib-gpg.sh` sets up
 * its GPGSM prerequisite: a self-signed certificate (made here with openssl rather than
 * shipped) imported from a PKCS #12 file into a temporary `GNUPGHOME`, trusted through
 * `trustlist.txt` with the `relax` flag. Native git signs the fixture; both twins read it, so
 * their output must be equal byte for byte. Ours signs too, and native git must verify what
 * ours wrote as it verifies its own (gpgsm signatures carry their time, so the bytes differ).
 * Skipped where gpgsm or openssl is missing.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createNodeGitHostEnvironment,
  createNodeSigner,
  createNodeVerifier,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Git } from "../src/index.js";
import { nativeIs25x } from "./hooks-native-support.js";
import { openOurs, put } from "./merge-native-helpers.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const has = (program: string, ...args: string[]) =>
  spawnSync(program, args, { stdio: "ignore" }).error === undefined;

const ready =
  nativeGitAvailable() &&
  process.platform === "linux" &&
  has("gpgsm", "--version") &&
  has("openssl", "version");
const describeGit = ready ? describe : describe.skip;

const EMAIL = "interop@example.com";

let root: string;
let repo: string;
const ids: Record<string, string> = {};

/** The test environment, gpgsm's home and extra `-c` settings as GIT_CONFIG_* */
function env(config: Record<string, string> = {}): Record<string, string> {
  const base: Record<string, string> = {
    ...nativeGitEnv(root),
    GIT_EDITOR: "true",
    GNUPGHOME: join(root, "gnupg"),
    TZ: "UTC",
  };
  let n = Number(base.GIT_CONFIG_COUNT ?? "0");
  for (const [key, value] of Object.entries(config)) {
    base[`GIT_CONFIG_KEY_${n}`] = key;
    base[`GIT_CONFIG_VALUE_${n}`] = value;
    n++;
  }
  base.GIT_CONFIG_COUNT = String(n);
  return base;
}

function git(cwd: string, args: string[], config: Record<string, string> = {}) {
  const r = spawnSync("git", args, { cwd, env: env(config), encoding: "utf8" });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function gitOk(cwd: string, args: string[], config: Record<string, string> = {}): string {
  return execFileSync("git", args, { cwd, env: env(config), encoding: "utf8", stdio: "pipe" });
}

function ours(dir: string, config: Record<string, string> = {}): Promise<Git> {
  const e = env(config);
  return openOurs(
    dir,
    createNodeGitHostEnvironment({
      env: e,
      signer: createNodeSigner({ env: e }),
      verifier: createNodeVerifier({ env: e, compatibility: nativeIs25x ? "2.56" : "2.43" }),
    }),
  );
}

/** `id`'s object with `from` replaced by `to`, written with hash-object. */
function forge(dir: string, type: "commit" | "tag", id: string, from: string, to: string): string {
  const raw = gitOk(dir, ["cat-file", type, id]).replace(from, to);
  return execFileSync("git", ["hash-object", "-w", "-t", type, "--stdin"], {
    cwd: dir,
    env: env(),
    input: raw,
    encoding: "utf8",
  }).trim();
}

describeGit("gpg.format=x509 against native git", { timeout: 120_000 }, () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "x509-"));
    const home = join(root, "gnupg");
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(join(home, "gpg-agent.conf"), "allow-loopback-pinentry\n");
    // lib-gpg.sh's GPGSM setup, with a certificate of our own
    const key = join(root, "key.pem");
    const cert = join(root, "cert.pem");
    const p12 = join(root, "cert.p12");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        key,
        "-out",
        cert,
        "-days",
        "36500",
        "-subj",
        `/CN=C O Mitter/O=Example/emailAddress=${EMAIL}`,
        "-addext",
        "keyUsage=digitalSignature,nonRepudiation",
      ],
      { stdio: "pipe" },
    );
    execFileSync(
      "openssl",
      ["pkcs12", "-export", "-inkey", key, "-in", cert, "-out", p12, "-passout", "pass:"],
      { stdio: "pipe" },
    );
    execFileSync(
      "gpgsm",
      ["--batch", "--pinentry-mode", "loopback", "--passphrase-fd", "0", "--import", p12],
      { env: env(), input: "", stdio: ["pipe", "pipe", "pipe"] },
    );
    const colons = execFileSync("gpgsm", ["--with-colons", "-K"], {
      env: env(),
      encoding: "utf8",
    });
    const fpr = /^fpr:+([0-9A-F]+):/m.exec(colons)?.[1];
    if (!fpr) throw new Error(`no gpgsm fingerprint in ${colons}`);
    writeFileSync(join(home, "trustlist.txt"), `${fpr} S relax\n`);

    repo = join(root, "repo");
    mkdirSync(repo);
    gitOk(repo, ["init", "-q", "-b", "main"]);
    gitOk(repo, ["config", "gpg.format", "x509"]);
    gitOk(repo, ["config", "user.signingKey", EMAIL]);
    let n = 0;
    const commit = (name: string, args: string[] = []) => {
      put(repo, `f${n++}.txt`, `${name}\n`);
      gitOk(repo, ["add", "-A"]);
      gitOk(repo, ["commit", "-q", "-m", name, ...args]);
      ids[name] = gitOk(repo, ["rev-parse", "HEAD"]).trim();
    };
    commit("base");
    commit("good", ["-S"]);
    commit("unsigned");
    ids.forged = forge(repo, "commit", ids.good as string, "\ngood\n", "\nforged\n");
    gitOk(repo, ["tag", "-s", "-m", "x509 tag", "t-good", ids.good as string]);
    gitOk(repo, ["tag", "-a", "-m", "unsigned tag", "t-unsigned", ids.good as string]);
    const forgedTag = forge(
      repo,
      "tag",
      gitOk(repo, ["rev-parse", "t-good"]).trim(),
      "x509 tag",
      "evil tag",
    );
    gitOk(repo, ["tag", "t-forged", forgedTag]);
    for (const tag of ["t-good", "t-unsigned", "t-forged"]) {
      ids[tag] = gitOk(repo, ["rev-parse", tag]).trim();
    }
  }, 120_000);

  afterAll(async () => {
    spawnSync("gpgconf", ["--kill", "all"], { env: env() });
    await removeTempDir(root);
  }, CLEANUP_TIMEOUT);

  async function compareVerify(
    kind: "commit" | "tag",
    name: string,
    options: { verbose?: boolean; raw?: boolean } = {},
    config: Record<string, string> = {},
  ) {
    const args = [
      `verify-${kind}`,
      ...(options.verbose ? ["-v"] : []),
      ...(options.raw ? ["--raw"] : []),
      name,
    ];
    const native = git(repo, args, config);
    const g = await ours(repo, config);
    const command =
      kind === "commit" ? g.verifyCommit().addCommit(name) : g.verifyTag().addTag(name);
    const result = await command.setVerbose(!!options.verbose).setRaw(!!options.raw).call();
    const label = args.join(" ");
    expect(result.exitCode, `${label}: ${native.stderr}`).toBe(native.status);
    expect(result.stderr, label).toBe(native.stderr);
    expect(new TextDecoder().decode(result.stdout), label).toBe(native.stdout);
    return native;
  }

  it('t7030-verify-tag.sh: "verify and show signatures x509", "verify signatures with --raw x509", "verify and show signatures x509 with low minTrustLevel", "verify and show signatures x509 with matching minTrustLevel", "verify and show signatures x509 with high minTrustLevel", "verify multiple tags x509"', async () => {
    for (const options of [{}, { raw: true }, { verbose: true }]) {
      for (const name of [ids.good, ids.unsigned, ids.forged] as string[]) {
        await compareVerify("commit", name, options);
      }
      for (const name of ["t-good", "t-unsigned", "t-forged"]) {
        await compareVerify("tag", name, options);
      }
    }
    for (const level of ["undefined", "marginal", "fully", "ultimate"]) {
      await compareVerify("commit", ids.good as string, {}, { "gpg.minTrustLevel": level });
      await compareVerify("tag", "t-good", {}, { "gpg.minTrustLevel": level });
    }
    // the outcomes git gives them: a good signature, a bad one
    expect(git(repo, ["verify-commit", ids.good as string]).status).toBe(0);
    expect(git(repo, ["verify-tag", "t-forged"]).status).toBe(1);
  });

  it('t4202-log.sh: "log x509 fingerprint", "log --graph --show-signature x509"', async () => {
    const format = "%G?|%GS|%GK|%GF|%GP|%GT|%GG|%x00";
    for (const name of ["good", "unsigned", "forged"]) {
      const id = ids[name] as string;
      const native = git(repo, ["log", "-1", `--format=${format}`, id]);
      const text = await (await ours(repo))
        .log()
        .add(id)
        .setMaxCount(1)
        .callText({ pretty: `tformat:${format}` });
      expect(text, name).toBe(native.stdout);
    }
  });

  it('t7030-verify-tag.sh: "verifying tag with --format", "verifying a forged tag with --format should fail silently": x509 tags', async () => {
    const names = ["t-good", "t-unsigned", "t-forged"];
    const args = ["verify-tag", "--format=%(refname) %(objectname)", ...names];
    const native = git(repo, args);
    const command = (await ours(repo)).verifyTag().setFormat("%(refname) %(objectname)");
    for (const name of names) command.addTag(name);
    const result = await command.call();
    expect(result.exitCode).toBe(native.status);
    expect(result.stderr).toBe(native.stderr);
    expect(new TextDecoder().decode(result.stdout)).toBe(native.stdout);
  });

  // for-each-ref-tests.sh (sourced by the for-each-ref script): "show good signature with
  // custom format", "signature atom with grade option and bad signature", "show lack of
  // signature with custom format", over x509 signatures
  it("for-each-ref's %(signature...) atoms over x509 signatures", async () => {
    const dir = join(root, "for-each-ref");
    cpSync(repo, dir, { recursive: true });
    for (const name of ["good", "unsigned", "forged"]) {
      gitOk(dir, ["update-ref", `refs/sig/${name}`, ids[name] as string]);
    }
    const format =
      "%(refname)|%(signature:grade)|%(signature:signer)|%(signature:key)|%(signature:fingerprint)|%(signature:primarykeyfingerprint)|%(signature:trustlevel)|%(signature)";
    const native = git(dir, ["for-each-ref", `--format=${format}`, "refs/sig"]);
    const result = await (await ours(dir))
      .forEachRef()
      .setCompatibility(nativeIs25x ? "2.56" : "2.43")
      .setFormat(format)
      .setPatterns("refs/sig")
      .call();
    expect(result.output).toBe(native.stdout);
    expect(result.warnings.map((l) => `${l}\n`).join("")).toBe(native.stderr);
  });

  it('t4202-log.sh: "setup signed branch x509"; t7030-verify-tag.sh: "create signed tags x509 ": ours signs with gpgsm, native git verifies it', async () => {
    const dir = join(root, "ours-signs");
    cpSync(repo, dir, { recursive: true });
    const g = await ours(dir);
    put(dir, "ours.txt", "ours\n");
    await g.add().addFilepattern("ours.txt").call();
    await g.commit().setMessage("signed by ours").setSign(true).call();
    await (await ours(dir)).tag().setName("t-ours").setMessage("ours tag").setSigned(true).call();
    const head = gitOk(dir, ["rev-parse", "HEAD"]).trim();
    expect(gitOk(dir, ["cat-file", "commit", head])).toMatch(
      /\ngpgsig -----BEGIN SIGNED MESSAGE-----\n/,
    );
    for (const [kind, name] of [
      ["commit", head],
      ["tag", "t-ours"],
    ] as const) {
      const native = git(dir, [`verify-${kind}`, name]);
      expect(native.status, native.stderr).toBe(0);
      expect(native.stderr).toMatch(/gpgsm: Good signature from/);
      const result =
        kind === "commit"
          ? await (await ours(dir)).verifyCommit().addCommit(name).call()
          : await (await ours(dir)).verifyTag().addTag(name).call();
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe(native.stderr);
    }
    expect(git(dir, ["log", "-1", "--format=%G?", head]).stdout).toBe("G\n");
  });
});

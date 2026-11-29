/**
 * `git fast-import --signed-commits=<mode>` / `--signed-tags=<mode>` against native git
 * (builtin/fast-import.c's handle_signature_if_invalid and handle_tag_signature_if_invalid),
 * over t9305-fast-import-signatures.sh and t9306-fast-import-signed-tags.sh, with real
 * throwaway keys (`SigningFixture`): native git imports a stream into one repository and
 * ours into its twin; stderr and exit status must agree, commits and tags byte for byte in
 * ssh (Ed25519 signatures are deterministic) and without their signature in openpgp, where
 * each one must verify exactly where native git's does.
 *
 * The verifying modes came with git 2.53 (`strip-if-invalid`, commits) and 2.54
 * (`sign-if-invalid`, `abort-if-invalid`, and all three for tags; Documentation/RelNotes);
 * their twins are skipped below those versions.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type FastImportSignMode, marksFilesOf } from "../src/index.js";
import { openOurs } from "./merge-native-helpers.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import {
  SigningFixture,
  signingTwinsReady,
  type TwinFormat,
} from "./signed-rewrites-native-support.js";

const nativeMinor = (() => {
  try {
    const m = /git version 2\.(\d+)/.exec(execFileSync("git", ["--version"]).toString());
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
})();

const describeIfModes = signingTwinsReady && nativeMinor >= 54 ? describe : describe.skip;

const MODES = ["strip-if-invalid", "sign-if-invalid", "abort-if-invalid"] as const;

let f: SigningFixture;
let src: string;

/** A raw tag without its appended signature */
function tagWithoutSignature(raw: string): string {
  const at = raw.search(/-----BEGIN (PGP|SSH) SIGNATURE-----/);
  return at < 0 ? raw : raw.slice(0, at);
}

/**
 * Native `git fast-import --quiet <args>` in a fresh twin and ours in the other, with the
 * format's settings (and `extra` config) in both; stderr, exit status and every ref must
 * agree (the objects compared as the format allows).
 */
async function importTwin(
  format: TwinFormat,
  stream: string,
  args: { commits?: string; tags?: string },
  extra: Record<string, string> = {},
) {
  const dirs = f.twins(format, (dir) => {
    for (const [k, v] of Object.entries(extra)) f.gitOk(dir, "config", k, v);
  });
  const argv = [
    ...(args.commits ? [`--signed-commits=${args.commits}`] : []),
    ...(args.tags ? [`--signed-tags=${args.tags}`] : []),
  ];
  const r = execFileSyncStatus(dirs.native, ["fast-import", "--quiet", ...argv], stream);
  const g = await f.ours(dirs.ours);
  const cmd = g
    .fastImport()
    .setInput(new Uint8Array(Buffer.from(stream, "latin1")))
    .setMarksFiles(marksFilesOf(createNodeFilesApi({ rootDir: dirs.ours })));
  if (args.commits) cmd.setSignedCommits(args.commits as FastImportSignMode);
  if (args.tags) cmd.setSignedTags(args.tags as FastImportSignMode);
  const out = await cmd.callOutput();
  expect(out.stderr).toBe(r.stderr);
  expect(out.exitCode).toBe(r.status);
  const refs = (dir: string) =>
    f.gitOk(dir, "for-each-ref", "--format=%(refname) %(objecttype)").split("\n").filter(Boolean);
  expect(refs(dirs.ours)).toEqual(refs(dirs.native));
  for (const line of refs(dirs.native)) {
    const [ref, type] = line.split(" ") as [string, string];
    if (type === "commit") {
      const n = f.gitOk(dirs.native, "rev-list", ref).split("\n").filter(Boolean);
      const signed = n.map((id) => f.git(dirs.native, ["verify-commit", id]).status === 0);
      await f.expectSameCommits(format, dirs, signed, [ref], ref);
    } else {
      const nativeRaw = f.gitOk(dirs.native, "cat-file", "tag", ref);
      const ourRaw = f.gitOk(dirs.ours, "cat-file", "tag", ref);
      if (format === "ssh") expect(ourRaw, ref).toBe(nativeRaw);
      else expect(tagWithoutSignature(ourRaw), ref).toBe(tagWithoutSignature(nativeRaw));
      expect(f.git(dirs.ours, ["verify-tag", ref]).status, ref).toBe(
        f.git(dirs.native, ["verify-tag", ref]).status,
      );
    }
  }
  return { ...r, dirs };
}

function execFileSyncStatus(cwd: string, args: string[], input: string) {
  const r = spawnSync("git", args, {
    cwd,
    env: f.env(),
    input: Buffer.from(input, "latin1"),
    encoding: "latin1",
  });
  // ours writes no crash report
  const stderr = (r.stderr ?? "")
    .split("\n")
    .filter((l) => !l.startsWith("fast-import: dumping crash report"))
    .join("\n");
  return { status: r.status ?? 1, stderr };
}

/** `git fast-export --signed-commits=verbatim --signed-tags=verbatim <revs>` of the source */
function exportOf(...revs: string[]): string {
  return f.gitOk(
    src,
    "fast-export",
    "--signed-commits=verbatim",
    "--signed-tags=verbatim",
    ...revs,
  );
}

describeIfModes("git fast-import verifying signature modes (t9305, t9306)", () => {
  beforeAll(() => {
    f = new SigningFixture("fast-import-signatures-");
    src = `${f.root}/src`;
    f.gitOk(f.root, "init", "-q", "-b", "main", src);
    f.testCommit(src, "first");
    const ssh = Object.entries(f.formatConfig("ssh")).flatMap(([k, v]) => ["-c", `${k}=${v}`]);
    f.gitOk(src, "checkout", "-q", "-b", "openpgp-signing", "main");
    execFileSync("sh", ["-c", "echo 'Content for OpenPGP signing.' >file-sign"], { cwd: src });
    f.gitOk(src, "add", "file-sign");
    f.gitOk(src, "commit", "-q", "-S", "-m", "OpenPGP signed commit");
    f.gitOk(src, "checkout", "-q", "-b", "ssh-signing", "main");
    execFileSync("sh", ["-c", "echo 'Content for SSH signing.' >file-sign"], { cwd: src });
    f.gitOk(src, "add", "file-sign");
    f.gitOk(src, ...ssh, "commit", "-q", "-S", "-m", "SSH signed commit");
    // a branch of good, bad (made below by the stream's edit), unsigned commits, subjects
    // with a body and a long one
    f.gitOk(src, "checkout", "-q", "-b", "mixed", "main");
    for (const [n, msg] of [
      ["1", "mixed one"],
      ["2", "mixed two\n\nwith a body line\nand another"],
      ["3", `long ${"x".repeat(120)}`],
    ] as const) {
      execFileSync("sh", ["-c", `echo ${n} >m${n}`], { cwd: src });
      f.gitOk(src, "add", `m${n}`);
      f.gitOk(src, ...ssh, "commit", "-q", "-S", "-m", msg);
    }
    execFileSync("sh", ["-c", "echo 4 >m4"], { cwd: src });
    f.gitOk(src, "add", "m4");
    f.gitOk(src, "commit", "-q", "-m", "mixed unsigned");
    f.gitOk(src, "checkout", "-q", "main");
    f.gitOk(src, "tag", "-s", "-m", "OpenPGP signed tag", "openpgp-signed", "first");
    f.gitOk(src, ...ssh, "tag", "-s", "-m", "SSH signed tag", "ssh-signed", "first");
  });

  afterAll(() => f?.dispose());

  for (const mode of MODES) {
    it(`t9305-fast-import-signatures.sh: "import commit with no signature with --signed-commits=$mode" (${mode})`, async () => {
      const r = await importTwin("openpgp", exportOf("main"), { commits: mode });
      expect(r.stderr).toBe("");
    });

    it(`t9305-fast-import-signatures.sh: "keep valid OpenPGP signature with --signed-commits=$mode" (${mode})`, async () => {
      await importTwin("openpgp", exportOf("openpgp-signing"), { commits: mode });
    });

    it(`t9305-fast-import-signatures.sh: "handle signature invalidated by message change with --signed-commits=$mode" (${mode})`, async () => {
      const modified = exportOf("openpgp-signing").replace(
        "OpenPGP signed commit",
        "OpenPGP forged commit",
      );
      await importTwin("openpgp", modified, { commits: mode });
      // the same in ssh, whose new signature is byte for byte native git's
      const ssh = exportOf("ssh-signing").replace("SSH signed commit", "SSH forged commit");
      await importTwin("ssh", ssh, { commits: mode });
    });

    it(`t9305-fast-import-signatures.sh: "keep valid SSH signature with --signed-commits=$mode" (${mode})`, async () => {
      await importTwin("ssh", exportOf("ssh-signing"), { commits: mode });
    });

    it(`t9305-fast-import-signatures.sh: "handle signature invalidated by message change with --signed-commits=$mode" (${mode}: good, bad and unsigned commits on one branch)`, async () => {
      const stream = exportOf("mixed")
        .replace("mixed two\n\nwith a body line", "mixed 2wo\n\nwith a body line")
        .replace(`long ${"x".repeat(120)}`, `long ${"y".repeat(120)}`);
      await importTwin("ssh", stream, { commits: mode });
    });

    it(`t9306-fast-import-signed-tags.sh: "import tag with no signature with --signed-tags=$mode" (${mode})`, async () => {
      f.gitOk(src, "tag", "-f", "-a", "-m", "unsigned tag", "unsigned", "first");
      const r = await importTwin("openpgp", exportOf("unsigned"), { tags: mode });
      expect(r.stderr).toBe("");
    });

    it(`t9306-fast-import-signed-tags.sh: "keep valid OpenPGP signature with --signed-tags=$mode", "keep valid SSH signature with --signed-tags=$mode" (${mode})`, async () => {
      await importTwin("openpgp", exportOf("openpgp-signed"), { tags: mode });
      await importTwin("ssh", exportOf("ssh-signed"), { tags: mode });
    });

    it(`t9306-fast-import-signed-tags.sh: "handle signature invalidated by message change with --signed-tags=$mode" (${mode})`, async () => {
      const modified = exportOf("openpgp-signed").replace(
        "OpenPGP signed tag",
        "OpenPGP forged tag",
      );
      await importTwin("openpgp", modified, { tags: mode });
      const ssh = exportOf("ssh-signed").replace("SSH signed tag", "SSH forged tag");
      await importTwin("ssh", ssh, { tags: mode });
    });
  }

  it('t9305-fast-import-signatures.sh: "sign invalid commit with explicit keyid"', async () => {
    const modified = exportOf("ssh-signing").replace("SSH signed commit", "SSH forged commit");
    const bad = { "user.signingKey": "not-a-real-key-id" };
    const failed = await importTwin("ssh", modified, { commits: "sign-if-invalid" }, bad);
    expect(failed.status).not.toBe(0);
    const key = f.formatConfig("ssh")["user.signingKey"] as string;
    await importTwin("ssh", modified, { commits: `sign-if-invalid=${key}` }, bad);
  });

  it('t9306-fast-import-signed-tags.sh: "sign invalid tag with explicit keyid"', async () => {
    const modified = exportOf("ssh-signed").replace("SSH signed tag", "SSH forged tag");
    const bad = { "user.signingKey": "not-a-real-key-id" };
    const failed = await importTwin("ssh", modified, { tags: "sign-if-invalid" }, bad);
    expect(failed.status).not.toBe(0);
    const key = f.formatConfig("ssh")["user.signingKey"] as string;
    await importTwin("ssh", modified, { tags: `sign-if-invalid=${key}` }, bad);
  });

  it('t9305-fast-import-signatures.sh: "handle signature invalidated by message change with --signed-commits=$mode" (the modes as stream options)', async () => {
    const modified = exportOf("ssh-signing").replace("SSH signed commit", "SSH forged commit");
    for (const option of ["strip-if-invalid", "abort-if-invalid", "sign-if-invalid", "nope"]) {
      await importTwin("ssh", `option git signed-commits=${option}\n${modified}`, {});
      await importTwin("ssh", `option git signed-tags=${option}\n${exportOf("ssh-signed")}`, {});
    }
  });

  it('t9305-fast-import-signatures.sh: "handle signature invalidated by message change with --signed-commits=$mode" (openpgp signature, ssh settings: no allowed signers file)', async () => {
    await importTwin("openpgp", exportOf("ssh-signing"), { commits: "strip-if-invalid" });
    await importTwin("ssh", exportOf("openpgp-signing"), { commits: "sign-if-invalid" });
  });
});

describe.skipIf(!nativeGitAvailable())("git fast-import --signed-* options across versions", () => {
  it('t9305-fast-import-signatures.sh: "import commit with no signature with --signed-commits=$mode" (git 2.43 has no such option)', async () => {
    const root = mkdtempSync(join(tmpdir(), "fast-import-signed-options-"));
    try {
      const compatibility = nativeMinor === 43 ? "2.43" : "2.56";
      const stream = "blob\nmark :1\ndata 2\nx\n";
      for (const options of [
        ["--signed-commits=strip-if-invalid"],
        ["--signed-tags=sign-if-invalid=key", "--signed-commits=abort-if-invalid"],
        ["--signed-commits=strip", "--signed-tags=x"],
      ]) {
        const dir = mkdtempSync(join(root, "t-"));
        execFileSync("git", ["init", "-q", dir]);
        const native = spawnSync(
          "git",
          ["fast-import", "--quiet", "--export-marks=marks", ...options],
          { cwd: dir, input: stream, encoding: "latin1", env: nativeGitEnv(root) },
        );
        const marks = () =>
          existsSync(join(dir, "marks")) ? readFileSync(join(dir, "marks"), "latin1") : undefined;
        const nativeMarks = marks();
        rmSync(join(dir, "marks"), { force: true });
        const git = await openOurs(dir);
        const cmd = git
          .fastImport()
          .setInput(stream)
          .setCompatibility(compatibility)
          .setExportMarks("marks")
          .setMarksFiles(marksFilesOf(createNodeFilesApi({ rootDir: dir })));
        for (const o of options) {
          const value = o.slice(o.indexOf("=") + 1) as FastImportSignMode;
          if (o.startsWith("--signed-commits=")) cmd.setSignedCommits(value);
          else cmd.setSignedTags(value);
        }
        const out = await cmd.callOutput();
        const expected = (native.stderr ?? "")
          .split("\n")
          .filter((l) => !l.startsWith("fast-import: dumping crash report"))
          .join("\n");
        expect(out.stderr, options.join(" ")).toBe(expected);
        expect(out.exitCode, options.join(" ")).toBe(native.status);
        expect(marks(), options.join(" ")).toBe(nativeMarks);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

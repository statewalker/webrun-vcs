/**
 * Commits and tags whose ident lines git's `split_ident_line` (ident.c) still reads, written
 * with `git hash-object -t <type> -w --literally`: no email, no date, no zone, an extra `>`,
 * a date that is no number, a tagger without email. git's readers walk such objects (fsck
 * reports them, nothing else refuses them): `rev-list --all` lists them, `log` prints what
 * the line gives, `fast-export` copies the lines as they are and `--anonymize` writes
 * `Malformed Ident` for the ones it cannot split. Ours must list, print and export them as
 * native git does (statewalker/webrun-vcs#647).
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gitOk, openOurs, put } from "./merge-native-helpers.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform !== "win32" ? describe : describe.skip;

let root: string;
let repo: string;
let compatibility: "2.43" | "2.56" = "2.56";

function env(): Record<string, string> {
  const date = "1112911993 -0700";
  return {
    ...nativeGitEnv(root),
    GIT_AUTHOR_NAME: "A U Thor",
    GIT_AUTHOR_EMAIL: "author@example.com",
    GIT_COMMITTER_NAME: "C O Mitter",
    GIT_COMMITTER_EMAIL: "committer@example.com",
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  };
}

function gitIn(cwd: string, args: string[], input?: string) {
  const r = spawnSync("git", args, { cwd, env: env(), input, encoding: "latin1" });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function hashLiterally(type: string, text: string): string {
  return execFileSync("git", ["hash-object", "-t", type, "-w", "--literally", "--stdin"], {
    cwd: repo,
    env: env(),
    input: text,
    encoding: "latin1",
  }).trim();
}

/** The ident shapes: the commit's subject and its author line. */
const SHAPES: Array<[string, string]> = [
  ["no-email", "A U Thor 1112911993 -0700"],
  ["no-date", "A U Thor <author@example.com>"],
  ["no-zone", "A U Thor <author@example.com> 1112911993"],
  ["extra-gt", "A U Thor <author@example.com>> 1112911993 -0700"],
  ["bad-date", "A U Thor <author@example.com> junk +0000"],
  ["no-name", "<author@example.com> 1112911993 -0700"],
  ["empty-ident", ""],
  ["space-in-date", "A U Thor <author@example.com>  1112911993 -0700"],
];

describeGit("commits and tags with malformed idents against native git", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "malformed-idents-native-"));
    const version = gitOk(root, root, "--version");
    compatibility = /git version 2\.(\d+)/.exec(version)?.[1] === "43" ? "2.43" : "2.56";
    repo = join(root, "repo");
    gitOk(root, root, "init", "-q", "-b", "main", repo);
    put(repo, "file", "base\n");
    gitIn(repo, ["add", "file"]);
    gitIn(repo, ["commit", "-q", "-m", "base"]);
    const tree = gitIn(repo, ["rev-parse", "HEAD^{tree}"]).stdout.trim();
    let parent = gitIn(repo, ["rev-parse", "HEAD"]).stdout.trim();
    for (const [subject, author] of SHAPES) {
      parent = hashLiterally(
        "commit",
        `tree ${tree}\nparent ${parent}\nauthor ${author}\ncommitter C O Mitter <committer@example.com> 1112911993 -0700\n\n${subject}\n`,
      );
    }
    gitIn(repo, ["update-ref", "refs/heads/main", parent]);
    // a commit whose committer is the malformed one, on a branch of its own
    const side = hashLiterally(
      "commit",
      `tree ${tree}\nparent ${parent}\nauthor A U Thor <author@example.com> 1112911993 -0700\ncommitter C O Mitter\n\nbad committer\n`,
    );
    gitIn(repo, ["update-ref", "refs/heads/side", side]);
    // committers git's walk still dates (parse_commit_date: the number after the last '>')
    const base = gitIn(repo, ["rev-parse", "main~8"]).stdout.trim();
    let dated = base;
    for (const committer of [
      "C c@x> 1112999999 -0700",
      "C <c@x> 1112000000",
      "C <c@x>> 1112911990",
    ]) {
      dated = hashLiterally(
        "commit",
        `tree ${tree}\nparent ${dated}\nauthor A U Thor <author@example.com> 1112911993 -0700\ncommitter ${committer}\n\ndated ${committer}\n`,
      );
      gitIn(repo, ["update-ref", `refs/heads/dated-${dated.slice(0, 7)}`, dated]);
    }
    const tag = hashLiterally(
      "tag",
      `object ${parent}\ntype commit\ntag no-email\ntagger T A Gger\n\nno email\n`,
    );
    gitIn(repo, ["update-ref", "refs/tags/no-email", tag]);
    const tag2 = hashLiterally(
      "tag",
      `object ${side}\ntype commit\ntag no-date\ntagger T A Gger <tagger@example.com>\n\nno date\n`,
    );
    gitIn(repo, ["update-ref", "refs/tags/no-date", tag2]);
  });

  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  for (const order of [[], ["--date-order"], ["--topo-order"]]) {
    it(`rev-list --all ${order.join(" ")} lists every commit in git's order`, async () => {
      const expected = gitIn(repo, ["rev-list", "--all", ...order]);
      expect(expected.status).toBe(0);
      const git = await openOurs(repo);
      const cmd = git.revList().addArgument("--all");
      if (order.length > 0) cmd.setOrder(order[0] === "--date-order" ? "date" : "topo");
      expect(await cmd.callText()).toBe(expected.stdout);
    });
  }

  for (const format of [
    "%s|%an|%ae|%ad|%at|%ai|%aI|%aD|%as",
    "%s|%aN|%aE|%al|%aL",
    "%s|%cn|%ce|%cd|%ct|%cN|%cs",
    "%s|%an%x00%ae%x00%ad",
  ]) {
    it(`log --all --format=${format}`, async () => {
      const expected = gitIn(repo, ["log", "--all", `--format=${format}`]);
      expect(expected.status).toBe(0);
      const git = await openOurs(repo);
      const text = await git
        .log()
        .all()
        .callText({ pretty: `tformat:${format}` });
      expect(text).toBe(expected.stdout);
    });
  }

  for (const pretty of ["medium", "fuller", "raw", "email"] as const) {
    it(`log --all --pretty=${pretty}`, async () => {
      const expected = gitIn(repo, ["log", "--all", `--pretty=${pretty}`]);
      expect(expected.status).toBe(0);
      const git = await openOurs(repo);
      const text = await git.log().all().callText({ pretty });
      expect(text).toBe(expected.stdout);
    });
  }

  it("show of tags whose tagger is malformed", async () => {
    for (const tag of ["no-email", "no-date"]) {
      const expected = gitIn(repo, ["show", "--no-patch", tag]);
      expect(expected.status).toBe(0);
      const git = await openOurs(repo);
      const text = await git.show().addRevision(tag).setOptions({ noPatch: true }).callText();
      expect(text).toBe(expected.stdout);
    }
  });

  it("refuses to cherry-pick or rebase a commit whose author line it cannot copy, changing nothing", async () => {
    const copy = join(root, "picks");
    execFileSync("cp", ["-a", repo, copy]);
    const noEmail = gitIn(copy, ["rev-parse", "main~7"]).stdout.trim();
    gitIn(copy, ["checkout", "-q", "-b", "pick", "main~8"]);
    const status = () => gitIn(copy, ["status", "--porcelain"]).stdout;
    const head = () => gitIn(copy, ["rev-parse", "HEAD"]).stdout.trim();
    const before = head();
    const git = await openOurs(copy);
    await expect(git.cherryPick().include(noEmail).call()).rejects.toThrow(
      `fatal: commit ${noEmail} has a malformed author line, which webrun-vcs cannot copy yet`,
    );
    expect(head()).toBe(before);
    expect(status()).toBe("");
    expect(existsSync(join(copy, ".git", "CHERRY_PICK_HEAD"))).toBe(false);
    // a rebase refuses the pick the same way (its state stays for `rebase --abort`)
    put(copy, "other", "other\n");
    gitIn(copy, ["add", "other"]);
    gitIn(copy, ["commit", "-q", "-m", "other"]);
    gitIn(copy, ["checkout", "-q", "-b", "to-rebase", noEmail]);
    await expect(
      (await openOurs(copy)).rebase().setUpstream("main~8").setOnto("pick").call(),
    ).rejects.toThrow(`fatal: commit ${noEmail} has a malformed author line`);
  });

  for (const args of [["--all"], ["--anonymize", "--all"]]) {
    it(`fast-export ${args.join(" ")}`, async () => {
      const expected = gitIn(repo, ["fast-export", ...args]);
      const git = await openOurs(repo);
      const cmd = git.fastExport().setCompatibility(compatibility);
      for (const arg of args) {
        if (arg === "--anonymize") cmd.setAnonymize(true);
        else cmd.addArgument(arg);
      }
      const out = await cmd.callOutput();
      expect(Buffer.from(out.stdout).toString("latin1")).toBe(expected.stdout);
      expect(out.stderr).toBe(expected.stderr);
      expect(out.exitCode).toBe(expected.status);
    });
  }
});

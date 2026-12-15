/**
 * `git history squash` (git master's builtin/history.c), native twins of
 * t3455-history-squash.sh over {@link historyTwins}'s harness: each fixture is built with
 * native git and copied, one copy runs native `git history squash`, the other our
 * `HistorySquashCommand`, and the outcomes and repositories are compared as for the other
 * subcommands. Only `history-git3-native.test.ts` runs these (`$GIT3`): no released git has
 * `squash`.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import type { HistoryHarness } from "./history-native-support.js";

interface CommitSpec {
  /** test_commit's file (default `<message>.t`) */
  file?: string;
  /** test_commit's contents (default the message) */
  contents?: string;
  /** test_commit's tag (default the message); false is `--no-tag` */
  tag?: string | false;
  /** GIT_AUTHOR_* of the commit */
  env?: Record<string, string>;
}

/** The scenarios of t3455-history-squash.sh; `enabled` false skips them. */
export function historySquashTwins(h: HistoryHarness, enabled: boolean, signing: boolean): void {
  const itSquash = enabled ? it : it.skip;
  const itSigning = enabled && signing ? it : it.skip;

  const commitOk = (dir: string, args: string[], env: Record<string, string> = {}, tick = true) => {
    if (tick) h.tick();
    const r = h.git(dir, ["commit", ...args], { env });
    if (r.status !== 0) throw new Error(`git commit ${args.join(" ")} failed: ${r.stderr}`);
  };

  /** test_commit [--no-tag] <message> [<file> [<contents> [<tag>]]] */
  const tc = (dir: string, message: string, spec: CommitSpec = {}) => {
    const file = spec.file ?? `${message}.t`;
    writeFileSync(join(dir, file), `${spec.contents ?? message}\n`);
    h.ok(dir, "add", "--", file);
    commitOk(dir, ["-q", "-m", message], spec.env);
    if (spec.tag !== false) h.ok(dir, "tag", spec.tag ?? message);
  };

  /** printf "%s\n" "$1" >file && git add file */
  const stageFile = (dir: string, contents: string) => {
    writeFileSync(join(dir, "file"), `${contents}\n`);
    h.ok(dir, "add", "file");
  };

  /** git commit --allow-empty -qF <message> (the message as printf %b writes it) */
  const commitWithMessage = (dir: string, message: string, extra: string[] = [], tick = true) => {
    const path = join(h.root(), `msg-${h.next()}`);
    writeFileSync(path, message);
    commitOk(dir, ["--allow-empty", "-q", ...extra, "-F", path], {}, tick);
  };
  /** The same commit in both twins (one date). */
  const commitBoth = (t: { native: string; ours: string }, message: string) => {
    h.tick();
    for (const d of [t.native, t.ours]) commitWithMessage(d, message, [], false);
  };

  const author = (name: string) => ({
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: `${name.toLowerCase()}@example.com`,
  });

  /** "setup linear history touching two files": start (base), one, two, three on main */
  const linear = (): string => {
    const dir = h.repository();
    tc(dir, "base", { file: "file", contents: "a", tag: "start" });
    tc(dir, "one", { file: "other", contents: "x", env: author("One") });
    tc(dir, "two", { file: "file", contents: "c", env: author("Two") });
    tc(dir, "three", { file: "file", contents: "d", env: author("Three") });
    return dir;
  };

  const squash = (
    t: { native: string; ours: string },
    args: string[],
    options: Parameters<HistoryHarness["step"]>[2] = {},
  ) => h.step(t, ["squash", ...args], options);

  /** A command run in both twins. */
  const both = (t: { native: string; ours: string }, ...args: string[]) => {
    h.ok(t.native, ...args);
    h.ok(t.ours, ...args);
  };

  itSquash('t3455-history-squash.sh: "errors on missing range argument"', async () => {
    const t = h.twins(linear());
    expect((await squash(t, [])).status).not.toBe(0);
  });

  itSquash('t3455-history-squash.sh: "errors on an empty range"', async () => {
    const t = h.twins(linear());
    expect((await squash(t, ["HEAD..HEAD"])).stderr).toContain("the revision range is empty");
  });

  itSquash(
    't3455-history-squash.sh: "errors on a single revision that is not a range"',
    async () => {
      const t = h.twins(linear());
      expect((await squash(t, ["HEAD"])).stderr).toMatch(/not a .*range/);
      expect((await squash(t, ["HEAD~1"])).stderr).toMatch(/not a .*range/);
    },
  );

  itSquash('t3455-history-squash.sh: "errors on a range holding a single commit"', async () => {
    const t = h.twins(linear());
    const r = await squash(t, ["HEAD^!"]);
    expect(r.stderr).toContain("single commit; nothing to squash");
  });

  itSquash('t3455-history-squash.sh: "rejects root commit"', async () => {
    const dir = linear();
    const oid = h.ok(dir, "commit-tree", "-m", "root", "three^{tree}").trim();
    const t = h.twins(dir);
    const r = await squash(t, ["--ancestry-path=start", `${oid}..three`]);
    expect(r.stderr).toBe("error: cannot squash down to root commit\n");
  });

  itSquash('t3455-history-squash.sh: "rejects multiple tips"', async () => {
    const dir = linear();
    const oid = h.ok(dir, "commit-tree", "-m", "tip", "-p", "start^0", "three^{tree}").trim();
    const t = h.twins(dir);
    const r = await squash(t, ["^start", oid, "three~1"]);
    expect(r.stderr).toBe("error: the revision range contains more than one tip commit\n");
    expect((await squash(t, ["--no-edit", "^start", "three~1", "three"])).status).toBe(0);
  });

  itSquash(
    't3455-history-squash.sh: "accepts multiple revision arguments with an exclusion"',
    async () => {
      const dir = linear();
      h.ok(dir, "branch", "-f", "keep", "HEAD~2");
      const t = h.twins(dir);
      expect((await squash(t, ["--no-edit", "start..HEAD", "^keep"])).status).toBe(0);
    },
  );

  itSquash(
    't3455-history-squash.sh: "squashes a branch the current branch is not on"',
    async () => {
      const dir = linear();
      h.ok(dir, "checkout", "-q", "-b", "off-history", "start");
      tc(dir, "off-one", { file: "off", contents: "a", tag: false });
      tc(dir, "off-two", { file: "off", contents: "b", tag: false });
      h.ok(dir, "checkout", "-q", "main");
      const t = h.twins(dir);
      expect((await squash(t, ["--no-edit", "start..off-history"])).status).toBe(0);
    },
  );

  itSquash(
    't3455-history-squash.sh: "squashes a range into a single commit without changing the tree"',
    async () => {
      const t = h.twins(linear());
      const dry = await squash(t, ["--no-edit", "--dry-run", "start.."]);
      expect(dry.stdout).toMatch(/^update refs\/heads\/main /);
      expect((await squash(t, ["--no-edit", "start.."])).status).toBe(0);
    },
  );

  itSquash(
    't3455-history-squash.sh: "sanitizes rev-list walk options, before and after --"',
    async () => {
      let t = h.twins(linear());
      const r = await squash(t, ["--no-edit", "--date-order", "start.."]);
      expect(r.stderr).toContain("ignoring rev-list options");
      t = h.twins(linear());
      const after = await squash(t, ["--no-edit", "--", "--reverse", "start.."]);
      expect(after.stderr).toContain("ignoring rev-list options");
    },
  );

  itSquash(
    "applies the rev-list options setup_squash_revisions leaves to setup_revisions (statewalker/webrun-vcs#627)",
    async () => {
      const dir = linear();
      const twoDate = h.ok(dir, "log", "-1", "--format=%ct", "two").trim();
      for (const args of [
        ["--first-parent", "start.."],
        ["--no-merges", "start.."],
        ["--merges", "start.."],
        ["--max-count=2", "start.."],
        ["--max-count", "2", "start.."],
        ["-2", "start.."],
        ["--max-count=-1", "start.."],
        ["--max-count=1", "--max-count=-1", "start.."],
        ["--skip=1", "start.."],
        ["--skip", "2", "start.."],
        ["--min-parents=1", "start.."],
        ["--max-parents=0", "start.."],
        ["--max-parents=1", "--no-max-parents", "start.."],
        ["--merges", "--no-min-parents", "start.."],
        ["--min-parents=x", "start.."],
        ["--max-count=two", "start.."],
        ["--since=2000-01-01", "start.."],
        ["--since", `@${twoDate}`, "start.."],
        ["--after=@0", "start.."],
        ["--max-age", twoDate, "start.."],
        ["--max-age=soon", "start.."],
        ["--until=2000-01-01", "start.."],
        ["--before", `@${twoDate}`, "start.."],
        ["--min-age=0", "start.."],
        ["--author=T", "start.."],
        ["--author", "Two", "start.."],
        ["--author=Nobody", "start.."],
        ["-i", "--author=t", "start.."],
        ["--regexp-ignore-case", "--author=THREE", "start.."],
        ["--grep=t", "start.."],
        ["--grep", "o", "--grep", "e", "--all-match", "start.."],
        ["--invert-grep", "--grep=one", "start.."],
        ["-E", "--grep=t(wo|hree)", "start.."],
        ["-F", "--grep=t.", "start.."],
        ["--basic-regexp", "--grep=thr*", "start.."],
        ["--committer=Mitter", "start.."],
        ["--committer", "nobody", "start.."],
        ["--simplify-merges", "start.."],
        ["--simplify-by-decoration", "start.."],
        ["--dense", "start.."],
        ["--sparse", "start.."],
        ["--show-pulls", "start.."],
        ["--do-walk", "start.."],
        ["--cherry-pick", "start..."],
        ["--left-only", "start..."],
        ["--right-only", "start..."],
        ["--max-count=2", "--date-order", "start.."],
      ]) {
        await squash(h.twins(dir), ["--no-edit", ...args]);
      }
    },
  );

  itSquash(
    "refuses the rev-list options it cannot apply yet as not supported, keeping git's refusal of others",
    async () => {
      const dir = linear();
      for (const [option, name] of [
        ["--reflog", "--reflog"],
        ["--no-walk", "--no-walk"],
        ["--remove-empty", "--remove-empty"],
        ["--objects", "--objects"],
        ["-p", "-p"],
        ["--stdin", "--stdin"],
        ["--cherry", "--cherry"],
        ["--relative=sub", "--relative"],
        ["--cc", "--cc"],
      ]) {
        const t = h.twins(dir);
        // git master takes each of them
        expect(h.git(t.native, ["history", "squash", "--no-edit", option, "start.."]).status).toBe(
          0,
        );
        const r = await h.ours(t.ours, ["squash", "--no-edit", option, "start.."]);
        expect(r).toEqual({
          status: 128,
          stdout: "",
          stderr: `fatal: history squash option '${name}' is not supported by webrun-vcs\n`,
        });
      }
      // what setup_revisions leaves in argv stays git's error
      await squash(h.twins(dir), ["--no-edit", "--use-bitmap-index", "start.."]);
      await squash(h.twins(dir), ["--no-edit", "--bogus", "start.."]);
      await squash(h.twins(dir), ["--no-edit", "--no-tags", "start.."]);
    },
  );

  itSquash("applies --first-parent and the parent limits over a merge", async () => {
    const dir = linear();
    h.ok(dir, "switch", "-q", "-c", "side", "one");
    tc(dir, "side", { file: "side" });
    h.ok(dir, "switch", "-q", "main");
    h.tick();
    h.ok(dir, "merge", "-q", "--no-edit", "side");
    tc(dir, "after", { file: "after" });
    for (const args of [
      ["--first-parent", "start.."],
      ["--first-parent", "two.."],
      ["--no-merges", "start.."],
      ["--merges", "start.."],
      ["--min-parents=2", "start.."],
      ["--max-parents=1", "start.."],
      ["--first-parent", "--max-count=2", "start.."],
      ["start.."],
    ]) {
      await squash(h.twins(dir), ["--no-edit", ...args]);
    }
  });

  itSquash(
    't3455-history-squash.sh: "squashes an interior range and replays descendants verbatim"',
    async () => {
      const t = h.twins(linear());
      expect((await squash(t, ["--no-edit", "start..@~1"])).status).toBe(0);
    },
  );

  itSquash('t3455-history-squash.sh: "squashes when the base is the root commit"', async () => {
    const dir = linear();
    const root = h.ok(dir, "rev-list", "--max-parents=0", "HEAD").trim();
    const t = h.twins(dir);
    expect((await squash(t, ["--no-edit", `${root}..`])).status).toBe(0);
  });

  itSquash('t3455-history-squash.sh: "squashing a mix of fixups"', async () => {
    const dir = linear();
    const fix = (text: string, target: string) => {
      writeFileSync(join(dir, "file"), `${text}\n`);
      commitOk(dir, ["-q", `--fixup=${target}`, "-a"]);
    };
    fix("fix", "two");
    fix("really fix", "one");
    fix("really really fix", "HEAD~1");
    fix("really really really fix", "HEAD~1");
    const t = h.twins(dir);
    let r = await squash(t, ["one.."]);
    expect(r.stderr).toMatch(/^error: cannot squash .* \(fixup! one\): its target is not being/m);
    r = await squash(t, ["HEAD~4.."]);
    expect(r.stderr).toMatch(/^error: cannot squash .* \(fixup! one\): its target is not being/m);
    expect((await squash(t, ["--no-edit", "start..HEAD~1"])).status).toBe(0);
    expect((await squash(t, ["--no-edit", "start.."])).status).toBe(0);
  });

  itSquash(`t3455-history-squash.sh: 'squashing "squash!" messages'`, async () => {
    const dir = linear();
    h.ok(dir, "reset", "-q", "--hard", "two");
    writeFileSync(join(dir, "file"), "fix\n");
    commitOk(dir, ["-q", "--fixup=HEAD", "-a"]);
    const two = h.ok(dir, "rev-parse", "two").trim();
    writeFileSync(join(dir, "file"), "better fix\n");
    commitWithMessage(dir, `squash! ${two}\n\nAppend this\n`, ["-a"]);
    writeFileSync(join(dir, "file"), "an even better fix\n");
    commitWithMessage(dir, "squash! squash! two\n\nAppend this as well\n", ["-a"]);
    const t = h.twins(dir);
    let r = await squash(t, ["--no-edit", "two^.."]);
    expect(r.stderr).toMatch(/^error: squashing .* \(squash! [a-f0-9]*\) would discard its/m);
    expect((await squash(t, ["--no-edit", "two.."])).status).toBe(0);
    commitBoth(t, "amend! two\n\nA new message\n");
    r = await squash(t, ["--no-edit", "HEAD~2.."]);
    expect(r.stderr).toMatch(
      /^error: squashing .* \(amend! two\) would overwrite .squash!. message/m,
    );
  });

  itSquash(
    `t3455-history-squash.sh: '--no-edit uses last "amend!" message without an editor'`,
    async () => {
      const dir = linear();
      writeFileSync(join(dir, "file"), "fix\n");
      commitOk(dir, ["-q", "--author=Fix Me <fix.me@example.com>", "--fixup=HEAD", "-a"]);
      const short = (rev: string) => h.ok(dir, "rev-parse", "--short", rev).trim();
      commitWithMessage(dir, `amend! ${short("HEAD")}\n\nThe first reword\n\nMore detail\n`);
      commitWithMessage(dir, "amend! three\n\nThe second reword\n\nExtra detail\n");
      tc(dir, "WIP");
      commitWithMessage(
        dir,
        `amend! ${short("HEAD^")}\n\nThe third reword\n\nExcruciating detail\n`,
        ["--author=Someone Else <s.else@example.com>"],
      );
      const t = h.twins(dir);
      const failing = { failingEditor: true };
      expect((await squash(t, ["--no-edit", "three^.."], failing)).status).toBe(0);
      both(t, "reset", "-q", "--hard", "HEAD@{1}");
      expect((await squash(t, ["--no-edit", "three.."], failing)).status).toBe(0);
      both(t, "reset", "-q", "--hard", "HEAD@{1}");
      expect((await squash(t, ["--no-edit", "HEAD~3.."], failing)).status).toBe(0);
      both(t, "reset", "-q", "--hard", "HEAD@{1}");
      commitBoth(t, "amend! WIP\n\nThe real message\n");
      let r = await squash(t, ["--no-edit", "HEAD~4.."], failing);
      expect(r.stderr).toMatch(/^error: cannot squash .* that does not target/m);
      r = await squash(t, ["--no-edit", "HEAD~3.."], failing);
      expect(r.stderr).toMatch(/^error: cannot squash .* target is not being squashed/m);
    },
  );

  itSquash('t3455-history-squash.sh: "squashing fixups into a merge"', async () => {
    const dir = linear();
    h.ok(dir, "checkout", "-q", "-f", "start");
    tc(dir, "F1");
    h.ok(dir, "checkout", "-q", "-b", "feature", "start");
    tc(dir, "F2");
    h.tick();
    h.ok(dir, "merge", "-q", "--no-edit", "F1");
    writeFileSync(join(dir, "F1.t"), "fixed\n");
    const head = h.ok(dir, "rev-parse", "HEAD").trim();
    commitWithMessage(dir, `amend! ${head}\n\nmerge F1 and F2\n\nreworded\n`, ["-a"]);
    const t = h.twins(dir);
    expect((await squash(t, ["--no-edit", "HEAD^^!", "HEAD"])).status).toBe(0);
  });

  itSquash(
    't3455-history-squash.sh: "edits every message and aborts on an empty result"',
    async () => {
      const dir = linear();
      h.ok(dir, "reset", "-q", "--hard", "start");
      stageFile(dir, "b");
      commitOk(dir, ["-q", "-m", "re-one subject", "-m", "re-one body line"]);
      tc(dir, "re-two", { file: "file", contents: "c", tag: false });
      tc(dir, "re-three", { file: "file", contents: "d" });
      const t = h.twins(dir);
      const r = await squash(t, ["start.."], { messages: [""] });
      expect(r.stderr).toContain("Aborting commit due to empty commit message");
      expect((await squash(t, ["start.."], { messages: ["combined"] })).status).toBe(0);
    },
  );

  itSquash(
    't3455-history-squash.sh: "handles fixup!, squash! and amend! like rebase"',
    async () => {
      const dir = linear();
      h.ok(dir, "reset", "-q", "--hard", "start");
      tc(dir, "mark-base", { file: "file", contents: "b", tag: false });
      stageFile(dir, "c");
      commitWithMessage(dir, "fixup! mark-base\n\nfixup body\n");
      stageFile(dir, "d");
      commitWithMessage(dir, "squash! mark-base\n\nsquash remark\n");
      stageFile(dir, "e");
      commitWithMessage(dir, "amend! mark-base\n\namended message\n");
      const t = h.twins(dir);
      expect((await squash(t, ["start.."])).status).toBe(0);
    },
  );

  itSquash(
    't3455-history-squash.sh: "groups fixups under their targets in the editor"',
    async () => {
      const dir = linear();
      h.ok(dir, "reset", "-q", "--hard", "start");
      tc(dir, "alpha", { file: "file", contents: "a1", tag: false });
      tc(dir, "beta", { file: "file", contents: "b1", tag: false });
      stageFile(dir, "a2");
      commitWithMessage(dir, "fixup! alpha\n");
      stageFile(dir, "b2");
      commitWithMessage(dir, "fixup! beta\n");
      const t = h.twins(dir);
      expect((await squash(t, ["start.."])).status).toBe(0);
    },
  );

  itSquash(
    't3455-history-squash.sh: "lets amend! replace its target message in the editor"',
    async () => {
      const dir = linear();
      h.ok(dir, "reset", "-q", "--hard", "start");
      tc(dir, "mark-base", { file: "file", contents: "b", tag: false });
      stageFile(dir, "c");
      commitWithMessage(dir, "amend! mark-base\n\namended message\n");
      stageFile(dir, "d");
      commitWithMessage(dir, "squash! mark-base\n\nsquash remark\n");
      const t = h.twins(dir);
      expect((await squash(t, ["start.."])).status).toBe(0);
    },
  );

  itSquash('t3455-history-squash.sh: "--update-refs=head only moves HEAD"', async () => {
    const dir = linear();
    h.ok(dir, "branch", "-f", "other", "HEAD");
    const t = h.twins(dir);
    expect((await squash(t, ["--no-edit", "--update-refs=head", "start.."])).status).toBe(0);
  });

  itSquash('t3455-history-squash.sh: "refuses to fold a range a branch points into"', async () => {
    const dir = linear();
    h.ok(dir, "checkout", "-q", "-f", "-b", "feature", "start");
    tc(dir, "C1");
    tc(dir, "C2");
    h.ok(dir, "checkout", "-q", "-b", "topic-1", "start");
    tc(dir, "C3");
    tc(dir, "C4");
    h.ok(dir, "checkout", "-q", "C3");
    tc(dir, "C5");
    h.ok(dir, "checkout", "-q", "feature");
    h.tick();
    h.ok(dir, "merge", "-q", "--no-edit", "C5");
    tc(dir, "C6");
    h.ok(dir, "checkout", "-q", "-b", "topic-2", "C2");
    tc(dir, "C7");
    h.ok(dir, "checkout", "-q", "feature");
    const t = h.twins(dir);
    const r = await squash(t, ["start.."]);
    expect(r.stderr).toMatch(/^error: the following branches cannot be rewritten/m);
    expect(r.stderr).toMatch(/^ {2}topic-1$/m);
    expect(r.stderr).toMatch(/^ {2}topic-2$/m);
    expect(r.stderr).toMatch(/^hint: .* --update-refs=head/m);
    expect((await squash(t, ["--no-edit", "--update-refs=head", "start.."])).status).toBe(0);
  });

  itSquash('t3455-history-squash.sh: "advice.historyUpdateRefs silences the hint"', async () => {
    const dir = linear();
    h.ok(dir, "branch", "-f", "mid", "HEAD~1");
    const t = h.twins(dir);
    const r = await squash(t, ["start.."], { config: { "advice.historyUpdateRefs": "false" } });
    expect(r.stderr).toMatch(/^ {2}mid$/m);
    expect(r.stderr).not.toContain("hint:");
  });

  itSquash(
    't3455-history-squash.sh: "leaves tags and remote-tracking refs unchanged"',
    async () => {
      const dir = linear();
      h.ok(dir, "tag", "-f", "mark", "HEAD~1");
      h.ok(dir, "update-ref", "refs/remotes/origin/mark", "HEAD~1");
      const t = h.twins(dir);
      expect((await squash(t, ["--no-edit", "start.."])).status).toBe(0);
    },
  );

  /** A repository at start whose main gets the commits `build` makes. */
  const fromStart = (build: (dir: string) => void): string => {
    const dir = linear();
    h.ok(dir, "reset", "-q", "--hard", "start");
    build(dir);
    return dir;
  };
  const mergeNoFf = (dir: string, message: string, ...branches: string[]) => {
    h.tick();
    h.ok(dir, "merge", "-q", "--no-ff", "-m", message, ...branches);
  };
  const side = (dir: string, branch: string, file: string, contents: string, tag = false) => {
    h.ok(dir, "checkout", "-q", "-b", branch);
    tc(dir, branch, { file, contents, tag: tag ? branch : false });
    h.ok(dir, "checkout", "-q", "main");
  };

  itSquash(
    't3455-history-squash.sh: "squashes a range whose internal merge has a single base"',
    async () => {
      const dir = fromStart((d) => {
        tc(d, "before-side", { file: "file", contents: "b", tag: false });
        side(d, "inner-side", "inner", "x");
        tc(d, "after-side", { file: "file", contents: "c", tag: false });
        mergeNoFf(d, "merge", "inner-side");
        h.ok(d, "branch", "-D", "inner-side");
        tc(d, "after-merge", { file: "file", contents: "d", tag: false });
      });
      expect((await squash(h.twins(dir), ["--no-edit", "start.."])).status).toBe(0);
    },
  );

  itSquash(
    't3455-history-squash.sh: "folds a merge of a branch that forked at the base"',
    async () => {
      const dir = fromStart((d) => {
        side(d, "base-fork-side", "side", "x");
        tc(d, "base-fork-main", { file: "file", contents: "b", tag: false });
        mergeNoFf(d, "merge base-fork-side", "base-fork-side");
        h.ok(d, "branch", "-D", "base-fork-side");
        tc(d, "base-fork-tail", { file: "file", contents: "c", tag: false });
      });
      expect((await squash(h.twins(dir), ["--no-edit", "start.."])).status).toBe(0);
    },
  );

  itSquash(
    't3455-history-squash.sh: "refuses a merge whose other parent is outside the range"',
    async () => {
      let base = "";
      const dir = fromStart((d) => {
        side(d, "outside-parent", "outside", "x");
        tc(d, "outside-main", { file: "file", contents: "b", tag: false });
        base = h.ok(d, "rev-parse", "HEAD").trim();
        tc(d, "outside-mid", { file: "file", contents: "c", tag: false });
        mergeNoFf(d, "merge outside-parent", "outside-parent");
        h.ok(d, "branch", "-D", "outside-parent");
      });
      const r = await squash(h.twins(dir), [`${base}..`]);
      expect(r.stderr).toMatch(/parent .* of commit .* is outside the revision range/);
    },
  );

  itSquash('t3455-history-squash.sh: "folds a range whose tip is a merge commit"', async () => {
    const dir = fromStart((d) => {
      tc(d, "tipmerge-base", { file: "file", contents: "b", tag: false });
      side(d, "tipmerge-side", "side", "x");
      tc(d, "tipmerge-main", { file: "file", contents: "c", tag: false });
      mergeNoFf(d, "merge tipmerge-side", "tipmerge-side");
      h.ok(d, "branch", "-D", "tipmerge-side");
    });
    expect((await squash(h.twins(dir), ["--no-edit", "start.."])).status).toBe(0);
  });

  itSquash('t3455-history-squash.sh: "folds a range whose base is a merge commit"', async () => {
    let base = "";
    const dir = fromStart((d) => {
      side(d, "basemerge-side", "side", "x");
      tc(d, "basemerge-main", { file: "file", contents: "b", tag: false });
      mergeNoFf(d, "merge basemerge-side", "basemerge-side");
      h.ok(d, "branch", "-D", "basemerge-side");
      base = h.ok(d, "rev-parse", "HEAD").trim();
      tc(d, "basemerge-one", { file: "file", contents: "c", tag: false });
      tc(d, "basemerge-two", { file: "file", contents: "d", tag: false });
    });
    expect((await squash(h.twins(dir), ["--no-edit", `${base}..`])).status).toBe(0);
  });

  itSquash('t3455-history-squash.sh: "folds a range with two interior merges"', async () => {
    const dir = fromStart((d) => {
      tc(d, "two-merge-a", { file: "file", contents: "a1", tag: false });
      side(d, "two-merge-s1", "s1", "x");
      mergeNoFf(d, "merge s1", "two-merge-s1");
      tc(d, "two-merge-b", { file: "file", contents: "b1", tag: false });
      side(d, "two-merge-s2", "s2", "y");
      mergeNoFf(d, "merge s2", "two-merge-s2");
      h.ok(d, "branch", "-D", "two-merge-s1", "two-merge-s2");
    });
    expect((await squash(h.twins(dir), ["--no-edit", "start.."])).status).toBe(0);
  });

  itSquash('t3455-history-squash.sh: "folds a range with a nested merge"', async () => {
    const dir = fromStart((d) => {
      h.ok(d, "checkout", "-q", "-b", "nested-outer");
      tc(d, "nested-outer", { file: "outer", contents: "x", tag: false });
      h.ok(d, "checkout", "-q", "-b", "nested-inner");
      tc(d, "nested-inner", { file: "inner", contents: "y", tag: false });
      h.ok(d, "checkout", "-q", "nested-outer");
      mergeNoFf(d, "merge inner", "nested-inner");
      h.ok(d, "checkout", "-q", "main");
      tc(d, "nested-main", { file: "file", contents: "b1", tag: false });
      mergeNoFf(d, "merge outer", "nested-outer");
      h.ok(d, "branch", "-D", "nested-outer", "nested-inner");
    });
    expect((await squash(h.twins(dir), ["--no-edit", "start.."])).status).toBe(0);
  });

  itSquash('t3455-history-squash.sh: "folds a range with an octopus merge"', async () => {
    const dir = fromStart((d) => {
      tc(d, "octo-base", { file: "file", contents: "a1", tag: false });
      side(d, "octo-1", "o1", "x");
      side(d, "octo-2", "o2", "y");
      mergeNoFf(d, "octopus", "octo-1", "octo-2");
      h.ok(d, "branch", "-D", "octo-1", "octo-2");
    });
    expect((await squash(h.twins(dir), ["--no-edit", "start.."])).status).toBe(0);
  });

  itSquash(
    't3455-history-squash.sh: "refuses an octopus merge with an arm forked before the base"',
    async () => {
      let base = "";
      const dir = fromStart((d) => {
        side(d, "octo-pre", "pside", "x", true);
        tc(d, "octo-pre-main", { file: "file", contents: "b1" });
        base = h.ok(d, "rev-parse", "HEAD").trim();
        side(d, "octo-within", "wside", "y");
        mergeNoFf(d, "octopus", "octo-pre", "octo-within");
        h.ok(d, "branch", "-D", "octo-pre", "octo-within");
      });
      const r = await squash(h.twins(dir), [`${base}..`]);
      expect(r.stderr).toMatch(/parent .* of commit .* is outside the revision range/);
    },
  );

  itSquash(
    't3455-history-squash.sh: "refuses when a descendant above the range is a merge"',
    async () => {
      const dir = fromStart((d) => {
        tc(d, "desc-one", { file: "file", contents: "b", tag: false });
        tc(d, "desc-two", { file: "file", contents: "c", tag: false });
        h.ok(d, "tag", "desc-tip");
        side(d, "desc-above", "above", "x");
        tc(d, "desc-main", { file: "file", contents: "d", tag: false });
        mergeNoFf(d, "merge desc-above", "desc-above");
        h.ok(d, "branch", "-D", "desc-above");
      });
      const r = await squash(h.twins(dir), ["--no-edit", "start..desc-tip"]);
      expect(r.stderr).toContain("merge commits is not supported");
    },
  );

  itSquash(
    't3455-history-squash.sh: "refuses to fold a range a ref points into at a merge"',
    async () => {
      const dir = fromStart((d) => {
        tc(d, "refmerge-base", { file: "file", contents: "b", tag: false });
        side(d, "refmerge-side", "side", "x");
        tc(d, "refmerge-main", { file: "file", contents: "c", tag: false });
        mergeNoFf(d, "interior merge", "refmerge-side");
        h.ok(d, "branch", "-D", "refmerge-side");
        h.ok(d, "branch", "at-merge", "HEAD");
        tc(d, "refmerge-tail", { file: "file", contents: "d", tag: false });
      });
      const r = await squash(h.twins(dir), ["start.."]);
      expect(r.stderr).toMatch(/^ {2}at-merge$/m);
    },
  );

  // beyond t3455: a bare repository, a dry run of an interior range, a failing editor,
  // an unknown revision, an unknown option
  itSquash("squash in a bare repository edits COMMIT_EDITMSG there", async () => {
    const bare = join(h.root(), `bare-${h.next()}.git`);
    h.ok(h.root(), "clone", "-q", "--bare", linear(), bare);
    h.markBare(bare);
    const t = h.twins(bare);
    expect((await squash(t, ["start..HEAD~"], { messages: ["squashed"], bare: true })).status).toBe(
      0,
    );
    expect((await squash(t, ["--no-edit", "--dry-run", "start.."], { bare: true })).status).toBe(0);
  });

  itSquash("squash --dry-run of an interior range lists every ref", async () => {
    const dir = linear();
    h.ok(dir, "branch", "other", "HEAD");
    h.ok(dir, "checkout", "-q", "--detach");
    const t = h.twins(dir);
    const r = await squash(t, ["--no-edit", "-n", "start..HEAD~"]);
    expect(r.stdout.split("\n").filter(Boolean)).toHaveLength(3);
  });

  itSquash("squash: a failing editor writes nothing", async () => {
    const t = h.twins(linear());
    expect((await squash(t, ["start.."], { failingEditor: true })).status).not.toBe(0);
  });

  itSquash("squash: --not flips the revisions after it, in argument order", async () => {
    let t = h.twins(linear());
    expect((await squash(t, ["--no-edit", "main~3..main", "--not", "main~1"])).status).toBe(255);
    t = h.twins(linear());
    expect((await squash(t, ["--no-edit", "main", "--not", "main~2"])).status).toBe(0);
    t = h.twins(linear());
    expect((await squash(t, ["--no-edit", "--not", "main~3", "--not", "main"])).status).toBe(0);
  });

  itSquash("squash: an unknown revision and an unknown option", async () => {
    const t = h.twins(linear());
    expect((await squash(t, ["nowhere..HEAD"])).status).not.toBe(0);
    expect((await squash(t, ["--frobnicate", "start.."])).status).not.toBe(0);
  });

  // test_squash_gpg_sign: [commit.gpgsign, options, signs]
  const signMatrix: [string, string[], boolean][] = [
    ["false", [], false],
    ["true", [], true],
    ["false", ["--gpg-sign"], true],
    ["true", ["--no-gpg-sign"], false],
    ["true", ["--gpg-sign", "--no-gpg-sign"], false],
    ["false", ["--no-gpg-sign", "--gpg-sign"], true],
  ];
  const fourCommits = () => {
    const dir = h.repository();
    for (const m of ["first", "second", "third", "fourth"]) tc(dir, m);
    return dir;
  };
  for (const [conf, args, signs] of signMatrix) {
    const will = signs ? "will" : "will not";
    itSigning(
      `t3455-history-squash.sh: 'squash ${args.join(" ")} with commit.gpgsign=${conf} ${will} sign rewritten history'`,
      async () => {
        const t = h.twins(fourCommits());
        await squash(t, ["--no-edit", ...args, "HEAD~3..HEAD~1"], {
          config: { "gpg.program": h.fakeGpg(), "commit.gpgsign": conf },
        });
        for (const rev of ["HEAD~", "HEAD"]) {
          expect(
            h.ok(t.ours, "cat-file", "commit", rev).match(/^gpgsig(-sha256)? /m) !== null,
          ).toBe(signs);
        }
      },
    );
  }

  itSigning(
    't3455-history-squash.sh: "squash uses an explicit signing key for rewritten history"',
    async () => {
      const t = h.twins(fourCommits());
      await squash(t, ["--no-edit", "-SB7227189", "HEAD~3..HEAD~1"], {
        config: { "gpg.program": h.fakeGpg() },
      });
    },
  );
}

/**
 * `git pull --rebase` against native git (t5520-pull): the fork point pull.c finds in the
 * upstream's reflog before fetching (`get_rebase_fork_point`, `--onto <fetched> <fork
 * point>`), a detached HEAD pulled without refspec (fetched first, then git's refusal),
 * `--rebase=merges|interactive` and `pull.rebase`/`branch.<name>.rebase` read as
 * rebase.c's `rebase_parse_value` reads them. Remotes are local (`.`, a path).
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { PullCommand } from "../src/index.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import { NATIVE_25X, PullTwins } from "./pull-native-support.js";
import { gitRun } from "./status-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

let root: string;
let t: PullTwins;

const put = (dir: string, path: string, text: string) => writeFileSync(join(dir, path), text);

/**
 * The reflogs of HEAD and every ref (`%gs` with the new value). git 2.43 logs a rebase's
 * `merge` step under the last pick's action (`(pick)`, sequencer.c's stale
 * `opts->reflog_message`), 2.5x and ours as `(merge)`: under 2.43 both read `(merge)`
 * (statewalker/webrun-vcs#597).
 */
function reflogs(dir: string): string {
  const refs = t
    .git(dir, "for-each-ref", "--format=%(refname)")
    .split("\n")
    .filter((r) => r !== "" && !r.startsWith("refs/tags/"));
  return ["HEAD", ...refs]
    .map((ref) => {
      const r = gitRun(root, dir, ["reflog", "show", "--format=%H %gs", ref, "--"]);
      const log = r.status === 0 ? r.stdout : "";
      return `${ref}\n${NATIVE_25X ? log : log.replace(/ \(pick\): (Merge )/g, " (merge): $1")}`;
    })
    .join("\n");
}

describeGit(
  "git pull --rebase: fork point, detached HEAD, modes (t5520-pull)",
  { timeout: 120_000 },
  () => {
    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), "pull-rebase-modes-native-"));
      t = new PullTwins(root);
    });
    afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

    /** t5520's `--rebase` setup: `to-rebase` (file2) at before-rebase, `copy` changed `file`. */
    const beforeRebase = (dir: string) => {
      t.git(dir, "init", "-q", "-b", "main");
      put(dir, "file", "file\n");
      t.git(dir, "add", "file");
      t.git(dir, "commit", "-q", "-m", "original");
      t.git(dir, "branch", "to-rebase");
      put(dir, "file", "modified again\n");
      t.git(dir, "commit", "-q", "-a", "-m", "file");
      t.git(dir, "branch", "copy");
      t.git(dir, "checkout", "-q", "to-rebase");
      put(dir, "file2", "new\n");
      t.git(dir, "add", "file2");
      t.git(dir, "commit", "-q", "-m", "new file");
      t.git(dir, "tag", "before-rebase");
    };

    /** t5520's "preserve merge setup": keep-merge (file3.t) merged into to-rebase. */
    const beforePreserve = (dir: string) => {
      beforeRebase(dir);
      t.git(dir, "checkout", "-q", "-b", "keep-merge", "main^");
      put(dir, "file3.t", "file3\n");
      t.git(dir, "add", "file3.t");
      t.git(dir, "commit", "-q", "-m", "file3");
      t.git(dir, "checkout", "-q", "to-rebase");
      t.git(dir, "merge", "-q", "--no-edit", "keep-merge");
      t.git(dir, "tag", "before-preserve-rebase");
    };

    /**
     * t5520's "--rebase with rebased upstream" setup: `to-rebase` flattened onto `copy` (as the
     * tests before it leave it), `me` is `.`, fetched while `copy` was at copy-orig; `copy` is
     * then rewritten (reset to its parent, a conflicting commit), and `to-rebase` gets one more
     * commit (to-rebase-orig).
     */
    const rebasedUpstream = (dir: string) => {
      beforePreserve(dir);
      t.git(dir, "rebase", "-q", "copy");
      t.git(dir, "remote", "add", "-f", "me", ".");
      t.git(dir, "checkout", "-q", "copy");
      t.git(dir, "tag", "copy-orig");
      t.git(dir, "reset", "-q", "--hard", "HEAD^");
      put(dir, "file", "conflicting modification\n");
      t.git(dir, "commit", "-q", "-m", "conflict", "file");
      t.git(dir, "checkout", "-q", "to-rebase");
      put(dir, "file2", "file\n");
      t.git(dir, "commit", "-q", "-m", "to-rebase", "file2");
      t.git(dir, "tag", "to-rebase-orig");
    };

    const twin = async (
      label: string,
      build: (dir: string) => void,
      args: string[],
      set: (p: PullCommand) => PullCommand,
      extra: Record<string, string> = {},
    ) => {
      const dirs = t.pair(build);
      const native = t.run(dirs.n, ["pull", ...args], extra);
      const ours = await t.outcome(async () => set((await t.ours(dirs.o, extra)).pull()).call());
      t.expectSame(label, dirs, native, ours);
      expect(reflogs(dirs.o), label).toBe(reflogs(dirs.n));
      return { dirs, native, ours };
    };

    it('t5520-pull.sh: "--rebase with rebased upstream"', async () => {
      const { dirs, native } = await twin(
        "rebased upstream",
        rebasedUpstream,
        ["--rebase", "me", "copy"],
        (p) => p.setRebase(true).setRemote("me").setRemoteBranchName("copy"),
      );
      expect(native.status).toBe(0);
      expect(t.git(dirs.o, "show", "HEAD:file")).toBe("conflicting modification\n");
    });

    it('t5520-pull.sh: "--rebase -f with rebased upstream"', async () => {
      await twin(
        "rebased upstream -f",
        rebasedUpstream,
        ["--rebase", "--force", "me", "copy"],
        (p) => p.setRebase(true).setForce(true).setRemote("me").setRemoteBranchName("copy"),
      );
    });

    it('t5520-pull.sh: "--rebase with rebased default upstream"', async () => {
      await twin(
        "rebased default upstream",
        (dir) => {
          rebasedUpstream(dir);
          t.git(dir, "update-ref", "refs/remotes/me/copy", "copy-orig");
          t.git(dir, "checkout", "-q", "--track", "-b", "to-rebase2", "me/copy");
          t.git(dir, "reset", "-q", "--hard", "to-rebase-orig");
        },
        ["--rebase"],
        (p) => p.setRebase(true),
      );
    });

    it('t5520-pull.sh: "rebased upstream + fetch + pull --rebase"', async () => {
      await twin(
        "rebased upstream + fetch",
        (dir) => {
          rebasedUpstream(dir);
          t.git(dir, "update-ref", "refs/remotes/me/copy", "copy-orig");
          t.git(dir, "checkout", "-q", "--track", "-b", "to-rebase3", "me/copy");
          t.git(dir, "reset", "-q", "--hard", "to-rebase-orig");
          t.git(dir, "fetch", "-q");
        },
        ["--rebase"],
        (p) => p.setRebase(true),
      );
    });

    it("pull --rebase with a fork point the fetched head contains (dropped, as get_rebase_newbase_and_upstream)", async () => {
      await twin(
        "fork point kept upstream",
        (dir) => {
          beforeRebase(dir);
          t.git(dir, "remote", "add", "-f", "me", ".");
          t.git(dir, "checkout", "-q", "copy");
          put(dir, "file", "more\n");
          t.git(dir, "commit", "-q", "-a", "-m", "more");
          t.git(dir, "checkout", "-q", "to-rebase");
        },
        ["--rebase", "me", "copy"],
        (p) => p.setRebase(true).setRemote("me").setRemoteBranchName("copy"),
      );
    });

    for (const rebase of [undefined, "true"]) {
      it(`pull with a detached HEAD and no refspec fetches, then refuses${rebase ? " (pull.rebase=true)" : ""}`, async () => {
        const src = join(root, `detached-src-${rebase ?? "merge"}`);
        t.git(root, "init", "-q", "-b", "main", src);
        put(src, "file", "file\n");
        t.git(src, "add", "file");
        t.git(src, "commit", "-q", "-m", "original");
        const { native } = await twin(
          "detached",
          (dir) => {
            t.git(dir, "clone", "-q", src, ".");
            t.git(dir, "checkout", "-q", "--detach");
            if (rebase) t.git(dir, "config", "pull.rebase", rebase);
          },
          [],
          (p) => p,
        );
        expect(native.status).toBe(1);
        expect(native.stderr).toContain("You are not currently on a branch.");
      });
    }

    it("pull with a detached HEAD fetches what the source got since the clone, then refuses", async () => {
      const src = join(root, "detached-src-moved");
      t.git(root, "init", "-q", "-b", "main", src);
      put(src, "file", "file\n");
      t.git(src, "add", "file");
      t.git(src, "commit", "-q", "-m", "original");
      const dirs = t.pair((dir) => {
        t.git(dir, "clone", "-q", src, ".");
        t.git(dir, "checkout", "-q", "--detach");
      });
      put(src, "file", "changed\n");
      t.git(src, "commit", "-q", "-a", "-m", "changed");
      const native = t.run(dirs.n, ["pull"]);
      const ours = await t.outcome(async () => (await t.ours(dirs.o)).pull().call());
      t.expectSame("detached moved", dirs, native, ours);
      expect(native.status).toBe(1);
      expect(t.git(dirs.o, "rev-parse", "refs/remotes/origin/main")).toBe(
        t.git(src, "rev-parse", "main"),
      );
    });

    it('t5520-pull.sh: "--rebase overrides pull.rebase=merges and flattens keep-merge"', async () => {
      await twin(
        "--rebase over pull.rebase=merges",
        (dir) => {
          beforePreserve(dir);
          t.git(dir, "config", "pull.rebase", "merges");
        },
        ["--rebase", ".", "copy"],
        (p) => p.setRebase(true).setRemote(".").setRemoteBranchName("copy"),
      );
    });

    it("pull --rebase=merges keeps keep-merge", async () => {
      const { dirs, native } = await twin(
        "--rebase=merges",
        beforePreserve,
        ["--rebase=merges", ".", "copy"],
        (p) => p.setRebase("merges").setRemote(".").setRemoteBranchName("copy"),
      );
      expect(native.status).toBe(0);
      expect(t.git(dirs.o, "rev-list", "--count", "--merges", "copy..HEAD")).toBe("1\n");
    });

    for (const value of ["merges", "m"]) {
      it(`pull.rebase=${value} keeps keep-merge`, async () => {
        await twin(
          `pull.rebase=${value}`,
          (dir) => {
            beforePreserve(dir);
            t.git(dir, "config", "pull.rebase", value);
          },
          [".", "copy"],
          (p) => p.setRemote(".").setRemoteBranchName("copy"),
        );
      });
    }

    it("branch.to-rebase.rebase=merges over pull.rebase=false", async () => {
      await twin(
        "branch.to-rebase.rebase=merges",
        (dir) => {
          beforePreserve(dir);
          t.git(dir, "config", "pull.rebase", "false");
          t.git(dir, "config", "branch.to-rebase.rebase", "merges");
        },
        [".", "copy"],
        (p) => p.setRemote(".").setRemoteBranchName("copy"),
      );
    });

    const failingEditor = (text: string) => (dir: string) => {
      beforePreserve(dir);
      put(dir, "fake-editor", `#!/bin/sh\necho ${text} >fake.out\nfalse\n`);
      t.git(dir, "update-index", "--chmod=+x", "--add", "fake-editor");
      t.git(dir, "commit", "-q", "-m", "editor");
    };

    it('t5520-pull.sh: "pull.rebase=interactive"', async () => {
      const { dirs, native } = await twin(
        "pull.rebase=interactive",
        (dir) => {
          failingEditor("I was here")(dir);
          t.git(dir, "config", "pull.rebase", "interactive");
        },
        [".", "copy"],
        (p) => p.setRemote(".").setRemoteBranchName("copy"),
        { GIT_SEQUENCE_EDITOR: "./fake-editor" },
      );
      expect(native.status).not.toBe(0);
      expect(t.git(dirs.o, "show", ":fake-editor").length).toBeGreaterThan(0);
    });

    it('t5520-pull.sh: "pull --rebase=i"', async () => {
      await twin(
        "--rebase=i",
        failingEditor("I was here, too"),
        ["--rebase=i", ".", "copy"],
        (p) => p.setRebase("interactive").setRemote(".").setRemoteBranchName("copy"),
        { GIT_SEQUENCE_EDITOR: "./fake-editor" },
      );
    });

    it("pull --rebase=interactive with a sequence editor that keeps the list", async () => {
      await twin(
        "--rebase=interactive :",
        beforeRebase,
        ["--rebase=interactive", ".", "copy"],
        (p) => p.setRebase("interactive").setRemote(".").setRemoteBranchName("copy"),
        { GIT_SEQUENCE_EDITOR: "true" },
      );
    });

    for (const value of ["invalid", "preserve", "p"]) {
      it(`t5520-pull.sh: "pull.rebase=invalid fails" (${value})`, async () => {
        const { native } = await twin(
          `pull.rebase=${value}`,
          (dir) => {
            beforePreserve(dir);
            t.git(dir, "config", "pull.rebase", value);
          },
          [".", "copy"],
          (p) => p.setRemote(".").setRemoteBranchName("copy"),
        );
        expect(native.status).toBe(128);
      });
    }

    for (const [flag, rebase] of [
      ["--rebase", true],
      ["--no-rebase", false],
    ] as const) {
      it(`pull ${flag} reads no invalid pull.rebase (config_get_rebase only without the option)`, async () => {
        const { native } = await twin(
          `${flag} over pull.rebase=invalid`,
          (dir) => {
            beforePreserve(dir);
            t.git(dir, "config", "pull.rebase", "invalid");
          },
          [flag, ".", "copy"],
          (p) => p.setRebase(rebase).setRemote(".").setRemoteBranchName("copy"),
        );
        expect(native.status).toBe(0);
      });
    }

    it("branch.<name>.rebase=invalid fails over a valid pull.rebase", async () => {
      await twin(
        "branch rebase invalid",
        (dir) => {
          beforePreserve(dir);
          t.git(dir, "config", "pull.rebase", "true");
          t.git(dir, "config", "branch.to-rebase.rebase", "nope");
        },
        [".", "copy"],
        (p) => p.setRemote(".").setRemoteBranchName("copy"),
      );
    });
  },
);

/**
 * An old value of the wrong width in a ref batch (statewalker/webrun-vcs#923), as native twins
 * of `git update-ref --stdin` on a SHA-256 repository: git refuses `update`, `delete` and
 * `verify` with a 40-hex old value as malformed (`fatal: update <ref>: invalid <old-oid>:
 * <value>`, 2.43's `<oldvalue>`) before any lock or hook call, and so does our batch
 * (`invalid-object-id`, never `mismatch`). Compared: the outcome, the refs, packed-refs and
 * the `refs/` tree (files), the reference-transaction hook's calls (none) and the reflogs.
 *
 * Runs against the git on PATH (files, and reftable from 2.45) and `$GIT3` (both).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BatchResult, RefCommand } from "@statewalker/vcs-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  git3,
  type NativeGit,
  PATH_GIT,
  RefTwins,
  refusalOf,
  supportsFormat,
} from "./jgit-refs-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const gits: NativeGit[] = [PATH_GIT, ...(git3() ? [git3() as NativeGit] : [])];

/** A SHA-1 id (the empty blob's) that names nothing in the SHA-256 fixture. */
const SHA1_ID = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

type Case = {
  title: string;
  /** The update-ref --stdin line, `$A`/`$B` the fixture's commits, `$S1` the SHA-1 id */
  line: string;
  command: (ids: { A: string; B: string }) => RefCommand;
};

const CASES: Case[] = [
  {
    title: "update with a SHA-1-wide old value",
    line: "update refs/heads/master $B $S1",
    command: ({ B }) => ({ name: "refs/heads/master", old: SHA1_ID, new: B }),
  },
  {
    title: "delete with a SHA-1-wide old value",
    line: "delete refs/heads/master $S1",
    command: () => ({ name: "refs/heads/master", old: SHA1_ID, new: null }),
  },
  {
    title: "update of a missing ref with a SHA-1-wide old value",
    line: "update refs/heads/other $B $S1",
    command: ({ B }) => ({ name: "refs/heads/other", old: SHA1_ID, new: B }),
  },
  {
    title: "a SHA-1-wide old value after a valid update in one transaction",
    line: "update refs/heads/side $B $A\nupdate refs/heads/master $B $S1",
    command: ({ B }) => ({ name: "refs/heads/master", old: SHA1_ID, new: B }),
  },
  {
    // a root ref alone takes the stores' own path, not planRefBatch's
    title: "update of a root ref (ORIG_HEAD) with a SHA-1-wide old value",
    line: "update ORIG_HEAD $B $S1",
    command: ({ B }) => ({ name: "ORIG_HEAD", old: SHA1_ID, new: B }),
  },
];

for (const git of gits) {
  for (const format of ["files", "reftable"] as const) {
    describe.skipIf(!supportsFormat(git, format))(
      `ref batch old value of the wrong width, SHA-256 (${git.label}, ${format})`,
      () => {
        let root = "";
        beforeEach(() => {
          root = mkdtempSync(join(tmpdir(), "ref-old-width-"));
        });
        afterEach(() => removeTempDir(root), CLEANUP_TIMEOUT);

        for (const c of CASES) {
          it(c.title, async () => {
            const twins = new RefTwins(root, git, format, { objectFormat: "sha256" });
            const { A, B } = twins.objects();
            expect(A).toHaveLength(64);
            twins.g(twins.base, ["update-ref", "refs/heads/master", A]);
            twins.g(twins.base, ["update-ref", "refs/heads/side", A]);
            twins.g(twins.base, ["update-ref", "ORIG_HEAD", A]);
            twins.split();
            twins.resetHookLogs();

            const lines = c.line.replaceAll("$A", A).replaceAll("$B", B).replaceAll("$S1", SHA1_ID);
            const r = twins.run(
              twins.theirs,
              ["update-ref", "--stdin"],
              `start\n${lines}\nprepare\ncommit\n`,
            );
            expect(r.status).toBe(128);
            const refusal = refusalOf(r.stderr);

            const refs = await twins.oursRefs();
            const commands: RefCommand[] = lines.split("\n").map((line, i, all) => {
              if (i === all.length - 1) return c.command({ A, B });
              const [, name, nu, old] = line.split(" ") as [string, string, string, string];
              return { name, old, new: nu };
            });
            const ours: BatchResult = await refs.batch(
              commands,
              format === "files" ? { loose: true } : {},
            );

            expect(ours.ok).toBe(false);
            expect(refusal).toEqual({
              name: c.command({ A, B }).name,
              reason: "invalid-object-id",
            });
            expect(ours.rejected).toContainEqual(refusal);
            expect(ours.rejected.map((x) => x.reason)).not.toContain("mismatch");
            expect(twins.listing(twins.ours)).toBe(twins.listing(twins.theirs));
            if (format === "files") {
              expect(twins.packedRefs(twins.ours)).toBe(twins.packedRefs(twins.theirs));
              expect(twins.refsTree(twins.ours)).toEqual(twins.refsTree(twins.theirs));
            }
            // refused while parsing: no hook call in either
            expect(twins.ourHookLog).toEqual(twins.theirHookLog());
            expect(twins.ourHookLog).toEqual([]);
            expect(twins.reflogs(twins.ours)).toEqual(twins.reflogs(twins.theirs));
            const origHead = (dir: string) => twins.g(dir, ["rev-parse", "ORIG_HEAD"]);
            expect(origHead(twins.ours)).toBe(origHead(twins.theirs));
          });
        }
      },
    );
  }
}

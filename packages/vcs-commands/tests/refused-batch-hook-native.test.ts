/**
 * Native twins of the reference-transaction hook's lines when git refuses a transaction while
 * preparing it (statewalker/webrun-vcs#630, follow-up of the JGit ref-store twins, #628).
 *
 * - A symbolic root ref (`ORIG_HEAD` naming a branch) updated with an old value it does not
 *   have: 2.5x's hook hears `preparing` with the name as asked (`ORIG_HEAD`), never the
 *   branch the update would go through to; 2.43 has no `preparing`.
 * - `files_transaction_prepare` locks the updates in order and queues each deletion in a
 *   nested packed-refs transaction; a refusal found while locking (an old-value mismatch, a
 *   conflict with a loose ref) aborts it holding the deletions before the refused update.
 *   git 2.5x checks names against the packed refs (and a new ref against a new one under it,
 *   the parent first) only after every update is locked (`refs_verify_refnames_available`),
 *   so such a conflict aborts it holding every deletion; 2.43 found those while locking.
 * - A deletion through a symbolic ref (no `no-deref`) is split (`split_symref_update`): the
 *   symref's own update is log-only, never queued, and its referent's deletion is appended
 *   to the transaction, so it is queued only when the refusal comes after every update was
 *   locked (statewalker/webrun-vcs#681).
 *
 * - A held lock: git locks each update's own name at its index (`lock_raw_ref`) before it
 *   reads it, so a held `<symref>.lock` fails there, holding only the deletions before it,
 *   while the referent of an update through a symbolic ref is locked at its appended slot,
 *   after every command (statewalker/webrun-vcs#743).
 *
 * Batches run through `git update-ref --stdin` (one start/prepare/commit transaction) and
 * our files store's `batch`.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  git3,
  IDENT,
  type NativeGit,
  PATH_GIT,
  RefTwins,
  refusalOf,
  supportsFormat,
} from "./jgit-refs-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const gits = [PATH_GIT, git3()].filter((g): g is NativeGit => g !== undefined);

type Ids = { A: string; B: string };

/** A transaction's lines (`update-ref --stdin`) and our commands for it. */
interface Step {
  kind: "delete" | "create" | "update";
  name: string;
  value?: keyof Ids;
  old?: keyof Ids;
  /** `option no-deref`: the symbolic ref itself */
  noDeref?: boolean;
}

const del = (name: string): Step => ({ kind: "delete", name });
const create = (name: string): Step => ({ kind: "create", name, value: "A" });

/**
 * Packed: b, d1, d2, p, pc/y, z (at A); loose: d3, q/y, refs/stash (at A), master (at B),
 * sym (`ref: refs/heads/d3`), chain (`ref: refs/heads/sym`), d4 (at A), sym4
 * (`ref: refs/heads/d4`), symb (`ref: refs/heads/b`), symm (`ref: refs/heads/master`, HEAD's
 * branch).
 */
function setup(t: RefTwins, ids: Ids): void {
  t.writeGitFile(
    "packed-refs",
    `# pack-refs with: peeled fully-peeled sorted \n${["b", "d1", "d2", "p", "pc/y", "z"]
      .map((n) => `${ids.A} refs/heads/${n}\n`)
      .join("")}`,
  );
  t.writeGitFile("refs/heads/d3", `${ids.A}\n`);
  t.writeGitFile("refs/heads/q/y", `${ids.A}\n`);
  t.writeGitFile("refs/stash", `${ids.A}\n`);
  t.writeGitFile("refs/heads/master", `${ids.B}\n`);
  t.writeGitFile("refs/heads/sym", "ref: refs/heads/d3\n");
  t.writeGitFile("refs/heads/chain", "ref: refs/heads/sym\n");
  t.writeGitFile("refs/heads/d4", `${ids.A}\n`);
  t.writeGitFile("refs/heads/sym4", "ref: refs/heads/d4\n");
  t.writeGitFile("refs/heads/symb", "ref: refs/heads/b\n");
  t.writeGitFile("refs/heads/symm", "ref: refs/heads/master\n");
}

const update = (name: string): Step => ({ kind: "update", name, value: "B" });

const CASES: Record<string, Step[]> = {
  "a new ref under a packed ref, deletions before and after it": [
    del("refs/heads/d1"),
    create("refs/heads/p/x"),
    del("refs/heads/d2"),
    del("refs/heads/d3"),
  ],
  "two new refs in D/F conflict, the parent first": [
    del("refs/heads/d1"),
    create("refs/heads/n"),
    del("refs/heads/d3"),
    create("refs/heads/n/x"),
    del("refs/heads/d2"),
  ],
  "two new refs in D/F conflict, the child first": [
    del("refs/heads/d1"),
    create("refs/heads/n/x"),
    del("refs/heads/d3"),
    create("refs/heads/n"),
    del("refs/heads/d2"),
  ],
  "a new ref under a loose ref": [
    del("refs/heads/d1"),
    create("refs/heads/d3/x"),
    del("refs/heads/d2"),
  ],
  "a packed conflict, then an old-value mismatch": [
    del("refs/heads/d1"),
    create("refs/heads/p/x"),
    del("refs/heads/d2"),
    { kind: "update", name: "refs/heads/z", value: "B", old: "B" },
    del("refs/heads/d3"),
  ],
  "a new ref under a loose ref two levels deep (refs/stash)": [
    del("refs/heads/d1"),
    create("refs/stash/x"),
    del("refs/heads/d2"),
  ],
  "a new parent after the deletion of its loose child": [
    del("refs/heads/d1"),
    del("refs/heads/q/y"),
    create("refs/heads/q"),
    del("refs/heads/d2"),
  ],
  "a new parent after the deletion of its packed child": [
    del("refs/heads/d1"),
    del("refs/heads/pc/y"),
    create("refs/heads/pc"),
    del("refs/heads/d3"),
  ],
  "a new parent after an update of its packed child": [
    del("refs/heads/d1"),
    { kind: "update", name: "refs/heads/pc/y", value: "B", old: "A" },
    create("refs/heads/pc"),
    del("refs/heads/d3"),
  ],
  "a new parent before the deletion of its packed child": [
    del("refs/heads/d1"),
    create("refs/heads/pc"),
    del("refs/heads/pc/y"),
    del("refs/heads/d3"),
  ],
  "a packed parent updated after its new child": [
    del("refs/heads/d1"),
    create("refs/heads/p/x"),
    del("refs/heads/d2"),
    { kind: "update", name: "refs/heads/p", value: "B", old: "A" },
    del("refs/heads/d3"),
  ],
  "a packed parent deleted after its new child": [
    del("refs/heads/d1"),
    create("refs/heads/p/x"),
    del("refs/heads/d2"),
    del("refs/heads/p"),
    del("refs/heads/d3"),
  ],
  "a missing ref deleted under a packed ref, then a mismatch": [
    del("refs/heads/d1"),
    del("refs/heads/p/x"),
    del("refs/heads/d2"),
    { kind: "update", name: "refs/heads/z", value: "B", old: "B" },
  ],
  "HEAD updated through to its branch with a wrong old value": [
    { kind: "update", name: "HEAD", value: "B", old: "A" },
    del("refs/heads/d1"),
    del("refs/heads/d2"),
  ],
  "a deletion through a symbolic ref, then a mismatch": [
    del("refs/heads/d1"),
    del("refs/heads/sym"),
    del("refs/heads/d2"),
    { kind: "update", name: "refs/heads/z", value: "B", old: "B" },
  ],
  "a deletion through a symbolic ref, then a packed conflict": [
    del("refs/heads/d1"),
    del("refs/heads/sym"),
    del("refs/heads/d2"),
    create("refs/heads/p/x"),
  ],
  "a deletion through a symbolic ref with a wrong old value": [
    del("refs/heads/d1"),
    { kind: "delete", name: "refs/heads/sym", old: "B" },
    del("refs/heads/d2"),
  ],
  // (a chain is followed one level per appended update: d3 is appended after d4)
  "a deletion through a chain of symbolic refs with a wrong old value": [
    del("refs/heads/d1"),
    { kind: "delete", name: "refs/heads/chain", old: "B" },
    del("refs/heads/sym4"),
  ],
  "a deletion through a chain of symbolic refs, then one through a symbolic ref, then a packed conflict":
    [
      del("refs/heads/d1"),
      del("refs/heads/chain"),
      del("refs/heads/sym4"),
      create("refs/heads/p/x"),
    ],
  "a no-deref deletion of a symbolic ref, then a mismatch": [
    del("refs/heads/d1"),
    { kind: "delete", name: "refs/heads/sym", noDeref: true },
    del("refs/heads/d2"),
    { kind: "update", name: "refs/heads/z", value: "B", old: "B" },
  ],
  "a no-deref deletion of a symbolic ref, then a packed conflict": [
    del("refs/heads/d1"),
    { kind: "delete", name: "refs/heads/sym", noDeref: true },
    del("refs/heads/d2"),
    create("refs/heads/p/x"),
  ],
  "deletions, then a packed conflict": [
    del("refs/heads/d1"),
    del("refs/heads/d2"),
    create("refs/heads/p/x"),
  ],
};

/**
 * Transactions refused on a held lock (an empty `<ref>.lock` left in both twins): the lock
 * held, then the steps (statewalker/webrun-vcs#743).
 *
 * A name conflict on the symbolic ref's own name (a loose ref at an ancestor of its name, a
 * directory of loose refs or of an earlier update's lock at its path) cannot occur: the
 * symbolic ref is a loose file, so no loose file sits at an ancestor and nothing lives below
 * it, and an earlier update below its name fails its own lock first (its directory is that
 * file). Only its lock can fail at its own index.
 */
const LOCK_CASES: Record<string, { lock: string; steps: Step[] }> = {
  "an update through a symbolic ref whose own lock is held": {
    lock: "refs/heads/sym",
    steps: [del("refs/heads/d1"), update("refs/heads/sym"), del("refs/heads/d2")],
  },
  "an update through a symbolic ref whose referent's lock is held": {
    lock: "refs/heads/d3",
    steps: [del("refs/heads/d1"), update("refs/heads/sym"), del("refs/heads/d2")],
  },
  "an update through a symbolic ref whose packed referent's lock is held": {
    lock: "refs/heads/b",
    steps: [del("refs/heads/d1"), update("refs/heads/symb"), del("refs/heads/d2")],
  },
  "a deletion through a symbolic ref whose own lock is held": {
    lock: "refs/heads/sym",
    steps: [del("refs/heads/d1"), del("refs/heads/sym"), del("refs/heads/d2")],
  },
  "a deletion through a symbolic ref whose referent's lock is held": {
    lock: "refs/heads/d3",
    steps: [del("refs/heads/d1"), del("refs/heads/sym"), del("refs/heads/d2")],
  },
  "an update through a chain whose first level's lock is held": {
    lock: "refs/heads/chain",
    steps: [del("refs/heads/d1"), update("refs/heads/chain"), del("refs/heads/d2")],
  },
  "an update through a chain whose middle level's lock is held": {
    lock: "refs/heads/sym",
    steps: [del("refs/heads/d1"), update("refs/heads/chain"), del("refs/heads/d2")],
  },
  "an update through a chain whose referent's lock is held": {
    lock: "refs/heads/d3",
    steps: [del("refs/heads/d1"), update("refs/heads/chain"), del("refs/heads/d2")],
  },
  "a deletion through a symbolic ref, then an update through one whose referent's lock is held": {
    lock: "refs/heads/d3",
    steps: [
      del("refs/heads/d1"),
      del("refs/heads/sym4"),
      update("refs/heads/sym"),
      del("refs/heads/d2"),
    ],
  },
  // (split_head_update appends HEAD when the loop reaches HEAD's branch, after the referents
  // appended before it)
  "HEAD's branch updated with HEAD's lock held": {
    lock: "HEAD",
    steps: [del("refs/heads/d1"), update("refs/heads/master"), del("refs/heads/d2")],
  },
  "HEAD's branch updated after a deletion through a symbolic ref, HEAD's lock held": {
    lock: "HEAD",
    steps: [del("refs/heads/sym4"), update("refs/heads/master"), del("refs/heads/d2")],
  },
  "HEAD's branch updated through a symbolic ref, HEAD's lock held": {
    lock: "HEAD",
    steps: [del("refs/heads/sym4"), update("refs/heads/symm"), del("refs/heads/d2")],
  },
  "a plain ref whose lock is held, after a deletion through a symbolic ref": {
    lock: "refs/heads/z",
    steps: [
      del("refs/heads/d1"),
      del("refs/heads/sym4"),
      update("refs/heads/z"),
      del("refs/heads/d2"),
    ],
  },
};

for (const git of gits) {
  describe(`hook lines of refused transactions (${git.label})`, () => {
    let root = "";
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "refused-batch-hook-"));
    });
    afterEach(() => removeTempDir(root), CLEANUP_TIMEOUT);

    // the git on PATH defaults to SHA-1 (git 3.0 to SHA-256): its twins run in a SHA-256
    // repository too, where a missing side is 64 zeros (statewalker/webrun-vcs#906)
    const hashes = git === PATH_GIT ? ([undefined, "sha256"] as const) : ([undefined] as const);
    for (const [label, steps] of Object.entries(CASES))
      for (const hash of hashes) {
        it(`update-ref --stdin: ${label}${hash ? ` (${hash})` : ""}`, async () => {
          const twins = new RefTwins(root, git, "files", hash ? { objectFormat: hash } : {});
          const ids = twins.objects();
          setup(twins, ids);
          twins.split();
          const command = (s: Step) =>
            s.kind === "delete"
              ? `delete ${s.name}${s.old ? ` ${ids[s.old]}` : ""}`
              : s.kind === "create"
                ? `create ${s.name} ${ids[s.value as keyof Ids]}`
                : `update ${s.name} ${ids[s.value as keyof Ids]}${s.old ? ` ${ids[s.old]}` : ""}`;
          const line = (s: Step) => `${s.noDeref ? "option no-deref\n" : ""}${command(s)}`;
          const input = `start\n${steps.map(line).join("\n")}\nprepare\ncommit\n`;
          const theirs = twins.run(twins.theirs, ["update-ref", "--stdin"], input);
          const refs = await twins.oursRefs();
          const ours = await refs.batch(
            steps.map((s) => ({
              name: s.name,
              new: s.kind === "delete" ? null : ids[s.value as keyof Ids],
              ...(s.old ? { old: ids[s.old] } : {}),
              ...(s.noDeref ? { noDeref: true } : {}),
            })),
          );
          expect(theirs.status, theirs.stderr).toBe(128);
          expect(ours.ok).toBe(false);
          expect(twins.ourHookLog).toEqual(twins.theirHookLog());
          expect(twins.packedRefs(twins.ours)).toBe(twins.packedRefs(twins.theirs));
          // (git leaves the directory of a refused lock behind, `refs/heads/p/`: refs compared)
          expect(twins.listing(twins.ours)).toBe(twins.listing(twins.theirs));
        });
      }

    for (const [label, { lock, steps }] of Object.entries(LOCK_CASES)) {
      it(`update-ref --stdin: ${label}`, async () => {
        const twins = new RefTwins(root, git, "files");
        const ids = twins.objects();
        setup(twins, ids);
        twins.writeGitFile(`${lock}.lock`, "");
        twins.split();
        const command = (s: Step) =>
          s.kind === "delete"
            ? `delete ${s.name}`
            : `update ${s.name} ${ids[s.value as keyof Ids]}`;
        const input = `start\n${steps.map(command).join("\n")}\nprepare\ncommit\n`;
        const theirs = twins.run(twins.theirs, ["update-ref", "--stdin"], input);
        const refs = await twins.oursRefs();
        const ours = await refs.batch(
          steps.map((s) => ({
            name: s.name,
            new: s.kind === "delete" ? null : ids[s.value as keyof Ids],
          })),
        );
        expect(theirs.status, theirs.stderr).toBe(128);
        expect(ours.ok).toBe(false);
        expect(twins.ourHookLog).toEqual(twins.theirHookLog());
        // git names the update as asked (original_update_refname); 2.43 named HEAD's
        // log-only update itself, where ours (and 2.5x) name the branch's update as asked
        const named = refusalOf(theirs.stderr)?.name;
        const asked = named === "HEAD" && lock === "HEAD" ? ours.rejected[0]?.name : named;
        expect(ours.rejected).toEqual([{ name: asked, reason: "locked" }]);
        expect(twins.packedRefs(twins.ours)).toBe(twins.packedRefs(twins.theirs));
        expect(twins.listing(twins.ours)).toBe(twins.listing(twins.theirs));
      });
    }

    for (const viaStdin of [true, false]) {
      it(`a symbolic ORIG_HEAD updated with a wrong old value (${viaStdin ? "update-ref --stdin" : "update-ref"})`, async () => {
        const twins = new RefTwins(root, git, "files");
        const ids = twins.objects();
        setup(twins, ids);
        twins.writeGitFile("ORIG_HEAD", "ref: refs/heads/b\n");
        twins.split();
        const theirs = viaStdin
          ? twins.run(
              twins.theirs,
              ["update-ref", "--stdin"],
              `start\nupdate ORIG_HEAD ${ids.B} ${ids.B}\nprepare\ncommit\n`,
            )
          : twins.run(twins.theirs, ["update-ref", "ORIG_HEAD", ids.B, ids.B]);
        const refs = await twins.oursRefs();
        const ours = await refs.batch([{ name: "ORIG_HEAD", old: ids.B, new: ids.B }]);
        expect(theirs.status, theirs.stderr).toBe(128);
        expect(ours.ok).toBe(false);
        expect(twins.ourHookLog).toEqual(twins.theirHookLog());
        expect(twins.refsTree(twins.ours)).toEqual(twins.refsTree(twins.theirs));
      });
    }
  });
}

/**
 * HEAD's immediate referent (statewalker/webrun-vcs#801). files_transaction_prepare reads HEAD
 * one level (`RESOLVE_REF_NO_RECURSE`): split_head_update appends HEAD's log-only update only
 * for an update of that ref (not one reached through HEAD, `REF_UPDATE_VIA_HEAD`), before the
 * update's own lock. With HEAD naming a symbolic ref (`HEAD -> symm -> master`), an update of
 * master is no update of HEAD's referent: no HEAD reflog line, no HEAD lock; an update of
 * symm appends HEAD before symm's lock. A symbolic ref naming HEAD (`x -> HEAD -> master`)
 * reaches HEAD as a level of its own split, locked at its own slot.
 */
const HEAD_CASES: Record<
  string,
  {
    head: string;
    x?: boolean;
    /** ORIG_HEAD made a symbolic ref naming this: a root ref written through its chain */
    orig?: string;
    pack?: boolean;
    lock?: string;
    step: Step;
    /**
     * HEAD splits at a symbolic level: git 2.5x writes HEAD's line with the old id that
     * level's lock read (REF_LOG_VIA_SPLIT: none, as a symbolic level is not read), git 2.43
     * the id HEAD resolves to. Our ref stores carry no git version and follow 2.5x: under
     * 2.43 the twin compares HEAD's line with its old id nulled
     */
    headOldFrom25?: boolean;
  }
> = {
  "HEAD -> symm -> master, master updated": {
    head: "refs/heads/symm",
    step: { kind: "update", name: "refs/heads/master", value: "A" },
  },
  "HEAD -> symm -> master, master updated with HEAD's lock held": {
    head: "refs/heads/symm",
    lock: "HEAD",
    step: { kind: "update", name: "refs/heads/master", value: "A" },
  },
  "HEAD -> symm -> master, symm updated": {
    head: "refs/heads/symm",
    step: { kind: "update", name: "refs/heads/symm", value: "A" },
    headOldFrom25: true,
  },
  "HEAD -> symm -> master, symm updated with HEAD's lock held": {
    head: "refs/heads/symm",
    lock: "HEAD",
    step: { kind: "update", name: "refs/heads/symm", value: "A" },
  },
  "ORIG_HEAD -> symm -> master, HEAD -> symm, ORIG_HEAD updated": {
    head: "refs/heads/symm",
    orig: "refs/heads/symm",
    step: { kind: "update", name: "ORIG_HEAD", value: "A" },
    headOldFrom25: true,
  },
  "ORIG_HEAD -> symm -> master, HEAD -> symm, ORIG_HEAD updated with HEAD's lock held": {
    head: "refs/heads/symm",
    orig: "refs/heads/symm",
    lock: "HEAD",
    step: { kind: "update", name: "ORIG_HEAD", value: "A" },
  },
  "ORIG_HEAD -> HEAD -> master, ORIG_HEAD updated": {
    head: "refs/heads/master",
    orig: "HEAD",
    step: { kind: "update", name: "ORIG_HEAD", value: "A" },
  },
  "x -> HEAD -> master, x updated": {
    head: "refs/heads/master",
    x: true,
    step: { kind: "update", name: "refs/heads/x", value: "A" },
  },
  "x -> HEAD -> master (packed), x deleted with HEAD's lock held": {
    head: "refs/heads/master",
    x: true,
    pack: true,
    lock: "HEAD",
    step: del("refs/heads/x"),
  },
  "x -> HEAD -> master (packed), x updated with HEAD's lock held": {
    head: "refs/heads/master",
    x: true,
    pack: true,
    lock: "HEAD",
    step: { kind: "update", name: "refs/heads/x", value: "A" },
  },
};

for (const git of gits) {
  describe(`HEAD read one level in ref transactions (${git.label}, statewalker/webrun-vcs#801)`, () => {
    let root = "";
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "head-split-"));
    });
    afterEach(() => removeTempDir(root), CLEANUP_TIMEOUT);

    for (const [label, c] of Object.entries(HEAD_CASES)) {
      it(`update-ref -m m: ${label}`, async () => {
        const twins = new RefTwins(root, git, "files");
        const ids = twins.objects();
        setup(twins, ids);
        twins.writeGitFile("HEAD", `ref: ${c.head}\n`);
        if (c.x) twins.writeGitFile("refs/heads/x", "ref: HEAD\n");
        if (c.orig) twins.writeGitFile("ORIG_HEAD", `ref: ${c.orig}\n`);
        if (c.pack) twins.g(twins.base, ["pack-refs", "--all"]);
        if (c.lock) twins.writeGitFile(`${c.lock}.lock`, "");
        twins.split();
        const s = c.step;
        const args =
          s.kind === "delete"
            ? ["update-ref", "-m", "m", "-d", s.name]
            : ["update-ref", "-m", "m", s.name, ids[s.value as keyof Ids]];
        const theirs = twins.run(twins.theirs, args);
        const refs = await twins.oursRefs();
        const ours = await refs.batch(
          [{ name: s.name, new: s.kind === "delete" ? null : ids[s.value as keyof Ids] }],
          { ident: IDENT, message: "m" },
        );
        expect(ours.ok, theirs.stderr).toBe(theirs.status === 0);
        expect(twins.ourHookLog).toEqual(twins.theirHookLog());
        expect(twins.listing(twins.ours)).toBe(twins.listing(twins.theirs));
        expect(twins.packedRefs(twins.ours)).toBe(twins.packedRefs(twins.theirs));
        const theirLogs = twins.reflogs(twins.theirs);
        const head = theirLogs["logs/HEAD"];
        if (c.headOldFrom25 && git.compatibility === "2.43" && head !== undefined) {
          const lines = head.split("\n");
          const last = lines.length - 2;
          lines[last] = `${"0".repeat(40)}${(lines[last] as string).slice(40)}`;
          theirLogs["logs/HEAD"] = lines.join("\n");
        }
        expect(twins.reflogs(twins.ours)).toEqual(theirLogs);
      });
    }
  });
}

// the reftable backend reads HEAD's referent one level too (reftable-backend.c's
// `head_referent`): an update of master under HEAD -> symm -> master logs no HEAD line
const reftableGit = git3();
(reftableGit && supportsFormat(reftableGit, "reftable") ? describe : describe.skip)(
  "HEAD read one level in reftable transactions ($GIT3, statewalker/webrun-vcs#801)",
  () => {
    let root = "";
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "head-split-reftable-"));
    });
    afterEach(() => removeTempDir(root), CLEANUP_TIMEOUT);

    for (const name of ["refs/heads/master", "refs/heads/symm"]) {
      it(`HEAD -> symm -> master, ${name} updated`, async () => {
        const git = reftableGit as NativeGit;
        const twins = new RefTwins(root, git, "reftable");
        const ids = twins.objects();
        twins.g(twins.base, ["update-ref", "refs/heads/master", ids.B]);
        twins.g(twins.base, ["symbolic-ref", "refs/heads/symm", "refs/heads/master"]);
        twins.g(twins.base, ["symbolic-ref", "HEAD", "refs/heads/symm"]);
        twins.split();
        const theirs = twins.run(twins.theirs, ["update-ref", "-m", "m", name, ids.A]);
        const refs = await twins.oursRefs();
        const ours = await refs.batch([{ name, new: ids.A }], { ident: IDENT, message: "m" });
        expect(theirs.status, theirs.stderr).toBe(0);
        expect(ours.ok).toBe(true);
        expect(twins.ourHookLog).toEqual(twins.theirHookLog());
        expect(twins.listing(twins.ours)).toBe(twins.listing(twins.theirs));
        expect(twins.reflogs(twins.ours)).toEqual(twins.reflogs(twins.theirs));
      });
    }
  },
);

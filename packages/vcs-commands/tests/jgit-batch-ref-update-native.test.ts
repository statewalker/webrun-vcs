/**
 * JGit's `BatchRefUpdateTest` (org.eclipse.jgit.test/tst/org/eclipse/jgit/internal/storage/
 * file/BatchRefUpdateTest.java at JGit 6c454443717799c824e01893aea85d38465a36ac) as native
 * twins of our ref stores' batch API, on the files and the reftable backends.
 *
 * JGit gives the inputs only. Each case's repository is built by native git, copied into a
 * twin for native git and one for ours, and the batch runs in both:
 *
 * - atomic: one `git update-ref --stdin` transaction (`start`, the updates, `prepare`,
 *   `commit`) against one `refs.batch(...)`;
 * - non-atomic (JGit's `setAtomic(false)`, updates applied in order, each on its own): one
 *   `git update-ref --stdin` per update against one `refs.batch([update])` per update.
 *
 * Compared: the refs as `for-each-ref` lists them (HEAD too), packed-refs bytes and the
 * `refs/` tree (files), every reflog (reftable's through `git refs migrate` of a copy), the
 * reference-transaction hook's stdin per phase, and the outcome of each transaction (ours'
 * `RefRejectReason` and ref against the reason and ref of git's `fatal:` line). The
 * `...RefsChangedEvents` cases compare our repository events (`observeRefWrites`) with the
 * transactions native git committed (its hook's `committed` calls).
 *
 * A files twin runs our batch with `loose: true`, as git's `files_transaction_finish` writes
 * an update-ref transaction (our default batch commits several refs through packed-refs,
 * a documented difference: `packedRefsFileIsSorted` compares that default with native
 * `update-ref` followed by `pack-refs --all`).
 *
 * Where JGit and git disagree (native git decides):
 * - JGit's `BatchRefUpdate` refuses non-fast-forward updates unless allowed; git's
 *   update-ref (and our stores) have no such check (receive-pack and fetch make it).
 * - JGit appends `fast-forward`/`forced-update`/`created` to reflog messages; git writes the
 *   message as given.
 * - JGit writes no reflog line for an update without a message; git writes one with an
 *   empty message (`noRefLog`).
 * - JGit's tests use a bare repository with `core.logAllRefUpdates=true`; the twins use a
 *   non-bare one (git 3.0 refuses implicit bare repositories), so HEAD logs master's updates.
 *
 * Runs against the git on PATH (files, and reftable from 2.45) and `$GIT3` (both).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BatchOptions, BatchResult, RefCommand } from "@statewalker/vcs-core";
import { observeRefWrites } from "@statewalker/vcs-working-tree";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyRefTargets } from "../src/index.js";
import {
  git3,
  IDENT,
  type NativeGit,
  PATH_GIT,
  type RefFormat,
  RefTwins,
  refusalOf,
  supportsFormat,
} from "./jgit-refs-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

/** Every `@Test` method of JGit's BatchRefUpdateTest at the pinned commit. */
const JGIT_METHODS = [
  "packedRefsFileIsSorted",
  "atomicUpdateRemovesDirectoriesCreatedForLocks",
  "simpleNoForce",
  "simpleNoForceRefsChangedEvents",
  "simpleForce",
  "simpleForceRefsChangedEvents",
  "nonFastForwardDoesNotDoExpensiveMergeCheck",
  "nonFastForwardDoesNotDoExpensiveMergeCheckRefsChangedEvents",
  "fileDirectoryConflict",
  "fileDirectoryConflictRefsChangedEvents",
  "conflictThanksToDelete",
  "conflictThanksToDeleteRefsChangedEvents",
  "updateToMissingObject",
  "updateToMissingObjectRefsChangedEvents",
  "addMissingObject",
  "addMissingObjectRefsChangedEvents",
  "oneNonExistentRef",
  "oneRefWrongOldValue",
  "oneRefWrongOldValueRefsChangedEvents",
  "nonExistentRef",
  "nonExistentRefRefsChangedEvents",
  "noRefLog",
  "reflogDefaultIdent",
  "reflogAppendStatusNoMessage",
  "reflogAppendStatusFastForward",
  "reflogAppendStatusWithMessage",
  "reflogCustomIdent",
  "reflogDelete",
  "reflogFileDirectoryConflict",
  "reflogOnLockFailure",
  "overrideRefLogMessage",
  "overrideDisableRefLog",
  "refLogNotWrittenWithoutConfigOption",
  "forceRefLogInUpdate",
  "forceRefLogInCommand",
  "packedRefsLockFailure",
  "packedRefsLockFailureRefsChangedEvents",
  "oneRefLockFailure",
  "oneRefLockFailureRefsChangedEvents",
  "singleRefUpdateDoesNotRequirePackedRefsLock",
  "singleRefUpdateDoesNotRequirePackedRefsLockRefsChangedEvents",
  "atomicUpdateRespectsInProcessLock",
  "atomicUpdateRespectsInProcessLockRefsChangedEvents",
];

/** JGit methods with no native counterpart, and why. */
const NOT_PORTABLE: Record<string, string> = {
  simpleNoForce:
    "JGit's BatchRefUpdate refuses a non-fast-forward unless allowed; git's update-ref and our ref stores have no fast-forward check (receive-pack and fetch decide)",
  simpleNoForceRefsChangedEvents: "as simpleNoForce",
  reflogAppendStatusNoMessage:
    "JGit appends its own result words (forced-update, created) to reflog messages; git's update-ref writes the message as given (covered by reflogDefaultIdent)",
  reflogAppendStatusFastForward: "as reflogAppendStatusNoMessage (fast-forward)",
  reflogAppendStatusWithMessage: "as reflogAppendStatusNoMessage (`<message>: <status>`)",
  overrideRefLogMessage:
    "a per-update reflog message: git's update-ref takes one -m for the transaction (ours' RefCommand.message is twinned by fetch --atomic)",
  overrideDisableRefLog:
    "a per-update switch turning the reflog off: git's update-ref has none for one update of a transaction",
  forceRefLogInCommand:
    "a per-update --create-reflog: git's update-ref applies --create-reflog to the whole transaction (forceRefLogInUpdate)",
  atomicUpdateRespectsInProcessLock:
    "JGit's in-process ReentrantLock of RefDirectory; git has no in-process lock (our in-process exclusion is tested by tests/refs ref-locks tests in vcs-store-files)",
  atomicUpdateRespectsInProcessLockRefsChangedEvents: "as atomicUpdateRespectsInProcessLock",
};

type Sym = "A" | "B" | "0" | "bad";
type Mode = "atomic" | "non-atomic";

interface BatchCase {
  /** The JGit methods this case ports (a method and its RefsChangedEvents twin) */
  methods: string[];
  /** Initial refs: JGit's writeLooseRef (a loose file on files) or writeRef (with a reflog) */
  setup?: { name: string; id: Sym; logged?: boolean }[];
  commands: [old: Sym, nu: Sym, name: string][];
  message?: string;
  /** reflogCustomIdent: the committer of the transaction */
  ident?: { name: string; email: string };
  createReflog?: boolean;
  config?: Record<string, string>;
  /** A lock file held while the batch runs (files only) */
  lock?: string;
  formats?: RefFormat[];
  modes?: Mode[];
  /** A divergence filed in webrun-vcs: the case is skipped until it is fixed */
  skip?: string;
}

const BATCH_CASES: BatchCase[] = [
  {
    methods: ["atomicUpdateRemovesDirectoriesCreatedForLocks"],
    setup: [
      { name: "refs/heads/z/y/c", id: "A" },
      { name: "refs/heads/z/keep", id: "A" },
    ],
    commands: [
      ["A", "0", "refs/heads/z/y/c"],
      ["0", "B", "refs/heads/n/m/new"],
      ["0", "B", "refs/heads/n/m/new2"],
    ],
    formats: ["files"],
    modes: ["atomic"],
  },
  {
    methods: ["simpleForce", "simpleForceRefsChangedEvents"],
    setup: [
      { name: "refs/heads/master", id: "A" },
      { name: "refs/heads/masters", id: "B" },
    ],
    commands: [
      ["A", "B", "refs/heads/master"],
      ["B", "A", "refs/heads/masters"],
    ],
  },
  {
    methods: [
      "nonFastForwardDoesNotDoExpensiveMergeCheck",
      "nonFastForwardDoesNotDoExpensiveMergeCheckRefsChangedEvents",
    ],
    setup: [{ name: "refs/heads/master", id: "B" }],
    commands: [["B", "A", "refs/heads/master"]],
  },
  {
    methods: ["fileDirectoryConflict", "fileDirectoryConflictRefsChangedEvents"],
    setup: [
      { name: "refs/heads/master", id: "A" },
      { name: "refs/heads/masters", id: "B" },
    ],
    commands: [
      ["A", "B", "refs/heads/master"],
      ["0", "A", "refs/heads/master/x"],
      ["0", "A", "refs/heads"],
    ],
  },
  {
    methods: ["conflictThanksToDelete", "conflictThanksToDeleteRefsChangedEvents"],
    setup: [
      { name: "refs/heads/master", id: "A" },
      { name: "refs/heads/masters", id: "B" },
    ],
    commands: [
      ["A", "B", "refs/heads/master"],
      ["0", "A", "refs/heads/masters/x"],
      ["B", "0", "refs/heads/masters"],
    ],
  },
  {
    methods: ["updateToMissingObject", "updateToMissingObjectRefsChangedEvents"],
    // git refuses a ref naming a missing object (ref_transaction_update), as commands do
    // through verifyRefTargets (statewalker/webrun-vcs#625)
    setup: [{ name: "refs/heads/master", id: "A" }],
    commands: [
      ["A", "bad", "refs/heads/master"],
      ["0", "B", "refs/heads/foo2"],
    ],
  },
  {
    methods: ["addMissingObject", "addMissingObjectRefsChangedEvents"],
    // git refuses a ref naming a missing object (ref_transaction_update), as commands do
    // through verifyRefTargets (statewalker/webrun-vcs#625)
    setup: [{ name: "refs/heads/master", id: "A" }],
    commands: [
      ["A", "B", "refs/heads/master"],
      ["0", "bad", "refs/heads/foo2"],
    ],
  },
  {
    methods: ["oneNonExistentRef"],
    commands: [
      ["A", "B", "refs/heads/foo1"],
      ["0", "B", "refs/heads/foo2"],
    ],
  },
  {
    methods: ["oneRefWrongOldValue", "oneRefWrongOldValueRefsChangedEvents"],
    setup: [{ name: "refs/heads/master", id: "A" }],
    commands: [
      ["B", "B", "refs/heads/master"],
      ["0", "B", "refs/heads/foo2"],
    ],
  },
  {
    methods: ["nonExistentRef", "nonExistentRefRefsChangedEvents"],
    setup: [{ name: "refs/heads/master", id: "A" }],
    commands: [
      ["A", "B", "refs/heads/master"],
      ["A", "0", "refs/heads/foo2"],
    ],
  },
  {
    methods: ["noRefLog"],
    setup: [{ name: "refs/heads/master", id: "A", logged: true }],
    commands: [
      ["A", "B", "refs/heads/master"],
      ["0", "B", "refs/heads/branch"],
    ],
  },
  {
    methods: ["reflogDefaultIdent"],
    setup: [
      { name: "refs/heads/master", id: "A", logged: true },
      { name: "refs/heads/branch2", id: "A", logged: true },
    ],
    commands: [
      ["A", "B", "refs/heads/master"],
      ["0", "B", "refs/heads/branch1"],
    ],
    message: "a reflog",
  },
  {
    methods: ["reflogCustomIdent"],
    setup: [{ name: "refs/heads/master", id: "A", logged: true }],
    commands: [
      ["A", "B", "refs/heads/master"],
      ["0", "B", "refs/heads/branch"],
    ],
    message: "a reflog",
    ident: { name: "A Reflog User", email: "reflog@example.com" },
  },
  {
    methods: ["reflogDelete"],
    setup: [
      { name: "refs/heads/master", id: "A", logged: true },
      { name: "refs/heads/branch", id: "A", logged: true },
    ],
    commands: [
      ["A", "0", "refs/heads/master"],
      ["A", "B", "refs/heads/branch"],
    ],
    message: "a reflog",
  },
  {
    methods: ["reflogFileDirectoryConflict"],
    setup: [{ name: "refs/heads/master", id: "A", logged: true }],
    commands: [
      ["A", "0", "refs/heads/master"],
      ["0", "A", "refs/heads/master/x"],
    ],
    message: "a reflog",
  },
  {
    methods: ["reflogOnLockFailure"],
    setup: [{ name: "refs/heads/master", id: "A", logged: true }],
    commands: [
      ["A", "B", "refs/heads/master"],
      ["A", "B", "refs/heads/branch"],
    ],
    message: "a reflog",
  },
  {
    methods: ["refLogNotWrittenWithoutConfigOption"],
    config: { "core.logAllRefUpdates": "false" },
    setup: [{ name: "refs/heads/master", id: "A", logged: true }],
    commands: [
      ["A", "B", "refs/heads/master"],
      ["0", "B", "refs/heads/branch"],
    ],
    message: "a reflog",
    formats: ["files"],
  },
  {
    methods: ["forceRefLogInUpdate"],
    config: { "core.logAllRefUpdates": "false" },
    setup: [{ name: "refs/heads/master", id: "A", logged: true }],
    commands: [
      ["A", "B", "refs/heads/master"],
      ["0", "B", "refs/heads/branch"],
    ],
    message: "a reflog",
    createReflog: true,
    formats: ["files"],
  },
  {
    methods: ["packedRefsLockFailure", "packedRefsLockFailureRefsChangedEvents"],
    setup: [{ name: "refs/heads/master", id: "A" }],
    commands: [
      ["A", "B", "refs/heads/master"],
      ["0", "B", "refs/heads/branch"],
    ],
    lock: "packed-refs.lock",
    formats: ["files"],
  },
  {
    methods: ["oneRefLockFailure", "oneRefLockFailureRefsChangedEvents"],
    setup: [{ name: "refs/heads/master", id: "A" }],
    commands: [
      ["0", "B", "refs/heads/branch"],
      ["A", "B", "refs/heads/master"],
    ],
    lock: "refs/heads/master.lock",
    formats: ["files"],
  },
  {
    methods: [
      "singleRefUpdateDoesNotRequirePackedRefsLock",
      "singleRefUpdateDoesNotRequirePackedRefsLockRefsChangedEvents",
    ],
    setup: [{ name: "refs/heads/master", id: "A" }],
    commands: [["A", "B", "refs/heads/master"]],
    lock: "packed-refs.lock",
    formats: ["files"],
  },
];

/** JGit's null id and missing object, in the width of the repository's ids (`like`) */
const zeroLike = (like: string) => "0".repeat(like.length);
const badLike = (like: string) => "deadbeef".repeat(like.length / 8);

const gits = [PATH_GIT, git3()].filter((g): g is NativeGit => g !== undefined);

describe("JGit BatchRefUpdateTest: every method is ported or listed as not portable", () => {
  it("covers the class", () => {
    const ported = new Set(BATCH_CASES.flatMap((c) => c.methods));
    ported.add("packedRefsFileIsSorted");
    for (const m of JGIT_METHODS) {
      expect(ported.has(m) || m in NOT_PORTABLE, m).toBe(true);
    }
    for (const m of [...ported, ...Object.keys(NOT_PORTABLE)]) {
      expect(JGIT_METHODS, m).toContain(m);
    }
  });
});

for (const git of gits) {
  for (const format of ["files", "reftable"] as const) {
    describe.skipIf(!supportsFormat(git, format))(
      `JGit BatchRefUpdateTest twins (${git.label}, ${format})`,
      () => {
        let root = "";
        beforeEach(() => {
          root = mkdtempSync(join(tmpdir(), "jgit-batch-"));
        });
        afterEach(() => removeTempDir(root), CLEANUP_TIMEOUT);

        for (const c of BATCH_CASES) {
          if (c.formats && !c.formats.includes(format)) continue;
          for (const mode of c.modes ?? (["atomic", "non-atomic"] as const)) {
            it.skipIf(c.skip !== undefined)(
              `JGit BatchRefUpdateTest#${c.methods.join(", #")} (${mode})${c.skip ? ` (skipped: ${c.skip})` : ""}`,
              async () => {
                await runCase(root, git, format, c, mode);
              },
            );
          }
        }

        if (format === "files") {
          it("JGit BatchRefUpdateTest#packedRefsFileIsSorted (atomic)", async () => {
            // ours' default multi-ref batch commits through packed-refs; native git writes
            // the refs loose, so its packed-refs is that of a `pack-refs --all` after them
            const twins = new RefTwins(root, git, format);
            const { A, B } = twins.objects();
            const ZERO = zeroLike(A);
            twins.split();
            const refs = await twins.oursRefs();
            for (let i = 0; i < 2; i++) {
              const a = `refs/heads/a${i}`;
              const b = `refs/heads/b${i}`;
              twins.g(
                twins.theirs,
                ["update-ref", "--stdin"],
                `start\nupdate ${a} ${A} ${ZERO}\nupdate ${b} ${B} ${ZERO}\nprepare\ncommit\n`,
              );
              const r = await refs.batch(
                [
                  { name: a, old: null, new: A },
                  { name: b, old: null, new: B },
                ],
                { ident: IDENT },
              );
              expect(r).toEqual({ ok: true, rejected: [] });
            }
            twins.g(twins.theirs, ["pack-refs", "--all"]);
            expect(twins.listing(twins.ours)).toBe(twins.listing(twins.theirs));
            expect(twins.packedRefs(twins.ours)).toBe(twins.packedRefs(twins.theirs));
            expect(twins.reflogs(twins.ours)).toEqual(twins.reflogs(twins.theirs));
          });
        }
      },
    );
  }
}

async function runCase(
  root: string,
  git: NativeGit,
  format: RefFormat,
  c: BatchCase,
  mode: Mode,
): Promise<void> {
  const twins = new RefTwins(root, git, format, c.config ? { config: c.config } : {});
  const ids = twins.objects();
  const ZERO = zeroLike(ids.A);
  const BAD = badLike(ids.A);
  const idOf = (s: Sym) =>
    s === "A" ? ids.A : s === "B" ? ids.B : s === "bad" ? BAD : (undefined as unknown as string);
  // JGit's writeLooseRef writes a loose file on files (a ref on reftable), writeRef updates
  // with a reflog message
  for (const s of c.setup ?? []) {
    if (format === "files" && !s.logged) twins.writeGitFile(s.name, `${idOf(s.id)}\n`);
    else {
      twins.g(twins.base, [
        "update-ref",
        ...(s.logged ? ["-m", "BatchRefUpdateTest"] : []),
        s.name,
        idOf(s.id),
      ]);
    }
  }
  twins.split();
  if (c.lock) {
    for (const dir of [twins.theirs, twins.ours]) {
      writeFileSync(join(dir, ".git", c.lock), "");
    }
  }

  // native: one update-ref transaction, or one per update
  const line = ([old, nu, name]: [Sym, Sym, string]) =>
    `update ${name} ${nu === "0" ? ZERO : idOf(nu)} ${old === "0" ? ZERO : idOf(old)}\n`;
  const groups = mode === "atomic" ? [c.commands] : c.commands.map((cmd) => [cmd]);
  const args = [
    "update-ref",
    "--stdin",
    ...(c.message !== undefined ? ["-m", c.message] : []),
    ...(c.createReflog ? ["--create-reflog"] : []),
  ];
  const identEnv: Record<string, string> = c.ident
    ? { GIT_COMMITTER_NAME: c.ident.name, GIT_COMMITTER_EMAIL: c.ident.email }
    : {};
  const theirs = groups.map((group) => {
    const r = twinsRun(
      twins,
      args,
      `start\n${group.map(line).join("")}prepare\ncommit\n`,
      identEnv,
    );
    return { status: r.status, refusal: r.status === 0 ? undefined : refusalOf(r.stderr) };
  });

  // ours: one batch, or one per update
  const refs = await twins.oursRefs();
  let events = 0;
  const stop = observeRefWrites(refs, () => events++);
  const options: BatchOptions = {
    ident: c.ident ? `${c.ident.name} <${c.ident.email}> 1112911993 +0000` : IDENT,
    ...(c.message !== undefined ? { message: c.message } : {}),
    ...(c.createReflog ? { createReflog: true } : {}),
    ...(format === "files" ? { loose: true } : {}),
  };
  const command = ([old, nu, name]: [Sym, Sym, string]): RefCommand => ({
    name,
    old: old === "0" ? null : idOf(old),
    new: nu === "0" ? null : idOf(nu),
  });
  // as a command writes refs: ref_transaction_update's checks first (verifyRefTargets), the
  // transaction refused before any hook call
  const objects = await twins.oursObjects();
  const ours: BatchResult[] = [];
  for (const group of groups) {
    const refusal = await verifyRefTargets(objects, group.map(command));
    ours.push(
      refusal
        ? ({ ok: false, rejected: [{ name: refusal.name, reason: refusal.reason }] } as never)
        : await refs.batch(group.map(command), options),
    );
  }
  stop();

  // the outcome of each transaction
  for (const [i, t] of theirs.entries()) {
    const o = ours[i] as BatchResult;
    expect(o.ok, `transaction ${i}: ${JSON.stringify(t.refusal)}`).toBe(t.status === 0);
    if (t.refusal) {
      expect(o.rejected, `transaction ${i}`).toContainEqual({
        name: t.refusal.name,
        reason: t.refusal.reason,
      });
    }
  }
  expect(twins.listing(twins.ours)).toBe(twins.listing(twins.theirs));
  if (format === "files") {
    expect(twins.packedRefs(twins.ours)).toBe(twins.packedRefs(twins.theirs));
    expect(twins.refsTree(twins.ours)).toEqual(twins.refsTree(twins.theirs));
  }
  if (c.lock) {
    for (const dir of [twins.theirs, twins.ours]) rmSync(join(dir, ".git", c.lock));
  }
  // the hook log first: `git refs migrate` (reftable reflogs) runs the hook too
  const theirHook = twins.theirHookLog();
  expect(twins.ourHookLog).toEqual(theirHook);
  expect(twins.reflogs(twins.ours)).toEqual(twins.reflogs(twins.theirs));
  // repository events: one per transaction native git committed with updates (the packed
  // store's nested `<zero> <zero> <ref>` transactions of a deletion are not refs changes)
  const committed = theirHook.filter((entry) => {
    const [state, ...lines] = entry.split("\n").filter(Boolean);
    return (
      state === "== committed" &&
      lines.some((l) => !l.startsWith(`${ZERO} ${ZERO} `) && l.length > 0)
    );
  });
  expect(events).toBe(committed.length);
}

function twinsRun(twins: RefTwins, args: string[], input: string, env: Record<string, string>) {
  if (Object.keys(env).length === 0) return twins.run(twins.theirs, args, input);
  return twins.runWithEnv(twins.theirs, args, input, env);
}

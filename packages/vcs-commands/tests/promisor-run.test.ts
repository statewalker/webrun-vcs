/**
 * Promisor runs of commands (statewalker/webrun-vcs#824): each outermost entry point is a run
 * (git's process), so runs overlapping on one working copy keep their own fetch lines and
 * once-per-process state, a command sharing another's hooks runs in its run, and a stream
 * consumed after its call returned stays in its call's run.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromisorFetcher, PromisorRun } from "@statewalker/vcs-core";
import type { WorkingCopy } from "@statewalker/vcs-working-tree";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Git } from "../src/git.js";
import { GitCommand } from "../src/git-command.js";
import { openOursGc } from "./gc-native-twins-support.js";
import { nativeGitEnv } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "promisor-run-"));
});
afterEach(() => removeTempDir(root), CLEANUP_TIMEOUT);

/** A command prefetching `batches` through its blobs; `call` gives its run's lines. */
class PrefetchCommand extends GitCommand<string[]> {
  constructor(
    workingCopy: WorkingCopy,
    private readonly batches: string[][],
  ) {
    super(workingCopy);
  }

  async call(): Promise<string[]> {
    for (const batch of this.batches) await this.blobs.prefetch?.(batch);
    return [...(this.promisorRun()?.lines ?? [])];
  }

  /** One prefetch per chunk, made as the stream is read */
  callStream(): AsyncIterable<string[]> {
    const batches = this.batches;
    const blobs = () => this.blobs;
    const lines = () => [...(this.promisorRun()?.lines ?? [])];
    return (async function* () {
      for (const batch of batches) {
        await blobs().prefetch?.(batch);
        yield lines();
      }
    })();
  }

  /** A command run sharing this one's hooks (git's child process) */
  async callChild(batches: string[][]): Promise<string[]> {
    const child = new PrefetchCommand(this.workingCopy, batches).shareHooksOf(this);
    await child.call();
    return [...(this.promisorRun()?.lines ?? [])];
  }

  /** @internal the run, for checks */
  runOf(): PromisorRun | undefined {
    return this.promisorRun();
  }
}

/** A repository whose promisor fetcher reports `marked <first id>` and git's warning once per run. */
async function setup(): Promise<{
  git: Git;
  release: (n: number) => Promise<void>;
  hold: (on: boolean) => void;
}> {
  execFileSync("git", ["init", "-q", "-b", "main", "repo"], { cwd: root, env: nativeGitEnv(root) });
  const git = await openOursGc(root, root, "repo", nativeGitEnv(root));
  const gates: Array<() => void> = [];
  let holding = false;
  const fetcher: PromisorFetcher = {
    hasPromisorRemote: () => true,
    async fetch(ids, context) {
      if (context?.run.once("warned")) {
        context.report("warning: lazy fetching disabled; some objects may not be available");
      }
      context?.report(`marked ${ids[0]?.slice(0, 1)}`);
      if (holding) await new Promise<void>((resolve) => gates.push(resolve));
      return ids;
    },
  };
  git.workingCopy.history.objects?.promisor?.setFetcher(fetcher);
  const release = async (n: number) => {
    while (gates.length < n) await new Promise((r) => setTimeout(r, 1));
    for (const open of gates.splice(0)) open();
  };
  return { git, release, hold: (on) => (holding = on) };
}

const WARNING = "warning: lazy fetching disabled; some objects may not be available";
const id = (c: string) => c.repeat(40);

describe("promisor runs of commands (statewalker/webrun-vcs#824)", () => {
  it("two overlapping runs each warn once and print only their own lines", async () => {
    const { git, release, hold } = await setup();
    hold(true);
    const a = new PrefetchCommand(git.workingCopy, [[id("a")], [id("c")]]).call();
    // A waits in its first fetch while B runs whole
    while (!(git.workingCopy.history.objects?.promisor?.warnings.length ?? 0)) {
      await new Promise((r) => setTimeout(r, 1));
    }
    hold(false);
    const b = await new PrefetchCommand(git.workingCopy, [[id("b")], [id("d")]]).call();
    await release(1);
    expect(b).toEqual([WARNING, "marked b", "marked d"]);
    expect(await a).toEqual([WARNING, "marked a", "marked c"]);
  });

  it("a command sharing another's hooks keeps a run of its own (statewalker/webrun-vcs#847)", async () => {
    // git runs such children (pull's merge, cherry-pick's commit) as processes of their own
    const { git } = await setup();
    const promisor = git.workingCopy.history.objects?.promisor;
    const before = promisor?.warnings.length ?? 0;
    const parent = new PrefetchCommand(git.workingCopy, [[id("a")]]);
    const lines = await parent.callChild([[id("b")]]);
    expect(lines).toEqual([]);
    expect(promisor?.warnings.slice(before)).toEqual([WARNING, "marked b"]);
  });

  it("a stream consumed after its call returned stays in its call's run", async () => {
    const { git } = await setup();
    const command = new PrefetchCommand(git.workingCopy, [[id("a")], [id("c")]]);
    const stream = command.callStream()[Symbol.asyncIterator]();
    expect((await stream.next()).value).toEqual([WARNING, "marked a"]);
    // another run meanwhile is a process of its own
    const other = await new PrefetchCommand(git.workingCopy, [[id("b")]]).call();
    expect(other).toEqual([WARNING, "marked b"]);
    // the stream's second fetch warns no more: one logical run
    expect((await stream.next()).value).toEqual([WARNING, "marked a", "marked c"]);
    expect(command.runOf()?.lines).toEqual([WARNING, "marked a", "marked c"]);
  });
});

/**
 * Commands a command runs in process join its promisor run (statewalker/webrun-vcs#845): a child
 * linked with `sharePromisorRunOf` (log's diffs, status's verbose diffs, checkout's autostash)
 * warns in the parent's run, so the once-per-process warning is given once for both; a child
 * over another store (a submodule's, its own git process) keeps a run of its own.
 */
describe("in-process child commands share the parent's run (statewalker/webrun-vcs#845)", () => {
  /** A parent whose child, linked with sharePromisorRunOf, prefetches through its own entry point */
  class ParentCommand extends PrefetchCommand {
    childOf?: WorkingCopy;
    async callLinkedChild(batches: string[][]): Promise<string[]> {
      await this.blobs.prefetch?.([id("a")]);
      const child = new PrefetchCommand(this.childOf ?? this.workingCopy, batches);
      const childLines = await child.sharePromisorRunOf(this).call();
      return [...(this.runOf()?.lines ?? []), "--child--", ...childLines];
    }
  }

  it("a linked child warns in the parent's run: once for both", async () => {
    const { git } = await setup();
    const promisor = git.workingCopy.history.objects?.promisor;
    const before = promisor?.warnings.length ?? 0;
    const lines = await new ParentCommand(git.workingCopy, []).callLinkedChild([[id("b")]]);
    expect(lines).toEqual([
      WARNING,
      "marked a",
      "marked b",
      "--child--",
      WARNING,
      "marked a",
      "marked b",
    ]);
    expect(promisor?.warnings.slice(before)).toEqual([WARNING, "marked a", "marked b"]);
  });

  it("an unlinked child warns again: a git process of its own", async () => {
    const { git } = await setup();
    const promisor = git.workingCopy.history.objects?.promisor;
    const before = promisor?.warnings.length ?? 0;
    const parent = new PrefetchCommand(git.workingCopy, [[id("a")]]);
    await parent.call();
    await new PrefetchCommand(git.workingCopy, [[id("b")]]).call();
    expect(promisor?.warnings.slice(before)).toEqual([WARNING, "marked a", WARNING, "marked b"]);
  });

  it("a child over another store keeps a run of its own", async () => {
    const { git } = await setup();
    execFileSync("git", ["init", "-q", "-b", "main", "other"], {
      cwd: root,
      env: nativeGitEnv(root),
    });
    const other = await openOursGc(root, root, "other", nativeGitEnv(root));
    const otherPromisor = other.workingCopy.history.objects?.promisor;
    otherPromisor?.setFetcher(git.workingCopy.history.objects?.promisor?.fetcher);
    const parent = new ParentCommand(git.workingCopy, []);
    parent.childOf = other.workingCopy;
    const lines = await parent.callLinkedChild([[id("b")]]);
    // the parent's run saw only its own fetch; the child warned in its store's own run
    expect(lines).toEqual([WARNING, "marked a", "--child--", WARNING, "marked b"]);
  });
});

/**
 * Only in-process children share the parent's run (statewalker/webrun-vcs#847): a child git
 * runs as a process of its own (pull's `git merge`, `fetch --multiple`'s `git fetch`) warns
 * `lazy fetching disabled` once more, as that process does; one git runs in its own process
 * (linked with `sharePromisorRunOf`) shares the parent's warning.
 */
describe("children git runs as processes keep runs of their own (statewalker/webrun-vcs#847)", () => {
  class Parent extends PrefetchCommand {
    async callBoth(kind: "process" | "in-process"): Promise<string[]> {
      await this.blobs.prefetch?.([id("a")]);
      const child = new PrefetchCommand(this.workingCopy, [[id("b")]]);
      if (kind === "process") child.shareHooksOf(this);
      else child.shareHooksOf(this).sharePromisorRunOf(this);
      await child.call();
      return [...(this.runOf()?.lines ?? [])];
    }
  }

  it("a child process warns once more, a git child process's own warning", async () => {
    const { git } = await setup();
    const promisor = git.workingCopy.history.objects?.promisor;
    const before = promisor?.warnings.length ?? 0;
    const lines = await new Parent(git.workingCopy, []).callBoth("process");
    expect(lines).toEqual([WARNING, "marked a"]);
    expect(promisor?.warnings.slice(before)).toEqual([WARNING, "marked a", WARNING, "marked b"]);
  });

  it("an in-process child warns once for both", async () => {
    const { git } = await setup();
    const promisor = git.workingCopy.history.objects?.promisor;
    const before = promisor?.warnings.length ?? 0;
    const lines = await new Parent(git.workingCopy, []).callBoth("in-process");
    expect(lines).toEqual([WARNING, "marked a", "marked b"]);
    expect(promisor?.warnings.slice(before)).toEqual([WARNING, "marked a", "marked b"]);
  });
});

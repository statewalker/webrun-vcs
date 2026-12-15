/**
 * Push and fetch between two peers: each side serves its repository with `servePeer` and
 * calls the other over one multiplexed pipe, here a MessageChannel standing in for the
 * WebRTC data channel (statewalker/webrun-vcs#917).
 */

import { Git } from "@statewalker/vcs-commands";
import type { History } from "@statewalker/vcs-core";
import type { ReceiveCommand } from "@statewalker/vcs-transport";
import type { WorkingCopy } from "@statewalker/vcs-working-tree";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPeerMux, type PeerMux } from "../src/utils/peer-mux.js";
import { fetchFromPeer, pushToPeer, servePeer } from "../src/utils/transport-helpers.js";

interface Peer {
  git: Git;
  history: History;
  files: MemFilesApi;
  workingCopy: WorkingCopy;
}

async function createPeer(): Promise<Peer> {
  const files = new MemFilesApi();
  const result = await Git.init()
    .setFilesApi(files)
    .setGitDir(".git")
    .setInitialBranch("main")
    .setWorktree(true)
    .call();
  return { git: result.git, history: result.repository, files, workingCopy: result.workingCopy };
}

async function commitFile(peer: Peer, path: string, content: string, message: string) {
  await peer.files.write(path, [new TextEncoder().encode(content)]);
  await peer.git.add().addFilepattern(path).call();
  await peer.git.commit().setMessage(message).call();
  const head = await peer.history.refs.resolve("refs/heads/main");
  if (!head?.objectId) throw new Error("no commit on main");
  return head.objectId;
}

async function readBlob(history: History, commitId: string, path: string): Promise<string> {
  const commit = await history.commits.load(commitId);
  if (!commit) throw new Error(`missing commit ${commitId}`);
  const tree = await history.trees.load(commit.tree);
  if (!tree) throw new Error(`missing tree ${commit.tree}`);
  for await (const entry of tree) {
    if (entry.name !== path) continue;
    const content = await history.blobs.load(entry.id);
    if (!content) throw new Error(`missing blob ${entry.id}`);
    const decoder = new TextDecoder();
    let text = "";
    for await (const chunk of content) text += decoder.decode(chunk, { stream: true });
    return text + decoder.decode();
  }
  throw new Error(`no ${path} in ${commitId}`);
}

describe("syncing two peers over one pipe", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function connect(): Promise<{ a: Peer; b: Peer; muxA: PeerMux; muxB: PeerMux }> {
    const [a, b] = await Promise.all([createPeer(), createPeer()]);
    const channel = new MessageChannel();
    const muxA = createPeerMux(channel.port1, { side: "initiator" });
    const muxB = createPeerMux(channel.port2, { side: "responder" });
    const stopA = servePeer(muxA, a.history);
    const stopB = servePeer(muxB, () => b.history);
    cleanups.push(async () => {
      await stopA();
      await stopB();
      await muxA.close();
      await muxB.close();
      channel.port1.close();
      channel.port2.close();
    });
    return { a, b, muxA, muxB };
  }

  it("pushes main to the peer and the peer fetches it back", async () => {
    const { a, b, muxA, muxB } = await connect();
    const first = await commitFile(a, "README.md", "hello from A\n", "first");

    // A pushes main: B's main now names A's commit, and B has its objects
    const push = await pushToPeer(muxA, a.history);
    expect(push.success, push.error).toBe(true);
    expect((await b.history.refs.resolve("refs/heads/main"))?.objectId).toBe(first);
    expect(await readBlob(b.history, first, "README.md")).toBe("hello from A\n");

    // A commits again; B fetches it into refs/remotes/peer/main
    const second = await commitFile(a, "README.md", "second from A\n", "second");
    const fetch = await fetchFromPeer(muxB, b.history);
    expect(fetch.success, fetch.error).toBe(true);
    expect((await b.history.refs.resolve("refs/remotes/peer/main"))?.objectId).toBe(second);
    expect(await readBlob(b.history, second, "README.md")).toBe("second from A\n");
    // a fetch leaves the local branch alone
    expect((await b.history.refs.resolve("refs/heads/main"))?.objectId).toBe(first);
  });

  it("serves both directions at once", async () => {
    const { a, b, muxA, muxB } = await connect();
    const fromA = await commitFile(a, "a.txt", "A\n", "from A");
    const fromB = await commitFile(b, "b.txt", "B\n", "from B");

    const [fetchedByA, fetchedByB] = await Promise.all([
      fetchFromPeer(muxA, a.history),
      fetchFromPeer(muxB, b.history),
    ]);
    expect(fetchedByA.success, fetchedByA.error).toBe(true);
    expect(fetchedByB.success, fetchedByB.error).toBe(true);
    expect((await a.history.refs.resolve("refs/remotes/peer/main"))?.objectId).toBe(fromB);
    expect((await b.history.refs.resolve("refs/remotes/peer/main"))?.objectId).toBe(fromA);
  });

  it("refuses a push that would lose the peer's commits", async () => {
    const { a, b, muxA } = await connect();
    await commitFile(a, "a.txt", "A\n", "from A");
    const fromB = await commitFile(b, "b.txt", "B\n", "from B");

    const push = await pushToPeer(muxA, a.history);
    expect(push.success).toBe(false);
    expect((await b.history.refs.resolve("refs/heads/main"))?.objectId).toBe(fromB);
  });

  it("tells the caller when the peer has no repository open", async () => {
    const a = await createPeer();
    const channel = new MessageChannel();
    const muxA = createPeerMux(channel.port1, { side: "initiator" });
    const muxB = createPeerMux(channel.port2, { side: "responder" });
    const stopB = servePeer(muxB, () => undefined);
    cleanups.push(async () => {
      await stopB();
      await muxA.close();
      await muxB.close();
      channel.port1.close();
      channel.port2.close();
    });
    await commitFile(a, "a.txt", "A\n", "from A");
    const fetch = await fetchFromPeer(muxA, a.history).catch((error: Error) => ({
      success: false,
      error: error.message,
    }));
    expect(fetch.success).toBe(false);
  });
});

async function readFileText(files: MemFilesApi, path: string): Promise<string | undefined> {
  if ((await files.stats(path))?.kind !== "file") return undefined;
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of files.read(path)) text += decoder.decode(chunk, { stream: true });
  return text + decoder.decode();
}

/**
 * A window serves its repository with its working copy: receive-pack treats it as git's
 * non-bare repository under `receive.denyCurrentBranch=updateInstead`, so a push of its
 * checked-out branch updates the working tree too, or is refused while it has changes
 * (statewalker/webrun-vcs#921).
 */
describe("pushing into a peer's checked-out branch (updateInstead)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function connect(): Promise<{
    a: Peer;
    b: Peer;
    muxA: PeerMux;
    pushes: ReceiveCommand[][];
  }> {
    const [a, b] = await Promise.all([createPeer(), createPeer()]);
    const channel = new MessageChannel();
    const muxA = createPeerMux(channel.port1, { side: "initiator" });
    const muxB = createPeerMux(channel.port2, { side: "responder" });
    const pushes: ReceiveCommand[][] = [];
    const stopB = servePeer(muxB, () => ({ history: b.history, workingCopy: b.workingCopy }), {
      onPush: (commands) => pushes.push([...commands]),
    });
    cleanups.push(async () => {
      await stopB();
      await muxA.close();
      await muxB.close();
      channel.port1.close();
      channel.port2.close();
    });
    return { a, b, muxA, pushes };
  }

  it("checks the pushed commit out in the peer's working tree and tells it", async () => {
    const { a, b, muxA, pushes } = await connect();
    const first = await commitFile(a, "README.md", "hello from A\n", "first");

    const push = await pushToPeer(muxA, a.history);
    expect(push.success, push.error).toBe(true);
    expect((await b.history.refs.resolve("HEAD"))?.objectId).toBe(first);
    expect(await readFileText(b.files, "README.md")).toBe("hello from A\n");
    expect((await b.git.status().call()).isClean()).toBe(true);

    const second = await commitFile(a, "README.md", "second from A\n", "second");
    const again = await pushToPeer(muxA, a.history);
    expect(again.success, again.error).toBe(true);
    expect(await readFileText(b.files, "README.md")).toBe("second from A\n");
    expect((await b.git.status().call()).isClean()).toBe(true);

    await vi.waitFor(() => expect(pushes).toHaveLength(2));
    expect(pushes.map((p) => p.map((c) => [c.refName, c.newOid]))).toEqual([
      [["refs/heads/main", first]],
      [["refs/heads/main", second]],
    ]);
  });

  it("refuses the push while the peer's working tree has changes, as git does", async () => {
    const { a, b, muxA, pushes } = await connect();
    const first = await commitFile(a, "README.md", "one\n", "first");
    expect((await pushToPeer(muxA, a.history)).success).toBe(true);

    await b.files.write("README.md", [new TextEncoder().encode("edited in B\n")]);
    await commitFile(a, "README.md", "two\n", "second");
    const push = await pushToPeer(muxA, a.history);
    expect(push.success).toBe(false);
    expect(push.refStatus?.get("refs/heads/main")?.error).toBe(
      "Working directory has unstaged changes",
    );
    // B's branch and its edit are left as they were
    expect((await b.history.refs.resolve("refs/heads/main"))?.objectId).toBe(first);
    expect(await readFileText(b.files, "README.md")).toBe("edited in B\n");
    await vi.waitFor(() => expect(pushes).toHaveLength(1));
  });
});

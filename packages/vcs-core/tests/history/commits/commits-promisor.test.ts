/**
 * Commit reads in a partial clone whose promisor remote cannot send a promised commit
 * (statewalker/webrun-vcs#972): the read fails with `PromisorFetchError`, as git's
 * `fatal: could not fetch <id> from promisor remote`, never as an absent commit that ends
 * the history there.
 */
import { describe, expect, it } from "vitest";
import { walkAncestry } from "../../../src/history/commits/ancestry-walker.js";
import { createCommits } from "../../../src/history/commits/commits.impl.js";
import type { Commit } from "../../../src/history/commits/commits.js";
import { createGitObjects } from "../../../src/history/objects/index.js";
import {
  createObjectPromisor,
  PromisorFetchError,
  type PromisorPack,
  withLazyFetch,
} from "../../../src/history/objects/object-promisor.js";
import { rawStorageStaging } from "../../../src/storage/adapters/staging-blob-store.js";
import { MemoryRawStorage } from "../../../src/storage/raw/memory-raw-storage.js";

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const author = { name: "A", email: "a@example.com", timestamp: 1, tzOffset: "+0000" };

/**
 * A local store holding commit `tip` in a promisor pack, its parent `promised` absent, and a
 * promisor remote whose every fetch fails (it sends nothing).
 */
async function unreachablePromisor() {
  const local = createGitObjects(rawStorageStaging(new MemoryRawStorage()));
  const promised = "1111111111111111111111111111111111111111";
  const tip = await createCommits(local).store({
    tree: EMPTY_TREE,
    parents: [promised],
    author,
    committer: author,
    message: "tip\n",
  });
  const pack: PromisorPack = { packId: "p", ids: () => [tip], has: (x) => x === tip };
  const promisor = createObjectPromisor({ objects: local, promisorPacks: async () => [pack] });
  let fetches = 0;
  promisor.setFetcher({
    hasPromisorRemote: () => true,
    fetch: async (wanted) => {
      fetches++;
      return wanted;
    },
  });
  const commits = createCommits(withLazyFetch(local, promisor));
  return { commits, tip, promised, fetches: () => fetches };
}

describe("a promised commit the promisor remote cannot send (statewalker/webrun-vcs#972)", () => {
  it("load rejects with PromisorFetchError, not undefined", async () => {
    const { commits, promised, fetches } = await unreachablePromisor();
    await expect(commits.load(promised)).rejects.toThrow(PromisorFetchError);
    await expect(commits.load(promised)).rejects.toThrow(
      `could not fetch ${promised} from promisor remote`,
    );
    expect(fetches()).toBeGreaterThan(0);
  });

  it("an id nothing promises still reads as absent", async () => {
    const { commits } = await unreachablePromisor();
    expect(await commits.load("2222222222222222222222222222222222222222")).toBeUndefined();
  });

  it("header reads and walks into the promised part fail the same way", async () => {
    const { commits, tip, promised } = await unreachablePromisor();
    await expect(commits.getHeader?.(promised)).rejects.toThrow(PromisorFetchError);
    const walk = async () => {
      const ids: string[] = [];
      for await (const id of commits.walkAncestry(tip)) ids.push(id);
      return ids;
    };
    await expect(walk()).rejects.toThrow(PromisorFetchError);
    await expect(commits.isAncestor(promised, tip)).rejects.toThrow(PromisorFetchError);
    await expect(commits.findMergeBase(tip, promised)).rejects.toThrow(PromisorFetchError);
  });

  it("the shared ancestry walker passes the error through instead of skipping the commit", async () => {
    const promised = "1111111111111111111111111111111111111111";
    const tip = "3333333333333333333333333333333333333333";
    const commit = (parents: string[]): Commit => ({
      tree: EMPTY_TREE,
      parents,
      author,
      committer: author,
      message: "m\n",
    });
    const ops = {
      loadCommit: async (id: string): Promise<Commit> => {
        if (id === tip) return commit([promised]);
        throw new PromisorFetchError(id, []);
      },
    };
    const walk = async (start: string) => {
      const ids: string[] = [];
      for await (const id of walkAncestry(ops, start)) ids.push(id);
      return ids;
    };
    await expect(walk(tip)).rejects.toThrow(PromisorFetchError);
    await expect(walk(promised)).rejects.toThrow(PromisorFetchError);
  });
});

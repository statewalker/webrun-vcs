/**
 * One memory profile for a repository (statewalker/webrun-vcs#998): given when it is created
 * (`InitCommand.setMemoryProfile`) or by the host (`GitHostEnvironment.memory`), its object
 * store carries it and every command that reads or writes packs follows it, without an option
 * of its own. Seen from outside through two limits: over `bigFileThreshold` no blob is
 * deltified, over `maxObjectSize` no delta is resolved.
 */
import type { History, MemoryProfile } from "@statewalker/vcs-core";
import { FileMode, SMALL_HOST_MEMORY_PROFILE } from "@statewalker/vcs-core";
import { createGitFilesBackend, openGitLinkedWorktrees } from "@statewalker/vcs-store-files";
import { createInMemoryFilesApi, type FilesApi, readFile } from "@statewalker/vcs-utils/files";
import { describe, expect, it } from "vitest";

import { Git } from "../src/index.js";
import { testAuthor } from "./test-helper.js";

const MiB = 1024 * 1024;
/** No blob of the fixture is deltified under it. */
const NO_DELTAS: MemoryProfile = { bigFileThreshold: 1024 };

const encoder = new TextEncoder();
/** Versions of a text of about 30 KB, one line changed: each a small delta of its neighbour. */
function version(n: number): Uint8Array {
  const lines = Array.from(
    { length: 1000 },
    (_, i) => `line ${i} ${(i * 7919) % 10007} of the file`,
  );
  lines[n * 10] = `version ${n}`;
  return encoder.encode(`${lines.join("\n")}\n`);
}

/** Four commits, each with another version of one file, on refs/heads/main. */
async function fill(history: History): Promise<void> {
  let parents: string[] = [];
  for (let i = 0; i < 4; i++) {
    const id = await history.blobs.store([version(i)]);
    const tree = await history.trees.store([{ mode: FileMode.REGULAR_FILE, name: "a.txt", id }]);
    const author = testAuthor();
    parents = [
      await history.commits.store({ tree, parents, author, committer: author, message: `${i}\n` }),
    ];
  }
  await history.refs.set("refs/heads/main", parents[0] as string);
  await history.refs.setSymbolic("HEAD", "refs/heads/main");
}

/** A bare repository that keeps every pack it receives. */
async function create(files: FilesApi, gitDir: string, memory?: MemoryProfile) {
  const init = Git.init().setFilesApi(files).setGitDir(gitDir).setBare(true);
  if (memory) init.setMemoryProfile(memory);
  const created = await init.call();
  const config = await readFile(files, `${gitDir}/config`);
  await files.write(`${gitDir}/config`, [config, encoder.encode("[fetch]\n\tunpackLimit = 1\n")]);
  return created;
}

/** The repository's git facade and history opened by a host whose environment has the profile. */
async function open(files: FilesApi, gitDir: string, memory?: MemoryProfile) {
  const environment = memory ? { environment: { readFile: async () => undefined, memory } } : {};
  const { history } = await createGitFilesBackend({ files, gitDir, ...environment });
  const worktrees = await openGitLinkedWorktrees({ files, gitDir, history, ...environment });
  return { git: Git.fromWorktreeAdmin(await worktrees.openAdmin()), history, worktrees };
}

/** How many objects the repository's packs hold as deltas. */
async function deltas(history: History): Promise<number> {
  await history.packs?.refresh();
  let count = 0;
  for (const pack of (await history.packs?.packs()) ?? []) {
    for (const id of pack.ids()) if (((await pack.entry(id))?.kind ?? 0) > 4) count++;
  }
  return count;
}

describe("a repository's memory profile", () => {
  it("is carried by the store of a repository created with it", async () => {
    const files = createInMemoryFilesApi();
    const { repository } = await create(files, "a.git", SMALL_HOST_MEMORY_PROFILE);
    expect(repository.objects?.memory).toBe(SMALL_HOST_MEMORY_PROFILE);
    expect(repository.packs?.baseCache?.limit).toBe(16 * MiB);
    // in memory too
    const inMemory = await Git.init().setMemoryProfile(SMALL_HOST_MEMORY_PROFILE).call();
    expect(inMemory.repository.objects?.memory).toBe(SMALL_HOST_MEMORY_PROFILE);
    const without = await create(files, "b.git");
    expect(without.repository.objects?.memory).toBeUndefined();
  });

  it("comes from the host's environment, for the repositories a worktree opens too", async () => {
    const files = createInMemoryFilesApi();
    await create(files, "a.git");
    await create(files, "b.git");
    const { history, worktrees } = await open(files, "a.git", SMALL_HOST_MEMORY_PROFILE);
    expect(history.objects?.memory).toBe(SMALL_HOST_MEMORY_PROFILE);
    const admin = (await worktrees.openAdmin()).bareRepository;
    const other = await admin?.openRepository?.("../b.git", { checkOwnership: false });
    expect(other?.history.objects?.memory).toBe(SMALL_HOST_MEMORY_PROFILE);
  });

  it("bundle create, repack, gc and unbundle follow it", async () => {
    const run = async (memory?: MemoryProfile) => {
      const files = createInMemoryFilesApi();
      const { git, repository } = await create(files, "a.git", memory);
      await fill(repository);
      const bundle = await git.bundleCreate().addArgument("--all").call();
      // the bundle's pack is kept as it is: its deltas are the writer's
      const target = await create(files, "b.git", memory);
      await target.git
        .bundleUnbundle()
        .setBundle(bundle.bundle as Uint8Array)
        .call();
      const bundled = await deltas(target.repository);
      const first = await open(files, "a.git", memory);
      await first.git.repack().setAll(true).setDeleteRedundant(true).call();
      await fill((await create(files, "c.git")).repository);
      const second = await open(files, "c.git", memory);
      await second.git.gc().call();
      return {
        bundled,
        repacked: await deltas(first.history),
        collected: await deltas(second.history),
      };
    };
    const free = await run();
    expect(free.bundled).toBeGreaterThan(0);
    expect(free.repacked).toBeGreaterThan(0);
    expect(free.collected).toBeGreaterThan(0);
    expect(await run(NO_DELTAS)).toEqual({ bundled: 0, repacked: 0, collected: 0 });
  });

  it("a fetch serves a local remote and imports its pack under it", async () => {
    const files = createInMemoryFilesApi();
    const source = await create(files, "a.git");
    await fill(source.repository);
    const fetched = async (gitDir: string, memory?: MemoryProfile) => {
      await create(files, gitDir);
      const { git, history } = await open(files, gitDir, memory);
      await git.fetch().setRemote("../a.git").setRefSpecs("refs/heads/main:refs/heads/got").call();
      return deltas(history);
    };
    expect(await fetched("b.git")).toBeGreaterThan(0);
    expect(await fetched("c.git", NO_DELTAS)).toBe(0);
  });

  it("fsck and index-pack refuse to resolve a delta over it", async () => {
    const files = createInMemoryFilesApi();
    const source = await create(files, "a.git");
    await fill(source.repository);
    await (await open(files, "a.git")).git.repack().setAll(true).setDeleteRedundant(true).call();
    expect((await (await open(files, "a.git")).git.fsck().call()).exitCode).toBe(0);
    const small = await open(files, "a.git", { maxObjectSize: 4096 });
    const checked = await small.git.fsck().call();
    expect(checked.exitCode).not.toBe(0);

    const { bundle } = await source.git.bundleCreate().addArgument("--all").call();
    const target = await create(files, "b.git", { maxObjectSize: 4096 });
    const unbundled = await target.git
      .bundleUnbundle()
      .setBundle(bundle as Uint8Array)
      .call();
    expect(unbundled.exitCode).not.toBe(0);
  });
});

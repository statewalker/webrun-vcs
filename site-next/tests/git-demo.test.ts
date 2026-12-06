import { describe, expect, it } from "vitest";
import { step, Workspace } from "../lib/git-demo.js";

// Native git's ids for the same content, author and dates (git 2.43, gpgsign off):
//   printf 'hello\n' > greet.txt; GIT_*_DATE="1767225600 +0000" git commit -m "Initial commit"
//   printf 'hello, world\n' > greet.txt; GIT_*_DATE="1767225660 +0000" git commit -m "Greet the world"
const NATIVE_FIRST = "0b56b9c0a7de7ba12f2c2b9923156facedea223f";
const NATIVE_SECOND = "5e94706809051c36955ffbb8ffece705d05d3950";

const firstCommit = () =>
  step(null, "first commit", async (repo) => {
    await repo.write("greet.txt", "hello\n");
    return repo.commitAll("Initial commit");
  });

describe("git-demo", () => {
  it("commits with fixed dates, so the ids are native git's", async () => {
    const first = await firstCommit();
    expect(first.output).toBe(NATIVE_FIRST);
    const second = await step(first, "second commit", async (repo) => {
      await repo.write("greet.txt", "hello, world\n");
      return repo.commitAll("Greet the world");
    });
    expect(second.output).toBe(NATIVE_SECOND);
  });

  it("runs each step on a fork: the previous step's repository is unchanged", async () => {
    const first = await firstCommit();
    const before = await first.workspace.snapshot("/demo");
    await step(first, "change", async (repo) => {
      await repo.write("greet.txt", "changed\n");
      await repo.git.checkout().setName("topic").setCreateBranch(true).call();
      return repo.commitAll("Change");
    });
    expect(await first.workspace.snapshot("/demo")).toEqual(before);
    expect(before.branch).toBe("main");
    expect(before.files).toEqual([{ path: "greet.txt", text: "hello\n" }]);
  });

  it("gives the same ids when a step runs again", async () => {
    const first = await firstCommit();
    const run = () =>
      step(first, "again", async (repo) => {
        await repo.write("greet.txt", "hello, world\n");
        return repo.commitAll("Greet the world");
      });
    expect((await run()).output).toBe(NATIVE_SECOND);
    expect((await run()).output).toBe(NATIVE_SECOND);
  });

  it("snapshots git's own status and graph texts", async () => {
    const first = await firstCommit();
    const branches = await step(first, "diverge", async (repo) => {
      await repo.git.checkout().setName("feature").setCreateBranch(true).call();
      await repo.write("greet.txt", "hello from feature\n");
      await repo.commitAll("Feature greeting");
      await repo.git.checkout().setName("main").call();
      await repo.write("greet.txt", "hello from main\n");
      await repo.commitAll("Main greeting");
    });
    const merged = await step(branches, "merge", (repo) =>
      repo.git.merge().include("feature").call(),
    );
    expect(String(merged.output.status)).toBe("conflicting");
    const [demo] = merged.snapshots;
    expect(demo.status).toContain("both modified:   greet.txt");
    expect(demo.files[0].text).toBe(
      "<<<<<<< HEAD\nhello from main\n=======\nhello from feature\n>>>>>>> feature\n",
    );
    // * main, | * feature, |/, * initial
    expect(demo.log.split("\n").filter(Boolean)).toHaveLength(4);
    expect(demo.log).toMatch(/^\* [0-9a-f]{7} \(HEAD -> main\) Main greeting$/m);
  });

  it("clones, pushes and fetches between repositories of one workspace", async () => {
    const first = await firstCommit();
    const remote = await step(first, "clone and push", async (repo) => {
      const clone = await repo.workspace.repo("/clone");
      await clone.git.clone().setURI("/demo").call();
      await clone.write("NEW.md", "from the clone\n");
      await clone.commitAll("From the clone");
      return clone.git.push().setRemote("origin").add("main:refs/heads/from-clone").call();
    });
    expect(remote.snapshots.map((s) => s.dir)).toEqual(["/clone", "/demo"]);
    const [clone, demo] = remote.snapshots;
    expect(clone.log).toMatch(
      /^\* [0-9a-f]{7} \(HEAD -> main, origin\/from-clone\) From the clone$/m,
    );
    expect(demo.log).toContain("(from-clone) From the clone");
  });

  it("opens the repositories of a forked workspace where they were", async () => {
    const workspace = Workspace.create();
    const repo = await workspace.repo();
    await repo.write("a.txt", "a\n");
    await repo.commitAll("A");
    await repo.git.checkout().setName("topic").setCreateBranch(true).call();
    const fork = await workspace.fork();
    expect(await fork.repositories()).toEqual(["/demo"]);
    expect((await fork.snapshot("/demo")).branch).toBe("topic");
  });
});

describe("playground", () => {
  it("starts with one commit and merges a diverged branch with a conflict", async () => {
    const { createPlaygroundRepo, mergeBranch } = await import("../lib/playground.js");
    const repo = await createPlaygroundRepo();
    await repo.git.checkout().setName("idea").setCreateBranch(true).call();
    await repo.write("README.md", "# Playground\n\nAn idea.\n");
    await repo.commitAll("An idea");
    await repo.git.checkout().setName("main").call();
    await repo.write("README.md", "# Playground\n\nAnother idea.\n");
    await repo.commitAll("Another idea");
    expect(await mergeBranch(repo, "idea")).toEqual({
      status: "conflicting",
      conflicts: ["README.md"],
    });
    const snapshot = await repo.workspace.snapshot(repo.dir);
    expect(snapshot.status).toContain("both modified:   README.md");
  });
});

describe("http-remote", () => {
  it("clones and pushes over smart HTTP served in process", async () => {
    const { serveOverHttp } = await import("../lib/http-remote.js");
    const first = await firstCommit();
    const done = await step(first, "over HTTP", async (repo) => {
      const remote = serveOverHttp(repo);
      const clone = await repo.workspace.repo("/clone");
      const git = remote.client(clone);
      await git.clone().setURI(remote.url).call();
      await clone.write("NEW.md", "over HTTP\n");
      await clone.commitAll("Over HTTP");
      const pushed = await git.push().setRemote("origin").add("main:refs/heads/over-http").call();
      return { requests: remote.requests, pushed };
    });
    expect(done.output.requests).toEqual([
      "GET /demo/.git/info/refs?service=git-upload-pack",
      "POST /demo/.git/git-upload-pack",
      "POST /demo/.git/git-upload-pack",
      "GET /demo/.git/info/refs?service=git-receive-pack",
      "POST /demo/.git/git-receive-pack",
    ]);
    const demo = done.snapshots.find((s) => s.dir === "/demo");
    expect(demo?.log).toContain("(over-http) Over HTTP");
  });
});

describe("objects", () => {
  it("finds each loose object's SHA-1 equal to its id, the blob's equal to git hash-object's", async () => {
    const { createMemoryHistoryWithOperations, FileMode } = await import("@statewalker/vcs-core");
    const { checkLooseObjects } = await import("../lib/objects.js");
    const history = createMemoryHistoryWithOperations();
    await history.initialize();
    const blob = await history.blobs.store([new TextEncoder().encode("hello\n")]);
    const tree = await history.trees.store([
      { mode: FileMode.REGULAR_FILE, name: "hello.txt", id: blob },
    ]);
    const rows = await checkLooseObjects(history, [
      ["blob", blob],
      ["tree", tree],
    ]);
    // printf 'hello\n' | git hash-object --stdin
    expect(blob).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
    expect(rows.map((r) => r.ok)).toEqual([true, true]);
    expect(rows[0].inflated).toBe("blob 6\\0hello\\n");
  });
});

describe("zip", () => {
  it("writes a zip of the repository that unzip extracts and native git reads", async () => {
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { readBytes } = await import("../lib/git-demo.js");
    const { zipFiles } = await import("../lib/zip.js");
    const first = await firstCommit();
    const files: { path: string; bytes: Uint8Array }[] = [];
    for await (const entry of first.workspace.files.list("/demo", { recursive: true })) {
      if (entry.kind === "file") {
        files.push({
          path: entry.path.slice("/demo/".length),
          bytes: await readBytes(first.workspace.files, entry.path),
        });
      }
    }
    const dir = mkdtempSync(join(tmpdir(), "site-next-zip-"));
    try {
      writeFileSync(join(dir, "repository.zip"), zipFiles(files));
      execFileSync("unzip", ["-q", "repository.zip", "-d", "repo"], { cwd: dir });
      const git = (...args: string[]) =>
        execFileSync("git", args, {
          cwd: join(dir, "repo"),
          encoding: "utf8",
          env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
        });
      expect(git("log", "--format=%H %s")).toBe(`${NATIVE_FIRST} Initial commit\n`);
      expect(git("status", "--porcelain")).toBe("");
      git("fsck", "--strict");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("remotes across steps", () => {
  it("pushes from a clone made in an earlier step", async () => {
    const first = await firstCommit();
    const cloned = await step(first, "clone", async (repo) => {
      const clone = await repo.workspace.repo("/clone");
      await clone.git.clone().setURI("/demo").call();
    });
    const pushed = await step(cloned, "push", async (repo) => {
      const clone = await repo.workspace.repo("/clone");
      await clone.write("NEW.md", "later\n");
      await clone.commitAll("Later");
      return clone.git.push().setRemote("origin").add("main:refs/heads/later").call();
    });
    const demo = pushed.snapshots.find((s) => s.dir === "/demo");
    expect(demo?.log).toContain("(later) Later");
  });
});

/**
 * Native twins of the objects `git write-tree` checks (statewalker/webrun-vcs#667).
 *
 * cache-tree.c's `update_one` reuses a cache-tree node that is valid and whose tree object
 * exists without looking at the entries below it, and checks an entry's object only when
 * `must_check_existence` holds: not for a skip-worktree entry in a repository with a
 * promisor remote (a sparse partial clone leaves those blobs out). In a partial clone the
 * entries it checks are fetched first (`prefetch_cache_entries`), and each check fetches what
 * is still absent. Same in git 2.43 and 2.5x.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPromisorFetcher } from "../src/commands/promisor-remote.js";
import { nativeIs25x, openOursGc } from "./gc-native-twins-support.js";
import { nativeGitEnv } from "./native-git-http-backend.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "write-tree-update-one-"));
});
afterEach(() => removeTempDir(root), CLEANUP_TIMEOUT);

const env = (extra: Record<string, string> = {}) => ({
  ...nativeGitEnv(root),
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
  ...extra,
});

function sh(cwd: string, script: string): string {
  return execFileSync("sh", ["-ec", script], { cwd, env: env(), encoding: "utf8" });
}

/** native `git write-tree` in `dir` and ours in a copy of it, as process outcomes. */
async function twins(dir: string, nativeEnv: Record<string, string> = {}, oursEnv = nativeEnv) {
  const name = dir.split("/").pop() as string;
  const copy = `${name}-ours`;
  execFileSync("cp", ["-a", dir, join(root, copy)]);
  const r = spawnSync("git", ["write-tree"], { cwd: dir, env: env(nativeEnv), encoding: "utf8" });
  const native = { exitCode: r.status, stdout: r.stdout, stderr: r.stderr };
  const git = await openOursGc(root, root, copy, env(oursEnv));
  const ours = await git.writeTree().call();
  return { native, ours };
}

describe("write-tree checks the objects update_one checks", () => {
  it("a skip-worktree entry's absent blob in a sparse partial clone is not checked", async () => {
    sh(
      root,
      `git init -q -b main src
cd src
echo r >r
mkdir d e
echo x >d/x
echo y >e/y
git add .
git commit -q -m one
git config uploadpack.allowFilter true
cd ..
git clone -q --filter=blob:none --sparse "file://${root}/src" c
cd c
nb=$(echo new | git hash-object -w --stdin)
git update-index --add --cacheinfo 100644,$nb,d/new`,
    );
    // no fetch can be made: the promisor remote is gone (a request would fail the command)
    rmSync(join(root, "src"), { recursive: true });
    const absent = sh(join(root, "c"), "git rev-parse :d/x").trim();
    expect(spawnSync("git", ["cat-file", "-e", absent], { cwd: join(root, "c") }).status).not.toBe(
      0,
    );
    const { native, ours } = await twins(join(root, "c"), { GIT_NO_LAZY_FETCH: "1" }, {});
    expect(ours).toEqual(native);
    expect(native.exitCode).toBe(0);
  });

  it("a partial clone fetches the absent blobs of an invalidated index before checking them", async () => {
    sh(
      root,
      `git init -q -b main src
cd src
echo r >r
mkdir d
echo x >d/x
git add .
git commit -q -m one
git config uploadpack.allowFilter true
cd ..
git clone -q --filter=blob:none --no-checkout "file://${root}/src" p
cd p
git read-tree HEAD`,
    );
    const absent = sh(join(root, "p"), "git rev-parse :d/x").trim();
    const missing = (dir: string) =>
      spawnSync("git", ["cat-file", "-e", absent], {
        cwd: join(root, dir),
        env: env({ GIT_NO_LAZY_FETCH: "1" }),
      }).status !== 0;
    expect(missing("p")).toBe(true);
    // a fully valid cache-tree: write_index_as_tree checks its trees and fetches no blob
    const valid = await twins(join(root, "p"));
    expect(valid.ours).toEqual(valid.native);
    expect(valid.native.exitCode).toBe(0);
    expect(missing("p")).toBe(true);
    expect(missing("p-ours")).toBe(true);
    rmSync(join(root, "p-ours"), { recursive: true });

    sh(
      join(root, "p"),
      "git update-index --add --cacheinfo 100644,$(echo new | git hash-object -w --stdin),d/new",
    );
    const { native, ours } = await twins(join(root, "p"));
    expect(ours).toEqual(native);
    expect(native.exitCode).toBe(0);
    expect(missing("p")).toBe(false);
    expect(missing("p-ours")).toBe(false);
  });

  // GIT_NO_LAZY_FETCH is 2.45+ (ours ignores it under 2.43, though Ubuntu's 2.43 backports it)
  it.runIf(nativeIs25x)(
    "a promisor blob GIT_NO_LAZY_FETCH keeps out is git's fetch death",
    async () => {
      sh(
        root,
        `git init -q -b main src
cd src
mkdir d
echo x >d/x
git add .
git commit -q -m one
git config uploadpack.allowFilter true
cd ..
git clone -q --filter=blob:none --no-checkout "file://${root}/src" n
cd n
git read-tree HEAD
git update-index --add --cacheinfo 100644,$(echo new | git hash-object -w --stdin),d/new`,
      );
      const { native, ours } = await twins(join(root, "n"), { GIT_NO_LAZY_FETCH: "1" });
      expect(ours).toEqual(native);
      expect(native.exitCode).toBe(128);
      expect(native.stderr).toContain("from promisor remote");
    },
  );

  it("a missing object under a valid cache-tree node is not reported, one under an invalidated node is", async () => {
    sh(
      root,
      `git init -q -b main v
cd v
echo r >r
mkdir d e
echo x >d/x
echo y >e/y
git add .
git commit -q -m one
for p in d/x e/y; do
  id=$(git rev-parse HEAD:$p)
  rm -f .git/objects/$(echo $id | cut -c1-2)/$(echo $id | cut -c3-)
done`,
    );
    const valid = await twins(join(root, "v"));
    expect(valid.ours).toEqual(valid.native);
    expect(valid.native.exitCode).toBe(0);

    sh(join(root, "v"), "git update-index --add --cacheinfo 100644,$(git hash-object -w r),d/new");
    rmSync(join(root, "v-ours"), { recursive: true });
    const invalidated = await twins(join(root, "v"));
    expect(invalidated.ours).toEqual(invalidated.native);
    expect(invalidated.native.exitCode).toBe(128);
    expect(invalidated.native.stderr).toContain("for 'd/x'");
  });

  // statewalker/webrun-vcs#768: fetch_objects prints its warning (once per process) and fails
  // without dying for an object no promisor pack names, so update_one goes on and reports
  // the entry; the warning stays first on stderr (GIT_NO_LAZY_FETCH is 2.45+)
  it.runIf(nativeIs25x)(
    "a refused prefetch of a non-promisor object warns before update_one's error",
    async () => {
      sh(
        root,
        `git init -q -b main src
cd src
mkdir d
echo x >d/x
git add .
git commit -q -m one
git config uploadpack.allowFilter true
cd ..
git clone -q --filter=blob:none "file://${root}/src" w
cd w
git update-index --add --cacheinfo 100644,${"1".repeat(40)},d/new`,
      );
      const { native, ours } = await twins(join(root, "w"), { GIT_NO_LAZY_FETCH: "1" });
      expect(ours).toEqual(native);
      expect(native.exitCode).toBe(128);
      expect(native.stderr).toBe(
        [
          "warning: lazy fetching disabled; some objects may not be available",
          `error: invalid object 100644 ${"1".repeat(40)} for 'd/new'`,
          "fatal: git-write-tree: error building trees",
          "",
        ].join("\n"),
      );
    },
  );

  // the prefetch asks for every absent entry, those under a node update_one then reuses too
  // (here an object no promisor pack names, below `e/`, whose tree `--missing-ok` wrote): a
  // refused prefetch still warns, and the tree is written
  it.runIf(nativeIs25x)(
    "a refused prefetch of an object under a reused cache-tree node warns, the tree is written",
    async () => {
      sh(
        root,
        `git init -q -b main src
cd src
mkdir e
echo y >e/y
git add .
git commit -q -m one
git config uploadpack.allowFilter true
cd ..
git clone -q --filter=blob:none "file://${root}/src" r
cd r
git update-index --add --cacheinfo 100644,${"2".repeat(40)},e/z
git write-tree --missing-ok >/dev/null
git update-index --add --cacheinfo 100644,$(echo new | git hash-object -w --stdin),d/new`,
      );
      const { native, ours } = await twins(join(root, "r"), { GIT_NO_LAZY_FETCH: "1" });
      expect(ours).toEqual(native);
      expect(native.exitCode).toBe(0);
      expect(native.stderr).toBe(
        "warning: lazy fetching disabled; some objects may not be available\n",
      );
    },
  );

  it.runIf(nativeIs25x)("only the warnings of this call are printed", async () => {
    sh(
      root,
      `git init -q -b main src
cd src
mkdir d
echo x >d/x
git add .
git commit -q -m one
git config uploadpack.allowFilter true
cd ..
git clone -q --filter=blob:none "file://${root}/src" o
cd o
git update-index --add --cacheinfo 100644,$(echo new | git hash-object -w --stdin),d/new`,
    );
    const git = await openOursGc(root, root, "o", env({ GIT_NO_LAZY_FETCH: "1" }));
    // an earlier command's warning, left on the store's promisor
    git.workingCopy.history.objects?.promisor?.warnings.push("warning: from before");
    const ours = await git.writeTree().call();
    expect(ours.exitCode).toBe(0);
    expect(ours.stderr).toBe("");
  });
});

/**
 * An index holding a file and a directory of one name (what git 2.43's merge-one-file leaves
 * after `-s resolve` adds `c/c/c` beside a merged `c`, statewalker/webrun-vcs#754): write-tree
 * dies in verify_cache, one "You have both" line per pair, before update_one checks objects.
 * The index is made by our update-index under 2.43 compatibility (2.43's has_dir_name lets the
 * second entry in), so the twin runs whichever native git is on PATH.
 */
describe("write-tree refuses an index of a file and a directory of one name", () => {
  it("verify_cache's lines, then write-tree's death", async () => {
    sh(
      root,
      `git init -q -b main r
cd r
echo c >c
git add c
git commit -q -m one`,
    );
    const dir = join(root, "r");
    const blob = sh(dir, "echo inner | git hash-object -w --stdin").trim();
    const git = await openOursGc(root, root, "r", env());
    const added = await git
      .updateIndex()
      .setCompatibility("2.43")
      .setAdd()
      .addCacheInfo(0o100644, blob, "c/c/c")
      .call();
    expect(added.errors).toBe("");
    expect(sh(dir, "git ls-files -s | cut -f2")).toBe("c\nc/c/c\n");
    const { native, ours } = await twins(dir);
    expect(ours).toEqual(native);
    expect(native.exitCode).toBe(128);
    expect(native.stderr).toBe(
      "You have both c and c/c/c\nfatal: git-write-tree: error building trees\n",
    );
  });
});

/**
 * git's fetch_objects warns `lazy fetching disabled` once per process, that is once per
 * command run here, not once per working copy (statewalker/webrun-vcs#787): runs on one `Git`
 * each warn as native git's processes do, and one run warns once however many fetches it
 * refuses. GIT_NO_LAZY_FETCH is 2.45+.
 */
describe("the lazy-fetch warning is given once per command run", () => {
  const WARNING = "warning: lazy fetching disabled; some objects may not be available";
  /** The #768 setup: a clone whose index names an object no promisor pack names. */
  function setup(name: string): string {
    sh(
      root,
      `git init -q -b main src
cd src
mkdir d
echo x >d/x
git add .
git commit -q -m one
git config uploadpack.allowFilter true
cd ..
git clone -q --filter=blob:none "file://${root}/src" ${name}
cd ${name}
git update-index --add --cacheinfo 100644,${"1".repeat(40)},d/new`,
    );
    return join(root, name);
  }

  const native = (dir: string, args: string[]) => {
    const r = spawnSync("git", args, {
      cwd: dir,
      env: env({ GIT_NO_LAZY_FETCH: "1" }),
      encoding: "utf8",
    });
    return { exitCode: r.status, stdout: r.stdout, stderr: r.stderr };
  };

  it.runIf(nativeIs25x)("two write-tree runs on one Git both warn", async () => {
    const dir = setup("a");
    execFileSync("cp", ["-a", dir, join(root, "a-ours")]);
    const first = native(dir, ["write-tree"]);
    const second = native(dir, ["write-tree"]);
    const git = await openOursGc(root, root, "a-ours", env({ GIT_NO_LAZY_FETCH: "1" }));
    expect(await git.writeTree().call()).toEqual(first);
    expect(await git.writeTree().call()).toEqual(second);
    expect(second.stderr.split("\n")[0]).toBe(WARNING);
  });

  // write-tree is the one command printing the promisor's warnings yet: the diff's run is
  // checked on the store's promisor, where a refused fetch records its warning
  it.runIf(nativeIs25x)("another command after a refused write-tree warns too", async () => {
    const dir = setup("b");
    execFileSync("cp", ["-a", dir, join(root, "b-ours")]);
    const writeTree = native(dir, ["write-tree"]);
    const diff = native(dir, ["diff", "--cached"]);
    expect(diff.stderr.split("\n")[0]).toBe(WARNING);
    const git = await openOursGc(root, root, "b-ours", env({ GIT_NO_LAZY_FETCH: "1" }));
    expect(await git.writeTree().call()).toEqual(writeTree);
    const promisor = git.workingCopy.history.objects?.promisor;
    const before = promisor?.warnings.length ?? 0;
    await git
      .diff()
      .setCached(true)
      .callText("patch")
      .catch(() => undefined);
    expect(promisor?.warnings.slice(before)).toEqual([WARNING]);
  });

  it.runIf(nativeIs25x)("one run refusing several fetches warns once", async () => {
    const dir = setup("c");
    // a second entry no promisor pack names, below another directory: two refused fetches
    sh(dir, `git update-index --add --cacheinfo 100644,${"2".repeat(40)},e/new`);
    execFileSync("cp", ["-a", dir, join(root, "c-ours")]);
    const first = native(dir, ["write-tree"]);
    const git = await openOursGc(root, root, "c-ours", env({ GIT_NO_LAZY_FETCH: "1" }));
    const ours = await git.writeTree().call();
    expect(ours).toEqual(first);
    expect(ours.stderr.split(WARNING).length - 1).toBe(1);
  });
});

/**
 * Two write-tree runs overlapping on one `Git` are two git processes (statewalker/webrun-vcs#824):
 * run A's refused prefetch is held pending while run B runs whole, and each warns once, as two
 * native `git write-tree` under GIT_NO_LAZY_FETCH=1 do. GIT_NO_LAZY_FETCH is 2.45+.
 */
describe("overlapping runs each give the lazy-fetch warning", () => {
  it.runIf(nativeIs25x)("two overlapping write-tree runs on one Git both warn", async () => {
    sh(
      root,
      `git init -q -b main src
cd src
mkdir d
echo x >d/x
git add .
git commit -q -m one
git config uploadpack.allowFilter true
cd ..
git clone -q --filter=blob:none "file://${root}/src" o
cd o
git update-index --add --cacheinfo 100644,${"1".repeat(40)},d/new`,
    );
    const dir = join(root, "o");
    execFileSync("cp", ["-a", dir, join(root, "o-ours")]);
    const native = () => {
      const r = spawnSync("git", ["write-tree"], {
        cwd: dir,
        env: env({ GIT_NO_LAZY_FETCH: "1" }),
        encoding: "utf8",
      });
      return { exitCode: r.status, stdout: r.stdout, stderr: r.stderr };
    };
    const first = native();
    const second = native();
    expect(first.stderr.split("\n")[0]).toBe(
      "warning: lazy fetching disabled; some objects may not be available",
    );
    const git = await openOursGc(root, root, "o-ours", env({ GIT_NO_LAZY_FETCH: "1" }));
    // the store's fetcher, its first fetch held until run B is done
    const promisor = git.workingCopy.history.objects?.promisor;
    const fetcher = createPromisorFetcher(git.workingCopy);
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let calls = 0;
    let held: () => void = () => {};
    const waiting = new Promise<void>((resolve) => {
      held = resolve;
    });
    promisor?.setFetcher({
      ...fetcher,
      hasPromisorRemote: () => fetcher.hasPromisorRemote(),
      async fetch(ids, context) {
        if (calls++ === 0) {
          held();
          await gate;
        }
        return fetcher.fetch(ids, context);
      },
    });
    const a = git.writeTree().call();
    await waiting;
    const b = await git.writeTree().call();
    open();
    expect(b).toEqual(second);
    expect(await a).toEqual(first);
  });
});

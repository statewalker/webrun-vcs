/**
 * GitWorkingCopyConfig <-> native git interoperability tests.
 *
 * Both directions matter:
 * - a config this class writes must be readable by real `git`
 * - a config real `git` wrote must load (and survive a re-save) through this class
 *
 * git is invoked via execFile (no shell) with the global/system config disabled
 * and LC_ALL=C, so results do not depend on the developer's machine.
 */

import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { type ConfigFilesApi, GitWorkingCopyConfig } from "@statewalker/vcs-store-files";
import { parseGitBool } from "@statewalker/vcs-utils";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLEANUP_TIMEOUT, removeTempDir } from "../../temp-dir-support.js";

const execFileAsync = promisify(execFile);

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  LC_ALL: "C",
};

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, env: GIT_ENV, encoding: "utf-8" });
  // strip only git's final newline: trailing spaces can be part of a value
  return stdout.replace(/\n$/, "");
}

/**
 * ConfigFilesApi backed by the real Node FilesApi implementation
 * (@statewalker/vcs-utils-node), so the bytes on disk are produced by the
 * same path production code would use.
 */
function createConfigFiles(rootDir: string): ConfigFilesApi {
  const files = createNodeFilesApi({ rootDir });
  return {
    async read(p: string): Promise<Uint8Array | undefined> {
      const chunks: Uint8Array[] = [];
      try {
        for await (const chunk of files.read(p)) chunks.push(chunk);
      } catch {
        return undefined;
      }
      if (chunks.length === 0) return new Uint8Array(0);
      const total = chunks.reduce((n, c) => n + c.length, 0);
      const out = new Uint8Array(total);
      let at = 0;
      for (const c of chunks) {
        out.set(c, at);
        at += c.length;
      }
      return out;
    },
    async write(p: string, content: Uint8Array): Promise<void> {
      await files.write(p, [content]);
    },
  };
}

describe("GitWorkingCopyConfig <-> native git", () => {
  let testDir: string;
  let repoDir: string;
  let files: ConfigFilesApi;

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), "vcs-config-interop-"));
    repoDir = path.join(testDir, "repo");
    await fs.mkdir(repoDir);
    await git(["init", "-q"], repoDir);
    // FilesApi paths are relative to repoDir
    files = createConfigFiles(repoDir);
  });

  afterEach(async () => {
    await await removeTempDir(testDir);
  }, CLEANUP_TIMEOUT);

  function openConfig(): GitWorkingCopyConfig {
    return new GitWorkingCopyConfig(files, ".git/config");
  }

  describe("we write -> git reads", () => {
    it("git resolves a remote we added", async () => {
      const config = openConfig();
      await config.load();
      config.set("remote.origin.url", "https://github.com/statewalker/vcs.git");
      config.set("remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
      await config.save();

      expect(await git(["config", "--get", "remote.origin.url"], repoDir)).toBe(
        "https://github.com/statewalker/vcs.git",
      );
      expect(await git(["remote"], repoDir)).toBe("origin");
      expect(await git(["remote", "-v"], repoDir)).toBe(
        "origin\thttps://github.com/statewalker/vcs.git (fetch)\n" +
          "origin\thttps://github.com/statewalker/vcs.git (push)",
      );
    });

    it("git reads back values with spaces and comment characters", async () => {
      const config = openConfig();
      await config.load();
      config.set("user.name", "Test User");
      config.set("user.email", "test@example.com");
      config.set("alias.hashy", "log --format=%h #1");
      config.set("alias.spacey", "  padded  ");
      config.set("alias.quoted", 'echo "hi"');
      config.set("alias.backslash", "C:\\path\\to");
      await config.save();

      expect(await git(["config", "--get", "user.name"], repoDir)).toBe("Test User");
      expect(await git(["config", "--get", "alias.hashy"], repoDir)).toBe("log --format=%h #1");
      expect(await git(["config", "--get", "alias.spacey"], repoDir)).toBe("  padded  ");
      expect(await git(["config", "--get", "alias.quoted"], repoDir)).toBe('echo "hi"');
      expect(await git(["config", "--get", "alias.backslash"], repoDir)).toBe("C:\\path\\to");
    });

    it("git keeps every value of a multivar we wrote", async () => {
      const config = openConfig();
      await config.load();
      config.set("remote.origin.url", "https://example.com/x.git");
      config.set("remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
      config.add("remote.origin.fetch", "+refs/tags/*:refs/tags/*");
      await config.save();

      expect(await git(["config", "--get-all", "remote.origin.fetch"], repoDir)).toBe(
        "+refs/heads/*:refs/remotes/origin/*\n+refs/tags/*:refs/tags/*",
      );
    });

    it("git keeps the settings it wrote at init time", async () => {
      const before = await git(["config", "--get", "core.repositoryformatversion"], repoDir);
      const config = openConfig();
      await config.load();
      config.set("remote.origin.url", "https://example.com/x.git");
      await config.save();

      expect(await git(["config", "--get", "core.repositoryformatversion"], repoDir)).toBe(before);
      expect(await git(["config", "--get", "core.bare"], repoDir)).toBe("false");
    });

    it("git reads a subsection containing a space", async () => {
      const config = openConfig();
      await config.load();
      config.set("remote.up stream.url", "https://example.com/u.git");
      await config.save();

      expect(await git(["config", "--get", "remote.up stream.url"], repoDir)).toBe(
        "https://example.com/u.git",
      );
    });

    it("git preserves the case of a subsection we wrote", async () => {
      const config = openConfig();
      await config.load();
      config.set("remote.Origin.url", "https://example.com/upper.git");
      await config.save();

      expect(await git(["config", "--get", "remote.Origin.url"], repoDir)).toBe(
        "https://example.com/upper.git",
      );
      await expect(git(["config", "--get", "remote.origin.url"], repoDir)).rejects.toThrow();
    });

    it("git does not reinterpret a zero-padded number", async () => {
      const config = openConfig();
      await config.load();
      config.set("user.name", "007");
      await config.save();

      expect(await git(["config", "--get", "user.name"], repoDir)).toBe("007");
    });
  });

  describe("git writes -> we read", () => {
    it("loads a remote added by git", async () => {
      await git(["remote", "add", "origin", "https://github.com/statewalker/vcs.git"], repoDir);

      const config = openConfig();
      await config.load();

      expect(config.get("remote.origin.url")).toBe("https://github.com/statewalker/vcs.git");
      expect(config.get("remote.origin.fetch")).toBe("+refs/heads/*:refs/remotes/origin/*");
    });

    it("loads every value of a multivar written by git", async () => {
      await git(["remote", "add", "origin", "https://example.com/x.git"], repoDir);
      await git(["config", "--add", "remote.origin.fetch", "+refs/tags/*:refs/tags/*"], repoDir);

      const config = openConfig();
      await config.load();

      expect(config.getAll("remote.origin.fetch")).toEqual([
        "+refs/heads/*:refs/remotes/origin/*",
        "+refs/tags/*:refs/tags/*",
      ]);
    });

    it("loads values with spaces and quotes written by git", async () => {
      await git(["config", "user.name", "Test User"], repoDir);
      await git(["config", "alias.quoted", 'echo "hi"'], repoDir);
      await git(["config", "alias.spacey", "  padded  "], repoDir);

      const config = openConfig();
      await config.load();

      expect(config.get("user.name")).toBe("Test User");
      expect(config.get("alias.quoted")).toBe('echo "hi"');
      expect(config.get("alias.spacey")).toBe("  padded  ");
    });

    it("loads the config git init wrote", async () => {
      const config = openConfig();
      await config.load();

      expect(config.get("core.repositoryformatversion")).toBe(0);
      expect(config.get("core.bare")).toBe(false);
    });
  });

  describe("round-trip through both", () => {
    it("git can still read a config we re-saved after git wrote it", async () => {
      await git(["remote", "add", "origin", "https://example.com/x.git"], repoDir);
      await git(["config", "--add", "remote.origin.fetch", "+refs/tags/*:refs/tags/*"], repoDir);
      await git(["config", "user.name", "Test User"], repoDir);

      const config = openConfig();
      await config.load();
      config.set("branch.main.remote", "origin");
      config.set("branch.main.merge", "refs/heads/main");
      await config.save();

      expect(await git(["config", "--get", "remote.origin.url"], repoDir)).toBe(
        "https://example.com/x.git",
      );
      expect(await git(["config", "--get-all", "remote.origin.fetch"], repoDir)).toBe(
        "+refs/heads/*:refs/remotes/origin/*\n+refs/tags/*:refs/tags/*",
      );
      expect(await git(["config", "--get", "user.name"], repoDir)).toBe("Test User");
      expect(await git(["config", "--get", "branch.main.remote"], repoDir)).toBe("origin");
      expect(await git(["remote", "-v"], repoDir)).toContain("https://example.com/x.git");
    });

    it("preserves a hand-written comment across our save", async () => {
      const configPath = path.join(repoDir, ".git", "config");
      const original = await fs.readFile(configPath, "utf-8");
      await fs.writeFile(
        configPath,
        `# hand written header\n${original}[remote "origin"]\n\t; where it lives\n\turl = https://example.com/x.git\n`,
      );

      const config = openConfig();
      await config.load();
      config.set("user.name", "Test User");
      await config.save();

      const after = await fs.readFile(configPath, "utf-8");
      expect(after).toContain("# hand written header");
      expect(after).toContain("; where it lives");
      expect(await git(["config", "--get", "remote.origin.url"], repoDir)).toBe(
        "https://example.com/x.git",
      );
      expect(await git(["config", "--get", "user.name"], repoDir)).toBe("Test User");
    });

    it("git's own view of the file is unchanged by a no-op save", async () => {
      await git(["remote", "add", "origin", "https://example.com/x.git"], repoDir);
      await git(["config", "user.name", "Test User"], repoDir);
      const before = await git(["config", "--list"], repoDir);

      const config = openConfig();
      await config.load();
      await config.save();

      expect(await git(["config", "--list"], repoDir)).toBe(before);
    });

    it("git accepts a config written from scratch by this class", async () => {
      const scratchDir = path.join(testDir, "scratch");
      await fs.mkdir(path.join(scratchDir, ".git"), { recursive: true });
      const scratchFiles = createConfigFiles(scratchDir);
      const config = new GitWorkingCopyConfig(scratchFiles, ".git/config");
      config.set("core.repositoryformatversion", 0);
      config.set("core.bare", false);
      config.set("remote.origin.url", "https://example.com/x.git");
      config.set("remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
      await config.save();
      // minimal .git for git to accept the directory
      await fs.writeFile(path.join(scratchDir, ".git", "HEAD"), "ref: refs/heads/main\n");
      await fs.mkdir(path.join(scratchDir, ".git", "refs", "heads"), { recursive: true });
      await fs.mkdir(path.join(scratchDir, ".git", "objects"), { recursive: true });

      expect(await git(["config", "--get", "remote.origin.url"], scratchDir)).toBe(
        "https://example.com/x.git",
      );
      expect(await git(["remote"], scratchDir)).toBe("origin");
    });
  });

  describe("unsetting, as git config --unset-all and --add write it", () => {
    /** Applies `edit` to `content` through ours and `gitArgs` through native git; same bytes. */
    async function both(
      content: string,
      edit: (config: GitWorkingCopyConfig) => void,
      gitArgs: string[][],
    ): Promise<void> {
      const ours = path.join(repoDir, ".git", "config");
      const native = path.join(testDir, "native-config");
      await fs.writeFile(ours, content);
      await fs.writeFile(native, content);
      const config = openConfig();
      await config.load();
      edit(config);
      await config.save();
      for (const args of gitArgs) await git(["config", "-f", native, ...args], testDir);
      expect(await fs.readFile(ours, "latin1")).toBe(await fs.readFile(native, "latin1"));
    }

    it("removes a section left empty, with the blank lines before it", async () => {
      await both("[b]\n\ty = 2\n\n[a]\n\tx = 1\n\tx = 2\n\n[c]\n\tz = 3\n", (c) => c.unset("a.x"), [
        ["--unset-all", "a.x"],
      ]);
    });

    it("keeps a section with a comment in it or right before it", async () => {
      await both("[a]\n\tx = 1\n\t# note\n[b]\n\ty = 2\n", (c) => c.unset("a.x"), [
        ["--unset-all", "a.x"],
      ]);
      await both("# about a\n[a]\n\tx = 1\n[b]\n\ty = 2\n", (c) => c.unset("a.x"), [
        ["--unset-all", "a.x"],
      ]);
    });

    it("keeps a section that still has variables", async () => {
      await both("[a]\n\tx = 1\n\ty = 2\n", (c) => c.unset("a.x"), [["--unset-all", "a.x"]]);
    });

    it("writes a key unset and added again at its section's end", async () => {
      await both(
        '[branch "x"]\n\tmerge = refs/heads/old\n\trebase = true\n[core]\n\tbare = false\n',
        (c) => {
          c.set("branch.x.remote", "origin");
          c.unset("branch.x.merge");
          c.add("branch.x.merge", "refs/heads/a");
          c.add("branch.x.merge", "refs/heads/b");
        },
        [
          ["branch.x.remote", "origin"],
          ["--unset-all", "branch.x.merge"],
          ["--add", "branch.x.merge", "refs/heads/a"],
          ["--add", "branch.x.merge", "refs/heads/b"],
        ],
      );
    });

    it("keeps a section whose header line carries a comment", async () => {
      await both(
        '[core]\n\tbare = false\n[branch "topic"] # PR 42 review notes\n\tremote = origin\n\tmerge = refs/heads/topic\n',
        (c) => {
          c.unset("branch.topic.remote");
          c.unset("branch.topic.merge");
        },
        [
          ["--unset-all", "branch.topic.remote"],
          ["--unset-all", "branch.topic.merge"],
        ],
      );
      await both(
        "[core] ; sparse\n\tsparseCheckout = true\n",
        (c) => c.unset("core.sparseCheckout"),
        [["--unset-all", "core.sparseCheckout"]],
      );
      await both('[a "x]y"] # c\n\tx = 1\n[b]\n\ty = 1\n', (c) => c.unset("a.x]y.x"), [
        ["--unset-all", "a.x]y.x"],
      ]);
    });

    it("treats a run of headers of one section as one section", async () => {
      await both("[a]\n\tx = 1\n[a]\n\ty = 2\n", (c) => c.unset("a.x"), [["--unset-all", "a.x"]]);
      await both("[a]\n\tx = 1\n[a]\n\tx = 2\n[b]\n\ty = 1\n", (c) => c.unset("a.x"), [
        ["--unset-all", "a.x"],
      ]);
      await both("[a] ; c\n\tx = 1\n[a]\n\tx = 2\n", (c) => c.unset("a.x"), [
        ["--unset-all", "a.x"],
      ]);
      await both("[a]\n\tx = 1\n[a] # c\n\tx = 2\n", (c) => c.unset("a.x"), [
        ["--unset-all", "a.x"],
      ]);
      await both("[a]\n\tx = 1\n[b]\n\ty=1\n[a]\n\tz=1\n", (c) => c.unset("a.x"), [
        ["--unset-all", "a.x"],
      ]);
      await both("[a]\n\tx = 1 # c\n[b]\n\ty=1\n", (c) => c.unset("a.x"), [["--unset-all", "a.x"]]);
    });

    it("adds after the removals: to the section left, else a new one at the end", async () => {
      await both(
        "[a]\n\tx = 1\n\ty = 0\n[a]\n\tx = 2\n",
        (c) => {
          c.unset("a.x");
          c.add("a.x", "3");
        },
        [
          ["--unset-all", "a.x"],
          ["--add", "a.x", "3"],
        ],
      );
      await both(
        "[a]\n\tx = 1\n[b]\n\ty=1\n",
        (c) => {
          c.unset("a.x");
          c.add("a.x", "3");
        },
        [
          ["--unset-all", "a.x"],
          ["--add", "a.x", "3"],
        ],
      );
      await both(
        "[a]\n\tx = 1\n[b]\n\ty=1\n",
        (c) => {
          c.unset("a.x");
          c.set("a.z", "2");
        },
        [
          ["--unset-all", "a.x"],
          ["a.z", "2"],
        ],
      );
    });

    it("ends the file with a newline once its last lines are removed", async () => {
      await both("[b]\n\ty=1\n[a]\n\tx = 1", (c) => c.unset("a.x"), [["--unset-all", "a.x"]]);
      await both("[a]\n\ty=1\n\tx = 1", (c) => c.unset("a.x"), [["--unset-all", "a.x"]]);
      await both("[a]\n\tx = 1\n[b]\n\ty=1", (c) => c.unset("a.x"), [["--unset-all", "a.x"]]);
    });

    it("removes a header whose line carries the section's only variable", async () => {
      await both("[a] x = 1\n", (c) => c.unset("a.x"), [["--unset-all", "a.x"]]);
      await both("[a] x = 1 # c\n", (c) => c.unset("a.x"), [["--unset-all", "a.x"]]);
      await both("[a] x = 1\n[b]\n\tz=1\n", (c) => c.unset("a.x"), [["--unset-all", "a.x"]]);
      await both("[b]\n\ty=1\n\n[a] x = 1\n\n[c]\n\tw=1\n", (c) => c.unset("a.x"), [
        ["--unset-all", "a.x"],
      ]);
      await both("[a]\n\tx=2\n[a] x = 1\n", (c) => c.unset("a.x"), [["--unset-all", "a.x"]]);
      await both(
        "[a] x = 1\n\ty = 2\n",
        (c) => {
          c.unset("a.x");
          c.unset("a.y");
        },
        [
          ["--unset-all", "a.x"],
          ["--unset-all", "a.y"],
        ],
      );
    });

    it("keeps such a header where a variable or a comment stays", async () => {
      await both("[a] x = 1\n\ty = 2\n", (c) => c.unset("a.x"), [["--unset-all", "a.x"]]);
      await both("[a] x = 1\n\ty = 2\n", (c) => c.unset("a.y"), [["--unset-all", "a.y"]]);
      await both("# k\n[a] x = 1\n", (c) => c.unset("a.x"), [["--unset-all", "a.x"]]);
      await both("[a] x = 1\n\t# k\n", (c) => c.unset("a.x"), [["--unset-all", "a.x"]]);
      await both(
        "[a] x = 1\n\ty=2\n",
        (c) => {
          c.unset("a.x");
          c.add("a.x", "3");
        },
        [
          ["--unset-all", "a.x"],
          ["--add", "a.x", "3"],
        ],
      );
    });

    it("removes one header of a line holding several, keeping the others", async () => {
      await both("[a][b]\n\tz=1\n", (c) => c.unset("b.z"), [["--unset-all", "b.z"]]);
      await both("[a][b]\n\tz=1", (c) => c.unset("b.z"), [["--unset-all", "b.z"]]);
      await both("[a] [b]\n\tz=1\n[c]\n\tw=1\n", (c) => c.unset("b.z"), [["--unset-all", "b.z"]]);
      await both("[a]\n\tq=1\n[c][b]\n\tz=1\n", (c) => c.unset("b.z"), [["--unset-all", "b.z"]]);
      await both("[a][b] z=1\n", (c) => c.unset("b.z"), [["--unset-all", "b.z"]]);
      await both("[a][b] z=1\n\tq=2\n", (c) => c.unset("b.z"), [["--unset-all", "b.z"]]);
      await both("[b][b]\n\tz=1\n", (c) => c.unset("b.z"), [["--unset-all", "b.z"]]);
      await both("[a] [b] # c\n\tz=1\n", (c) => c.unset("b.z"), [["--unset-all", "b.z"]]);
      await both("[a]\n\tq=1\n[a][b]\n\tz=1\n", (c) => c.unset("a.q"), [["--unset-all", "a.q"]]);
      await both("[c]\n\tw=1\n[a]\n\tq=1\n[a] [b]\n\tz=1\n", (c) => c.unset("a.q"), [
        ["--unset-all", "a.q"],
      ]);
      await both(
        "[a][b]\n\tz=1\n",
        (c) => {
          c.unset("b.z");
          c.add("b.z", "2");
        },
        [
          ["--unset-all", "b.z"],
          ["--add", "b.z", "2"],
        ],
      );
      await both(
        "[a][b]\n\tz=1\n",
        (c) => {
          c.unset("b.z");
          c.set("a.k", "v");
        },
        [
          ["--unset-all", "b.z"],
          ["a.k", "v"],
        ],
      );
    });

    it("writes a new key of a section whose header shared a removed section's line", async () => {
      await both(
        "[x]\n\tq = 1\n[a][b]\n\tz = 1\n",
        (c) => {
          c.set("a.x", "v");
          c.set("b.k", "w");
          c.unsetSection("b");
        },
        [
          ["a.x", "v"],
          ["b.k", "w"],
          ["--remove-section", "b"],
        ],
      );
      await both(
        "[a][b]\n\tz = 1\n",
        (c) => {
          c.set("a.x", "v");
          c.unset("b.z");
          c.unsetSection("b");
        },
        // git's unset already removed `[b]` (nothing left for --remove-section)
        [
          ["a.x", "v"],
          ["--unset-all", "b.z"],
        ],
      );
    });

    it("adds a value of a key at its section's end, after its last variable", async () => {
      const remote = '[remote "o"]\n\turl = a\n\tfetch = +refs/heads/*:refs/remotes/o/*\n';
      await both(remote, (c) => c.add("remote.o.url", "b"), [["--add", "remote.o.url", "b"]]);
      await both(
        remote,
        (c) => {
          c.add("remote.o.url", "b");
          c.add("remote.o.url", "c");
        },
        [
          ["--add", "remote.o.url", "b"],
          ["--add", "remote.o.url", "c"],
        ],
      );
      await both(
        remote,
        (c) => {
          c.add("remote.o.url", "b");
          c.set("remote.o.k", "v");
        },
        [
          ["--add", "remote.o.url", "b"],
          ["remote.o.k", "v"],
        ],
      );
      await both(
        remote,
        (c) => {
          c.set("remote.o.k", "v");
          c.add("remote.o.url", "b");
        },
        [
          ["remote.o.k", "v"],
          ["--add", "remote.o.url", "b"],
        ],
      );
      await both("[r]\n\turl=a\n\tfetch = f\n\n# next\n[s]\n\tk=1\n", (c) => c.add("r.url", "b"), [
        ["--add", "r.url", "b"],
      ]);
      await both("[r]\n\turl=a\n[s]\n\tk=1\n[r]\n\tfetch = f\n", (c) => c.add("r.url", "b"), [
        ["--add", "r.url", "b"],
      ]);
      await both("[r]\n\turl=a\n\tfetch = f\n[s]\n\tk=1\n[r]\n", (c) => c.add("r.url", "b"), [
        ["--add", "r.url", "b"],
      ]);
      await both("[r]\n\turl=a\n\tfetch = f\n\t# tail\n[s]\n", (c) => c.add("r.url", "b"), [
        ["--add", "r.url", "b"],
      ]);
      await both("[r] url=a\n\tfetch = f\n", (c) => c.add("r.url", "b"), [["--add", "r.url", "b"]]);
      await both("[r]\n\turl=a\n\tfetch = f", (c) => c.add("r.url", "b"), [
        ["--add", "r.url", "b"],
      ]);
    });

    it("sets a new key after its section's last variable, not after a comment", async () => {
      await both("[r]\n\turl=a\n\tfetch = f\n\n# next\n[s]\n\tk=1\n", (c) => c.set("r.k", "v"), [
        ["r.k", "v"],
      ]);
      await both("[r]\n\turl=a\n\tfetch = f\n\t# tail\n[s]\n", (c) => c.set("r.k", "v"), [
        ["r.k", "v"],
      ]);
    });

    it("ends the file with a newline when its last line is written anew", async () => {
      await both("[a]\n\tx=1", (c) => c.set("a.x", "2"), [["a.x", "2"]]);
      await both("[a]\n\tx=1", (c) => c.set("a.y", "2"), [["a.y", "2"]]);
      await both("[a]\n\tx=1", (c) => c.add("a.x", "2"), [["--add", "a.x", "2"]]);
      await both("# k\n[a] x = 1", (c) => c.unset("a.x"), [["--unset-all", "a.x"]]);
      await both("[a][b] z=1", (c) => c.unset("b.z"), [["--unset-all", "b.z"]]);
      await both("[a]\n\tx=1\n\ty=2", (c) => c.set("a.x", "2"), [["a.x", "2"]]);
      await both("[a]\n\tx=1\n\tx=2", (c) => c.editValues("a.x", ["1", "9"]), [
        ["a.x", "9", "^2$"],
      ]);
    });

    it("edits values in place: one replaced where it is, matching ones unset", async () => {
      const content = "[a]\n\tx=1\n\ty=0\n\tx=2\n";
      await both(content, (c) => c.editValues("a.x", ["1", "9"]), [["a.x", "9", "^2$"]]);
      await both(content, (c) => c.editValues("a.x", ["1"]), [["--unset-all", "a.x", "^2$"]]);
      await both("[a]\n\tx=1\n[b]\n\tz=0\n[a]\n\tx=2\n", (c) => c.editValues("a.x", ["1"]), [
        ["--unset-all", "a.x", "^2$"],
      ]);
      await both(
        content,
        (c) => {
          c.add("a.x", "3");
          c.editValues("a.x", ["1", "2", "4"]);
        },
        [
          ["--add", "a.x", "3"],
          ["a.x", "4", "^3$"],
        ],
      );
      await both(
        content,
        (c) => {
          c.editValues("a.x", ["2"]);
          c.add("a.x", "5");
        },
        [
          ["--unset-all", "a.x", "^1$"],
          ["--add", "a.x", "5"],
        ],
      );
    });
  });

  describe("section edits after pending changes, as git config makes them in order", () => {
    /**
     * Applies `edit` through ours and `gitArgs` (each a `git config -f` call, or a `git`
     * command when it starts with `!`) to a copy in a repository with a branch `feat`;
     * same bytes, and the values ours holds read the same after a reload.
     */
    async function inOrder(
      content: string,
      edit: (config: GitWorkingCopyConfig) => void,
      gitArgs: string[][],
      keys: string[],
    ): Promise<string[]> {
      const nativeRepo = await fs.mkdtemp(path.join(testDir, "native-"));
      await git(["init", "-q"], nativeRepo);
      const env = {
        GIT_AUTHOR_NAME: "A",
        GIT_AUTHOR_EMAIL: "a@x",
        GIT_COMMITTER_NAME: "A",
        GIT_COMMITTER_EMAIL: "a@x",
      };
      await execFileAsync("git", ["commit", "-q", "--allow-empty", "-m", "c"], {
        cwd: nativeRepo,
        env: { ...GIT_ENV, ...env },
      });
      await git(["branch", "feat"], nativeRepo);
      const ours = path.join(repoDir, ".git", "config");
      const native = path.join(nativeRepo, ".git", "config");
      await fs.writeFile(ours, content);
      await fs.writeFile(native, content);
      const config = openConfig();
      await config.load();
      edit(config);
      const before = keys.map((key) => config.getAll(key));
      await config.save();
      const refusals: string[] = [];
      for (const args of gitArgs) {
        if (args[0] === "!") await git(args.slice(1), nativeRepo);
        else {
          await git(["config", "-f", native, ...args], testDir).catch(
            (error: { code: number; stderr: string }) => {
              refusals.push(`${error.code} ${error.stderr.trim()}`);
            },
          );
        }
      }
      expect(await fs.readFile(ours, "latin1")).toBe(await fs.readFile(native, "latin1"));
      expect(keys.map((key) => config.getAll(key))).toEqual(before);
      const reloaded = openConfig();
      await reloaded.load();
      expect(keys.map((key) => reloaded.getAll(key))).toEqual(before);
      return refusals;
    }

    const NO_SUCH_B = ["128 fatal: no such section: b"];

    it("adds a key of a section whose last header shares its line right after that header", async () => {
      await inOrder("[a] [b] z = 2\n", (c) => c.set("a.x", "v"), [["a.x", "v"]], ["a.x", "b.z"]);
      await inOrder("[a][b][c]\n\tz = 1\n", (c) => c.set("b.k", "v"), [["b.k", "v"]], []);
      await inOrder(
        "[a][b][c]\n\tz = 1\n",
        (c) => {
          c.set("b.k", "v");
          c.set("a.k", "w");
        },
        [
          ["b.k", "v"],
          ["a.k", "w"],
        ],
        ["a.k", "b.k", "b.z"],
      );
      await inOrder('[a "x]y"] [b] z = 1\n', (c) => c.set("a.x]y.k", "v"), [["a.x]y.k", "v"]], []);
      await inOrder("[a][b]\n\tz = 1\n[a] [c]\n", (c) => c.set("a.k", "v"), [["a.k", "v"]], []);
    });

    // config.c's section_name_match looks only at a line's first header
    it("renames no header written after another on its line (git: no such section)", async () => {
      expect(
        await inOrder(
          "[a] [b] z = 2\n",
          (c) => c.renameSection("b", "c"),
          [["--rename-section", "b", "c"]],
          ["b.z", "c.z"],
        ),
      ).toEqual(NO_SUCH_B);
      await inOrder(
        "[a] [b] z = 2\n",
        (c) => {
          c.set("b.z", "3");
          c.renameSection("b", "c");
        },
        [
          ["b.z", "3"],
          ["--rename-section", "b", "c"],
        ],
        ["b.z", "c.z"],
      );
      await inOrder(
        "[a] [b] z = 2\n",
        (c) => {
          c.set("b.y", "3");
          c.renameSection("b", "c");
        },
        [
          ["b.y", "3"],
          ["--rename-section", "b", "c"],
        ],
        ["b.z", "b.y", "c.z", "c.y"],
      );
    });

    it("removes a section whose header a set moved to a line of its own", async () => {
      await inOrder(
        "[a][b]\n\tz = 1\n\ty = 2\n",
        (c) => {
          c.set("a.x", "v");
          c.unsetSection("b");
        },
        [
          ["a.x", "v"],
          ["--remove-section", "b"],
        ],
        ["a.x", "b.z", "b.y"],
      );
      // the other order: git's remove finds no section, the set then splits the line
      await inOrder(
        "[a][b]\n\tz = 1\n\ty = 2\n",
        (c) => {
          c.unsetSection("b");
          c.set("a.x", "v");
        },
        [
          ["--remove-section", "b"],
          ["a.x", "v"],
        ],
        ["a.x", "b.z", "b.y"],
      );
      expect(
        await inOrder(
          "[a][b]\n\tz = 1\n",
          (c) => c.unsetSection("b"),
          [["--remove-section", "b"]],
          ["b.z"],
        ),
      ).toEqual(NO_SUCH_B);
      // a value added to the section stays under the shared header line
      await inOrder(
        "[a][b]\n\tz = 1\n",
        (c) => {
          c.set("b.k", "w");
          c.unsetSection("b");
        },
        [
          ["b.k", "w"],
          ["--remove-section", "b"],
        ],
        ["b.z", "b.k"],
      );
    });

    // statewalker/webrun-vcs#657: the line's inline variable changed too
    it("splits a header line whose inline variable a later set changes", async () => {
      await inOrder(
        "[a] [b] z = 2\n",
        (c) => {
          c.set("a.x", "v");
          c.set("b.z", "w");
        },
        [
          ["a.x", "v"],
          ["b.z", "w"],
        ],
        ["a.x", "b.z"],
      );
      // the other order gives git the same bytes
      await inOrder(
        "[a] [b] z = 2\n",
        (c) => {
          c.set("b.z", "w");
          c.set("a.x", "v");
        },
        [
          ["b.z", "w"],
          ["a.x", "v"],
        ],
        ["a.x", "b.z"],
      );
    });

    // statewalker/webrun-vcs#657: remove_section matches the line's first header
    it("removes a header line from its first header to the next header", async () => {
      await inOrder(
        "[a][b]\n\tz = 1\n",
        (c) => {
          c.set("b.k", "1");
          c.unsetSection("a");
        },
        [
          ["b.k", "1"],
          ["--remove-section", "a"],
        ],
        ["a.x", "b.z", "b.k"],
      );
    });

    it("copies a section with values added before the copy (git branch -c)", async () => {
      await inOrder(
        '[branch "feat"]\n\tm = 1\n[branch "feat2"]\n\tm = 0\n',
        (c) => {
          c.add("branch.feat.m", "2");
          c.copySection("branch.feat", "branch.feat2");
        },
        [
          ["--add", "branch.feat.m", "2"],
          ["!", "branch", "-c", "feat", "feat2"],
        ],
        ["branch.feat.m", "branch.feat2.m"],
      );
      await inOrder(
        '[branch "feat2"]\n\tm = 0\n[branch "feat"]\n\tm = 1\n\tm = 2\n',
        (c) => {
          c.unset("branch.feat.m");
          c.add("branch.feat.m", "3");
          c.copySection("branch.feat", "branch.feat2");
        },
        [
          ["--unset-all", "branch.feat.m"],
          ["--add", "branch.feat.m", "3"],
          ["!", "branch", "-c", "feat", "feat2"],
        ],
        ["branch.feat.m", "branch.feat2.m"],
      );
    });
  });

  describe("booleans, as git_config_bool reads them", () => {
    it("a key with no `=` is true, an empty value false, and integers count", async () => {
      const lines = [
        "\tbare",
        "\tempty =",
        '\tquotedEmpty = ""',
        "\tyes = YES",
        "\toff = Off",
        "\thex = 0x10",
        "\thexZero = 0x0",
        "\toctal = 010",
        "\tunit = 1k",
        "\tzeroUnit = 0k",
        "\tplus = +3",
        "\tminusZero = -0",
        '\tleadingBlank = " 1"',
        '\tspacedTrue = " true"',
        "\tnotOctal = 09",
        "\tgarbage = maybe",
      ];
      await fs.writeFile(path.join(repoDir, ".git/config"), `[t]\n${lines.join("\n")}\n`);
      const config = openConfig();
      await config.load();
      for (const line of lines) {
        const key = `t.${line.trim().split(/[ =]/)[0]}`;
        const native = await git(["config", "--bool", key], repoDir).then(
          (out) => out === "true",
          () => undefined,
        );
        expect([key, parseGitBool(config.get(key))]).toEqual([key, native]);
      }
    });

    it("an integer must fit git's int, with its unit (git_parse_int: ERANGE)", async () => {
      const values = [
        "2147483648",
        "-2147483649",
        "4294967296",
        "0x80000000",
        "2g",
        "2048m",
        "2097152k",
        "9223372036854775807",
        "1.5",
        "2147483647",
        "-2147483647",
        "1g",
        "0x7fffffff",
      ];
      const lines = values.map((v, i) => `\tk${i} = ${v}`);
      await fs.writeFile(path.join(repoDir, ".git/config"), `[t]\n${lines.join("\n")}\n`);
      const config = openConfig();
      await config.load();
      const refused = new Set(values.slice(0, 9));
      for (const [i, value] of values.entries()) {
        const key = `t.k${i}`;
        const native = await git(["config", "--bool", key], repoDir).then(
          (out) => out === "true",
          () => undefined,
        );
        expect([value, native]).toEqual([value, refused.has(value) ? undefined : true]);
        expect([value, parseGitBool(config.get(key))]).toEqual([value, native]);
      }
    });
  });
});

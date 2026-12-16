/**
 * Shared fixture of the vcs-images tests: three layers written both natively (files on disk,
 * `git add -A`, `git write-tree`, `git commit-tree`) and through `writeLayer`, the stores they
 * run on (memory, KV, SQL, files; SHA-1 and SHA-256), and the native oracle of a flattened
 * image: a worktree where each layer is checked out bottom-up and each whiteout applied with
 * `rm -rf`, then `git add -A && git write-tree`.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createMemoryHistory,
  createOverlayTreeFilesApi,
  type PersonIdent,
} from "@statewalker/vcs-core";
import { createGitFilesBackend } from "@statewalker/vcs-store-files";
import { createKvObjectStores, KVRefStore, MemoryKVAdapter } from "@statewalker/vcs-store-kv";
import { createSqlObjectStores, initializeSchema, SQLRefStore } from "@statewalker/vcs-store-sql";
import { SqlJsAdapter } from "@statewalker/vcs-store-sql/adapters/sql-js";
import type { FilesApi } from "@statewalker/vcs-utils/files";
import {
  type ObjectFormat,
  SHA1_OBJECT_FORMAT,
  SHA256_OBJECT_FORMAT,
} from "@statewalker/vcs-utils/hash";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { formatLayerMessage, type ImageHistory } from "../src/index.js";

export const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "A U Thor",
  GIT_AUTHOR_EMAIL: "author@example.com",
  GIT_COMMITTER_NAME: "A U Thor",
  GIT_COMMITTER_EMAIL: "author@example.com",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "gc.auto",
  GIT_CONFIG_VALUE_1: "0",
  LANG: "C",
  LC_ALL: "C",
};

export const AUTHOR: PersonIdent = {
  name: "A U Thor",
  email: "author@example.com",
  timestamp: 1700000000,
  tzOffset: "+0000",
};

export function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync("git", args, { cwd, env: { ...GIT_ENV, ...env } })
    .toString()
    .trim();
}

export const hasGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

export function tempDir(dirs: string[], prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** A file's content, an executable's, or a symbolic link's target. */
export type Entry = string | { exec: string } | { link: string };
/** A layer: its files by path (whiteouts are empty files named `.wh.<name>`). */
export type LayerSpec = Record<string, Entry>;

export interface LayerFixture {
  subject: string;
  inputsRecord: string;
  engine: string;
  files: LayerSpec;
}

/** Three layers, bottom-up, exercising every whiteout rule. */
export const LAYERS: LayerFixture[] = [
  {
    subject: "runtime",
    inputsRecord: "command install runtime\nengine lifo 1.4.0",
    engine: "lifo@1.4.0",
    files: {
      "/bin/run": { exec: "#!/bin/sh\necho run\n" },
      "/etc/conf": "a\n",
      "/lib/a.js": "a\n",
      "/lib/b.js": "b\n",
      "/lib/deep/c.js": "c\n",
      "/data/x": "x\n",
      "/data/y": "y\n",
      "/link": { link: "lib/a.js" },
      "/old/keep": "keep\n",
      "/file-to-dir": "f\n",
      "/dir-to-file/inner": "i\n",
      "/untouched/far/away.txt": "far\n",
    },
  },
  {
    subject: "dependencies",
    inputsRecord: "command npm ci\ninput package-lock.json 9b1e\nengine lifo 1.4.0",
    engine: "lifo@1.4.0",
    files: {
      "/lib/.wh.b.js": "",
      "/data/.wh..wh..opq": "",
      "/data/z": "z\n",
      "/.wh.old": "",
      "/file-to-dir/now": "n\n",
      "/dir-to-file": "now a file\n",
      "/etc/conf": "b\n",
      "/link2": { link: "data" },
      "/new/.wh.nothing": "",
      "/.wh..opq": "",
    },
  },
  {
    subject: "app",
    inputsRecord: "command copy app\ninput server.js 77aa\nengine lifo 1.4.0",
    engine: "lifo@1.4.0",
    files: {
      "/lib/b.js": "back\n",
      "/.wh.link": "",
      "/bin/.wh..wh..opq": "",
      "/bin/tool": { exec: "#!/bin/sh\necho tool\n" },
      "/data/.wh.z": "",
      "/app/server.js": "console.log('hi')\n",
    },
  },
];

/** Writes a layer's files into a directory. */
export function writeSpecToDir(dir: string, spec: LayerSpec): void {
  for (const [path, entry] of Object.entries(spec)) {
    const at = join(dir, path);
    mkdirSync(dirname(at), { recursive: true });
    if (typeof entry === "string") writeFileSync(at, entry);
    else if ("exec" in entry) {
      writeFileSync(at, entry.exec);
      chmodSync(at, 0o755);
    } else symlinkSync(entry.link, at);
  }
}

/** A PosixFilesApi holding a layer's files (an overlay over the empty tree). */
export async function specFilesApi(spec: LayerSpec, format: ObjectFormat): Promise<FilesApi> {
  const scratch = createMemoryHistory({ objectFormat: format });
  await scratch.initialize();
  const files = await createOverlayTreeFilesApi(scratch);
  const enc = (text: string) => new TextEncoder().encode(text);
  for (const [path, entry] of Object.entries(spec)) {
    if (typeof entry === "string") await files.write(path, [enc(entry)]);
    else if ("exec" in entry) {
      await files.write(path, [enc(entry.exec)]);
      await files.chmod(path, 0o755);
    } else await files.symlink(enc(entry.link), path);
  }
  return files;
}

/** A native repository of `format` holding the fixture's layers, built from files on disk. */
export interface NativeLayers {
  repo: string;
  /** Layer commit ids, bottom-up */
  commits: string[];
  /** Their trees */
  trees: string[];
}

export function nativeLayers(dirs: string[], format: "sha1" | "sha256"): NativeLayers {
  const repo = tempDir(dirs, "images-native-");
  git(repo, ["init", "-q", "--bare", `--object-format=${format}`, "."]);
  const commits: string[] = [];
  const trees: string[] = [];
  for (const layer of LAYERS) {
    const work = tempDir(dirs, "images-layer-");
    writeSpecToDir(work, layer.files);
    const tree = nativeWriteTree(dirs, repo, work);
    const message = join(tempDir(dirs, "images-msg-"), "message");
    writeFileSync(message, formatLayerMessage(layer));
    trees.push(tree);
    commits.push(git(repo, ["commit-tree", tree, "-F", message], { GIT_DIR: repo }));
  }
  return { repo, commits, trees };
}

/** `git add -A && git write-tree` of directory `work`, objects written to `repo`. */
export function nativeWriteTree(dirs: string[], repo: string, work: string): string {
  const env = {
    GIT_DIR: repo,
    GIT_WORK_TREE: work,
    GIT_INDEX_FILE: join(tempDir(dirs, "images-index-"), "index"),
  };
  git(work, ["add", "-A", "."], env);
  return git(work, ["write-tree"], env);
}

/**
 * The oracle of a flattened image: each layer checked out bottom-up into one worktree, its
 * whiteouts applied with `rm -rf` before its files land (a whiteout hides only what lies
 * below its layer), the markers removed, then `git add -A && git write-tree`.
 */
export function nativeFlatten(dirs: string[], repo: string, trees: string[]): string {
  const work = tempDir(dirs, "images-flat-");
  const isMarker = (name: string) => name.startsWith(".wh.");
  for (const tree of trees) {
    const listing = git(repo, ["ls-tree", "-r", "-z", "--full-tree", tree], {
      GIT_DIR: repo,
    })
      .split("\0")
      .filter(Boolean)
      .map((line) => {
        const [meta, path] = line.split("\t") as [string, string];
        const [mode, , id] = meta.split(" ") as [string, string, string];
        return { mode, id, path };
      });
    // whiteouts first: they apply to the layers below
    for (const { path } of listing) {
      const name = path.slice(path.lastIndexOf("/") + 1);
      const dir = join(work, dirname(path));
      if (name === ".wh..wh..opq") {
        if (isDirectory(dir)) {
          for (const child of readdirSync(dir)) rmSync(join(dir, child), { recursive: true });
        }
      } else if (isMarker(name)) {
        rmSync(join(dir, name.slice(4)), { recursive: true, force: true });
      }
    }
    // then the layer's files, replacing what is in their way
    for (const { mode, id, path } of listing) {
      if (isMarker(path.slice(path.lastIndexOf("/") + 1))) continue;
      const at = join(work, path);
      const parts = path.split("/");
      for (let i = 1; i < parts.length; i++) {
        const up = join(work, ...parts.slice(0, i));
        if (existsLink(up) && !isDirectory(up)) rmSync(up, { force: true });
      }
      mkdirSync(dirname(at), { recursive: true });
      if (existsLink(at)) rmSync(at, { recursive: true, force: true });
      const content = execFileSync("git", ["cat-file", "blob", id], {
        env: { ...GIT_ENV, GIT_DIR: repo },
      });
      if (mode === "120000") symlinkSync(content.toString("latin1"), at);
      else {
        writeFileSync(at, content);
        if (mode === "100755") chmodSync(at, 0o755);
      }
    }
  }
  return nativeWriteTree(dirs, repo, work);
}

function existsLink(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** A store to run on, with its object format. */
export interface StoreUnderTest {
  name: string;
  format: ObjectFormat;
  open(dirs: string[]): Promise<{ history: ImageHistory; gitDir?: string; close?(): void }>;
}

const FORMATS: Array<[ObjectFormat, "sha1" | "sha256"]> = [
  [SHA1_OBJECT_FORMAT, "sha1"],
  [SHA256_OBJECT_FORMAT, "sha256"],
];

/** Memory, KV, SQL and files stores, each in SHA-1 and SHA-256. */
export const STORES: StoreUnderTest[] = FORMATS.flatMap(([format, name]) => [
  {
    name: `memory (${name})`,
    format,
    async open() {
      const history = createMemoryHistory({ objectFormat: format });
      await history.initialize();
      return { history };
    },
  },
  {
    name: `KV (${name})`,
    format,
    async open() {
      const kv = new MemoryKVAdapter();
      const stores = createKvObjectStores({ kv, objectFormat: format });
      return { history: { ...stores, refs: new KVRefStore(kv, { objectFormat: format }) } };
    },
  },
  {
    name: `SQL (${name})`,
    format,
    async open() {
      const db = await SqlJsAdapter.create();
      await initializeSchema(db);
      const stores = createSqlObjectStores({ db, objectFormat: format });
      return {
        history: { ...stores, refs: new SQLRefStore(db, { objectFormat: format }) },
        close: () => void db.close(),
      };
    },
  },
  {
    name: `files (${name})`,
    format,
    async open(dirs: string[]) {
      const dir = tempDir(dirs, "images-files-");
      git(dir, ["init", "-q", "--bare", `--object-format=${name}`, "."]);
      const backend = await createGitFilesBackend({
        files: createNodeFilesApi({ rootDir: dir }),
        gitDir: ".",
      });
      return { history: backend.history, gitDir: dir };
    },
  },
]);

export const formatName = (format: ObjectFormat) =>
  format.hexLength === 64 ? ("sha256" as const) : ("sha1" as const);

export const existsPath = existsSync;

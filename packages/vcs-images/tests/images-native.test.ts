/**
 * Layers and images in a repository native git reads (statewalker/statewalker-root#816),
 * SHA-1 and SHA-256: a layer written from the files of a real directory lists its three
 * trailers through `git interpret-trailers --parse`, `git fsck --strict` passes,
 * `git gc --prune=now` keeps every layer an image reaches when only `refs/images/*` names it,
 * and `git bundle create` and `git clone` of the image carry every layer, which our files
 * store then composes from the clone.
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { createGitFilesBackend } from "@statewalker/vcs-store-files";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterAll, describe, expect, it } from "vitest";
import {
  composeImage,
  flattenImage,
  storeFilesAsTree,
  writeImage,
  writeLayer,
} from "../src/index.js";
import {
  AUTHOR,
  GIT_ENV,
  git,
  hasGit,
  LAYERS,
  type LayerSpec,
  nativeFlatten,
  tempDir,
  writeSpecToDir,
} from "./image-fixture.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = hasGit ? describe : describe.skip;

for (const format of ["sha1", "sha256"] as const) {
  describeGit(`layers and images read by native git (${format})`, () => {
    const dirs: string[] = [];
    afterAll(async () => {
      for (const dir of dirs) await removeTempDir(dir);
    }, CLEANUP_TIMEOUT);

    async function openRepo() {
      const repo = tempDir(dirs, "images-repo-");
      git(repo, ["init", "-q", "--bare", `--object-format=${format}`, "."]);
      const backend = await createGitFilesBackend({
        files: createNodeFilesApi({ rootDir: repo }),
        gitDir: ".",
      });
      return { repo, history: backend.history };
    }

    /** The fixture's layers written from real directories through the Node FilesApi. */
    async function writeFixture(history: Awaited<ReturnType<typeof openRepo>>["history"]) {
      const layers = [];
      for (const layer of LAYERS) {
        const work = tempDir(dirs, "images-src-");
        writeSpecToDir(work, layer.files);
        layers.push(
          await writeLayer(history, {
            files: createNodeFilesApi({ rootDir: work }),
            subject: layer.subject,
            inputsRecord: layer.inputsRecord,
            engine: layer.engine,
            author: AUTHOR,
          }),
        );
      }
      return layers;
    }

    it("writes layers whose three trailers git interpret-trailers lists; fsck --strict passes", async () => {
      const { repo, history } = await openRepo();
      const [runtime] = await writeFixture(history);
      const base = await writeImage(history, {
        name: "base",
        tag: "1",
        layers: [runtime?.commit as string],
        author: AUTHOR,
      });
      const work = tempDir(dirs, "images-src-");
      writeSpecToDir(work, { "/app/main.js": "main\n" });
      const layer = await writeLayer(history, {
        files: createNodeFilesApi({ rootDir: work }),
        subject: "copy the app",
        inputsRecord: "command copy\ninput main.js 1234",
        engine: "lifo@1.4.0",
        base: base.commit,
        author: AUTHOR,
      });
      expect(git(repo, ["rev-parse", layer.ref])).toBe(layer.commit);
      expect(git(repo, ["rev-list", "--parents", "-n", "1", layer.commit])).toBe(layer.commit);
      const message = git(repo, ["log", "-1", "--format=%B", layer.commit]);
      const trailers = execGit(repo, ["interpret-trailers", "--parse"], `${message}\n`);
      expect(trailers).toBe(
        `Layer-Inputs: ${layer.inputs}\nLayer-Engine: lifo@1.4.0\nLayer-Base: ${base.commit}\n`,
      );
      // the tree is the files `git add -A && git write-tree` gives
      expect(git(repo, ["ls-tree", "-r", "--name-only", layer.tree])).toBe("app/main.js");
      git(repo, ["fsck", "--strict", "--no-dangling"]);
    });

    it("keeps every layer through git gc --prune=now while refs/images/* reaches it", async () => {
      const { repo, history } = await openRepo();
      const layers = await writeFixture(history);
      const image = await writeImage(history, {
        name: "app",
        tag: "1.0",
        layers: layers.map((l) => l.commit),
        config: { entrypoint: ["node", "server.js"] },
        author: AUTHOR,
      });
      // only the image's ref is left to reach the layers
      for (const layer of layers) git(repo, ["update-ref", "-d", layer.ref]);
      git(repo, ["gc", "--prune=now", "-q"]);
      for (const layer of layers) {
        git(repo, ["cat-file", "-e", `${layer.commit}^{commit}`]);
        git(repo, ["cat-file", "-e", `${layer.tree}^{tree}`]);
      }
      git(repo, ["fsck", "--strict", "--no-dangling", "--full"]);
      expect(git(repo, ["rev-parse", "refs/images/app/1.0"])).toBe(image.commit);
    });

    it("carries every layer through git bundle create and git clone, and composes the clone", async () => {
      const { repo, history } = await openRepo();
      const layers = await writeFixture(history);
      const image = await writeImage(history, {
        name: "app",
        tag: "1.0",
        layers: layers.map((l) => l.commit),
        author: AUTHOR,
      });
      const oracle = nativeFlatten(
        dirs,
        repo,
        layers.map((l) => l.tree),
      );

      const bundle = join(tempDir(dirs, "images-bundle-"), "app.bundle");
      git(repo, ["bundle", "create", bundle, "refs/images/app/1.0"]);
      const fromBundle = tempDir(dirs, "images-from-bundle-");
      git(fromBundle, ["init", "-q", "--bare", `--object-format=${format}`, "."]);
      git(fromBundle, ["fetch", "-q", bundle, "refs/images/*:refs/images/*"]);

      const cloned = tempDir(dirs, "images-clone-");
      git(cloned, [
        "clone",
        "-q",
        "--bare",
        "--no-local",
        "--config",
        "remote.origin.fetch=+refs/*:refs/*",
        repo,
        ".",
      ]);
      git(cloned, ["fetch", "-q", "origin"]);

      for (const copy of [fromBundle, cloned]) {
        expect(git(copy, ["rev-parse", "refs/images/app/1.0"])).toBe(image.commit);
        for (const layer of layers) git(copy, ["cat-file", "-e", `${layer.tree}^{tree}`]);
        git(copy, ["fsck", "--strict", "--no-dangling", "--full"]);
        // our files store reads the copy: the image composes and flattens to the oracle
        const backend = await createGitFilesBackend({
          files: createNodeFilesApi({ rootDir: copy }),
          gitDir: ".",
        });
        const files = await composeImage(backend.history, "refs/images/app/1.0");
        expect(await storeFilesAsTree(backend.history, files)).toBe(oracle);
        expect(await flattenImage(backend.history, image.commit)).toBe(oracle);
      }
    });

    it("refuses a reserved .wh. name that is not an empty regular file, storing no commit", async () => {
      const { repo, history } = await openRepo();
      const specs: LayerSpec[] = [
        { "/.wh.x": "not empty" },
        { "/.wh.": "" },
        { "/d/.wh.y": { link: "elsewhere" } },
        { "/.wh..wh..opq": { exec: "" } },
        { "/.wh.secret/payload": "a directory under a whiteout's name" },
        { "/d/.wh..wh..opq/x": "x" },
      ];
      for (const files of specs) {
        const work = tempDir(dirs, "images-src-");
        writeSpecToDir(work, files);
        await expect(
          writeLayer(history, {
            files: createNodeFilesApi({ rootDir: work }),
            subject: "bad",
            inputsRecord: "command bad",
            author: AUTHOR,
          }),
        ).rejects.toMatchObject({ name: "LayerError", reason: "bad-whiteout" });
      }
      expect(git(repo, ["for-each-ref"])).toBe("");
    });
  });
}

function execGit(cwd: string, args: string[], input: string): string {
  return execFileSync("git", args, { cwd, input, env: GIT_ENV }).toString();
}

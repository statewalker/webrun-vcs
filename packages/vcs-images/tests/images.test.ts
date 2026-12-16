/**
 * Layers and images (statewalker/statewalker-root#816) on the memory, KV, SQL and files
 * stores, in SHA-1 and SHA-256 repositories, against native git: layer commits are the ones
 * `git commit-tree` writes for the same files and message, an image commit's parents are its
 * layers, a composed image flattens to the tree of the native oracle (layers checked out
 * bottom-up, whiteouts applied with `rm -rf`, `git add -A && git write-tree`), composition reads
 * no subtree a path does not reach, and tampered images are refused.
 */
import { createHash } from "node:crypto";
import type { TreeEntry } from "@statewalker/vcs-core";
import { BeyondSymlinkError } from "@statewalker/vcs-utils/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  composeImage,
  encodeImageManifest,
  flattenImage,
  IMAGE_MANIFEST_NAME,
  ImageError,
  type ImageHistory,
  type ImageManifest,
  readImage,
  storeFilesAsTree,
  type WrittenLayer,
  writeImage,
  writeLayer,
} from "../src/index.js";
import {
  AUTHOR,
  formatName,
  git,
  hasGit,
  LAYERS,
  type NativeLayers,
  nativeFlatten,
  nativeLayers,
  STORES,
  specFilesApi,
} from "./image-fixture.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = hasGit ? describe : describe.skip;
const dec = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes);

async function readText(files: { read(path: string): AsyncIterable<Uint8Array> }, path: string) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of files.read(path)) chunks.push(chunk);
  return dec(Buffer.concat(chunks));
}

/** A history whose tree reads are recorded, to show what composition touches. */
function countingTrees(history: ImageHistory): { history: ImageHistory; reads: string[] } {
  const reads: string[] = [];
  const trees = new Proxy(history.trees, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (["load", "entries", "raw", "getEntry"].includes(String(prop))) {
          reads.push(String(args[0]));
        }
        return value.apply(target, args);
      };
    },
  });
  return { history: { ...history, trees }, reads };
}

for (const store of STORES) {
  describeGit(`layers and images on the ${store.name} store`, () => {
    const dirs: string[] = [];
    let native: NativeLayers;
    let oracle: string;
    let history: ImageHistory;
    let close: (() => void) | undefined;
    let layers: WrittenLayer[];

    beforeAll(async () => {
      native = nativeLayers(dirs, formatName(store.format));
      oracle = nativeFlatten(dirs, native.repo, native.trees);
      ({ history, close } = await store.open(dirs));
      layers = [];
      for (const layer of LAYERS) {
        layers.push(
          await writeLayer(history, {
            files: await specFilesApi(layer.files, store.format),
            subject: layer.subject,
            inputsRecord: layer.inputsRecord,
            engine: layer.engine,
            author: AUTHOR,
          }),
        );
      }
    });
    afterAll(async () => {
      close?.();
      for (const dir of dirs) await removeTempDir(dir);
    }, CLEANUP_TIMEOUT);

    it("writes each layer as the root commit git writes, named by its inputs record's hash", async () => {
      for (const [i, layer] of layers.entries()) {
        expect(layer.tree, LAYERS[i]?.subject).toBe(native.trees[i]);
        expect(layer.commit, LAYERS[i]?.subject).toBe(native.commits[i]);
        const commit = await history.commits.load(layer.commit);
        expect(commit?.parents).toEqual([]);
        // the inputs-record paragraph (not the subject or the trailers) hashes to the ref's name
        const record = commit?.message.split("\n\n")[1] ?? "";
        const hex = createHash("sha256").update(record, "utf8").digest("hex");
        expect(record).toBe(LAYERS[i]?.inputsRecord);
        expect(layer.ref).toBe(`refs/layers/sha256-${hex}`);
        expect(layer.inputs).toBe(`sha256-${hex}`);
        expect((await history.refs.resolve(layer.ref))?.objectId).toBe(layer.commit);
      }
    });

    it("writes an image whose parents are its layers in order and whose tree holds image.json", async () => {
      const image = await writeImage(history, {
        name: "app",
        tag: "1.0",
        layers: layers.map((l) => l.ref),
        config: { entrypoint: ["node", "server.js"], cmd: [], env: { NODE_ENV: "production" } },
        author: AUTHOR,
      });
      expect(image.ref).toBe("refs/images/app/1.0");
      expect((await history.refs.resolve(image.ref))?.objectId).toBe(image.commit);
      const commit = await history.commits.load(image.commit);
      expect(commit?.parents).toEqual(layers.map((l) => l.commit));
      const entries: TreeEntry[] = [];
      for await (const e of (await history.trees.load(image.tree)) ?? []) entries.push(e);
      expect(entries.map((e) => [e.name, e.mode])).toEqual([[IMAGE_MANIFEST_NAME, 0o100644]]);
      const manifest = JSON.parse(await readText({ read: () => blobOf(entries[0]?.id) }, ""));
      expect(manifest).toEqual({
        schemaVersion: 1,
        layers: layers.map(({ commit, tree, inputs }) => ({ commit, tree, inputs })),
        config: { entrypoint: ["node", "server.js"], cmd: [], env: { NODE_ENV: "production" } },
      });
      const read = await readImage(history, image.commit);
      expect(read.manifest).toEqual(manifest);
      expect(read.mountPath).toBe("/app");
    });

    async function* blobOf(id: string | undefined): AsyncIterable<Uint8Array> {
      const content = id ? await history.blobs.load(id) : undefined;
      if (content) yield* content;
    }

    it("composes a read-only PosixFilesApi whose flattened tree is the native oracle's", async () => {
      const image = await writeImage(history, {
        name: "app",
        tag: "compose",
        layers: layers.map((l) => l.commit),
        author: AUTHOR,
      });
      const files = await composeImage(history, image.commit);
      expect(await storeFilesAsTree(history, files)).toBe(oracle);
      expect(await flattenImage(history, image.commit)).toBe(oracle);

      // the upper layer wins; whiteouts and opaque markers hide what lies below
      expect(await readText(files, "/etc/conf")).toBe("b\n");
      expect(await readText(files, "/lib/b.js")).toBe("back\n");
      expect(await files.exists("/lib/.wh.b.js")).toBe(false);
      expect(await files.exists("/old/keep")).toBe(false);
      expect(await files.exists("/bin/run")).toBe(false);
      expect(await files.exists("/data/x")).toBe(false);
      expect(await files.exists("/link")).toBe(false);
      expect(await files.lstat("/bin/tool")).toMatchObject({ kind: "file", mode: 0o100755 });
      expect(await files.lstat("/link2")).toMatchObject({ kind: "symlink", mode: 0o120000 });
      expect(dec(await files.readlink("/link2"))).toBe("data");
      await expect(files.lstat("/link2/z")).rejects.toBeInstanceOf(BeyondSymlinkError);
      await expect(files.read("/missing")[Symbol.asyncIterator]().next()).rejects.toThrow(/ENOENT/);
      const names: string[] = [];
      for await (const info of files.list("/lib")) names.push(info.name);
      expect(names.sort()).toEqual(["a.js", "b.js", "deep"]);

      // read-only: every write refused with EROFS, nothing stored
      for (const write of [
        () => files.write("/x", [new Uint8Array(1)]),
        () => files.remove("/etc/conf"),
        () => files.mkdir("/d"),
        () => files.symlink(new Uint8Array(1), "/l"),
      ]) {
        await expect(write()).rejects.toMatchObject({ code: "EROFS" });
      }
    });

    it("reads no subtree a path does not reach", async () => {
      const image = await writeImage(history, {
        name: "app",
        tag: "lazy",
        layers: layers.map((l) => l.commit),
        author: AUTHOR,
      });
      const counted = countingTrees(history);
      const files = await composeImage(counted.history, image.commit);
      counted.reads.length = 0;
      expect(await readText(files, "/lib/deep/c.js")).toBe("c\n");
      expect(counted.reads.length).toBeGreaterThan(0);
      // every tree of every layer except those on the path / → /lib → /lib/deep
      const off: string[] = [];
      for (const tree of native.trees) {
        for (const line of git(native.repo, ["ls-tree", "-r", "-t", tree], {
          GIT_DIR: native.repo,
        }).split("\n")) {
          const [meta, path] = line.split("\t") as [string, string];
          if (meta.split(" ")[1] === "tree" && path !== "lib" && path !== "lib/deep") {
            off.push(meta.split(" ")[2] as string);
          }
        }
      }
      expect(off.length).toBeGreaterThan(5);
      for (const id of off) expect(counted.reads, id).not.toContain(id);
    });

    describe("refuses images that are not what their manifest says", () => {
      async function craft(manifest: unknown, parents: string[], extra = false) {
        const bytes =
          typeof manifest === "object" && manifest !== null && "layers" in manifest
            ? encodeImageManifest(manifest as ImageManifest)
            : new TextEncoder().encode(JSON.stringify(manifest));
        const blob = await history.blobs.store([bytes]);
        const entries = [{ name: IMAGE_MANIFEST_NAME, mode: 0o100644, id: blob }];
        if (extra) entries.push({ name: "extra", mode: 0o100644, id: blob });
        const tree = await history.trees.store(entries);
        return history.commits.store({
          tree,
          parents,
          author: AUTHOR,
          committer: AUTHOR,
          message: "tampered\n",
        });
      }
      const good = (): ImageManifest => ({
        schemaVersion: 1,
        layers: layers.map(({ commit, tree, inputs }) => ({ commit, tree, inputs })),
        config: {},
      });
      const parents = () => layers.map((l) => l.commit);
      const refused = async (id: string, reason: string) => {
        await expect(readImage(history, id)).rejects.toBeInstanceOf(ImageError);
        await expect(readImage(history, id)).rejects.toMatchObject({ reason });
        await expect(composeImage(history, id)).rejects.toMatchObject({ reason });
      };

      it("an unknown schemaVersion", async () => {
        await refused(
          await craft({ ...good(), schemaVersion: 2 }, parents()),
          "unknown-schema-version",
        );
      });

      it("layers that are not the commit's parents, in order", async () => {
        await refused(await craft(good(), [...parents()].reverse()), "layers-mismatch");
        await refused(await craft(good(), parents().slice(1)), "layers-mismatch");
      });

      it("a layer tree that is not the layer commit's", async () => {
        const manifest = good();
        const [first, second] = manifest.layers as [
          ImageManifest["layers"][0],
          ImageManifest["layers"][0],
        ];
        first.tree = second.tree;
        await refused(await craft(manifest, parents()), "tree-mismatch");
      });

      it("a tree holding more than image.json, and a manifest of the wrong shape", async () => {
        await refused(await craft(good(), parents(), true), "not-an-image");
        await refused(await craft({ ...good(), config: { cmd: "x" } }, parents()), "bad-manifest");
      });
    });
  });
}

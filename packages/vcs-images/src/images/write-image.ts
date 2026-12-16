/**
 * Image commits (ADR `app-images-as-git-layers`, section 3): a commit whose parents are the
 * image's layer commits, bottom-up, and whose tree holds one file, `image.json`. Because the
 * layers are parents, native git keeps them reachable from `refs/images/<name>/<tag>`: gc,
 * push, clone and bundles carry the whole image.
 */
import {
  isValidRefName,
  type ObjectId,
  objectFormatOf,
  type PersonIdent,
} from "@statewalker/vcs-core";
import type { ImageHistory } from "../layers/index.js";
import { readLayer } from "../layers/index.js";
import { ImageError } from "./image-errors.js";
import {
  DEFAULT_MOUNT_PATH,
  decodeImageManifest,
  encodeImageManifest,
  IMAGE_MANIFEST_NAME,
  IMAGE_SCHEMA_VERSION,
  IMAGES_REF_PREFIX,
  type ImageConfig,
  type ImageManifest,
} from "./image-manifest.js";

const REGULAR = 0o100644;

/** What {@link writeImage} stores. */
export interface WriteImageOptions {
  /** The image's name: `refs/images/<name>/<tag>` (it may hold `/`) */
  name: string;
  /** The image's tag (no `/`) */
  tag: string;
  /** The layer commits (ids or ref names), bottom-up */
  layers: string[];
  /** How a container starts from the image */
  config?: ImageConfig;
  /** Author of the image commit */
  author: PersonIdent;
  /** Committer of the image commit; the author by default */
  committer?: PersonIdent;
  /** The commit message; `Image <name>:<tag>` by default */
  message?: string;
}

/** An image commit, its manifest and its ref. */
export interface Image {
  /** The image commit's id: what a session mounts */
  commit: ObjectId;
  /** Its tree, holding `image.json` alone */
  tree: ObjectId;
  /** `image.json`, checked */
  manifest: ImageManifest;
  /** Where the image is mounted: the manifest's `mountPath`, else `/app` */
  mountPath: string;
}

/** The result of {@link writeImage}: the image and its ref. */
export interface WrittenImage extends Image {
  /** `refs/images/<name>/<tag>` */
  ref: string;
}

/** The ref of image `name` at `tag`, refusing names git would refuse. */
export function imageRefName(name: string, tag: string): string {
  const ref = `${IMAGES_REF_PREFIX}${name}/${tag}`;
  if (name.length === 0 || tag.length === 0 || tag.includes("/") || !isValidRefName(ref)) {
    throw new ImageError("bad-name", `not a valid image name and tag: '${name}:${tag}'`);
  }
  return ref;
}

/**
 * Stores `image.json` for the given layers (each read with `readLayer`: a root commit with a
 * layer message), an image commit whose parents are the layer commits in that order, and
 * points `refs/images/<name>/<tag>` at it.
 *
 * @example
 * ```typescript
 * const image = await writeImage(history, {
 *   name: "app",
 *   tag: "1.0",
 *   layers: [runtime.commit, deps.commit, app.commit],
 *   config: { entrypoint: ["node", "server.js"], workdir: "/app" },
 *   author: me,
 * });
 * ```
 */
export async function writeImage(
  history: ImageHistory,
  options: WriteImageOptions,
): Promise<WrittenImage> {
  const ref = imageRefName(options.name, options.tag);
  if (options.layers.length === 0) throw new ImageError("bad-manifest", "an image has no layer");
  const layers: ImageManifest["layers"] = [];
  for (const id of options.layers) {
    const layer = await readLayer(history, id);
    if (layers.some((l) => l.commit === layer.commit)) {
      throw new ImageError("bad-manifest", `layer ${layer.commit} is listed twice`);
    }
    layers.push({ commit: layer.commit, tree: layer.tree, inputs: layer.inputs });
  }
  const manifest: ImageManifest = {
    schemaVersion: IMAGE_SCHEMA_VERSION,
    layers,
    config: options.config ?? {},
  };
  const bytes = encodeImageManifest(manifest);
  // what is written must read back: the config is checked as a reader checks it
  const checked = decodeImageManifest(bytes, idPatternOf(history));
  const blob = await history.blobs.store([bytes]);
  const tree = await history.trees.store([{ name: IMAGE_MANIFEST_NAME, mode: REGULAR, id: blob }]);
  const commit = await history.commits.store({
    tree,
    parents: layers.map((l) => l.commit),
    author: options.author,
    committer: options.committer ?? options.author,
    message: options.message ?? `Image ${options.name}:${options.tag}\n`,
  });
  await history.refs.set(ref, commit);
  return { commit, tree, manifest: checked, mountPath: mountPathOf(checked), ref };
}

/**
 * Reads and checks the image commit `id` (a commit id, or a ref name resolved once): its tree
 * holds `image.json` alone, the manifest is schema version 1 (`unknown-schema-version`
 * otherwise), its layers are the commit's parents in order (`layers-mismatch`), and each layer
 * commit's tree is the manifest's (`tree-mismatch`) and its inputs the manifest's. Every object
 * is addressed by its hash, so a mounted image cannot change under its commit id.
 */
export async function readImage(history: ImageHistory, id: string): Promise<Image> {
  const pattern = idPatternOf(history);
  const commitId = pattern.test(id) ? id : (await history.refs.resolve(id))?.objectId;
  const commit = commitId ? await history.commits.load(commitId) : undefined;
  if (!commitId || !commit) throw new ImageError("not-an-image", `${id} names no commit`);
  const entries = [];
  for await (const entry of (await history.trees.load(commit.tree)) ?? []) entries.push(entry);
  const entry = entries[0];
  if (entries.length !== 1 || entry?.name !== IMAGE_MANIFEST_NAME || entry.mode !== REGULAR) {
    throw new ImageError(
      "not-an-image",
      `image ${commitId}: its tree must hold ${IMAGE_MANIFEST_NAME} alone`,
    );
  }
  const content = await history.blobs.load(entry.id);
  if (!content) throw new ImageError("not-an-image", `image ${commitId}: manifest is missing`);
  const manifest = decodeImageManifest(await collect(content), pattern);
  const { parents } = commit;
  if (
    parents.length !== manifest.layers.length ||
    manifest.layers.some((layer, i) => layer.commit !== parents[i])
  ) {
    throw new ImageError(
      "layers-mismatch",
      `image ${commitId}: the manifest's layers are not the commit's parents in order`,
    );
  }
  for (const layer of manifest.layers) {
    const stored = await history.commits.load(layer.commit);
    if (!stored) throw new ImageError("layers-mismatch", `layer ${layer.commit} is missing`);
    if (stored.tree !== layer.tree) {
      throw new ImageError(
        "tree-mismatch",
        `image ${commitId}: layer ${layer.commit} has tree ${stored.tree}, the manifest says ${layer.tree}`,
      );
    }
    const read = await readLayer(history, layer.commit);
    if (read.inputs !== layer.inputs) {
      throw new ImageError(
        "layers-mismatch",
        `image ${commitId}: layer ${layer.commit} records inputs ${read.inputs}, the manifest says ${layer.inputs}`,
      );
    }
  }
  return { commit: commitId, tree: commit.tree, manifest, mountPath: mountPathOf(manifest) };
}

function mountPathOf(manifest: ImageManifest): string {
  return manifest.config.mountPath ?? DEFAULT_MOUNT_PATH;
}

function idPatternOf(history: ImageHistory): RegExp {
  return new RegExp(`^[0-9a-f]{${objectFormatOf(history.blobs).hexLength}}$`);
}

async function collect(content: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of content) {
    chunks.push(chunk);
    length += chunk.length;
  }
  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

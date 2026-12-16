/**
 * Layer commits (ADR `app-images-as-git-layers`, sections 1, 2 and 5): a root commit whose
 * tree holds the layer's files (OCI whiteouts included), named by
 * `refs/layers/sha256-<inputs hash>`.
 */
import type { ObjectId, PersonIdent } from "@statewalker/vcs-core";
import type { FilesApi } from "@statewalker/vcs-utils/files";
import { OPAQUE_WHITEOUT, WHITEOUT_PREFIX } from "@statewalker/webrun-files-composite";
import { storeFilesAsTree } from "./files-to-tree.js";
import type { ImageHistory } from "./image-history.js";
import { LayerError } from "./layer-errors.js";
import { formatLayerMessage, layerRefName, parseLayerMessage } from "./layer-message.js";

const REGULAR = 0o100644;

/** What {@link writeLayer} stores. */
export interface WriteLayerOptions {
  /** The files of the layer: whiteouts (`.wh.<name>`, `.wh..wh..opq`) are empty files */
  files: FilesApi;
  /** The directory of `files` that becomes the layer's root. Default `/`. */
  root?: string;
  /** The subject line of the commit message */
  subject: string;
  /** The canonical inputs record (#428): the text whose SHA-256 names the layer */
  inputsRecord: string;
  /** The engine and its version, `<engine>@<version>` (`Layer-Engine`) */
  engine?: string;
  /** The commit id of the image the layer was built on (`Layer-Base`) */
  base?: ObjectId;
  /** Author of the layer commit */
  author: PersonIdent;
  /** Committer of the layer commit; the author by default */
  committer?: PersonIdent;
}

/** A layer commit and what names it. */
export interface Layer {
  /** The layer commit's id */
  commit: ObjectId;
  /** Its tree: the layer's files */
  tree: ObjectId;
  /** `sha256-<hex>` of the inputs record */
  inputs: string;
  /** `refs/layers/<inputs>` */
  ref: string;
}

/** The result of {@link writeLayer}: the layer, and what its ref named before. */
export interface WrittenLayer extends Layer {
  /**
   * The commit the ref named before, when another: the same inputs built again gave another
   * commit. Compare its tree with `tree` to see whether the build reproduced.
   */
  previous?: ObjectId;
}

/**
 * Stores the files as a tree, a root commit of that tree whose message records the inputs
 * (subject, inputs record, `Layer-Inputs`/`Layer-Engine`/`Layer-Base` trailers), and points
 * `refs/layers/sha256-<hex>` at it, `<hex>` being the SHA-256 of the inputs record. Names
 * starting with `.wh.` are reserved for OCI whiteouts: each must be an empty regular file,
 * else the layer is refused (`bad-whiteout`) before anything is stored but blobs.
 *
 * @example
 * ```typescript
 * const layer = await writeLayer(history, {
 *   files,
 *   subject: "npm ci",
 *   inputsRecord: "command npm ci\ninput package-lock.json 1f0e…",
 *   engine: "lifo@1.4.0",
 *   base: baseImage,
 *   author: me,
 * });
 * layer.ref; // "refs/layers/sha256-…"
 * ```
 */
export async function writeLayer(
  history: ImageHistory,
  options: WriteLayerOptions,
): Promise<WrittenLayer> {
  const message = formatLayerMessage({
    subject: options.subject,
    inputsRecord: options.inputsRecord,
    engine: options.engine,
    base: options.base,
  });
  const { inputs } = parseLayerMessage(message);
  const tree = await storeFilesAsTree(history, options.files, {
    root: options.root,
    check: checkWhiteout,
  });
  const commit = await history.commits.store({
    tree,
    parents: [],
    author: options.author,
    committer: options.committer ?? options.author,
    message,
  });
  const ref = layerRefName(inputs);
  const before = await history.refs.resolve(ref);
  await history.refs.set(ref, commit);
  const layer: WrittenLayer = { commit, tree, inputs, ref };
  if (before?.objectId && before.objectId !== commit) layer.previous = before.objectId;
  return layer;
}

/** Refuses a reserved `.wh.` name that is not an empty regular file. */
function checkWhiteout(path: string, mode: number, size: number | undefined): void {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (!name.startsWith(WHITEOUT_PREFIX)) return;
  if (name === WHITEOUT_PREFIX) {
    throw new LayerError("bad-whiteout", `'${path}' whites out no name`);
  }
  if (mode !== REGULAR || size !== 0) {
    throw new LayerError(
      "bad-whiteout",
      `'${path}' is a reserved whiteout name (${name === OPAQUE_WHITEOUT ? "opaque marker" : "whiteout"}): it must be an empty regular file`,
    );
  }
}

/**
 * Reads the layer commit `id` (a commit id or a ref name): a root commit whose message is a
 * layer message whose inputs record hashes to its `Layer-Inputs` trailer. Refused with a
 * {@link LayerError} otherwise.
 */
export async function readLayer(
  history: ImageHistory,
  id: string,
): Promise<Layer & ReturnType<typeof parseLayerMessage>> {
  const commitId = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(id)
    ? id
    : (await history.refs.resolve(id))?.objectId;
  const commit = commitId ? await history.commits.load(commitId) : undefined;
  if (!commitId || !commit) throw new LayerError("not-a-layer", `${id} names no commit`);
  if (commit.parents.length > 0) {
    throw new LayerError("not-a-layer", `layer ${commitId} has parents: a layer is a root commit`);
  }
  const message = parseLayerMessage(commit.message);
  return {
    ...message,
    commit: commitId,
    tree: commit.tree,
    ref: layerRefName(message.inputs),
  };
}

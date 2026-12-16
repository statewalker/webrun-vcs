/**
 * `image.json`, schema version 1 (ADR `app-images-as-git-layers`, section 3): the layers
 * bottom-up and the configuration a container starts from.
 */
import { ImageError } from "./image-errors.js";

/** The schema version this package reads and writes. */
export const IMAGE_SCHEMA_VERSION = 1;
/** The name of the manifest file, the only entry of an image commit's tree. */
export const IMAGE_MANIFEST_NAME = "image.json";
/** The ref namespace of images: `refs/images/<name>/<tag>`. */
export const IMAGES_REF_PREFIX = "refs/images/";
/** Where an image is mounted when its manifest names no `mountPath`. */
export const DEFAULT_MOUNT_PATH = "/app";

/** One layer of an image, bottom-up. */
export interface ImageLayer {
  /** The layer commit: a parent of the image commit, at the same position */
  commit: string;
  /** The layer commit's tree */
  tree: string;
  /** `sha256-<hex>` of the layer's inputs record */
  inputs: string;
}

/** How a container starts from the image (`ContainerSpec`'s fields, plus `cmd` and `mountPath`). */
export interface ImageConfig {
  /** The program and its first arguments (OCI `Entrypoint`) */
  entrypoint?: string[];
  /** Arguments appended to `entrypoint` (OCI `Cmd`) */
  cmd?: string[];
  /** Environment variables (OCI `Env`, as `K=V`) */
  env?: Record<string, string>;
  /** The working directory (OCI `WorkingDir`) */
  workdir?: string;
  /** Packages the runtime provides (`wasmer/python@3.12`) */
  packages?: string[];
  /** Where the image is mounted; {@link DEFAULT_MOUNT_PATH} when absent */
  mountPath?: string;
}

/** `image.json`. */
export interface ImageManifest {
  schemaVersion: typeof IMAGE_SCHEMA_VERSION;
  layers: ImageLayer[];
  config: ImageConfig;
}

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === "string");

/**
 * Checks a parsed `image.json` against schema version 1: an unknown `schemaVersion` is
 * refused (`unknown-schema-version`), as is any field of the wrong type or an unknown field
 * (`bad-manifest`). `idPattern` checks object ids (the repository's width).
 */
export function checkImageManifest(value: unknown, idPattern: RegExp): ImageManifest {
  const bad = (why: string): never => {
    throw new ImageError("bad-manifest", `image.json: ${why}`);
  };
  if (typeof value !== "object" || value === null || Array.isArray(value)) bad("not an object");
  const manifest = value as Record<string, unknown>;
  if (manifest.schemaVersion !== IMAGE_SCHEMA_VERSION) {
    throw new ImageError(
      "unknown-schema-version",
      `image.json: unknown schemaVersion ${JSON.stringify(manifest.schemaVersion)} (this reader knows ${IMAGE_SCHEMA_VERSION})`,
    );
  }
  for (const key of Object.keys(manifest)) {
    if (!["schemaVersion", "layers", "config"].includes(key)) bad(`unknown field '${key}'`);
  }
  if (!Array.isArray(manifest.layers) || manifest.layers.length === 0) {
    bad("layers must be a non-empty array");
  }
  const layers = (manifest.layers as unknown[]).map((layer, i): ImageLayer => {
    if (typeof layer !== "object" || layer === null) bad(`layers[${i}] is not an object`);
    const { commit, tree, inputs, ...rest } = layer as Record<string, unknown>;
    if (Object.keys(rest).length > 0) bad(`layers[${i}] has unknown fields`);
    if (typeof commit !== "string" || !idPattern.test(commit)) bad(`layers[${i}].commit`);
    if (typeof tree !== "string" || !idPattern.test(tree)) bad(`layers[${i}].tree`);
    if (typeof inputs !== "string" || !/^sha256-[0-9a-f]{64}$/.test(inputs)) {
      bad(`layers[${i}].inputs`);
    }
    return { commit, tree, inputs } as ImageLayer;
  });
  return { schemaVersion: IMAGE_SCHEMA_VERSION, layers, config: checkConfig(manifest.config) };
}

function checkConfig(value: unknown): ImageConfig {
  const bad = (why: string): never => {
    throw new ImageError("bad-manifest", `image.json: config ${why}`);
  };
  if (typeof value !== "object" || value === null || Array.isArray(value)) bad("not an object");
  const config = value as Record<string, unknown>;
  const out: ImageConfig = {};
  for (const [key, field] of Object.entries(config)) {
    switch (key) {
      case "entrypoint":
      case "cmd":
      case "packages":
        if (!isStrings(field)) bad(`.${key} must be an array of strings`);
        out[key] = field as string[];
        break;
      case "env":
        if (
          typeof field !== "object" ||
          field === null ||
          Array.isArray(field) ||
          !Object.values(field).every((v) => typeof v === "string")
        ) {
          bad(".env must map names to strings");
        }
        out.env = field as Record<string, string>;
        break;
      case "workdir":
      case "mountPath":
        if (typeof field !== "string" || !field.startsWith("/")) bad(`.${key} must be absolute`);
        out[key] = field as string;
        break;
      default:
        bad(`has an unknown field '${key}'`);
    }
  }
  return out;
}

/**
 * The bytes of `image.json`: two-space indented JSON with a final newline, the keys in the
 * schema's order, so an image's tree id depends only on its content.
 */
export function encodeImageManifest(manifest: ImageManifest): Uint8Array {
  const config: Record<string, unknown> = {};
  for (const key of ["entrypoint", "cmd", "env", "workdir", "packages", "mountPath"] as const) {
    const value = manifest.config[key];
    if (value !== undefined) config[key] = value;
  }
  const ordered = {
    schemaVersion: manifest.schemaVersion,
    layers: manifest.layers.map(({ commit, tree, inputs }) => ({ commit, tree, inputs })),
    config,
  };
  return new TextEncoder().encode(`${JSON.stringify(ordered, null, 2)}\n`);
}

/** Parses `image.json`'s bytes and checks them ({@link checkImageManifest}). */
export function decodeImageManifest(bytes: Uint8Array, idPattern: RegExp): ImageManifest {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    throw new ImageError("bad-manifest", `image.json is not JSON: ${(error as Error).message}`);
  }
  return checkImageManifest(value, idPattern);
}

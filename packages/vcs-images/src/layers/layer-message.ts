/**
 * The message of a layer commit (ADR `app-images-as-git-layers`, section 5): a subject line,
 * the canonical inputs record as a paragraph of its own, then the trailer block, which
 * `git interpret-trailers --parse` reads.
 *
 * ```text
 * npm install
 *
 * command npm ci
 * input package-lock.json 1f0e…
 *
 * Layer-Inputs: sha256-<hex of the record's bytes>
 * Layer-Engine: lifo@1.4.0
 * Layer-Base: <image commit id>
 * ```
 */
import { sha256Hex } from "@statewalker/vcs-utils/hash";
import { LayerError } from "./layer-errors.js";

/** Trailer naming the hash of the inputs record: `sha256-<hex>`. */
export const LAYER_INPUTS_TRAILER = "Layer-Inputs";
/** Trailer naming the engine that built the layer: `<engine>@<version>`. */
export const LAYER_ENGINE_TRAILER = "Layer-Engine";
/** Trailer naming the image the layer was built on: its commit id. */
export const LAYER_BASE_TRAILER = "Layer-Base";
/** The ref namespace of layers: `refs/layers/sha256-<hex>`. */
export const LAYERS_REF_PREFIX = "refs/layers/";

/** What a layer commit's message records. */
export interface LayerMessage {
  /** The subject line */
  subject: string;
  /** The canonical inputs record: the exact text its hash covers, without a final newline */
  inputsRecord: string;
  /** `sha256-<hex>` of the record's UTF-8 bytes */
  inputs: string;
  /** `<engine>@<version>`, when recorded */
  engine?: string;
  /** The base image's commit id, when recorded */
  base?: string;
}

/** `sha256-<hex>` of the inputs record's UTF-8 bytes: the name of the layer's ref. */
export function hashInputsRecord(record: string): string {
  checkInputsRecord(record);
  return `sha256-${sha256Hex(record)}`;
}

/** The ref of a layer whose inputs hash to `inputs` (`sha256-<hex>`). */
export function layerRefName(inputs: string): string {
  if (!/^sha256-[0-9a-f]{64}$/.test(inputs)) {
    throw new LayerError("bad-trailer", `not an inputs hash: '${inputs}'`);
  }
  return `${LAYERS_REF_PREFIX}${inputs}`;
}

/**
 * Refuses a record that would not stay one paragraph of the message, or that git's trailer
 * parser would cut short: empty, a blank line inside, a final newline, a carriage return, a
 * line starting with `---` (a patch divider to `interpret-trailers`) or `#` (a comment).
 */
export function checkInputsRecord(record: string): void {
  const refuse = (why: string): never => {
    throw new LayerError("bad-inputs-record", `the inputs record ${why}`);
  };
  if (record.length === 0) refuse("is empty");
  if (record.includes("\r")) refuse("holds a carriage return");
  if (record.endsWith("\n")) refuse("ends with a newline");
  for (const line of record.split("\n")) {
    if (line.trim().length === 0) refuse("holds a blank line");
    if (line.startsWith("---")) refuse("holds a line starting with '---'");
    if (line.startsWith("#")) refuse("holds a line starting with '#'");
  }
}

function checkLine(what: string, value: string, reason: "bad-subject" | "bad-trailer"): void {
  if (value.trim().length === 0 || value.includes("\n") || value.includes("\r")) {
    throw new LayerError(reason, `the ${what} must be one non-blank line: '${value}'`);
  }
  if (value !== value.trim()) {
    throw new LayerError(reason, `the ${what} has leading or trailing spaces: '${value}'`);
  }
}

/** The message of a layer commit; the inputs hash is computed from the record. */
export function formatLayerMessage(
  layer: Omit<LayerMessage, "inputs"> & { inputs?: string },
): string {
  checkLine("subject", layer.subject, "bad-subject");
  const inputs = hashInputsRecord(layer.inputsRecord);
  if (layer.inputs !== undefined && layer.inputs !== inputs) {
    throw new LayerError(
      "inputs-mismatch",
      `the inputs record hashes to ${inputs}, not ${layer.inputs}`,
    );
  }
  const trailers = [`${LAYER_INPUTS_TRAILER}: ${inputs}`];
  if (layer.engine !== undefined) {
    checkLine(LAYER_ENGINE_TRAILER, layer.engine, "bad-trailer");
    trailers.push(`${LAYER_ENGINE_TRAILER}: ${layer.engine}`);
  }
  if (layer.base !== undefined) {
    checkLine(LAYER_BASE_TRAILER, layer.base, "bad-trailer");
    trailers.push(`${LAYER_BASE_TRAILER}: ${layer.base}`);
  }
  return `${layer.subject}\n\n${layer.inputsRecord}\n\n${trailers.join("\n")}\n`;
}

/**
 * Reads a layer commit's message: three paragraphs (subject, inputs record, trailers), the
 * `Layer-Inputs` trailer present and equal to the record's hash. Anything else is refused
 * with a {@link LayerError} (`not-a-layer`, or `inputs-mismatch` for a record that does not
 * hash to its trailer).
 */
export function parseLayerMessage(message: string): LayerMessage {
  const paragraphs = message.endsWith("\n") ? message.slice(0, -1).split("\n\n") : [];
  if (paragraphs.length !== 3) {
    throw new LayerError(
      "not-a-layer",
      "a layer message is a subject, an inputs record and trailers, as three paragraphs",
    );
  }
  const [subject, inputsRecord, trailerBlock] = paragraphs as [string, string, string];
  const trailers = new Map<string, string>();
  for (const line of trailerBlock.split("\n")) {
    const colon = line.indexOf(": ");
    if (colon <= 0) throw new LayerError("not-a-layer", `not a trailer line: '${line}'`);
    const key = line.slice(0, colon);
    if (trailers.has(key)) throw new LayerError("not-a-layer", `trailer ${key} given twice`);
    trailers.set(key, line.slice(colon + 2));
  }
  const inputs = trailers.get(LAYER_INPUTS_TRAILER);
  if (inputs === undefined) {
    throw new LayerError("not-a-layer", `no ${LAYER_INPUTS_TRAILER} trailer`);
  }
  let hashed: string;
  try {
    hashed = hashInputsRecord(inputsRecord);
  } catch (error) {
    throw new LayerError("not-a-layer", (error as Error).message);
  }
  if (hashed !== inputs) {
    throw new LayerError(
      "inputs-mismatch",
      `the inputs record hashes to ${hashed}, but ${LAYER_INPUTS_TRAILER} says ${inputs}`,
    );
  }
  const result: LayerMessage = { subject, inputsRecord, inputs };
  const engine = trailers.get(LAYER_ENGINE_TRAILER);
  if (engine !== undefined) result.engine = engine;
  const base = trailers.get(LAYER_BASE_TRAILER);
  if (base !== undefined) result.base = base;
  return result;
}

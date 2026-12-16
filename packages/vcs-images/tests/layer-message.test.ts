/**
 * The layer commit's message (ADR `app-images-as-git-layers`, section 5): subject, inputs
 * record, trailers; the record's hash names the layer, and a record that no longer hashes to
 * its `Layer-Inputs` trailer is refused.
 */
import { createHash } from "node:crypto";
import { createMemoryHistory } from "@statewalker/vcs-core";
import { describe, expect, it } from "vitest";
import {
  formatLayerMessage,
  hashInputsRecord,
  LayerError,
  parseLayerMessage,
  readLayer,
} from "../src/index.js";
import { AUTHOR } from "./image-fixture.js";

const RECORD = "command npm ci\ninput package-lock.json 9b1e";
const HEX = createHash("sha256").update(RECORD).digest("hex");

describe("layer messages", () => {
  it("puts the record between the subject and the trailers, and hashes the record alone", () => {
    const message = formatLayerMessage({
      subject: "npm ci",
      inputsRecord: RECORD,
      engine: "lifo@1.4.0",
      base: "a".repeat(40),
    });
    expect(message).toBe(
      `npm ci\n\n${RECORD}\n\nLayer-Inputs: sha256-${HEX}\nLayer-Engine: lifo@1.4.0\nLayer-Base: ${"a".repeat(40)}\n`,
    );
    expect(hashInputsRecord(RECORD)).toBe(`sha256-${HEX}`);
    expect(parseLayerMessage(message)).toEqual({
      subject: "npm ci",
      inputsRecord: RECORD,
      inputs: `sha256-${HEX}`,
      engine: "lifo@1.4.0",
      base: "a".repeat(40),
    });
  });

  it("refuses a record that would not stay one paragraph the trailer parser leaves alone", () => {
    for (const record of ["", "a\n\nb", "a\n", "a\r\nb", "a\n---\nb", "# comment", "a\n   \nb"]) {
      expect(() => formatLayerMessage({ subject: "s", inputsRecord: record })).toThrow(LayerError);
    }
    expect(() => formatLayerMessage({ subject: "two\nlines", inputsRecord: "a" })).toThrow(
      /subject/,
    );
    expect(() => formatLayerMessage({ subject: "s", inputsRecord: "a", engine: "x\ny" })).toThrow(
      /Layer-Engine/,
    );
  });

  it("refuses a message whose record does not hash to its trailer, or that is no layer message", () => {
    const message = formatLayerMessage({ subject: "s", inputsRecord: RECORD });
    const tampered = message.replace("9b1e", "9b1f");
    expect(() => parseLayerMessage(tampered)).toThrow(
      expect.objectContaining({ reason: "inputs-mismatch" }),
    );
    for (const other of ["just a subject\n", "s\n\nbody\n", "s\n\nr\n\nNot a trailer\n"]) {
      expect(() => parseLayerMessage(other)).toThrow(
        expect.objectContaining({ reason: "not-a-layer" }),
      );
    }
  });

  it("readLayer refuses a commit with parents or a tampered record", async () => {
    const history = createMemoryHistory();
    await history.initialize();
    const tree = history.trees.getEmptyTreeId();
    const message = formatLayerMessage({ subject: "s", inputsRecord: RECORD });
    const root = await history.commits.store({
      tree,
      parents: [],
      author: AUTHOR,
      committer: AUTHOR,
      message,
    });
    expect((await readLayer(history, root)).inputs).toBe(`sha256-${HEX}`);
    const child = await history.commits.store({
      tree,
      parents: [root],
      author: AUTHOR,
      committer: AUTHOR,
      message,
    });
    await expect(readLayer(history, child)).rejects.toMatchObject({ reason: "not-a-layer" });
    const tampered = await history.commits.store({
      tree,
      parents: [],
      author: AUTHOR,
      committer: AUTHOR,
      message: message.replace("9b1e", "0000"),
    });
    await expect(readLayer(history, tampered)).rejects.toMatchObject({
      reason: "inputs-mismatch",
    });
  });
});

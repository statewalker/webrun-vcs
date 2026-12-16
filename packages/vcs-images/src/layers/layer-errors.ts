/** Why a layer was refused: the reason a caller can test, and a message for people. */
export type LayerErrorReason =
  | "bad-subject"
  | "bad-inputs-record"
  | "bad-trailer"
  | "bad-whiteout"
  | "not-a-layer"
  | "inputs-mismatch";

/** A layer that cannot be written or read as one (see {@link LayerErrorReason}). */
export class LayerError extends Error {
  readonly reason: LayerErrorReason;

  constructor(reason: LayerErrorReason, message: string) {
    super(message);
    this.name = "LayerError";
    this.reason = reason;
  }
}

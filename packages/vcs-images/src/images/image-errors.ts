/** Why an image was refused. */
export type ImageErrorReason =
  | "bad-name"
  | "not-an-image"
  | "unknown-schema-version"
  | "bad-manifest"
  | "layers-mismatch"
  | "tree-mismatch";

/** An image that cannot be written or read as one (see {@link ImageErrorReason}). */
export class ImageError extends Error {
  readonly reason: ImageErrorReason;

  constructor(reason: ImageErrorReason, message: string) {
    super(message);
    this.name = "ImageError";
    this.reason = reason;
  }
}

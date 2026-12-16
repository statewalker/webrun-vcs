import type { History } from "@statewalker/vcs-core";

/** The stores layers and images are written to and read from: objects and refs. */
export type ImageHistory = Pick<History, "blobs" | "trees" | "commits" | "tags" | "refs">;

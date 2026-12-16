/**
 * App images as git commits (statewalker/statewalker-root#413, ADR `app-images-as-git-layers`):
 * a layer is a root commit named `refs/layers/sha256-<inputs hash>`, an image is a commit
 * whose parents are its layers and whose tree holds `image.json`, and an image composes into
 * one read-only `PosixFilesApi` (OCI whiteouts honoured) or flattens into one tree.
 */
export * from "./compose/index.js";
export * from "./images/index.js";
export * from "./layers/index.js";

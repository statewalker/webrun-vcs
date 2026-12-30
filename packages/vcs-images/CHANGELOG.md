# @statewalker/vcs-images

## 0.2.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-core crosses a breaking line

### Patch Changes

- Updated dependencies [fefbd24]
- Updated dependencies [4a35635]
  - @statewalker/vcs-core@0.20.0

## 0.1.2

### Patch Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-core ^0.19.1 -> ^0.19.2

## 0.1.1

### Patch Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-core ^0.19.0 -> ^0.19.1

## 0.1.0

### Minor Changes

- a34be4e: New package: app images as git commits (statewalker/statewalker-root#816). `writeLayer` stores a
  FilesApi as a root commit named `refs/layers/sha256-<inputs hash>`, its message recording the
  inputs and the `Layer-Inputs`, `Layer-Engine` and `Layer-Base` trailers. `writeImage` writes an
  image commit whose parents are its layers and whose tree holds `image.json` (schema version 1).
  `readImage` checks an image, `composeImage` stacks its layers into one read-only `PosixFilesApi`
  with OCI whiteouts, and `flattenImage` gives one tree.

### Patch Changes

- Updated dependencies [44de5aa]
- Updated dependencies [2cd07f9]
- Updated dependencies [da81b72]
  - @statewalker/vcs-core@0.19.0
  - @statewalker/vcs-utils@0.15.0

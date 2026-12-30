# @statewalker/vcs-meta

## 0.5.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-commands crosses a breaking line
  - @statewalker/vcs-working-tree crosses a breaking line

### Patch Changes

- Updated dependencies [db95ceb]
  - @statewalker/vcs-working-tree@0.22.0
  - @statewalker/vcs-commands@0.25.0

## 0.4.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-commands crosses a breaking line
  - @statewalker/vcs-core crosses a breaking line
  - @statewalker/vcs-working-tree crosses a breaking line

### Patch Changes

- Updated dependencies [fefbd24]
- Updated dependencies [4a35635]
  - @statewalker/vcs-core@0.20.0
  - @statewalker/vcs-working-tree@0.21.0
  - @statewalker/vcs-commands@0.24.0

## 0.3.4

### Patch Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-commands ^0.23.3 -> ^0.23.4

## 0.3.3

### Patch Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-commands ^0.23.2 -> ^0.23.3

## 0.3.2

### Patch Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-core ^0.19.1 -> ^0.19.2
- Updated dependencies
- Updated dependencies
  - @statewalker/vcs-commands@0.23.2
  - @statewalker/vcs-working-tree@0.20.2

## 0.3.1

### Patch Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-core ^0.19.0 -> ^0.19.1
- Updated dependencies
- Updated dependencies
  - @statewalker/vcs-commands@0.23.1
  - @statewalker/vcs-working-tree@0.20.1

## 0.3.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-commands crosses a breaking line
  - @statewalker/vcs-core crosses a breaking line
  - @statewalker/vcs-utils crosses a breaking line

### Patch Changes

- Updated dependencies
- Updated dependencies [44de5aa]
- Updated dependencies [2cd07f9]
- Updated dependencies [da81b72]
- Updated dependencies [e3171c8]
  - @statewalker/vcs-working-tree@0.20.0
  - @statewalker/vcs-core@0.19.0
  - @statewalker/vcs-utils@0.15.0
  - @statewalker/vcs-commands@0.23.0

## 0.2.0

### Minor Changes

- Release of the changes since the last published version:
  
  - @statewalker/vcs-commands crosses a breaking line

### Patch Changes

- 76aff8a: `pull` and `sync` against a metadata remote without `refs/<ns>/main` now throw a `MetaCommandError` with the reference CLI's message (`git command failed: git fetch failed: fatal: couldn't find remote ref refs/meta/main`) instead of a raw `TransportError`, as `git meta pull` and `git meta sync` refuse it. The first exchange with an empty metadata remote is a `push`.
- Updated dependencies
  - @statewalker/vcs-commands@0.22.0

## 0.1.0

### Minor Changes

- 28cfc9f: `@statewalker/vcs-meta/commands`: `gitMeta(git)` puts git-meta's commands on a `Git` facade (set, get, rm, list:push, list:pop, set:add, set:rm, remote add/remove, pull, push with the reference CLI's retry loop, sync), tested against the reference `git meta` CLI.
- fcc855a: New package `@statewalker/vcs-meta`: git-meta's exchange format (targets, keys, string/list/set values, tombstones, tree layout with fanout and path escaping), local edits, serialize, materialize and the merge rules, following the reference `git meta` CLI.

### Patch Changes

- 8738b0e: README: document the batch-11 features (repository events with ref updates and index paths, streaming smudge and archives, `pushToDeployWorkingCopy`/`updateWorktree`, `Git.init()`'s config on a FilesApi, ref batch id width, gc speed-ups, the vcs-meta API and commands) (statewalker/webrun-vcs#915).
- Updated dependencies [2f455c8]
- Updated dependencies [8738b0e]
- Updated dependencies [4b69216]
- Updated dependencies [3637657]
- Updated dependencies [02d2352]
- Updated dependencies [8659165]
- Updated dependencies [83b2718]
- Updated dependencies [1c97470]
- Updated dependencies [78f62c8]
  - @statewalker/vcs-working-tree@0.19.0
  - @statewalker/vcs-commands@0.21.0
  - @statewalker/vcs-core@0.18.1
  - @statewalker/vcs-utils@0.14.1

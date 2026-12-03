---
"@statewalker/vcs-utils": minor
"@statewalker/vcs-store-files": patch
"@statewalker/vcs-commands": patch
---

Repository setup and discovery follow symbolic links as git does (statewalker/webrun-vcs#800): a `$GIT_DIR`, a `.git`, a gitfile's target or a `commondir` that is a link now opens the repository it leads to, with the session's paths physical and `gitDirName` spelled as git spells it; a dangling link or a loop is no repository, and a link leading outside the FilesApi's root is refused. `resolveFilesLinks`, `physicalFilesPath` and `lstatKind` move to `@statewalker/vcs-utils/files` beside the new `followFilesLinks` (an answer no directory name can be mistaken for: `physicalFilesPath` no longer returns `loop` or `outside` as a path); vcs-commands re-exports them.

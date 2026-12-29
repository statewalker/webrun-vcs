---
"@statewalker/vcs-core": minor
"@statewalker/vcs-working-tree": minor
"@statewalker/vcs-store-files": minor
"@statewalker/vcs-commands": minor
---

Large bundles and packs work in bounded memory over the FilesApi. A bundle given by its path is read
from the storage piece by piece by clone, fetch, pull and ls-remote; `addBundle` and the bundle
commands take a source that is opened again when needed (`bundleFile(files, path)`) besides bytes;
bundle URIs are downloaded to a temporary file; `bundleCreate().callToFile(files, path)` writes a
file that is replaced only once complete. A memory profile is set once, with
`Git.init().setMemoryProfile()`, `createGitFilesBackend({ memory })` or `GitHostEnvironment.memory`,
and every command follows it, with a new limit for the windows packs are read through
(`packWindows`). Packed objects take about 1 KB less memory each while a pack is written.

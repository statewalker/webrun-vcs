---
"@statewalker/vcs-working-tree": minor
"@statewalker/vcs-commands": minor
"@statewalker/vcs-transport-lfs": minor
---

Filter drivers can stream their smudge (statewalker/webrun-vcs#914). `FilterDriver.smudgeStream(content, context)` returns `{ size?, stream }` (a `FilterDriverStream`), or undefined to let `smudge` run; `GitContentFilter.checkout()` conversions offer `applyStream` when the driver has it. `git archive` (`ArchiveCommand.call()`/`callStream()`) writes a converted regular file of known size as it streams, so a large Git LFS object is never held whole: always in tar formats (git's bytes either way), in zip only above `core.bigFileThreshold` (a streamed entry with a data descriptor; below it the bytes stay git's). A stream failing midway dies as git's failed smudge (`fatal: <path>: smudge filter <name> failed`). `createLfsFilterDriver` streams a pointer's object from its store (`LfsFilterDriver.smudgeStream`).

---
"@statewalker/vcs-utils": minor
"@statewalker/vcs-core": minor
"@statewalker/vcs-transport": minor
---

upload-pack's progress text follows git's (statewalker/webrun-vcs#774). Side band 2 carries pack-objects' phases as progress.c writes them, in protocol v0 and v2 alike: `Enumerating objects: N, done.`, `Counting objects`/`Compressing objects` per percent change, then `Total N (delta D), reused R (delta RD), pack-reused 0 (from 0)` (no ` (from 0)` under 2.43 compatibility). This replaces the v0 `Sending objects: <bytes>` lines, and v2 used to send no progress. Nothing is sent under `no-progress`. New: vcs-utils `progressText` (a `ProgressMonitor` writing progress.c's text), vcs-core `ExportOptions.progress`/`onEntry`, vcs-transport `ExportPackOptions.onProgressText`/`progressBefore244` and `SendPackStreamOptions.progressText`.

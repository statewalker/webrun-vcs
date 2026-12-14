---
"@statewalker/vcs-store-files": minor
"@statewalker/vcs-commands": patch
---

Auto maintenance for code that writes through `History` alone (statewalker/webrun-vcs#889): `needsAutoGc(backend)` is git's `need_to_gc` (more packs than `gc.autoPackLimit`, or more loose objects than `gc.auto` estimated from `objects/17`), and `maybeAutoGc(backend)` runs `gc({ auto: true })` when it says so (the default `git maintenance run --auto` runs only this task). `GcCommand`'s `--auto` check now uses the same `autoGcWork`. `FileRawStorage.remove` no longer stats a loose object before removing it (one FilesApi call fewer per object gc removes).

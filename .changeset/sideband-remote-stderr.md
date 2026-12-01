---
"@statewalker/vcs-transport": minor
"@statewalker/vcs-commands": minor
---

Fetch and push give the server's side-band messages as git writes them to stderr (statewalker/webrun-vcs#761): `FetchResult.remoteStderr` and `PushResult.remoteStderr` (vcs-commands), `FetchClientResult.remoteStderr` and `PushClientResult.remoteStderr` (vcs-transport) carry sideband.c's `remote: <line>` text (on a thrown error, a band-3 one, `remoteStderrOf(error)` gives it), a line split across packets held until its end, control characters masked under git 2.5x's URL-matched `sideband.allowControlCharacters` and raw under 2.43. Our receive-pack now relays a hook's output as it comes (`ReceivePackHookContext.message` adds no newline, so an unfinished line runs on into the next hook's output) and no longer sends `Checking connectivity` progress, which git shows only after two seconds.

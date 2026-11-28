---
"@statewalker/vcs-transport": patch
"@statewalker/vcs-commands": patch
---

upload-archive follow-ups (statewalker/webrun-vcs#516): a 65th argument dies with git's `Too many options (>63)`. `serveUploadArchive` keeps the writer's error when the client has gone. `requestRemoteArchive` sends one `argument` packet per write and returns git's SIGPIPE death (exit 141) when the request cannot be written, instead of throwing. The local `git archive --remote` buffers a pipe's 64 KiB each way, as git's pipes do.

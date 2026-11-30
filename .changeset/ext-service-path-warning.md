---
"@statewalker/vcs-transport": patch
"@statewalker/vcs-commands": patch
---

`ext::` remotes given `--upload-pack`/`--receive-pack` (or `remote.<name>.uploadpack`/`receivepack`) naming another program warn as git's transport-helper does, `warning: setting remote service path not supported by protocol` (statewalker/webrun-vcs#639): the connector tells `GitConnectRequest.onWarning` (also `RemoteSessionOptions.onWarning`), and the line reaches `LsRemoteResult.warnings` (new), `FetchResult.messages`, `CloneResult.messages` and `PushResult.warnings`.

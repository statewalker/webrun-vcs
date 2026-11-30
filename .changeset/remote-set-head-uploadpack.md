---
"@statewalker/vcs-commands": patch
---

`git remote set-head -a` asks the remote with `remote.<name>.uploadpack` as git's `transport_get` does: the configured program reaches the connector, an `ext::` remote's `setting remote service path not supported by protocol` warning goes to the new `RemoteSetHeadCommand.getWarnings()`, and under git 2.43 compatibility the report is 2.43's `<remote>/HEAD set to <branch>`. `git remote show`/`prune` print each legacy remote file's warning right before that remote's query, as git's per-remote `remote_get` does.

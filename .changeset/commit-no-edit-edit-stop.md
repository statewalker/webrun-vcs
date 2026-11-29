---
"@statewalker/vcs-commands": patch
---

`git commit --no-edit` with no message source (a `rebase -i` edit stop) and nothing to commit is refused as git refuses it, with the status on stdout and exit status 1, instead of throwing `NoMessageError`; with something staged it is still aborted for the empty message.

---
"@statewalker/vcs-transport": patch
---

receive-pack decides each command's connectivity as git's `set_connectivity_errors`: after a failed combined check every command is checked alone, and the leading tips a promisor pack holds are left out of the walk as `check_connected` does.

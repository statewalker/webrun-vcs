---
"@statewalker/vcs-commands": patch
---

A local path's upload-pack reads its `uploadpack.packObjectsHook` from the protected configuration without the client's command-line config at all, as git's `git-upload-pack '<path>'` (connect.c's `local_repo_env`): the client's `-c remote.<name>.url` no longer satisfies a `hasconfig:remote.*.url:` include of the system or global files.

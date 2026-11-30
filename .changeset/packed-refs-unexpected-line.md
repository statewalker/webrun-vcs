---
"@statewalker/vcs-store-files": patch
"@statewalker/vcs-commands": patch
---

Refuse a packed-refs file as git's `create_snapshot` does before reading any ref: a first `#` line that is no `# pack-refs with:` header, a last record shorter than the hex width plus 2, or (in a file not claiming `sorted`) any such line. Commands die with git's `fatal: unexpected line in <path>: <line>` (exit 128), the hex width following the repository's object format.

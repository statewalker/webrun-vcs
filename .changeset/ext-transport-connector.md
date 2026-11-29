---
"@statewalker/vcs-transport": minor
"@statewalker/vcs-commands": patch
---

`ext::<command>` remotes (git's remote-ext): `createExtConnector` / `createDefaultTransports({ extExec })` expand the command line as remote-ext does (`%S`, `%s`, `% `, `%%`, `%G<repo>`, `%V<host>`) and hand the argv to a host callback returning the command's stdio as a `MessagePort` (or `Duplex`); `protocol.ext.allow` still gates it. A native remote that closes before its first packet now dies with git's "Could not read from remote repository" lines, and connector deaths in git's `fatal:` words exit 128.

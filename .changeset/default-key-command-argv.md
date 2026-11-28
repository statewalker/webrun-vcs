---
"@statewalker/vcs-working-tree": patch
"@statewalker/vcs-utils-node": patch
"@statewalker/vcs-commands": minor
---

`push --signed` runs `gpg.ssh.defaultKeyCommand` as git's `get_default_ssh_signing_key` does: its `split_cmdline` words are exec'd without a shell (`pipe_command`, `use_shell = 0`), so a quoted program path holding a space runs as given, `~` and `$HOME` are not expanded, git's variables are kept, and a program that cannot start prints git's `error: cannot run <word>` / `fatal: cannot exec '<path>'` line before the warning. The hook contract gains an argv mode for this: `HookInvocation.argv` (the runner exec's `path` with `args` as `execvp` would, `PATH` lookup for a bare word) and `HookOutcome.startFailure` (the `strerror` text of a program that could not start), implemented by `createNodeHookRunner`; `HookSession.runArgv` runs a program this way and `SigningKeyHost` now asks for `runArgv` instead of `runShellCommand`.

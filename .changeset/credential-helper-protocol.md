---
"@statewalker/vcs-utils": patch
"@statewalker/vcs-commands": patch
---

git's credential helper protocol (credential.c): `credential.helper` programs (`!<cmd>` through the shell, an absolute path, `git credential-<name>`) run through the host's hook runner with the key=value text protocol (`get`, `store`, `erase`; 2.46+'s capabilities, `authtype`/`credential`, `state[]`, `ephemeral` under 2.56 compatibility), `credential.<url>.helper`/`username`/`useHttpPath` matched by urlmatch rules in config order (an empty value resets the list, partial URLs as `match_partial_url`). `credentialHelperOf(workingCopy)` builds an `HttpCredentialHelper` from a repository's configuration; transport commands use it when the configuration names a helper and no helper is given (no hook runner: none runs). `urlMatchedEntries` takes `selectAll` and `fallbackMatch`.

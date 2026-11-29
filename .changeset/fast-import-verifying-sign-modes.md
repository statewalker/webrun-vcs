---
"@statewalker/vcs-commands": minor
---

`git fast-import`'s verifying signature modes (git 2.53/2.54): `setSignedCommits`/`setSignedTags` (and `option git signed-*=`) take `strip-if-invalid`, `sign-if-invalid[=<keyid>]` and `abort-if-invalid`. Each signature is checked through the host's verifier as `verify-commit`/`verify-tag` check it; a bad one is stripped with git's warning, replaced through the host's signer, or ends the import with git's line. An unknown mode is git's `usage:` (exit 129), and under 2.43 compatibility any `--signed-*` option is `fatal: unknown option` (t9305, t9306).

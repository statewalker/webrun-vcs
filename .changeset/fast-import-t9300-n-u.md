---
"@statewalker/vcs-commands": patch
---

`git fast-import` path handling as git's: a path ending in `/` for `C` sources and `ls` dies `empty path component found in input`; `verify_path` follows `core.protectNTFS`. Under 2.43 compatibility, a quoted path that does not unquote is taken as written, an unquoted one stops at its first NUL, and `C`/`R` without a destination die `Missing dest`, as 2.43 does (t9300 sections N, P, S, T, U now twinned).

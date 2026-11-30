---
"@statewalker/vcs-utils": patch
"@statewalker/vcs-commands": patch
---

numeric config values whose digits overflow `intmax_t`/`uintmax_t` die `out of range` whatever suffix follows, as git's `strtoimax`/`strtoumax` set ERANGE before `get_unit_factor` looks at the unit; new `parseGitIntWithReason` (statewalker/webrun-vcs#661)

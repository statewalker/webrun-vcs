---
"@statewalker/vcs-commands": patch
"@statewalker/vcs-store-files": patch
---

Config reads follow git where JGit's `ConfigTest` cases showed differences (statewalker/webrun-vcs#706). An `include.path` (or a true `includeIf.<cond>.path`) without a value fails the including file as git's `config_error_nonbool` does: `error: missing value for 'include.path'`, then `bad config line <n>`. An include naming a directory, such as an empty `path=` inside an included file, fails the including file with git's `warning: unable to access '<dir>/': Is a directory` line. `ConfigParseError` gains `details` (`messages`, `included`) and `entriesBefore`. `git config --list` with `--file`/a scope prints the entries git read before such a death, and the include-depth death is an exit-128 result instead of a thrown `ConfigIncludeDepthError`. Under 2.43 compatibility, `--int` refuses `-9223372036854775808`: git 2.43 bounds the magnitude of a number.

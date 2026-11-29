---
"@statewalker/vcs-commands": patch
---

`git fast-import`: tree paths match ignoring ASCII case under `core.ignorecase` (fast-import.c's `fspathncmp`), a case-only rename or a delete and re-add in one commit keeping the stored name; `option git depth=`, `active-branches=`, `max-pack-size=` and `big-file-threshold=` check their values as git does (sizes past 64 bits refused, with `max-pack-size`'s warnings, and 2.43's refusal of a bad size as an unknown option); a replace ref naming itself is dropped in 2.5x only (t9300 sections V, X, SHA-256, `--date-format=now` and reflogs now twinned).

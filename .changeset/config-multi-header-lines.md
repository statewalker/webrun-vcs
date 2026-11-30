---
"@statewalker/vcs-store-files": patch
---

`GitWorkingCopyConfig` on lines holding several headers: a line whose inline variable changes is still split after the header that gets new lines (`[a] [b] z = 2` with `a.x` and `b.z` set writes `[a]`, `x`, ` [b]`, `z`, as git), and `unsetSection` of a line's first header drops the variables of the other headers on that line too, as git's `remove_section` (statewalker/webrun-vcs#657)

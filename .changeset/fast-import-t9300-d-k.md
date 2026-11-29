---
"@statewalker/vcs-commands": patch
---

`git fast-import` under 2.43 compatibility reads `option git export-pack-edges=` without `--allow-unsafe-features`, as git 2.43 does (t9300 sections D, G, H, I, J, K now twinned).

---
"@statewalker/vcs-transport": patch
---

A v2 fetch answer keeps `shallow-info` before `wanted-refs` under every compatibility (git master's order, which every client accepts; released upload-pack writes `wanted-refs` first and its own fetch-pack then dies). The client keeps accepting either order. Native twins and unit tests pin both.

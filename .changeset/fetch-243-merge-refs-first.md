---
"@statewalker/vcs-commands": patch
"@statewalker/vcs-transport": patch
---

`git fetch` under git 2.43 compatibility (one transaction per ref) writes the refs for merge first, then the rest, each group in ref-map order, as 2.43's `store_updated_refs` does in its two passes (`fetchFromConnection`'s new `writeFirst`), so a refusing reference-transaction hook stops at the same ref and leaves the same FETCH_HEAD lines and refs as native git.

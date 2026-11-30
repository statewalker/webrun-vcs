---
"@statewalker/vcs-transport": patch
---

fetch requests and `.promisor` contents follow git in three want-ref corners: a tag of a commit already wanted is still sought by name, a deepening fetch with nothing left lists every ref it passes to fetch-pack in a filtered pack's `.promisor`, and a short `branch.<name>.merge` value matches by `refname_match` (`refs/tags/<v>` too); `refnameMatch` moves to the utils (statewalker/webrun-vcs#675)

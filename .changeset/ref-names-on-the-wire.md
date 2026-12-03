---
"@statewalker/vcs-transport": patch
---

Ref names that are not UTF-8 keep their bytes on the wire: pkt-line payloads (advertisements, `ls-refs` answers, `symref` targets, `want-ref`, push commands, report-status, push certificates, the dumb protocol's `info/refs` and `HEAD`) decode with `decodeGitPath` and encode with `encodeGitPath` instead of `TextDecoder`/`TextEncoder`, so a ref such as `refs/heads/caf\xe9` is listed, fetched, cloned and pushed under its own name, client and server alike (statewalker/webrun-vcs#780). New helpers `pktText`/`pktBytes` in the protocol module.

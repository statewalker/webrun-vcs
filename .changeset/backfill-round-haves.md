---
"@statewalker/vcs-transport": patch
---

a tag backfill round negotiates as git's second fetch-pack: it lists every remote ref again (a new connection's ls-refs without prefixes) and counts as complete the refs stored by then, the first round's under git 2.43's per-ref transactions, only those from before the fetch with one transaction (git 2.51+, `--atomic`) or a dry run (statewalker/webrun-vcs#655)

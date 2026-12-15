---
"@statewalker/vcs-meta": patch
---

`pull` and `sync` against a metadata remote without `refs/<ns>/main` now throw a `MetaCommandError` with the reference CLI's message (`git command failed: git fetch failed: fatal: couldn't find remote ref refs/meta/main`) instead of a raw `TransportError`, as `git meta pull` and `git meta sync` refuse it. The first exchange with an empty metadata remote is a `push`.

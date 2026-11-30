---
"@statewalker/vcs-commands": patch
---

`git rev-list --objects` now works with `--bisect`, `--bisect-vars` and the new `--bisect-all` (`RevListCommand.setBisectAll`), as builtin/rev-list.c runs them. The bisection picks the commits first. With `--objects`, the objects of the picked commits follow them, without what the uninteresting side holds. `--bisect-all` lists every weighed commit, nearest to halfway first, decorated as git does, e.g. ` (tag: v1, dist=2)`. With `--bisect-vars`, that listing and a `------` line come before the variables. `--bisect-vars` alone prints its variables, as before.

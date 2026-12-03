---
"@statewalker/vcs-core": patch
"@statewalker/vcs-commands": minor
---

Commands git runs in the same process share their parent's promisor run (statewalker/webrun-vcs#845): `GitCommand.sharePromisorRunOf(source)` (also called by `shareHooksOf`, `configureChild` and `shareReadsOf`) links a child over the same store, and log's and show's diffs, status's and commit's verbose diffs, format-patch, stash pop's apply and drop, am, add's patch modes, history, cherry and rev-list now link theirs (children git runs as processes of their own, such as checkout's autostash and notes' `git show`, keep runs of their own), so `GIT_NO_LAZY_FETCH`'s warning is given once for both. A read whose fetch succeeds but leaves the object absent throws `PromisorFetchError` carrying that fetch's lines.

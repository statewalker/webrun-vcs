---
"@statewalker/vcs-core": patch
"@statewalker/vcs-commands": patch
---

Only the commands git runs in its own process share their parent's promisor run (statewalker/webrun-vcs#847): `shareHooksOf` and `configureChild` no longer link it, so a child git runs as a process of its own (pull's merge, rebase and fetch, `fetch --multiple`'s fetches, cherry-pick's and revert's commit, merge-one-file's update-index and checkout-index, clone's submodule update, `add -e`'s apply) warns `lazy fetching disabled` again, as that process does; switch's checkout and `add -i` link explicitly. A `PromisorFetchError` from a read carries only its own fetch's lines (`ObjectPromisor.fetchObjects` takes a `lines` collector), never another fetch's made in the same run.

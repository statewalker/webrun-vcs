---
"@statewalker/vcs-working-tree": minor
"@statewalker/vcs-store-files": minor
"@statewalker/vcs-store-mem": minor
"@statewalker/vcs-store-kv": minor
"@statewalker/vcs-store-sql": minor
---

Repository events say what changed (statewalker/webrun-vcs#895). `refs-changed` carries `updates`: each ref whose value a write changed (`name`, `oldId`/`newId`, `oldTarget`/`newTarget` for symbolic refs, `HEAD` always checked) with a lazy `diff()` of the trees the two values peel to (vcs-core `diffTrees`). `index-changed` carries `paths`: the paths whose entries changed (object id, mode, stages, flags; stat data alone is no change). `Staging.addWriteListener` now passes the paths (`IndexWrite`) and is implemented by every staging store (git, files, memory, KV, SQL), told at `write()`. `observeRefWrites(refs, listener, { values: true })` reads the refs a write names around it. A working copy's `RepositoryListeners` connects to its stores only while a listener is registered (`setConnector`), so nobody listening costs no reads or snapshots.
